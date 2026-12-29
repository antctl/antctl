// Loading persons and processes (ADR-0005, FR-01.01–FR-01.08, FR-01.13; P05 point 0.5): each is
// valid, or invalid with file, line, key and why. The ledger's registry says which agents exist
// and who created them; a folder the ledger doesn't know isn't an agent. A process that can't run
// says why: no flow, no trigger, no `report_to` naming you or a current person, or a `skip_if`,
// scope, lane, tier or ability nothing provides.
import { addToolHint } from '../adapters/facts.js';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { needKinds, resolveNeeds } from '../abilities/needs.js';
import { AppError } from '../errors.js';
import { FileError } from '../files/file-error.js';
import { readTextFile } from '../files/text.js';
import { editTomlFile } from '../files/toml-edit.js';
import { scanTomlLines } from '../files/toml-lines.js';
import { writeRecorded } from '../history/recorder.js';
import type { LanesFile } from '../lanes/lanes-file.js';
import type { AgentRow, Ledger } from '../ledger/ledger.js';
import type { PartsLoader, Resolution } from '../mods/loader.js';
import { COMMAND } from '../name.js';
import {
  AGENT_FOLDERS,
  GLOBAL_SCOPE,
  PROCESS_FLOW,
  PROCESS_TIERS,
  REPORT_TO_YOU,
  RETIRED_FOLDER,
  SETTINGS_FILES,
  agentDir,
  settingsPath,
  parsePersonToml,
  parseProcessToml,
  skipIfCheck,
  type PersonSettings,
  type ProcessSettings,
} from './files.js';
import { AGENT_KINDS, agentRef, type AgentKind, type CreatorRef } from './names.js';
import { scheduleProblem } from './schedule.js';

/** One reason an agent is invalid: where, and why. */
export interface AgentProblem {
  file: string;
  line?: number;
  key?: string;
  why: string;
}

/** `ready` to run, `invalid` with why, or `retired`. */
export type AgentState = 'ready' | 'invalid' | 'retired';

/** A person or process as `status` and the dispatcher see it. */
export interface AgentInfo {
  name: string;
  kind: AgentKind;
  ref: `${AgentKind}:${string}`;
  dir: string;
  state: AgentState;
  /** From the registry; none for a folder the ledger doesn't know. */
  creator?: CreatorRef;
  createdAt?: string;
  retiredAt?: string;
  problems: AgentProblem[];
  person?: PersonSettings;
  process?: ProcessSettings;
  /** A person's projects: its `projects/<project>/` folders (FR-01.05). */
  projects?: string[];
  /**
   * A person working in every project (DESIGN A2 "A person belongs to its project"): its
   * `everywhere`, or a person with no project folder at all, which works everywhere.
   */
  everywhere?: boolean;
}

/** What loading needs besides the folders: the registry, lanes, projects and parts. */
export interface LoadEnv {
  home: string;
  lanes: LanesFile;
  /** Every person and process the ledger knows, retired ones included. */
  registry: readonly AgentRow[];
  /** The projects the ledger knows. */
  projects: ReadonlySet<string>;
  loader: PartsLoader;
  /**
   * When given, a person with no project folder and no `everywhere` in its `person.toml` gets
   * `everywhere = true` written there, recorded in file history as this ledger's caller.
   */
  ledger?: Ledger;
  /** The kinds to load; every kind when left out. */
  kinds?: readonly AgentKind[];
}

/** Whether `info` (a person) may work in `project`; a task with no project is open to all. */
export function worksIn(info: AgentInfo, project: string | null | undefined): boolean {
  if (info.kind !== 'person' || project === null || project === undefined) return true;
  return info.everywhere === true || (info.projects ?? []).includes(project);
}

/** Writes `everywhere = true` for persons with no project folder that don't say (P17). */
async function settleEverywhere(ledger: Ledger, home: string, infos: AgentInfo[]): Promise<void> {
  const unsaid = infos.filter(
    (info) =>
      info.kind === 'person' &&
      info.state !== 'retired' &&
      info.person !== undefined &&
      info.person.everywhere === undefined &&
      (info.projects ?? []).length === 0,
  );
  if (unsaid.length === 0) return;
  try {
    await writeRecorded(ledger, home, async () => {
      const wrote: string[] = [];
      for (const info of unsaid) {
        await editTomlFile(path.join(info.dir, SETTINGS_FILES.person), [
          { path: ['everywhere'], value: true },
        ]);
        info.person!.everywhere = true;
        wrote.push(settingsPath('person', info.name));
      }
      return wrote;
    });
  } catch (error) {
    // File history busy, or a file that can't be written: it works everywhere anyway, and the
    // next load tries again.
    if (!(error instanceof AppError)) throw error;
  }
}

/** The effective parts of one kind per project, scanned once per load. */
export class PartCache {
  private readonly cache = new Map<string, Promise<Map<string, Resolution>>>();
  constructor(private readonly loader: PartsLoader) {}

  get(kind: 'ability' | 'check', project?: string): Promise<Map<string, Resolution>> {
    const key = `${kind}\u0000${project ?? ''}`;
    let found = this.cache.get(key);
    if (!found) {
      found = this.loader.effective(kind, project);
      this.cache.set(key, found);
    }
    return found;
  }
}

/** Why `lane` can't be used: not in lanes.toml; `hint` says what to do about it. */
export function laneProblem(
  lanes: LanesFile,
  lane: string,
  hint = addToolHint(lane),
): string | undefined {
  return lanes.lanes[lane] === undefined
    ? `there's no lane "${lane}" in lanes.toml${hint}`
    : undefined;
}

/**
 * Why `ability` can't be used on `lane`: no ability part has that name, or the part says how some
 * adapters turn it on (`[adapters.<name>]`) and not the lane's (FR-01.03). One that names no
 * adapter has nothing to turn on, so every lane supports it. With `supports` (each adapter's
 * kinds of need), a lane whose adapter can't turn on a kind its needs have is refused too
 * (FR-08.16, P08 point 0.4).
 */
export function abilityProblem(
  abilities: ReadonlyMap<string, Resolution>,
  ability: string,
  lanes: LanesFile,
  lane: string | undefined,
  supports?: ReadonlyMap<string, readonly string[]>,
): string | undefined {
  // It and the abilities it needs, with a loop or a missing one as the problem (P08 point 0.4).
  const resolved = resolveNeeds(abilities, [ability]);
  if ('problem' in resolved) return resolved.problem;
  const tool = lane === undefined ? undefined : lanes.lanes[lane]?.tool;
  if (tool === undefined) return undefined;
  for (const [name, adapters] of Object.entries(resolved.needs.adapters)) {
    const names = Object.keys(adapters);
    if (names.length === 0 || names.includes(tool)) continue;
    return `ability "${name}" says how ${names.join(', ')} turn it on, not ${tool} (model ${lane})`;
  }
  const kinds = supports?.get(tool);
  if (kinds) {
    const missing = needKinds(resolved.needs).filter((kind) => !kinds.includes(kind));
    if (missing.length > 0) {
      return `ability "${ability}" needs ${missing.join(', ')}, which ${tool}'s adapter can't turn on (model ${lane})`;
    }
  }
  return undefined;
}

/** Folders directly inside `dir` that are agents: not `_retired/`, not hidden. */
function agentFolders(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() && !entry.name.startsWith('.') && !entry.name.startsWith('_'),
      )
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** Folders inside `dir`, or none. */
function subfolders(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/** Where a retired agent's folder is: in `_retired/` once moved, else where it was. */
function retiredDir(home: string, kind: AgentKind, name: string): string {
  const moved = path.join(home, AGENT_FOLDERS[kind], RETIRED_FOLDER, name);
  return existsSync(moved) ? moved : agentDir(home, kind, name);
}

/** A FileError (or any AppError) as a problem. */
function asProblem(error: AppError, file: string): AgentProblem {
  if (error instanceof FileError) {
    const problem: AgentProblem = { file: error.file, why: error.detail };
    // A byte order mark or another encoding problem is on the first line.
    problem.line = error.line ?? 1;
    if (error.key !== undefined) problem.key = error.key;
    if (error.fix) problem.why = `${problem.why}; ${error.fix}`;
    return problem;
  }
  return { file, why: error.message };
}

/** Reads and checks one agent's settings file and the files it needs. */
async function check(
  env: LoadEnv,
  parts: PartCache,
  info: AgentInfo,
  current: ReadonlyMap<string, AgentRow>,
): Promise<void> {
  const file = path.join(info.dir, SETTINGS_FILES[info.kind]);
  let text: string;
  try {
    text = await readTextFile(file);
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    info.problems.push(asProblem(error, file));
    return;
  }
  const lines = scanTomlLines(text);
  const at = (key: string, why: string): AgentProblem => {
    const line = lines.lineOf(key.split('.'));
    return { file, ...(line === undefined ? {} : { line }), key, why };
  };
  if (info.kind === 'person') {
    let person: PersonSettings;
    try {
      person = parsePersonToml(text, file);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      info.problems.push(asProblem(error, file));
      return;
    }
    info.person = person;
    info.projects = subfolders(path.join(info.dir, 'projects'));
    info.everywhere = person.everywhere === true || info.projects.length === 0;
    for (const [key, lane] of [
      ['default_lane', person.default_lane] as const,
      ...person.fallback_lanes.map((lane) => ['fallback_lanes', lane] as const),
      // A group's name is no model; one that isn't there is doctor's to say.
      ...[person.fallback ?? []]
        .flat()
        .filter((one) => one.includes('/'))
        .map((lane) => ['fallback', lane] as const),
    ]) {
      const why = laneProblem(env.lanes, lane);
      if (why) info.problems.push(at(key, why));
    }
    const abilities = await parts.get('ability');
    for (const ability of person.abilities) {
      const why = abilityProblem(abilities, ability, env.lanes, person.default_lane);
      if (why) info.problems.push(at('abilities', why));
    }
    for (const project of info.projects) {
      if (!env.projects.has(project)) {
        info.problems.push({
          file: path.join(info.dir, 'projects', project),
          why: `there's no project "${project}" (add it with \`${COMMAND} project add\`)`,
        });
      }
    }
    return;
  }

  let process: ProcessSettings;
  try {
    process = parseProcessToml(text, file);
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    info.problems.push(asProblem(error, file));
    return;
  }
  info.process = process;
  const flow = path.join(info.dir, PROCESS_FLOW);
  let flowText = '';
  try {
    flowText = existsSync(flow) && statSync(flow).isFile() ? await readTextFile(flow) : '';
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    info.problems.push(asProblem(error, flow));
  }
  if (flowText.trim() === '' && !info.problems.some((p) => p.file === flow)) {
    info.problems.push({
      file: flow,
      why: `a process needs its flow: ${PROCESS_FLOW} is missing or empty`,
    });
  }
  const when = process.when ?? {};
  if (when.schedule === undefined && (when.events ?? []).length === 0 && when.messages !== true) {
    info.problems.push(
      at('when', 'a process needs a trigger: [when] with a schedule, events, or messages = true'),
    );
  }
  if (when.schedule !== undefined) {
    const why = scheduleProblem(when.schedule);
    if (why) info.problems.push(at('when.schedule', why));
  }
  if (process.report_to === undefined) {
    info.problems.push(at('report_to', 'a process needs report_to: "you" or a person'));
  } else if (process.report_to !== REPORT_TO_YOU) {
    const to = current.get(process.report_to);
    if (!to || to.kind !== 'person') {
      info.problems.push(
        at('report_to', `"${process.report_to}" is neither "you" nor a current person`),
      );
    }
  }
  const project = process.scope === GLOBAL_SCOPE ? undefined : process.scope;
  if (project !== undefined && !env.projects.has(project)) {
    info.problems.push(at('scope', `"${project}" is neither "global" nor a project`));
  }
  if (process.lane !== undefined && process.tier !== undefined) {
    info.problems.push(at('tier', 'give lane or tier, not both'));
  }
  if (process.lane !== undefined) {
    const why = laneProblem(env.lanes, process.lane);
    if (why) info.problems.push(at('lane', why));
  }
  if (process.tier !== undefined && !(PROCESS_TIERS as readonly string[]).includes(process.tier)) {
    info.problems.push(at('tier', `must be one of ${PROCESS_TIERS.join(', ')}`));
  }
  const known = project !== undefined && env.projects.has(project) ? project : undefined;
  const abilities = await parts.get('ability', known);
  for (const ability of process.abilities) {
    const why = abilityProblem(abilities, ability, env.lanes, process.lane);
    if (why) info.problems.push(at('abilities', why));
  }
  const skip = skipIfCheck(process.skip_if);
  if (skip && !(await parts.get('check', known)).has(skip.check)) {
    info.problems.push(
      at('skip_if', `there's no check "${skip.check}": a check is built in or in checks/`),
    );
  }
}

/** One agent by its folder's name and kind, as the registry and its files have it. */
async function loadOne(
  env: LoadEnv,
  parts: PartCache,
  kind: AgentKind,
  name: string,
): Promise<AgentInfo> {
  const row = env.registry.find((one) => one.name === name);
  const info: AgentInfo = {
    name,
    kind,
    ref: agentRef(kind, name),
    dir: agentDir(env.home, kind, name),
    state: 'ready',
    problems: [],
  };
  if (row && row.kind !== kind) {
    info.state = 'invalid';
    info.problems.push({
      file: info.dir,
      why: `the ledger has "${name}" as a ${row.kind}, not a ${kind}`,
    });
    return info;
  }
  if (row) {
    info.creator = row.creator;
    info.createdAt = row.createdAt;
    if (row.retiredAt !== null) {
      info.state = 'retired';
      info.retiredAt = row.retiredAt;
      info.dir = retiredDir(env.home, kind, name);
      return info;
    }
  } else {
    info.problems.push({
      file: info.dir,
      why: `the ledger doesn't know this ${kind}: make one with \`${COMMAND} create ${kind}\``,
    });
  }
  if (!existsSync(info.dir)) {
    info.problems.push({ file: info.dir, why: `its folder is missing` });
  } else {
    const current = new Map(
      env.registry.filter((one) => one.retiredAt === null).map((one) => [one.name, one]),
    );
    await check(env, parts, info, current);
  }
  if (info.problems.length > 0) info.state = 'invalid';
  return info;
}

/**
 * One person or process by name, reading only its own files; undefined when neither the ledger nor
 * a folder has it. `parts` lets the caller use the abilities it was checked against.
 */
export async function loadNamed(
  env: LoadEnv,
  kind: AgentKind,
  name: string,
  parts = new PartCache(env.loader),
): Promise<AgentInfo | undefined> {
  const row = env.registry.find((one) => one.name === name);
  const folder = agentFolders(path.join(env.home, AGENT_FOLDERS[kind])).includes(name);
  if (!folder && row?.kind !== kind) return undefined;
  return loadOne(env, parts, kind, name);
}

/** Every person and process: the ledger's, and any folder it doesn't know, by kind and name. */
export async function loadAgents(env: LoadEnv): Promise<AgentInfo[]> {
  const parts = new PartCache(env.loader);
  const infos: AgentInfo[] = [];
  for (const kind of env.kinds ?? AGENT_KINDS) {
    const names = new Set([
      ...agentFolders(path.join(env.home, AGENT_FOLDERS[kind])),
      ...env.registry.filter((row) => row.kind === kind).map((row) => row.name),
    ]);
    for (const name of [...names].sort()) infos.push(await loadOne(env, parts, kind, name));
  }
  if (env.ledger) await settleEverywhere(env.ledger, env.home, infos);
  return infos;
}

/** One person or process by name, retired ones included; undefined when there's none. */
export async function loadAgent(env: LoadEnv, name: string): Promise<AgentInfo | undefined> {
  return (await loadAgents(env)).find((info) => info.name === name);
}
