// The check-up's facts and its kept list: what the colony's files, the ledger and the last answer
// of the agent tools say, put through the rules in `find.ts`. The list is one bookkeeping cursor,
// so `status` and a session's line read it without looking again; your answers are history rows.
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { ToolReport } from '../adapters/detect.js';
import { parsePersonToml, parseProcessToml } from '../agents/files.js';
import { abilityProblem } from '../agents/load.js';
import { coreCaller } from '../cli/caller.js';
import { AppError } from '../errors.js';
import { readTextFile } from '../files/text.js';
import { parseToml } from '../files/toml.js';
import { checkFlow, summary } from '../flows/check.js';
import { parseFlow } from '../flows/parse.js';
import { formOf } from '../flows/script/header.js';
import { capAllows, capOf } from '../lanes/caps.js';
import { saidOf, type Said } from '../lanes/fallback.js';
import { readLanes, type LanesFile } from '../lanes/lanes-file.js';
import { CHECKUP_EVENTS, PROCESS_EVENTS, type Ledger } from '../ledger/ledger.js';
import { FINAL_TASK_STATES, TASK_STATES } from '../ledger/states.js';
import { checkLane, type HeldLimit } from '../limits/check.js';
import { currentLimits } from '../limits/limits.js';
import { PartsLoader, type Resolution } from '../mods/loader.js';
import { SETTINGS_FILE } from '../name.js';
import type { Settings } from '../settings/settings.js';
import { sameValue, setKey, valueAt } from './edit.js';
import {
  DAY_MS,
  findSuggestions,
  MEASURED_DAYS,
  type AgentFacts,
  type Edit,
  type Facts,
  type FlowFacts,
  type KnownLane,
  type Suggestion,
  type ToolFacts,
} from './find.js';

const CURSOR = 'checkup';

export interface CheckupState {
  /** When everything was last looked over. */
  at?: string;
  /** When the tools were last asked for their models. */
  asked?: string;
  /** The checked files as they were then: a change only takes suggestions away. */
  files: string;
  /** The models of lanes.toml then. */
  names: string[];
  known: Record<string, KnownLane>;
  offered: Record<string, string[]>;
  tools: Record<string, ToolFacts>;
  list: Suggestion[];
}

const emptyState = (): CheckupState => ({
  files: '',
  names: [],
  known: {},
  offered: {},
  tools: {},
  list: [],
});

export async function readState(ledger: Ledger): Promise<CheckupState> {
  try {
    const raw = await ledger.cursor(CURSOR);
    return raw === undefined ? emptyState() : { ...emptyState(), ...(JSON.parse(raw) as object) };
  } catch {
    return emptyState();
  }
}

export async function writeState(ledger: Ledger, state: CheckupState): Promise<void> {
  await ledger.as(coreCaller()).setCursor(CURSOR, JSON.stringify(state));
}

/** Takes what the tools answered into the state; true when a tool's models aren't the same. */
export function takeReports(state: CheckupState, reports: readonly ToolReport[]): boolean {
  let changed = false;
  for (const report of reports) {
    if (report.status !== 'ready') {
      // What can't be asked is left out, so nothing of it is said to be gone or new.
      delete state.tools[report.tool];
      continue;
    }
    const models = report.models.map((one) => one.model).sort();
    const before = state.tools[report.tool]?.models.map((one) => one.model).sort();
    if (!before || !sameValue(before, models)) changed = true;
    state.tools[report.tool] = {
      label: report.label,
      models: report.models,
      pools: report.pools,
      ...(report.partial === undefined ? {} : { partial: report.partial }),
      ...(report.supports === undefined ? {} : { supports: report.supports }),
    };
    state.offered[report.tool] = [...new Set([...(state.offered[report.tool] ?? []), ...models])];
  }
  return changed;
}

const names = (dir: string): string[] => {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((one) => one.isDirectory() && !/^[._]/.test(one.name))
      .map((one) => one.name)
      .sort();
  } catch {
    return [];
  }
};

const flowFiles = (home: string): string[] => {
  try {
    return readdirSync(path.join(home, 'flows'))
      .filter((file) => /\.(toml|js)$/.test(file) && !file.startsWith('.'))
      .sort();
  } catch {
    return [];
  }
};

/** Every file the check-up reads, from your colony's folder. */
function checkedFiles(home: string): string[] {
  return [
    'lanes.toml',
    SETTINGS_FILE,
    ...names(path.join(home, 'persons')).map((name) => `persons/${name}/person.toml`),
    ...names(path.join(home, 'processes')).flatMap((name) => [
      `processes/${name}/process.toml`,
      `processes/${name}/process.md`,
    ]),
    ...flowFiles(home).map((file) => `flows/${file}`),
  ].filter((file) => existsSync(path.join(home, ...file.split('/'))));
}

export function filesSignature(home: string): string {
  return checkedFiles(home)
    .map((file) => {
      const at = statSync(path.join(home, ...file.split('/')));
      return `${file}:${at.mtimeMs}:${at.size}`;
    })
    .join('|');
}

interface Read {
  text: string;
  table: Record<string, unknown>;
}

async function readAll(home: string): Promise<Map<string, Read>> {
  const out = new Map<string, Read>();
  for (const file of checkedFiles(home)) {
    try {
      const text = await readTextFile(path.join(home, ...file.split('/')));
      const table = file.endsWith('.toml')
        ? (parseToml(text, file) as Record<string, unknown>)
        : {};
      out.set(file, { text, table });
    } catch (error) {
      // A file that can't be read is told of elsewhere.
      if (!(error instanceof AppError)) throw error;
    }
  }
  return out;
}

const escaped = (name: string): string => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whether another file names the person or process `name`. */
function namesAgent(files: Map<string, Read>, name: string, own: string): boolean {
  const n = escaped(name);
  const pattern = new RegExp(
    `["'\`](person:|process:)?${n}["'\`]|\\b(person|process):${n}(?![\\w-])|lead:\\s*${n}(?![\\w-])`,
  );
  const folder = own.slice(0, own.lastIndexOf('/') + 1);
  return [...files].some(([file, one]) => !file.startsWith(folder) && pattern.test(one.text));
}

function namesFlow(files: Map<string, Read>, name: string, own: string): boolean {
  const pattern = new RegExp(`["'\`]${escaped(name)}(/[^"'\`\\n]*)?["'\`]`);
  return [...files].some(([file, one]) => file !== own && pattern.test(one.text));
}

const later = (a: string | undefined, b: string | undefined): string | undefined =>
  a === undefined ? b : b === undefined || a > b ? a : b;

export interface CheckupDeps {
  ledger: Ledger;
  home: string;
  settings: Settings;
  now?: number | undefined;
}

export async function gatherFacts(deps: CheckupDeps, state: CheckupState): Promise<Facts> {
  const { ledger, home, settings } = deps;
  const now = deps.now ?? Date.now();
  const { file: lanes } = await readLanes(home);
  const files = await readAll(home);
  const states = await ledger.laneStates();
  const registry = (await ledger.agents()).filter((one) => one.retiredAt === null);
  const projects = (await ledger.projects()).map((one) => one.name);
  const pauses = await ledger.pauses();
  const kept = new Set((await ledger.kept()).map((one) => one.agent));
  const open = await ledger.tasksIn(TASK_STATES.filter((s) => !FINAL_TASK_STATES.includes(s)));
  const planners = new Set(
    (await ledger.goals())
      .filter((goal) => goal.state !== 'done' && goal.state !== 'cancelled')
      .map((goal) => goal.planner),
  );
  const ran = await ledger.runsByAgent();
  const skipped = await ledger.history({ type: PROCESS_EVENTS.skipped });
  const projectSaid = new Map<string, Said>();
  for (const project of projects) {
    try {
      const file = path.join(home, 'team', 'projects', project, 'project.toml');
      const said = saidOf(
        (parseToml(await readTextFile(file), file) as { fallback?: unknown }).fallback,
      );
      if (said) projectSaid.set(project, said);
    } catch {
      // No project file, or a broken one, says nothing.
    }
  }

  const limits = new Map<string, HeldLimit[]>();
  const held = async (target: string): Promise<HeldLimit[]> =>
    [...(await currentLimits(ledger, target))].map(([key, entry]) => ({
      key,
      value: entry.value,
      on: target,
      setter: entry.setter,
    }));

  const agents: AgentFacts[] = [];
  for (const row of registry) {
    const file = `${row.kind}${row.kind === 'person' ? 's' : 'es'}/${row.name}/${row.kind}.toml`;
    const read = files.get(file);
    if (!read) continue;
    const { table } = read;
    const own = names(path.join(home, 'persons', row.name, 'projects'));
    const serves =
      row.kind === 'process'
        ? projects.filter((p) => p === table['scope'])
        : table['everywhere'] === true || own.length === 0
          ? projects
          : own;
    limits.set(row.name, [
      ...(await held(row.ref)),
      // Every project it serves: a model has to be allowed in all of them.
      ...(await Promise.all(serves.map((p) => held(`project:${p}`)))).flat(),
    ]);
    let lastStart = ran.get(row.ref)?.last;
    if (row.kind === 'process') {
      lastStart = later(lastStart, (await ledger.lastFiring(row.name))?.at);
      for (const one of skipped) {
        if ((one.body as { process?: unknown }).process === row.name) {
          lastStart = later(lastStart, one.at);
        }
      }
    }
    agents.push({
      name: row.name,
      kind: row.kind,
      file,
      table,
      projectSaid: serves.flatMap((p) => projectSaid.get(p) ?? []),
      quiet:
        table['when'] !== undefined ||
        pauses.has(row.ref) ||
        kept.has(row.ref) ||
        planners.has(row.ref) ||
        open.some((task) => task.owner === row.ref || task.assigner === row.ref) ||
        namesAgent(files, row.name, file),
      lastStart,
      createdAt: Date.parse(row.createdAt),
    });
  }

  const runs = await ledger.flowRuns();
  const openScript = runs.some((run) => run.driver === 'script' && run.state !== 'ended');
  const since = new Date(now - settings.checkup.unusedDays * DAY_MS).toISOString();
  const recentKinds = (await ledger.tasks()).filter((t) => t.createdAt >= since).map((t) => t.kind);
  const flows: FlowFacts[] = [];
  for (const [file, read] of files) {
    // A flow written as a script is left out.
    if (!file.startsWith('flows/') || !file.endsWith('.toml') || formOf(read.text) !== 'steps') {
      continue;
    }
    const name = file.slice('flows/'.length, -'.toml'.length);
    const parsed = parseFlow(read.text, file);
    if (parsed.syntax) continue;
    const stepIds = new Set(parsed.steps.map((step) => step.id));
    const offered = (table: Record<string, unknown>): boolean =>
      table['for'] !== undefined || table['fits'] !== undefined;
    const mine = runs.filter((run) => run.flow === name);
    flows.push({
      name,
      file,
      steps: parsed.steps.map(({ id, index, raw }) => ({ id, index, raw })),
      quiet:
        openScript ||
        parsed.flow['when'] !== undefined ||
        offered(parsed.flow) ||
        parsed.steps.some((step) => offered(step.raw)) ||
        mine.some((run) => run.state !== 'ended') ||
        // A step of it started by itself as `<flow>/<step>`.
        runs.some((run) => stepIds.has(run.flow) && run.startedAt >= since) ||
        recentKinds.some((kind) => kind?.startsWith(`${name}/`) === true) ||
        namesFlow(files, name, file),
      lastStart: mine.map((run) => run.startedAt).reduce<string | undefined>(later, undefined),
      changedAt: statSync(path.join(home, ...file.split('/'))).mtimeMs,
    });
  }

  /** The abilities each agent has, which its model has to be able to use. */
  const needs = new Map(
    agents.flatMap((agent) => {
      const list = agent.table['abilities'];
      return Array.isArray(list) && list.length > 0 ? [[agent.name, list.map(String)]] : [];
    }),
  );
  const abilities: ReadonlyMap<string, Resolution> =
    needs.size === 0 ? new Map() : await new PartsLoader({ home }).effective('ability');
  const supports = new Map(
    Object.entries(state.tools).flatMap(([tool, one]) =>
      one.supports ? [[tool, one.supports] as const] : [],
    ),
  );

  const settingsFile = files.get(SETTINGS_FILE)?.table as { runs?: { fallback?: unknown } };
  return {
    now,
    lanes,
    known: state.known,
    offered: state.offered,
    tools: state.tools,
    pausedTools: new Set(
      [...new Set(Object.values(lanes.lanes).map((lane) => lane.tool))].filter((tool) =>
        Object.entries(lanes.lanes)
          .filter(([, lane]) => lane.tool === tool)
          .every(([name]) => states.get(name)?.pauses.includes('you') === true),
      ),
    ),
    similar: settings.similar,
    everywhere: saidOf(settingsFile?.runs?.fallback),
    anyVendor: settings.runs.fallbackAnyVendor,
    agents,
    flows,
    jobs: await ledger.stepJobs(new Date(now - MEASURED_DAYS * DAY_MS).toISOString()),
    numbers: {
      jobs: settings.checkup.jobs,
      unusedDays: settings.checkup.unusedDays,
      strongPass: settings.scorecard.strongPass,
    },
    eligible(name, agent) {
      const lane = lanes.lanes[name];
      const state = states.get(name)?.state;
      if (!lane || (state !== 'ready' && state !== 'out-of-quota')) return false;
      if (!capAllows(capOf(lanes, lane.tool), lane.tier)) return false;
      const unable = (agent === undefined ? [] : (needs.get(agent) ?? [])).some(
        (ability) => abilityProblem(abilities, ability, lanes, name, supports) !== undefined,
      );
      if (unable) return false;
      return checkLane({
        lane: name,
        vendor: lane.vendor,
        runBy: lane.run_by,
        assignee: (agent === undefined ? undefined : limits.get(agent)) ?? [],
        project: [],
      }).allowed;
    },
  };
}

/** The text of a file with a suggestion's changes, checked as the file is; throws when it fails. */
export function changedText(
  text: string,
  edits: readonly Edit[],
  file: string,
  lanes: LanesFile,
): string {
  let out = text;
  for (const edit of edits) out = setKey(out, edit.path, edit.value, file);
  checkText(text, out, file, lanes);
  return out;
}

/** Refused when `after` has a problem `before` didn't have. */
export function checkText(before: string, after: string, file: string, lanes: LanesFile): void {
  if (file.startsWith('persons/')) parsePersonToml(after, file);
  else if (file.startsWith('processes/')) parseProcessToml(after, file);
  else if (file.startsWith('flows/')) {
    const models = Object.entries(lanes.lanes).flatMap(([name, lane]) => [
      name,
      name.slice(lane.tool.length + 1),
    ]);
    const errors = (source: string): number => {
      const parsed = parseFlow(source, file);
      const persons = parsed.steps.flatMap((step) =>
        typeof step.raw['who'] === 'string' ? [step.raw['who']] : [],
      );
      return summary(
        checkFlow(parsed, {
          persons,
          processes: [],
          lanes: models.filter((one) => one.includes('/')),
        }),
      ).errors;
    };
    if (errors(after) > errors(before)) {
      throw new AppError(`the change would leave ${file} with an error`);
    }
  } else parseToml(after, file);
}

/** Only the suggestions whose change can be written. */
async function writable(
  home: string,
  lanes: LanesFile,
  list: readonly Suggestion[],
): Promise<Suggestion[]> {
  const out: Suggestion[] = [];
  for (const one of list) {
    try {
      for (const file of new Set(one.edits?.map((edit) => edit.file) ?? [])) {
        const at = path.join(home, ...file.split('/'));
        const text = existsSync(at) ? await readTextFile(at) : '';
        const edits = one.edits!.filter((edit) => edit.file === file);
        const after = changedText(text, edits, file, lanes);
        if (edits.some((edit) => !sameValue(valueAt(after, edit.path, file), edit.value))) {
          throw new AppError('the change did not take');
        }
      }
      out.push(one);
    } catch {
      // A change that can't be made is not suggested.
    }
  }
  return out;
}

/** What holds now, from the state. */
export async function compute(deps: CheckupDeps, state: CheckupState): Promise<Suggestion[]> {
  const facts = await gatherFacts(deps, state);
  return writable(deps.home, facts.lanes, findSuggestions(facts));
}

/**
 * Looks the colony over and keeps the list: everything when `all`, else only what was on the
 * list and still holds.
 */
export async function refresh(
  deps: CheckupDeps,
  state: CheckupState,
  all: boolean,
): Promise<Suggestion[]> {
  const now = deps.now ?? Date.now();
  const files = filesSignature(deps.home);
  const { file: lanes } = await readLanes(deps.home);
  for (const [name, lane] of Object.entries(lanes.lanes)) {
    state.known[name] = { tool: lane.tool, model: lane.model, tier: lane.tier };
  }
  const found = await compute(deps, state);
  const listed = new Set(state.list.map((one) => one.id));
  state.list = all ? found : found.filter((one) => listed.has(one.id));
  state.files = files;
  state.names = Object.keys(lanes.lanes).sort();
  if (all) state.at = new Date(now).toISOString();
  await writeState(deps.ledger, state);
  return state.list;
}

/** Your yes, no or undo to one suggestion, as history holds it. */
export interface Answered {
  id: string;
  answer: 'yes' | 'no' | 'undone';
  kind: string;
  sig: string;
  title: string;
  at: string;
  /** Per file, each key with its value before and after; null for a key that wasn't there. */
  changes?: { file: string; path: (string | number)[]; before: unknown; after: unknown }[];
  /** For added models: their names, and the blocks written for them and their plans. */
  added?: { label: string; lanes: Record<string, string>; pools: Record<string, string> };
}

/** The last answer to each suggestion. */
export async function answers(ledger: Ledger): Promise<Map<string, Answered>> {
  const out = new Map<string, Answered>();
  for (const row of await ledger.history({ type: CHECKUP_EVENTS.answered })) {
    const body = row.body as unknown as Omit<Answered, 'at'>;
    out.set(body.id, { ...body, at: row.at });
  }
  return out;
}

/** The list without what you said no to and what you took back, while that rests on the same. */
export function visible(
  list: readonly Suggestion[],
  answered: ReadonlyMap<string, Answered>,
  jobs: number,
): Suggestion[] {
  return list.filter((one) => {
    const said = answered.get(one.id);
    if (!said || said.answer === 'yes') return true;
    // A measured one is asked again after as many more jobs as it took at first.
    if (one.kind === 'fails' || one.kind === 'cheaper') {
      return Number(one.sig) >= Number(said.sig) + jobs;
    }
    return one.sig !== said.sig;
  });
}

/** How many suggestions the kept list holds for you. */
export async function waitingCount(ledger: Ledger, settings: Settings): Promise<number> {
  if (settings.checkup.everyDays === 0) return 0;
  const { list } = await readState(ledger);
  if (list.length === 0) return 0;
  return visible(list, await answers(ledger), settings.checkup.jobs).length;
}
