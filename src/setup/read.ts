// Where the Setup screen's facts come from (P56; DESIGN A10 "Setup"): the agents, flows and jobs, all
// about the picked one, and whether anything changed since. They are read as `status`, `person show`,
// `rule list` and `flow explain` read them, and reading writes nothing.
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  loadAgents,
  loadNamed,
  PartCache,
  worksIn,
  type AgentInfo,
  type LoadEnv,
} from '../agents/load.js';
import {
  AGENT_FOLDERS,
  FLOWS_FOLDER,
  GLOBAL_SCOPE,
  PROCESS_FLOW,
  REPORT_TO_YOU,
  SETTINGS_FILES,
  agentDir,
} from '../agents/files.js';
import type { AgentKind } from '../agents/names.js';
import { plainRules, ruleItems } from '../agents/rules-text.js';
import type { Context } from '../cli/context.js';
import { nextFiring } from '../daemon/fire.js';
import { AppError } from '../errors.js';
import { readTextFile } from '../files/text.js';
import { blocking, checkFlow, unreadTimes, type Known } from '../flows/check.js';
import type { Finding } from '../flows/schema.js';
import { knownActors } from '../flows/load.js';
import { checkScript } from '../flows/script/header.js';
import { scriptAsFlow } from './flow-facts.js';
import { parseFlow, type ParsedFlow } from '../flows/parse.js';
import { nextFlowStart } from '../flows/schedule.js';
import { flowSchedule } from '../flows/when.js';
import { holds } from '../grants/grants.js';
import { anyVendorOf, saidOf } from '../lanes/fallback.js';
import { lanesPath, readLanes, type LanesFile } from '../lanes/lanes-file.js';
import type { Ledger } from '../ledger/ledger.js';
import { heldLimits } from '../limits/check-data.js';
import { limitsOf, treeLimits } from '../limits/limits.js';
import { LedgerGuard, partFiles } from '../mods/guard.js';
import { PartsLoader } from '../mods/loader.js';
import { COMMAND } from '../name.js';
import { readPlanStates } from '../quota/plan-words.js';
import type {
  SetupAgent,
  SetupFact,
  SetupFlow,
  SetupItem,
  SetupJob,
  SetupList,
  SetupModels,
  SetupNotice,
  SetupRow,
  SetupSource,
} from '../ui/setup/types.js';
import { MODELS, SUGGEST } from '../ui/setup/types.js';
import {
  actorId,
  flowAbout,
  flowStarts,
  flowSteps,
  inputText,
  stepModel,
  type FlowNames,
} from './flow-facts.js';
import { modelLines } from './fallbacks.js';
import { modelFacts, type ModelUse } from './model-facts.js';
import { atText, scheduleWords, startWords } from './starts.js';
import { suggester } from './suggest.js';
import {
  dayText,
  firstSentence,
  flowProblemWords,
  jobAbout,
  limitWords,
  modelWords,
  problemWords,
  shortModel,
  tierWords,
  usedWords,
} from './words.js';
import { folderWithin } from '../files/folders.js';

/** What one read looked at: a stamp for each path, and where the ledger's history ended. */
/** A flow of the colony as its file has it, whichever way it is written (P74). */
interface FlowRead {
  name: string;
  file: string;
  text: string;
  parsed: ParsedFlow;
  script: boolean;
  findings: (known: Known) => Finding[];
}

interface Seen {
  end: number;
  stamps: Map<string, string>;
  /** Whether the background helper ran, when that was asked. */
  helper?: boolean;
  /** How far Suggest flows was, when it was asked. */
  suggested?: number;
}

/** A file's or folder's `mtime:size`, or `missing`. */
function stampOf(file: string): string {
  try {
    const info = statSync(file);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return 'missing';
  }
}

/** The folders directly inside `dir`, by name; none when it isn't there. */
function foldersIn(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/** The text of a file, or empty when it isn't there or can't be read. */
async function textOf(file: string): Promise<string> {
  try {
    return await readTextFile(file);
  } catch (error) {
    if (error instanceof AppError || (error as NodeJS.ErrnoException).code !== undefined) {
      return '';
    }
    throw error;
  }
}

/**
 * The findings a flow can't run with; a watcher that doesn't exist stops nothing, and a flow that
 * starts by its schedule runs with 24 hours for a time limit that can't be read.
 */
function stopping(findings: readonly Finding[], bySchedule: boolean): Finding[] {
  const passed = bySchedule ? unreadTimes(findings) : [];
  return blocking(findings).filter(
    (one) => (one.level === 'error' || one.step !== undefined) && !passed.includes(one),
  );
}

/** Whether `who` of a flow step names `name`: itself, or one of a `pick`. */
function namedIn(who: unknown, name: string): boolean {
  if (who === name) return true;
  if (typeof who !== 'object' || who === null) return false;
  const pick = (who as { pick?: unknown }).pick;
  return Array.isArray(pick) && pick.includes(name);
}

/** The reader of the Setup screen's facts for the folder `folder`, over the ledger given. */
export function setupReader(
  ctx: Context,
  ledger: Ledger,
  folder: string,
): SetupSource & { close(): void } {
  const home = ctx.home.dir;
  const suggest = suggester(ctx, ledger, folder);
  let listSeen: Seen | undefined;
  let itemSeen: Seen | undefined;

  /** Takes the stamps of `paths`: call it before reading them. */
  const look = (seen: Seen, ...paths: string[]): void => {
    for (const one of paths) seen.stamps.set(one, stampOf(one));
  };

  /** What loading needs; a loader of its own each time, so a changed part is seen. */
  const environment = async (): Promise<{ env: LoadEnv; lanes: LanesFile }> => {
    // A `lanes.toml` that can't be read is said as such, as `status` does.
    const { file: lanes } = await readLanes(home);
    const loader = new PartsLoader({
      home,
      safe: ctx.safe,
      guard: new LedgerGuard(ledger, home, { readOnly: true }),
      ...(ctx.io.builtInDir ? { builtInDir: ctx.io.builtInDir } : {}),
      ...(ctx.io.appVersion ? { appVersion: ctx.io.appVersion } : {}),
    });
    // No `ledger` here: with one, loading writes `everywhere` into `person.toml` files.
    const env: LoadEnv = {
      home,
      lanes,
      registry: await ledger.agents(),
      projects: new Set((await ledger.projects()).map((project) => project.name)),
      loader,
    };
    return { env, lanes };
  };

  /** The deepest project that holds the folder; null when none does. */
  const projectHere = async (): Promise<string | null> => {
    const holding = (await ledger.projects())
      .filter((one) => one.path !== null && folderWithin(folder, one.path))
      .sort((a, b) => (b.path?.length ?? 0) - (a.path?.length ?? 0))
      .at(0);
    return holding?.name ?? null;
  };

  /** Whether it works in `project`; with a settings file that can't be read, by its folders. */
  const inProject = (info: AgentInfo, project: string | null): boolean => {
    if (info.kind === 'process') {
      const scope = info.process?.scope ?? GLOBAL_SCOPE;
      return project === null || scope === GLOBAL_SCOPE || scope === project;
    }
    if (project === null || info.person) return worksIn(info, project);
    const own = foldersIn(path.join(info.dir, 'projects'));
    return own.length === 0 || own.includes(project);
  };

  const begin = async (): Promise<Seen> => ({
    end: await ledger.historyEnd(),
    stamps: new Map(),
  });

  /** Every flow of the colony, by name; its file is looked at before it is read. */
  const readFlows = async (seen: Seen): Promise<FlowRead[]> => {
    const dir = path.join(home, FLOWS_FOLDER);
    look(seen, dir);
    let names: string[] = [];
    try {
      names = readdirSync(dir)
        .filter((file) => /\.(toml|js)$/.test(file) && !file.startsWith('.'))
        .sort();
    } catch {
      // No flows yet.
    }
    const out: FlowRead[] = [];
    for (const fileName of names) {
      const file = path.join(dir, fileName);
      const name = fileName.replace(/\.(toml|js)$/, '');
      look(seen, file);
      const text = await textOf(file);
      const script = fileName.endsWith('.js');
      const parsed = script ? scriptAsFlow(text, file) : parseFlow(text, file);
      out.push({
        name,
        file,
        text,
        parsed,
        script,
        findings: (known) =>
          script ? checkScript(text, fileName, known) : checkFlow(parsed, known),
      });
    }
    return out;
  };

  /** Looks at what every agent and job is loaded from. */
  const lookAtAgents = async (seen: Seen): Promise<void> => {
    look(seen, lanesPath(home), path.join(home, 'abilities'));
    for (const kind of ['person', 'process'] as const) {
      const all = path.join(home, AGENT_FOLDERS[kind]);
      look(seen, all);
      const names = new Set([
        ...foldersIn(all).filter((name) => !/^[._]/.test(name)),
        ...(await ledger.agents())
          .filter((row) => row.kind === kind && row.retiredAt === null)
          .map((row) => row.name),
      ]);
      for (const name of names) {
        const dir = agentDir(home, kind, name);
        look(
          seen,
          path.join(dir, SETTINGS_FILES[kind]),
          path.join(dir, kind === 'person' ? 'projects' : PROCESS_FLOW),
        );
      }
    }
    for (const name of foldersIn(path.join(home, 'abilities'))) {
      const dir = path.join(home, 'abilities', name);
      look(seen, dir, ...partFiles(home, dir).map((file) => path.join(home, file)));
    }
  };

  const list = async (): Promise<SetupList> => {
    const seen = await begin();
    await lookAtAgents(seen);
    const { env } = await environment();
    const project = await projectHere();
    const pauses = await ledger.pauses();
    const out: SetupList = { project, byItself: [], agents: [], flows: [], jobs: [], others: [] };
    const next = new Map<SetupRow, number>();
    for (const info of await loadAgents(env)) {
      if (info.state === 'retired') continue;
      const wrong = info.state === 'invalid';
      const here = inProject(info, project);
      if (info.kind === 'person') {
        const note = info.person ? shortModel(info.person.default_lane) : '';
        const row: SetupRow = { id: `agent:${info.name}`, name: info.name, note, wrong };
        (here ? out.agents : out.others).push(row);
        continue;
      }
      const when = info.process?.when ?? {};
      const row: SetupRow = {
        id: `job:${info.name}`,
        name: info.name,
        note: !info.process ? '' : pauses.has(info.ref) ? 'paused' : startWords(when).short,
        wrong,
      };
      const itself = when.schedule !== undefined || (when.events ?? []).length > 0;
      if (itself && !wrong && !pauses.has(info.ref)) {
        const at = await nextFiring(ledger, info.name, when.schedule, info.createdAt);
        if (at) next.set(row, Date.parse(at.at));
      }
      (!here ? out.others : itself ? out.byItself : out.jobs).push(row);
    }
    const known = await knownActors(ctx, ledger);
    for (const { name, parsed, script, findings } of await readFlows(seen)) {
      const steps = parsed.steps.length;
      const itself = parsed.syntax ? undefined : flowSchedule(parsed.flow['when']);
      const count = script ? 'a script' : `${steps} step${steps === 1 ? '' : 's'}`;
      const row: SetupRow = {
        id: `flow:${name}`,
        name,
        note: parsed.syntax ? '' : itself ? scheduleWords(itself.schedule).short : count,
        wrong: stopping(findings(known), itself !== undefined).length > 0,
      };
      if (itself && !row.wrong) {
        const at = await nextFlowStart(ledger, name, itself);
        if (at) next.set(row, Date.parse(at.at));
        const { project: works } = itself;
        row.wrong = works !== null && !(await ledger.project(works));
      }
      (itself ? out.byItself : out.flows).push(row);
    }
    const byName = (a: SetupRow, b: SetupRow): number =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    const order = (a: SetupRow, b: SetupRow): number =>
      Number(b.wrong) - Number(a.wrong) || byName(a, b);
    for (const rows of [out.agents, out.flows, out.jobs, out.others]) rows.sort(order);
    // Compared, not subtracted: two without a next time are equal.
    out.byItself.sort((a, b) => {
      if (a.wrong !== b.wrong) return a.wrong ? -1 : 1;
      const [one, other] = [next.get(a) ?? Infinity, next.get(b) ?? Infinity];
      return one < other ? -1 : one > other ? 1 : byName(a, b);
    });
    listSeen = seen;
    return out;
  };

  /** The limits that hold for it, in words. */
  const limitsText = async (info: AgentInfo, lanes: LanesFile): Promise<string> => {
    const own = (await limitsOf(ledger, [info.ref])).get(info.ref)!;
    const limits = [
      ...[...own.values()].map((limit) => limitWords(limit.key, limit.value, lanes)),
      ...(await treeLimits(ledger, info.name)).map(
        (limit) =>
          `${limitWords(limit.key, limit.value, lanes)} (shared with ${limit.on.replace(/^\w+:/, '')})`,
      ),
    ];
    return limits.length > 0 ? limits.join('; ') : 'none';
  };

  /** Tells the models one uses and falls back to, a line each; without `info`, a bare model's. */
  const modelsOf = async (
    lanes: LanesFile,
  ): Promise<(model: string, info?: AgentInfo) => Promise<SetupFact[]>> => {
    const states = await ledger.laneStates();
    const plans = await readPlanStates(ledger, lanes);
    const settings = await ctx.settings();
    return async (model, info) =>
      modelLines({
        lanes,
        states,
        plans,
        model,
        said:
          saidOf(info?.person?.fallback, info?.person?.fallback_lanes) ??
          saidOf(settings.runs.fallback),
        similar: settings.similar,
        anyVendor: anyVendorOf(
          undefined,
          info?.person?.fallback_any_vendor,
          settings.runs.fallbackAnyVendor,
        ),
        limits: await heldLimits(ledger, info?.ref ?? 'bare'),
      });
  };

  /** The facts about an agent's models, projects, limits and use. */
  const factsOf = async (info: AgentInfo, env: LoadEnv): Promise<SetupFact[]> => {
    const { lanes } = env;
    const facts: SetupFact[] = [];
    const fact = (label: string, value: string, bad: boolean): void => {
      facts.push({ label, value, ...(bad ? { bad } : {}) });
    };
    if (info.person) {
      facts.push(...(await (await modelsOf(lanes))(info.person.default_lane, info)));
      if (info.person.effort) fact('Effort', info.person.effort, false);
      fact(
        'Works in',
        info.everywhere ? 'every project' : (info.projects ?? []).join(', '),
        (info.projects ?? []).some((one) => !env.projects.has(one)),
      );
    }
    fact('Limits', await limitsText(info, lanes), false);
    fact('Used', usedWords((await ledger.runsByAgent()).get(info.ref)), false);
    return facts;
  };

  /** Why it can't run, and first that it is paused. */
  const noticesOf = async (info: AgentInfo, lanes: LanesFile): Promise<SetupNotice[]> => {
    const settings = path.join(info.dir, SETTINGS_FILES[info.kind]);
    const notices: SetupNotice[] = info.problems.map((problem) => ({
      kind: 'wrong',
      ...problemWords(
        info.name,
        problem,
        info.person !== undefined || info.process !== undefined,
        settings,
        lanes,
      ),
    }));
    const pause = (await ledger.pauses()).get(info.ref);
    if (pause) {
      const why = pause.why ? `: ${pause.why.replace(/\.$/, '')}` : '';
      notices.unshift({
        kind: 'paused',
        text: `It is paused since ${dayText(pause.at)}${why}. It gets no new work.`,
        tell: `resume ${info.name}`,
      });
    }
    return notices;
  };

  /** Its abilities with what each is for, then its logins by name. */
  const canOf = async (info: AgentInfo, parts: PartCache): Promise<SetupAgent['can']> => {
    const abilities = await parts.get('ability');
    const logins = (await holds(ledger, info.ref)).own;
    return [
      ...(info.person?.abilities ?? []).map((name) => ({
        name,
        what: abilities.get(name)?.part.manifest.description ?? '',
      })),
      ...logins
        .filter((grant) => grant.kind !== 'as')
        .map((grant) => ({
          name: grant.kind === 'site' ? `login to ${grant.name}` : `login ${grant.name}`,
          what: '',
        })),
    ];
  };

  /** The flows with a step that names it, each with those steps. */
  const usedIn = async (name: string, seen: Seen): Promise<SetupAgent['usedIn']> => {
    const out: SetupAgent['usedIn'] = [];
    for (const { name: flow, parsed } of await readFlows(seen)) {
      if (parsed.syntax) continue;
      const steps = parsed.steps
        .filter((step) => namedIn(step.raw['who'], name))
        .map((step) => `step ${step.index + 1}, ${step.id}`);
      if (steps.length > 0) out.push({ flow, steps });
    }
    return out;
  };

  const agent = async (name: string): Promise<SetupAgent | undefined> => {
    const seen = await begin();
    const project = await projectHere();
    const dir = agentDir(home, 'person', name);
    const files = {
      about: path.join(dir, 'person.md'),
      rules: path.join(dir, 'rules.md'),
      everyone: path.join(home, 'team', 'rules.md'),
    };
    const shared =
      project === null
        ? undefined
        : {
            project: path.join(home, 'team', 'projects', project, 'rules.md'),
            own: path.join(dir, 'projects', project, 'rules.md'),
          };
    look(seen, ...Object.values(files), ...Object.values(shared ?? {}));
    look(seen, path.join(dir, SETTINGS_FILES.person), path.join(dir, 'projects'));
    const { env, lanes } = await environment();
    const parts = new PartCache(env.loader);
    const info = await loadNamed(env, 'person', name, parts);
    if (!info || info.state === 'retired') {
      itemSeen = seen;
      return undefined;
    }
    const description = await textOf(files.about);
    const rulesOf = (text: string): string[] => [...ruleItems(text), ...plainRules(text)];
    const rules = rulesOf(await textOf(files.rules));
    const groups = [{ title: 'For everyone', file: files.everyone }];
    if (shared && inProject(info, project)) {
      groups.push(
        { title: `For project ${project}`, file: shared.project },
        { title: `Its own in ${project}`, file: shared.own },
      );
    }
    const otherRules: SetupAgent['otherRules'] = [];
    for (const { title, file } of groups) {
      const found = rulesOf(await textOf(file));
      if (found.length > 0) otherRules.push({ title, rules: found });
    }
    const out: SetupAgent = {
      name,
      about: firstSentence(description),
      notices: await noticesOf(info, lanes),
      facts: await factsOf(info, env),
      rules,
      otherRules,
      can: await canOf(info, parts),
      description,
      usedIn: await usedIn(name, seen),
      change: `change ${name}'s models`,
    };
    itemSeen = seen;
    return out;
  };

  /** Each agent's or job's own model in words, and every one that loads. */
  const everyone = async (): Promise<{
    env: LoadEnv;
    lanes: LanesFile;
    infos: AgentInfo[];
    models: Map<string, string>;
  }> => {
    const { env, lanes } = await environment();
    const infos = (await loadAgents(env)).filter((info) => info.state !== 'retired');
    const models = new Map<string, string>();
    for (const info of infos) {
      const model = info.person?.default_lane ?? info.process?.lane;
      if (model !== undefined) models.set(info.name, modelWords(model, lanes));
      else if (info.process?.tier !== undefined) {
        models.set(info.name, tierWords(info.process.tier));
      }
    }
    return { env, lanes, infos, models };
  };

  const flow = async (name: string): Promise<SetupFlow | undefined> => {
    const seen = await begin();
    await lookAtAgents(seen);
    const found = (await readFlows(seen)).find((one) => one.name === name);
    itemSeen = seen;
    if (!found) return undefined;
    const { parsed, text } = found;
    const { lanes, models, infos } = await everyone();
    const known = await knownActors(ctx, ledger);
    const names: FlowNames = { known, lanes, models };
    const linesOf = await modelsOf(lanes);
    const itself = parsed.syntax ? undefined : flowSchedule(parsed.flow['when']);
    const errors = stopping(found.findings(known), itself !== undefined);
    const said = errors.slice(0, 3).map((one): SetupNotice => {
      const at = [
        ...(one.step === undefined ? [] : [`step ${one.step}`]),
        ...(one.line === undefined ? [] : [`line ${one.line}`]),
      ].join(', ');
      return {
        kind: 'wrong',
        text: `It can't run: ${flowProblemWords(one)}${at === '' ? '' : ` (${at})`}.`,
        tell: `fix the flow ${name}`,
      };
    });
    const more = errors.length - said.length;
    if (more > 0) said.at(-1)!.text += ` And ${more} more.`;
    for (const one of itself ? unreadTimes(found.findings(known)) : []) {
      said.push({
        kind: 'wrong',
        text: `It waits 24 hours at step ${one.step}: ${one.what.replace(/`/g, '')}.`,
        tell: `fix the time limit in the flow ${name}`,
      });
    }
    const runs = await ledger.flowRuns({ flow: name });
    const facts: SetupFact[] = [];
    if (itself) {
      const at = errors.length > 0 ? undefined : await nextFlowStart(ledger, name, itself);
      if (at) facts.push({ label: 'Next', value: at.due ? 'now' : atText(at.at) });
      const { project } = itself;
      const missing = project !== null && !(await ledger.project(project));
      facts.push({
        label: 'Works in',
        value: project === null ? 'no project' : missing ? `${project} (not found)` : project,
        ...(missing ? { bad: true } : {}),
      });
      seen.helper = await helperRuns();
    }
    return {
      name,
      facts,
      helperOff: itself && !seen.helper ? `${COMMAND} daemon --detach` : undefined,
      about: flowAbout(text),
      starts: parsed.syntax ? '' : flowStarts(parsed),
      notices: said,
      steps: await Promise.all(
        flowSteps(parsed, names).map(async ({ model, ...step }) => {
          const info = infos.find((one) => step.who.to?.endsWith(`:${one.name}`));
          const own = model ?? info?.person?.default_lane ?? info?.process?.lane;
          const there = own !== undefined && lanes.lanes[own] !== undefined;
          return { ...step, models: there ? await linesOf(own, info) : [] };
        }),
      ),
      used: usedWords(runs[0] && { count: runs.length, last: runs[0].startedAt }),
      input: inputText(parsed),
    };
  };

  /** Whether the background helper runs. */
  const helperRuns = async (): Promise<boolean> => {
    const daemon = await ledger.daemon();
    return daemon !== undefined && (await ledger.holderAlive(daemon.holder));
  };

  /** When a job that starts by itself last did, and how that ended. */
  const lastText = async (name: string): Promise<string> => {
    const last = await ledger.lastFiring(name);
    if (!last) return 'never';
    const id = (last.body as { task?: unknown }).task;
    const task = typeof id === 'string' ? await ledger.task(id) : undefined;
    const how: Readonly<Record<string, string>> = {
      queued: 'waits to start',
      running: 'runs now',
      done: 'done',
      failed: 'failed',
      cancelled: 'stopped',
      dropped: 'dropped',
    };
    return `${atText(last.at)}, ${task ? (how[task.state] ?? 'waits') : 'skipped: nothing to do'}`;
  };

  const job = async (name: string): Promise<SetupJob | undefined> => {
    const seen = await begin();
    const dir = agentDir(home, 'process', name);
    const stepsFile = path.join(dir, PROCESS_FLOW);
    look(seen, lanesPath(home), path.join(dir, SETTINGS_FILES.process), stepsFile);
    const { env, lanes } = await environment();
    const info = await loadNamed(env, 'process', name);
    itemSeen = seen;
    if (!info || info.state === 'retired') return undefined;
    const notices = await noticesOf(info, lanes);
    const { held } = await holds(ledger, info.ref);
    if (held) {
      notices.push({
        kind: 'wrong',
        text: `It can't run: it worked for ${held.person}, who is gone.`,
        tell: `give ${name} to another agent`,
      });
    }
    const facts: SetupFact[] = [];
    let helperOff: string | undefined;
    const limits = await limitsText(info, lanes);
    const settings = info.process;
    const steps = await textOf(stepsFile);
    const { schedule, events = [] } = settings?.when ?? {};
    const itself = schedule !== undefined || events.length > 0;
    if (settings) {
      const start = startWords(settings.when ?? {}).long;
      facts.push({ label: 'Starts', value: start });
      if (itself) {
        const stopped = notices.length > 0;
        const at = stopped ? undefined : await nextFiring(ledger, name, schedule, info.createdAt);
        if (at) facts.push({ label: 'Next', value: at.due ? 'now' : atText(at.at) });
        facts.push({ label: 'Last', value: await lastText(name) });
        seen.helper = await helperRuns();
        if (!seen.helper) helperOff = `${COMMAND} daemon --detach`;
      }
      if (settings.lane === undefined) {
        facts.push({ label: 'Uses', value: tierWords(settings.tier ?? 'cheap') });
      } else facts.push(...(await (await modelsOf(lanes))(settings.lane, info)));
      const { scope } = settings;
      facts.push({
        label: 'Works in',
        value: scope === GLOBAL_SCOPE ? 'every project' : scope,
        ...(scope !== GLOBAL_SCOPE && !env.projects.has(scope) ? { bad: true } : {}),
      });
      const boss = settings.report_to;
      if (boss !== undefined) {
        const to = env.registry.some((row) => row.name === boss && row.kind === 'person');
        facts.push({
          label: 'Reports to',
          value: boss,
          ...(boss !== REPORT_TO_YOU && to ? { to: `agent:${boss}` as const } : {}),
        });
      }
    }
    if (limits !== 'none') facts.push({ label: 'Limits', value: limits });
    if (!itself) {
      facts.push({ label: 'Used', value: usedWords((await ledger.runsByAgent()).get(info.ref)) });
    }
    return {
      name,
      about: jobAbout(steps),
      notices,
      facts,
      helperOff,
      steps,
      usedIn: await usedIn(name, seen),
      change:
        schedule !== undefined
          ? `run ${name} at another time`
          : itself
            ? `run ${name} on a schedule instead`
            : `run ${name} every day`,
    };
  };

  const models = async (): Promise<SetupModels> => {
    const seen = await begin();
    await lookAtAgents(seen);
    const flows = await readFlows(seen);
    const { lanes, infos } = await everyone();
    const known = await knownActors(ctx, ledger);
    const uses: ModelUse[] = [];
    const use = (model: string | undefined, who: ModelUse['who'], first: boolean): void => {
      if (model !== undefined && lanes.lanes[model]) uses.push({ model, who, first });
    };
    for (const info of infos) {
      const kind: Record<AgentKind, 'agent' | 'job'> = { person: 'agent', process: 'job' };
      const who = { t: info.name, to: `${kind[info.kind]}:${info.name}` as const };
      use(info.person?.default_lane ?? info.process?.lane, who, true);
      const said = saidOf(info.person?.fallback, info.person?.fallback_lanes);
      for (const other of said && 'lanes' in said ? said.lanes : []) use(other, who, false);
    }
    for (const { name, parsed } of flows) {
      const steps = new Map<string, string[]>();
      for (const step of parsed.steps) {
        const named = [step.raw['lane'], step.raw['who']].find(
          (one): one is string => typeof one === 'string' && !actorId(one, known),
        );
        const model = named === undefined ? undefined : stepModel(named, lanes);
        if (model !== undefined) steps.set(model, [...(steps.get(model) ?? []), step.id]);
      }
      for (const [model, ids] of steps) {
        const text = `${name} (step${ids.length === 1 ? '' : 's'} ${ids.join(', ')})`;
        use(model, { t: text, to: `flow:${name}` }, true);
      }
    }
    itemSeen = seen;
    return modelFacts({ lanes, plans: await readPlanStates(ledger, lanes), uses });
  };

  const item = async (id: string): Promise<SetupItem | undefined> => {
    if (id === MODELS) return { kind: 'models', models: await models() };
    if (id === SUGGEST) {
      const seen = await begin();
      seen.suggested = suggest.version();
      const now = await suggest.item();
      itemSeen = seen;
      return { kind: 'suggest', suggest: now };
    }
    const [, kind, name = ''] = /^(agent|flow|job):(.*)$/.exec(id) ?? [];
    if (kind === 'agent') {
      const found = await agent(name);
      return found && { kind, agent: found };
    }
    if (kind === 'flow') {
      const found = await flow(name);
      return found && { kind, flow: found };
    }
    const found = kind === 'job' ? await job(name) : undefined;
    return found && { kind: 'job', job: found };
  };

  return {
    list,
    item,

    suggest: async (answer) => suggest.answer(answer),
    close: () => suggest.close(),
    async changed() {
      const reads = [listSeen, itemSeen].filter((one) => one !== undefined);
      if (reads.length === 0) return false;
      if ((await ledger.historyEnd()) !== Math.min(...reads.map((one) => one.end))) return true;
      const suggested = itemSeen?.suggested;
      if (suggested !== undefined && suggested !== suggest.version()) return true;
      const helper = itemSeen?.helper;
      if (helper !== undefined && helper !== (await helperRuns())) return true;
      return reads.some((one) => [...one.stamps].some(([file, stamp]) => stampOf(file) !== stamp));
    },
  };
}
