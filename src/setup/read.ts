// Where the Setup screen's facts come from (P56; DESIGN A10 "Setup"): the agents, all about the
// picked one, and whether anything changed since. They are read as `status`, `person show`,
// `rule list` and `flow explain` read them, and reading writes nothing.
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  loadAgents,
  loadPerson,
  PartCache,
  worksIn,
  type AgentInfo,
  type LoadEnv,
} from '../agents/load.js';
import { AGENT_FOLDERS, FLOWS_FOLDER, SETTINGS_FILES, agentDir } from '../agents/files.js';
import { ruleItems } from '../agents/rules-text.js';
import type { Context } from '../cli/context.js';
import { AppError } from '../errors.js';
import { readTextFile } from '../files/text.js';
import { parseFlow } from '../flows/parse.js';
import { holds } from '../grants/grants.js';
import { lanesPath, readLanes, type LanesFile } from '../lanes/lanes-file.js';
import type { Ledger } from '../ledger/ledger.js';
import { limitsOf, treeLimits } from '../limits/limits.js';
import { LedgerGuard, partFiles } from '../mods/guard.js';
import { PartsLoader } from '../mods/loader.js';
import { folderWithin } from '../sessions/outside.js';
import type {
  SetupAgent,
  SetupFact,
  SetupList,
  SetupNotice,
  SetupRow,
  SetupSource,
} from '../ui/setup/types.js';
import {
  dayText,
  firstSentence,
  limitWords,
  modelWords,
  problemWords,
  shortModel,
  usedWords,
} from './words.js';

/** What one read looked at: a stamp for each path, and where the ledger's history ended. */
interface Seen {
  end: number;
  stamps: Map<string, string>;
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

/** Whether `who` of a flow step names `name`: itself, or one of a `pick`. */
function namedIn(who: unknown, name: string): boolean {
  if (who === name) return true;
  if (typeof who !== 'object' || who === null) return false;
  const pick = (who as { pick?: unknown }).pick;
  return Array.isArray(pick) && pick.includes(name);
}

/** The reader of the Setup screen's facts for the folder `folder`, over the ledger given. */
export function setupReader(ctx: Context, ledger: Ledger, folder: string): SetupSource {
  const home = ctx.home.dir;
  let listSeen: Seen | undefined;
  let agentSeen: Seen | undefined;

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
      kinds: ['person'],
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
    if (project === null || info.person) return worksIn(info, project);
    const own = foldersIn(path.join(info.dir, 'projects'));
    return own.length === 0 || own.includes(project);
  };

  const list = async (): Promise<SetupList> => {
    const seen: Seen = { end: await ledger.historyEnd(), stamps: new Map() };
    const persons = path.join(home, AGENT_FOLDERS.person);
    look(
      seen,
      lanesPath(home),
      persons,
      path.join(home, FLOWS_FOLDER),
      path.join(home, 'abilities'),
    );
    const names = new Set([
      ...foldersIn(persons).filter((name) => !/^[._]/.test(name)),
      ...(await ledger.agents())
        .filter((row) => row.kind === 'person' && row.retiredAt === null)
        .map((row) => row.name),
    ]);
    for (const name of names) {
      const dir = agentDir(home, 'person', name);
      look(seen, path.join(dir, SETTINGS_FILES.person), path.join(dir, 'projects'));
    }
    for (const name of foldersIn(path.join(home, 'abilities'))) {
      const dir = path.join(home, 'abilities', name);
      look(seen, dir, ...partFiles(home, dir).map((file) => path.join(home, file)));
    }
    const { env } = await environment();
    const project = await projectHere();
    const here: SetupRow[] = [];
    const others: SetupRow[] = [];
    for (const info of await loadAgents(env)) {
      if (info.state === 'retired') continue;
      (inProject(info, project) ? here : others).push({
        name: info.name,
        model: info.person ? shortModel(info.person.default_lane) : '',
        wrong: info.state === 'invalid',
      });
    }
    const order = (a: SetupRow, b: SetupRow): number =>
      Number(b.wrong) - Number(a.wrong) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    listSeen = seen;
    return { project, here: here.sort(order), others: others.sort(order) };
  };

  /** The facts about an agent's models, projects, limits and use. */
  const factsOf = async (info: AgentInfo, env: LoadEnv): Promise<SetupFact[]> => {
    const { lanes } = env;
    const facts: SetupFact[] = [];
    const known = (model: string): boolean => lanes.lanes[model] !== undefined;
    const words = (model: string): string =>
      known(model) ? modelWords(model, lanes) : `${model} (not found)`;
    const fact = (label: string, value: string, bad: boolean): void => {
      facts.push({ label, value, ...(bad ? { bad } : {}) });
    };
    if (info.person) {
      const { default_lane: model, fallback_lanes: others } = info.person;
      fact('Uses', words(model), !known(model));
      fact(
        'If busy',
        others.length > 0 ? others.map(words).join(', then ') : 'nothing else: it waits',
        others.some((one) => !known(one)),
      );
      fact(
        'Works in',
        info.everywhere ? 'every project' : (info.projects ?? []).join(', '),
        (info.projects ?? []).some((one) => !env.projects.has(one)),
      );
    }
    const own = (await limitsOf(ledger, [info.ref])).get(info.ref)!;
    const limits = [
      ...[...own.values()].map((limit) => limitWords(limit.key, limit.value, lanes)),
      ...(await treeLimits(ledger, info.name)).map(
        (limit) =>
          `${limitWords(limit.key, limit.value, lanes)} (shared with ${limit.on.replace(/^\w+:/, '')})`,
      ),
    ];
    fact('Limits', limits.length > 0 ? limits.join('; ') : 'none', false);
    fact('Used', usedWords((await ledger.runsByAgent()).get(info.ref)), false);
    return facts;
  };

  /** Why it can't run, and first that it is paused. */
  const noticesOf = async (info: AgentInfo, lanes: LanesFile): Promise<SetupNotice[]> => {
    const settings = path.join(info.dir, SETTINGS_FILES.person);
    const notices: SetupNotice[] = info.problems.map((problem) => ({
      kind: 'wrong',
      ...problemWords(info.name, problem, info.person !== undefined, settings, lanes),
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
    const dir = path.join(home, FLOWS_FOLDER);
    let flows: string[] = [];
    try {
      flows = readdirSync(dir)
        .filter((file) => file.endsWith('.toml'))
        .map((file) => file.slice(0, -'.toml'.length))
        .sort();
    } catch {
      // No flows yet.
    }
    const out: SetupAgent['usedIn'] = [];
    for (const flow of flows) {
      const full = path.join(dir, `${flow}.toml`);
      look(seen, full);
      const text = await textOf(full);
      const parsed = parseFlow(text, full);
      if (parsed.syntax) continue;
      const steps = parsed.steps
        .filter((step) => namedIn(step.raw['who'], name))
        .map((step) => `step ${step.index + 1}, ${step.id}`);
      if (steps.length > 0) out.push({ flow, steps });
    }
    return out;
  };

  const agent = async (name: string): Promise<SetupAgent | undefined> => {
    const seen: Seen = { end: await ledger.historyEnd(), stamps: new Map() };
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
    const info = await loadPerson(env, name, parts);
    if (!info || info.state === 'retired') {
      agentSeen = seen;
      return undefined;
    }
    const description = await textOf(files.about);
    const rules = ruleItems(await textOf(files.rules));
    const groups = [{ title: 'For everyone', file: files.everyone }];
    if (shared && inProject(info, project)) {
      groups.push(
        { title: `For project ${project}`, file: shared.project },
        { title: `Its own in ${project}`, file: shared.own },
      );
    }
    const otherRules: SetupAgent['otherRules'] = [];
    for (const { title, file } of groups) {
      const found = ruleItems(await textOf(file));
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
    agentSeen = seen;
    return out;
  };

  return {
    list,
    agent,
    async changed() {
      const reads = [listSeen, agentSeen].filter((one) => one !== undefined);
      if (reads.length === 0) return false;
      if ((await ledger.historyEnd()) !== Math.min(...reads.map((one) => one.end))) return true;
      return reads.some((one) => [...one.stamps].some(([file, stamp]) => stampOf(file) !== stamp));
    },
  };
}
