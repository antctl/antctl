// `create person` and `create process` (FR-14.06, FR-14.07, FR-01.01, FR-01.07; P05 point 0.6):
// a ready folder from options and a folder of content, with no model call and no call into the
// modification host. Everything is checked first; then the creation is recorded in the ledger with
// its creator, the folder is written, and the files are recorded in file history.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { declareLoadedKeys } from '../abilities/load.js';
import type { ToolLevel } from '../adapters/contract.js';
import { AppError, RefusedError, UsageError } from '../errors.js';
import { decodeText } from '../files/text.js';
import { formatTomlValue, type TomlEditValue } from '../files/toml-edit.js';
import { writeTextFile } from '../files/write.js';
import { writeRecorded } from '../history/recorder.js';
import type { Effort } from '../lanes/effort.js';
import type { LanesFile } from '../lanes/lanes-file.js';
import type { AgentRow, Ledger, RecordedFile } from '../ledger/ledger.js';
import type { PartsLoader } from '../mods/loader.js';
import { COMMAND } from '../name.js';
import {
  AGENT_FOLDERS,
  GLOBAL_SCOPE,
  PERSON_FILES,
  PERSON_FOLDERS,
  PERSON_PROJECT_FILES,
  PERSON_PROJECT_FOLDERS,
  PROCESS_FLOW,
  PROCESS_MODES,
  PROCESS_TIERS,
  REPORT_TO_YOU,
  SETTINGS_FILES,
  agentDir,
  parsePersonToml,
  parseProcessToml,
} from './files.js';
import {
  recordStartingLimits,
  startingLimits,
  type CreationLimits,
  type StartingLimits,
} from '../limits/change.js';
import { limitLines } from '../limits/copies.js';
import { startingGrants, type CreationGrants, type StartingGrants } from '../grants/change.js';
import { giverText, grantLines, holds } from '../grants/grants.js';
import { treeLimits } from '../limits/limits.js';
import { effortAboveLimit } from './effort.js';
import { modelHint } from '../adapters/facts.js';
import { abilityProblem, laneProblem } from './load.js';
import { badName, type AgentKind } from './names.js';
import { exampleOfFiles, filesHash, partFoldersIn } from '../example/manifest.js';
import { kindOfFolder } from '../mods/kinds.js';
import { scheduleProblem } from './schedule.js';
import { addProject, type AddedProject } from './project.js';
import { projectOfFolder } from '../sync/proposals.js';
import { folderWithin } from '../files/folders.js';

/** What creating checks against: your colony's lanes, parts and the ledger. */
export interface CreateEnv {
  home: string;
  lanes: LanesFile;
  loader: PartsLoader;
  /** As the verified caller. */
  ledger: Ledger;
  /** False for a dry run: checks record nothing (e.g. a limit refusal). */
  record?: boolean;
  /** Persons being added with it (a fleet's), which a process may report to or run as. */
  adding?: ReadonlySet<string>;
  /** The project the caller adds just before the parts are made: it counts as there. */
  addingProject?: string;
}

export interface PersonSpec {
  name: string;
  lane: string;
  fallbacks?: readonly string[];
  /** A group, `"none"` or models, written as `fallback`. */
  fallback?: string | readonly string[];
  abilities?: readonly string[];
  /** Projects to hire it into (FR-01.05). */
  projects?: readonly string[];
  /** Works in every project (`--everywhere`, DESIGN A2). */
  everywhere?: boolean;
  /**
   * The folder it's created in (DESIGN A2 "A person belongs to its project"): with no project
   * given and not everywhere, it belongs to this folder's project, added when the folder isn't one.
   */
  folder?: string;
  /** A folder holding its content (person.md, rules.md, knowledge/, memory/, procedures/, projects/). */
  files?: string;
  /** Its `person.md` and `rules.md` as text, instead of `files` (a fleet file's `text` and `rules`). */
  texts?: Readonly<Partial<Record<(typeof PERSON_FILES)[number], string>>>;
  /** The tool level of its runs (`tools` in `person.toml`). */
  tools?: ToolLevel;
  /** The effort of its runs when nothing nearer names one (`effort` in `person.toml`). */
  effort?: Effort;
  /** Limits asked for, as typed (`--limit key=value`). */
  limits?: CreationLimits;
  /** Credentials and sites asked for (`--credential`, `--site`). */
  grants?: CreationGrants;
}

/** The project a new person belongs to by default, and the folder to add as it when it's new. */
interface HomeProject {
  name: string;
  add?: string;
}

/** A project name from a folder's name: lowercase letters, digits and "-". */
export function projectName(folder: string, taken: ReadonlySet<string>): string {
  const base =
    path
      .basename(folder)
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'project';
  const first = badName(base) === undefined ? base : 'project';
  let name = first;
  for (let n = 2; taken.has(name); n++) name = `${first}-${n}`;
  return name;
}

/**
 * The project of the folder a person is created in (DESIGN A2): for an agent's run, its task's
 * project; else the project whose folder is the folder or holds it; else the folder becomes a new
 * project. None when projects are given, it works everywhere, or its `--files` has `projects/`.
 */
async function homeProject(
  env: CreateEnv,
  spec: PersonSpec,
  entries: ReadonlyMap<string, 'file' | 'folder'>,
): Promise<HomeProject | undefined> {
  if (spec.everywhere === true || (spec.projects ?? []).length > 0) return undefined;
  if (entries.get('projects') === 'folder') {
    const own = readdirSync(path.join(spec.files!, 'projects'), { withFileTypes: true });
    if (own.some((entry) => entry.isDirectory())) return undefined;
  }
  const choose = `give --project <project> or --everywhere`;
  const caller = env.ledger.verifiedCaller;
  if (caller.kind === 'run' && caller.runKind !== 'desk') {
    const task = caller.task === null ? undefined : await env.ledger.task(caller.task);
    if (task?.project) return { name: task.project };
  }
  if (spec.folder === undefined) {
    throw new UsageError(`there's no folder to take ${spec.name}'s project from`, { fix: choose });
  }
  const folder = path.resolve(spec.folder);
  const projects = await env.ledger.projects();
  const found = projectOfFolder(projects, folder);
  if (found !== undefined) return { name: found };
  // Your colony's own folder is no project: made there, a person works everywhere.
  if (folderWithin(folder, env.home)) return undefined;
  return { name: projectName(folder, new Set(projects.map((one) => one.name))), add: folder };
}

export interface ProcessSpec {
  /** A group, `"none"` or models, written as `fallback`. */
  fallback?: string | readonly string[];
  name: string;
  reportTo: string;
  mode?: (typeof PROCESS_MODES)[number];
  schedule?: string;
  events?: readonly string[];
  messages?: boolean;
  lane?: string;
  tier?: string;
  /** The effort of its runs (`effort` in `process.toml`). */
  effort?: Effort;
  abilities?: readonly string[];
  /** `global` or a project. */
  scope?: string;
  skipIf?: string;
  /** Plain values handed to the `skip_if` check (P05 point 0.5). */
  skipArgs?: Readonly<Record<string, unknown>>;
  /** A folder holding its `process.md`. */
  files?: string;
  /** Its `process.md` as text, instead of `files` (a fleet file's `text`). */
  text?: string;
  /** Limits asked for, as typed (`--limit key=value`). */
  limits?: CreationLimits;
  /** Credentials, sites and the person it runs as (`--credential`, `--site`, `--as`). */
  grants?: CreationGrants;
}

export interface Created {
  agent: AgentRow;
  dir: string;
  /** Files written, from your colony, forward slashes. */
  wrote: string[];
  /** Folders created empty, from your colony. */
  folders: string[];
  recorded: RecordedFile[];
  /**
   * Where its files came from, when `--files` was an example's (FR-16.05): `<example>@<version>`,
   * their hash, and the example's parts, which aren't copied (`<kind folder>/<name>`).
   */
  copied?: { from: string; hash: string; parts: string[] };
  /** The project added for it: the folder it was created in, which wasn't one (DESIGN A2). */
  project?: AddedProject;
}

const EVENT_TYPE = /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$/;

/** Every file under `dir`, relative to it with forward slashes. */
function filesUnder(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...filesUnder(path.join(dir, entry.name), relative));
    else if (entry.isFile()) out.push(relative);
  }
  return out.sort();
}

/**
 * Checks a `--files` folder: only the agent's content, never a settings file, so the readable
 * copies are always the harness's (P05 point 0.6). Returns its top-level entries.
 */
function contentEntries(
  dir: string,
  files: readonly string[],
  folders: readonly string[],
): Map<string, 'file' | 'folder'> {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new UsageError(`--files ${dir} isn't a folder`);
  }
  // An example's files/ may hold its parts too, under their kinds' folders: they're left out.
  const example = exampleOfFiles(dir) !== undefined;
  const entries = new Map<string, 'file' | 'folder'>();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (example && entry.isDirectory() && kindOfFolder(entry.name) !== undefined) continue;
    const isFile = entry.isFile() && files.includes(entry.name);
    const isFolder = entry.isDirectory() && folders.includes(entry.name);
    if (!isFile && !isFolder) {
      const allowed = [...files, ...folders.map((folder) => `${folder}/`)].join(', ');
      throw new UsageError(
        `--files can't hold ${entry.name}${entry.isDirectory() ? '/' : ''}: it holds only ${allowed}`,
        { fix: 'settings come from the options; leave the settings file out' },
      );
    }
    entries.set(entry.name, isFile ? 'file' : 'folder');
  }
  // Text files must be UTF-8 without a BOM, as every file the harness reads (ADR-0005).
  for (const [name, type] of entries) {
    if (type === 'file' && name.endsWith('.md')) {
      decodeText(readFileSync(path.join(dir, name)), path.join(dir, name));
    }
  }
  return entries;
}

/** Refuses a name that can't be used, before anything is written. */
async function checkName(env: CreateEnv, kind: AgentKind, name: string): Promise<void> {
  const bad = badName(name);
  if (bad) throw new UsageError(`can't name a ${kind} "${name}": ${bad}`);
  const used = await env.ledger.agent(name);
  if (used) {
    throw new RefusedError(
      `the name "${name}" was used by the ${used.kind} created ${used.createdAt.slice(0, 10)}${used.retiredAt ? ', since retired' : ''}`,
      { fix: 'a name is never used twice; pick another' },
    );
  }
  if (existsSync(agentDir(env.home, kind, name))) {
    throw new RefusedError(`there's a folder ${AGENT_FOLDERS[kind]}/${name} already`, {
      fix: 'move it away, or pick another name',
    });
  }
}

function refuse(problems: string[]): void {
  if (problems.length === 0) return;
  throw new UsageError(problems.join('; '));
}

/** Refuses an effort of its own above the `max_effort` it starts with. */
function refuseEffort(effort: Effort | undefined, starting: StartingLimits): void {
  const why = effortAboveLimit(effort, starting.entries);
  if (why) refuse([why]);
}

/** `key = value` lines; undefined values are left out. */
function tomlLines(entries: [string, TomlEditValue | undefined][]): string[] {
  return entries
    .filter((entry): entry is [string, TomlEditValue] => entry[1] !== undefined)
    .map(([key, value]) => `${key} = ${formatTomlValue(value)}`);
}

function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

/** An inline table of plain values: `{ check = "x", folder = "C:/a" }`. */
function inlineTable(values: Record<string, unknown>): string {
  const parts = Object.entries(values).map(
    ([key, value]) => `${tomlKey(key)} = ${formatTomlValue(value as TomlEditValue)}`,
  );
  return `{ ${parts.join(', ')} }`;
}

/** The readable copies, as a new agent's settings file starts with them (ADR-0009 §1). */
export interface CopyLines {
  grants: readonly string[];
  limits: readonly string[];
  /** A process's `as_person` line, when it runs as a person. */
  asPerson?: string;
}

export const NO_COPIES: CopyLines = { grants: grantLines({ own: [], fromPerson: [] }), limits: [] };

/** The readable copies' tables (ADR-0009 §1, ADR-0012 §3). */
function copies(lines: CopyLines): string[] {
  return [
    '',
    `# A readable copy of the grants and limits the ledger holds. Editing it changes nothing: use`,
    `# \`${COMMAND} grant|revoke\` and \`${COMMAND} limit set|remove\`.`,
    '[grants]',
    ...lines.grants,
    '',
    '[limits]',
    ...lines.limits,
  ];
}

/** `person.toml` as `create person` writes it (FR-01.02). */
export function personToml(spec: PersonSpec, copyLines: CopyLines = NO_COPIES): string {
  return [
    `# ${spec.name}'s settings. The lanes and abilities are yours to change.`,
    ...tomlLines([
      ['default_lane', spec.lane],
      ['effort', spec.effort],
      ['fallback_lanes', [...(spec.fallbacks ?? [])]],
      ['fallback', typeof spec.fallback === 'object' ? [...spec.fallback] : spec.fallback],
      ['abilities', [...(spec.abilities ?? [])]],
      ['tools', spec.tools],
    ]),
    `everywhere = ${spec.everywhere === true}  # true: it works in every project, not only those in projects/`,
    ...copies(copyLines),
    '',
  ].join('\n');
}

/** `process.toml` as `create process` writes it (FR-01.07). */
export function processToml(spec: ProcessSpec, copyLines: CopyLines = NO_COPIES): string {
  const lines = [
    `# ${spec.name}'s settings. Everything but the readable copies is yours to change.`,
    ...tomlLines([
      ['mode', spec.mode ?? 'once'],
      ['report_to', spec.reportTo],
      ['lane', spec.lane],
      ['tier', spec.tier],
      ['effort', spec.effort],
      ['fallback', typeof spec.fallback === 'object' ? [...spec.fallback] : spec.fallback],
      ['abilities', [...(spec.abilities ?? [])]],
      ['scope', spec.scope ?? GLOBAL_SCOPE],
    ]),
    ...(copyLines.asPerson ? [copyLines.asPerson] : []),
  ];
  if (spec.skipIf !== undefined) {
    const args = spec.skipArgs ?? {};
    lines.push(
      `skip_if = ${Object.keys(args).length === 0 ? formatTomlValue(spec.skipIf) : inlineTable({ check: spec.skipIf, ...args })}`,
    );
  }
  lines.push(
    '',
    '[when]',
    ...tomlLines([
      ['schedule', spec.schedule],
      ['events', spec.events && spec.events.length > 0 ? [...spec.events] : undefined],
      ['messages', spec.messages === true ? true : undefined],
    ]),
    ...copies(copyLines),
    '',
  );
  return lines.join('\n');
}

/** Writes `text` to `rel` (forward slashes) in your colony; adds it to `wrote`. */
async function put(home: string, rel: string, text: string, wrote: string[]): Promise<void> {
  await writeTextFile(path.join(home, ...rel.split('/')), text);
  wrote.push(rel);
}

/** Copies a `--files` entry into the new folder; adds what it wrote to `wrote`. */
function copyEntry(from: string, home: string, rel: string, wrote: string[]): void {
  const to = path.join(home, ...rel.split('/'));
  cpSync(from, to, { recursive: true });
  if (statSync(from).isDirectory()) {
    for (const file of filesUnder(from)) wrote.push(`${rel}/${file}`);
  } else {
    wrote.push(rel);
  }
}

/** A person's content entries: its texts' non-empty files, or its `--files` folder's entries. */
function personEntries(spec: PersonSpec): Map<string, 'file' | 'folder'> {
  if (spec.texts) {
    const entries = new Map<string, 'file' | 'folder'>();
    for (const file of PERSON_FILES) {
      if ((spec.texts[file] ?? '') !== '') entries.set(file, 'file');
    }
    return entries;
  }
  return spec.files
    ? contentEntries(spec.files, PERSON_FILES, PERSON_FOLDERS)
    : new Map<string, 'file' | 'folder'>();
}

/**
 * Checks a person's spec: lanes, abilities on its default lane, projects (but `adding`, the one
 * added with it), content.
 */
export async function checkPerson(
  env: CreateEnv,
  spec: PersonSpec,
  adding?: string,
): Promise<Map<string, 'file' | 'folder'>> {
  const problems: string[] = [];
  for (const lane of [spec.lane, ...(spec.fallbacks ?? [])]) {
    const why = laneProblem(env.lanes, lane, await modelHint(lane, Object.keys(env.lanes.lanes)));
    if (why) problems.push(why);
  }
  const abilities = await env.loader.effective('ability');
  for (const ability of spec.abilities ?? []) {
    const why = abilityProblem(abilities, ability, env.lanes, spec.lane);
    if (why) problems.push(why);
  }
  const entries = personEntries(spec);
  const hired = new Set(spec.projects ?? []);
  if (entries.get('projects') === 'folder') {
    for (const entry of readdirSync(path.join(spec.files!, 'projects'), { withFileTypes: true })) {
      if (entry.isDirectory()) hired.add(entry.name);
    }
  }
  for (const project of hired) {
    const coming = project === adding || project === env.addingProject;
    if (!coming && !(await env.ledger.project(project))) {
      problems.push(`there's no project "${project}" (add it with \`${COMMAND} project add\`)`);
    }
  }
  refuse(problems);
  return entries;
}

/** A person checked and ready to be written: what `createPerson` and a fleet apply share. */
export interface PreparedPerson {
  kind: 'person';
  /** The spec as it'll be written, with the project it belongs to by default. */
  spec: PersonSpec;
  entries: Map<string, 'file' | 'folder'>;
  starting: StartingLimits;
  grants: StartingGrants;
  /** The folder to add as a project with it, when it's new. */
  home?: HomeProject;
  copied?: Created['copied'];
}

/**
 * Checks a new person and works out its starting limits and grants (FR-14.06): everything
 * `createPerson` checks, with nothing written.
 */
export async function preparePerson(env: CreateEnv, asked: PersonSpec): Promise<PreparedPerson> {
  await checkName(env, 'person', asked.name);
  const files = personEntries(asked);
  // It belongs to the folder's project unless told otherwise (DESIGN A2).
  const home = await homeProject(env, asked, files);
  const spec: PersonSpec = home ? { ...asked, projects: [home.name] } : asked;
  const entries = await checkPerson(env, spec, home?.add === undefined ? undefined : home.name);
  parsePersonToml(personToml(spec), SETTINGS_FILES.person);
  // The keys the loaded abilities declare can be limited too (FR-03.03, P08 point 0.2).
  await declareLoadedKeys(env.loader);
  const starting = await startingLimits(
    env.ledger,
    'person',
    spec.name,
    spec.limits ?? {},
    env.record !== false,
  );
  refuseEffort(spec.effort, starting);
  const grants = await startingGrants(env.ledger, env.home, 'person', spec.name, spec.grants ?? {});
  const copied = copiedFrom(spec.files, [...entries.keys()]);
  return {
    kind: 'person',
    spec,
    entries,
    starting,
    grants,
    ...(home ? { home } : {}),
    ...(copied ? { copied } : {}),
  };
}

/**
 * Fills `rel` (`persons/<name>`) under `root` with a person's files: its content, the empty files
 * and folders FR-01.01 lists, its projects' folders, and `person.toml` with `lines` as its copies.
 * `root` is your colony, or a staging folder that mirrors it.
 */
export async function fillPerson(
  prepared: PreparedPerson,
  root: string,
  rel: string,
  wrote: string[],
  folders: string[],
  lines: CopyLines,
): Promise<void> {
  const { spec, entries } = prepared;
  for (const [name, type] of entries) {
    if (spec.texts) {
      await put(root, `${rel}/${name}`, spec.texts[name as 'person.md'] ?? '', wrote);
      continue;
    }
    copyEntry(path.join(spec.files!, name), root, `${rel}/${name}`, wrote);
    if (type === 'folder') folders.push(`${rel}/${name}`);
  }
  for (const file of PERSON_FILES) {
    if (!entries.has(file)) await put(root, `${rel}/${file}`, '', wrote);
  }
  for (const folder of PERSON_FOLDERS) {
    if (!entries.has(folder)) mkdir(root, `${rel}/${folder}`, folders);
  }
  for (const project of spec.projects ?? []) {
    const base = `${rel}/projects/${project}`;
    for (const file of PERSON_PROJECT_FILES) {
      if (!existsSync(path.join(root, ...`${base}/${file}`.split('/')))) {
        await put(root, `${base}/${file}`, '', wrote);
      }
    }
    for (const folder of PERSON_PROJECT_FOLDERS) mkdir(root, `${base}/${folder}`, folders);
  }
  await put(root, `${rel}/${SETTINGS_FILES.person}`, personToml(spec, lines), wrote);
}

/**
 * Writes `persons/<name>/` with every entry of FR-01.01, records `person.created` with its creator
 * (FR-14.06), and records the files.
 */
export async function createPerson(env: CreateEnv, asked: PersonSpec): Promise<Created> {
  const prepared = await preparePerson(env, asked);
  const { spec, home } = prepared;
  const added =
    home?.add === undefined
      ? undefined
      : await addProject(env.ledger, env.home, home.name, home.add, home.add);
  const created = await write(
    env,
    'person',
    spec.name,
    prepared.starting,
    prepared.grants,
    prepared.copied,
    (rel, wrote, folders, lines) => fillPerson(prepared, env.home, rel, wrote, folders, lines),
  );
  return added ? { ...created, project: added } : created;
}

/** Checks a process's spec (P05 point 0.5): it must be valid once written. */
export async function checkProcess(env: CreateEnv, spec: ProcessSpec): Promise<void> {
  const problems: string[] = [];
  if (spec.mode !== undefined && !(PROCESS_MODES as readonly string[]).includes(spec.mode)) {
    problems.push(`--mode is one of ${PROCESS_MODES.join(', ')}`);
  }
  if (spec.reportTo !== REPORT_TO_YOU && !env.adding?.has(spec.reportTo)) {
    const to = await env.ledger.agent(spec.reportTo);
    if (!to || to.kind !== 'person' || to.retiredAt !== null) {
      problems.push(`--report-to "${spec.reportTo}" is neither "you" nor a current person`);
    }
  }
  if (spec.schedule === undefined && (spec.events ?? []).length === 0 && spec.messages !== true) {
    problems.push('a process needs a trigger: --schedule, --event or --messages');
  }
  if (spec.schedule !== undefined) {
    const why = scheduleProblem(spec.schedule);
    if (why) problems.push(`--schedule: ${why}`);
  }
  for (const event of spec.events ?? []) {
    if (!EVENT_TYPE.test(event)) {
      problems.push(`--event "${event}" isn't an event type (lowercase words joined by dots)`);
    }
  }
  if (spec.lane !== undefined && spec.tier !== undefined)
    problems.push('give --lane or --tier, not both');
  if (spec.lane !== undefined) {
    const hint = await modelHint(spec.lane, Object.keys(env.lanes.lanes));
    const why = laneProblem(env.lanes, spec.lane, hint);
    if (why) problems.push(why);
  }
  if (spec.tier !== undefined && !(PROCESS_TIERS as readonly string[]).includes(spec.tier)) {
    problems.push(`--tier is one of ${PROCESS_TIERS.join(', ')}`);
  }
  const scope = spec.scope ?? GLOBAL_SCOPE;
  const project = scope === GLOBAL_SCOPE ? undefined : scope;
  if (
    project !== undefined &&
    project !== env.addingProject &&
    !(await env.ledger.project(project))
  ) {
    problems.push(`--scope "${scope}" is neither "global" nor a project`);
  }
  const abilities = await env.loader.effective('ability', project);
  for (const ability of spec.abilities ?? []) {
    const why = abilityProblem(abilities, ability, env.lanes, spec.lane);
    if (why) problems.push(why);
  }
  if (spec.skipIf !== undefined) {
    if (!(await env.loader.effective('check', project)).has(spec.skipIf)) {
      problems.push(`there's no check "${spec.skipIf}": a check is built in or in checks/`);
    }
  } else if (Object.keys(spec.skipArgs ?? {}).length > 0) {
    problems.push('--skip-arg needs --skip-if');
  }
  if (spec.text !== undefined) {
    if (spec.text.trim() === '') {
      problems.push(`a process needs its flow: its ${PROCESS_FLOW} text is empty`);
    }
  } else if (!spec.files) {
    problems.push(`a process needs its flow: give --files with a ${PROCESS_FLOW}`);
  } else {
    const entries = contentEntries(spec.files, [PROCESS_FLOW], []);
    const flow = path.join(spec.files, PROCESS_FLOW);
    if (!entries.has(PROCESS_FLOW) || decodeText(readFileSync(flow), flow).trim() === '') {
      problems.push(`a process needs its flow: ${PROCESS_FLOW} in --files is missing or empty`);
    }
  }
  refuse(problems);
}

/** A process checked and ready to be written: what `createProcess` and a fleet apply share. */
export interface PreparedProcess {
  kind: 'process';
  spec: ProcessSpec;
  starting: StartingLimits;
  grants: StartingGrants;
  copied?: Created['copied'];
}

/** Checks a new process and works out its starting limits and grants, writing nothing. */
export async function prepareProcess(env: CreateEnv, spec: ProcessSpec): Promise<PreparedProcess> {
  await checkName(env, 'process', spec.name);
  await checkProcess(env, spec);
  parseProcessToml(processToml(spec), SETTINGS_FILES.process);
  await declareLoadedKeys(env.loader);
  const starting = await startingLimits(
    env.ledger,
    'process',
    spec.name,
    spec.limits ?? {},
    env.record !== false,
  );
  refuseEffort(spec.effort, starting);
  const grants = await startingGrants(
    env.ledger,
    env.home,
    'process',
    spec.name,
    spec.grants ?? {},
    env.adding,
  );
  const copied = copiedFrom(spec.files, [PROCESS_FLOW]);
  return { kind: 'process', spec, starting, grants, ...(copied ? { copied } : {}) };
}

/** Fills `rel` (`processes/<name>`) under `root` with a process's flow and `process.toml`. */
export async function fillProcess(
  prepared: PreparedProcess,
  root: string,
  rel: string,
  wrote: string[],
  lines: CopyLines,
): Promise<void> {
  const { spec } = prepared;
  if (spec.text !== undefined) await put(root, `${rel}/${PROCESS_FLOW}`, spec.text, wrote);
  else copyEntry(path.join(spec.files!, PROCESS_FLOW), root, `${rel}/${PROCESS_FLOW}`, wrote);
  await put(root, `${rel}/${SETTINGS_FILES.process}`, processToml(spec, lines), wrote);
}

/** Writes `processes/<name>/` (FR-01.07), records `process.created` (FR-14.07) and the files. */
export async function createProcess(env: CreateEnv, asked: ProcessSpec): Promise<Created> {
  const prepared = await prepareProcess(env, asked);
  return write(
    env,
    'process',
    asked.name,
    prepared.starting,
    prepared.grants,
    prepared.copied,
    (rel, wrote, _folders, lines) => fillProcess(prepared, env.home, rel, wrote, lines),
  );
}

/**
 * Where `--files` came from (FR-16.05, ADR-0031 point 4): when it's an example's `files/`, the
 * example and version, the hash of what is copied (its top-level entries `copied`), and its parts.
 */
function copiedFrom(
  files: string | undefined,
  copied: readonly string[],
): Created['copied'] | undefined {
  if (files === undefined) return undefined;
  const example = exampleOfFiles(files);
  if (!example) return undefined;
  return {
    from: `${example.name}@${example.version}`,
    hash: filesHash(files, (file) => copied.includes(file.split('/')[0]!)),
    parts: partFoldersIn(files),
  };
}

function mkdir(home: string, rel: string, folders: string[]): void {
  mkdirSync(path.join(home, ...rel.split('/')), { recursive: true });
  folders.push(rel);
}

/**
 * Records a new agent's starting limits and grants, as the caller, and returns the readable copies
 * its settings file starts with. Its limits are in the ledger before it can be given anything
 * (FR-14.06), and its grants are each given by its creator (FR-14.07, FR-14.08).
 */
export async function recordStart(
  env: CreateEnv,
  agent: AgentRow,
  starting: StartingLimits,
  grants: StartingGrants,
): Promise<CopyLines> {
  const own = await recordStartingLimits(env.ledger, agent.ref, starting);
  const given = grants.events(agent.ref);
  if (given.length > 0) await env.ledger.writeGrants(given);
  const holding = await holds(env.ledger, agent.ref);
  return {
    grants: grantLines(holding),
    limits: limitLines(own, await treeLimits(env.ledger, agent.name)),
    ...(holding.as
      ? {
          asPerson: `as_person = ${JSON.stringify(holding.as.name)}  # a readable copy: given by ${giverText(holding.as.giver)}`,
        }
      : {}),
  };
}

/** Records the creation, then writes the folder and records its files. */
async function write(
  env: CreateEnv,
  kind: AgentKind,
  name: string,
  starting: StartingLimits,
  grants: StartingGrants,
  copied: Created['copied'] | undefined,
  fill: (rel: string, wrote: string[], folders: string[], lines: CopyLines) => Promise<void>,
): Promise<Created> {
  const rel = `${AGENT_FOLDERS[kind]}/${name}`;
  const wrote: string[] = [];
  const folders: string[] = [];
  let agent: AgentRow | undefined;
  const recorded = await writeRecorded(env.ledger, env.home, async () => {
    // Recorded first: the name is taken in the same write that checks it (FR-14.12).
    agent = await env.ledger.addAgent(
      kind,
      name,
      copied ? { from: copied.from, hash: copied.hash } : undefined,
    );
    const lines = await recordStart(env, agent, starting, grants);
    mkdirSync(agentDir(env.home, kind, name), { recursive: true });
    await fill(rel, wrote, folders, lines);
    return wrote;
  });
  if (!agent) throw new AppError(`${kind} ${name} wasn't recorded`);
  return {
    agent,
    dir: agentDir(env.home, kind, name),
    wrote,
    folders,
    recorded,
    ...(copied ? { copied } : {}),
  };
}
