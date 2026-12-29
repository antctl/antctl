// The check-up's rules: facts in, suggestions out. Nothing here reads or writes. Each suggestion
// is one yes or no with its reason, a fact about your models, your files or your own numbers; the
// two about what was never started are notes with the command you can run yourself.
import { createHash } from 'node:crypto';
import type { ModelInfo, PoolInfo } from '../adapters/contract.js';
import { levelOfTools } from '../adapters/tool-list.js';
import { saidOf, uselessList, type Said } from '../lanes/fallback.js';
import type { LanesFile, Tier } from '../lanes/lanes-file.js';
import { fallbackOrder, TIER_RANK } from '../lanes/pick.js';
import { resolveLane } from '../lanes/resolve.js';
import { groupsOf, LEVELS, similarGroups } from '../lanes/similar.js';
import type { StepJob } from '../ledger/ledger.js';
import { COMMAND, SETTINGS_FILE } from '../name.js';

export const DAY_MS = 24 * 60 * 60_000;
/** Measured suggestions count the jobs of this many days. */
export const MEASURED_DAYS = 60;

export interface ToolFacts {
  label: string;
  models: ModelInfo[];
  pools: PoolInfo[];
  /** Why its list may be short; then nothing is said to be gone or new. */
  partial?: string | undefined;
  /** The kinds of ability need its adapter can turn on. */
  supports?: string[] | undefined;
}

export interface KnownLane {
  tool: string;
  model: string;
  tier: Tier;
}

export interface AgentFacts {
  name: string;
  kind: 'person' | 'process';
  /** Its settings file, from your colony. */
  file: string;
  table: Record<string, unknown>;
  /** What each of its projects says of fallbacks. */
  projectSaid: Said[];
  /** Whether it is paused or otherwise left out of the never-started note. */
  quiet: boolean;
  lastStart?: string | undefined;
  createdAt: number;
}

export interface FlowStep {
  id: string;
  index: number;
  raw: Record<string, unknown>;
}

export interface FlowFacts {
  name: string;
  file: string;
  steps: FlowStep[];
  quiet: boolean;
  lastStart?: string | undefined;
  changedAt: number;
}

export interface Facts {
  now: number;
  lanes: LanesFile;
  /** Every model that was ever in lanes.toml, so a removed one is still known. */
  known: Record<string, KnownLane>;
  /** Every model each tool was ever seen to offer. */
  offered: Record<string, string[]>;
  /** What each ready tool offered when last asked. */
  tools: Record<string, ToolFacts>;
  /** Tools whose models are all paused by you: nothing new is said of them. */
  pausedTools: ReadonlySet<string>;
  similar: Readonly<Record<string, readonly string[]>>;
  everywhere?: Said | undefined;
  anyVendor: boolean;
  agents: AgentFacts[];
  flows: FlowFacts[];
  jobs: StepJob[];
  numbers: { jobs: number; unusedDays: number; strongPass: number };
  /** Whether `lane` may get work for this agent (or a step with none): state, cap and limits. */
  eligible(lane: string, agent: string | undefined): boolean;
}

export type Kind = 'gone' | 'newer' | 'new' | 'group' | 'fallback' | 'fails' | 'cheaper' | 'unused';

export interface Edit {
  file: string;
  path: (string | number)[];
  value: string | string[];
}

export interface Suggestion {
  id: string;
  kind: Kind;
  /** What it rests on: a no holds while this is the same. */
  sig: string;
  /** The question, or for a note the fact. */
  title: string;
  why: string;
  file?: string | undefined;
  edits?: Edit[] | undefined;
  /** For `new`: whose models to add. */
  add?: { tool: string; models: string[] } | undefined;
  /** Said after a yes. */
  done?: string | undefined;
}

export const idOf = (key: string): string =>
  createHash('sha256').update(key).digest('hex').slice(0, 6);

/**
 * A model's family and version from its id alone: the first run of numbers of up to three digits
 * is the version, dates are left out, and a provider's prefix stays with the family.
 */
export function familyOf(model: string): { family: string; version: number[] } {
  const slash = model.lastIndexOf('/');
  const prefix = model.slice(0, slash + 1);
  const words = model
    .slice(slash + 1)
    .toLowerCase()
    .replace(/\d{4}-\d{2}-\d{2}|(?<!\d)\d{8}(?!\d)/g, '')
    .split('-')
    .filter((word) => word !== '');
  const number = /^\d{1,3}(\.\d+)*$/;
  const from = words.findIndex((word) => number.test(word));
  let to = from;
  while (from >= 0 && to < words.length && number.test(words[to]!)) to++;
  return {
    family: prefix + (from < 0 ? words : [...words.slice(0, from), ...words.slice(to)]).join('-'),
    version: from < 0 ? [] : words.slice(from, to).join('.').split('.').map(Number),
  };
}

export function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const by = (a[i] ?? 0) - (b[i] ?? 0);
    if (by !== 0) return by;
  }
  return 0;
}

const nameIn = (lanes: LanesFile, text: string): string => {
  try {
    return resolveLane(lanes.lanes, text);
  } catch {
    return text;
  }
};

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

const list = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((one): one is string => typeof one === 'string')
    : typeof value === 'string'
      ? [value]
      : [];

/** An agent's own model. */
export const agentModel = (agent: AgentFacts): string | undefined =>
  text(agent.table[agent.kind === 'person' ? 'default_lane' : 'lane']);

/** The person or process a step names, when it doesn't name a model. */
export function stepAgent(facts: Pick<Facts, 'agents'>, step: FlowStep): AgentFacts | undefined {
  const who = text(step.raw['who'])?.replace(/^(person|process):/, '');
  return facts.agents.find((one) => one.name === who);
}

const whoModel = (step: FlowStep): string | undefined => {
  const who = text(step.raw['who']);
  return who?.includes('/') && !who.startsWith('session:') ? who : undefined;
};

/** The model a step runs on. */
export function stepModel(
  facts: Pick<Facts, 'agents' | 'lanes'>,
  step: FlowStep,
): string | undefined {
  if (step.raw['cmd'] !== undefined) return undefined;
  const agent = stepAgent(facts, step);
  const named = whoModel(step) ?? text(step.raw['lane']) ?? (agent && agentModel(agent));
  return named === undefined ? undefined : nameIn(facts.lanes, named);
}

/** One place in a file that names models. */
interface Place {
  path: (string | number)[];
  value: string | string[];
  agent?: string | undefined;
}

interface Subject {
  file: string;
  /** As a person says it: `coder`, `flow build-a-plan`. */
  about: string;
  places: Place[];
}

function placesOf(
  table: Record<string, unknown>,
  keys: string[],
  at: (string | number)[],
): Place[] {
  return keys.flatMap((key) => {
    const value = table[key];
    const named = list(value).some((one) => one.includes('/'));
    return named ? [{ path: [...at, key], value: value as string | string[] }] : [];
  });
}

function subjects(facts: Facts): Subject[] {
  const agents = facts.agents.map((agent) => ({
    file: agent.file,
    about: agent.name,
    places: placesOf(
      agent.table,
      agent.kind === 'person'
        ? ['default_lane', 'fallback', 'fallback_lanes']
        : ['lane', 'fallback'],
      [],
    ).map((place) => ({ ...place, agent: agent.name })),
  }));
  const flows = facts.flows.map((flow) => ({
    file: flow.file,
    about: `flow ${flow.name}`,
    places: flow.steps.flatMap((step) =>
      placesOf(step.raw, ['who', 'lane', 'fallback'], ['step', step.index]).map((place) => ({
        ...place,
        agent: stepAgent(facts, step)?.name,
      })),
    ),
  }));
  return [...agents, ...flows];
}

/** The newest model of the same tool, family and level that `agent` may use; above `than` when given. */
function newestOf(
  facts: Facts,
  old: KnownLane,
  agent: string | undefined,
  than: number[] | undefined,
): string | undefined {
  const { family } = familyOf(old.model);
  if (old.tier === 'unconfirmed') return undefined;
  const found = Object.entries(facts.lanes.lanes)
    .filter(([name, lane]) => {
      const version = familyOf(lane.model).version;
      const tool = facts.tools[lane.tool];
      return (
        lane.tool === old.tool &&
        lane.model !== old.model &&
        lane.tier === old.tier &&
        familyOf(lane.model).family === family &&
        (than === undefined ||
          (than.length > 0 && version.length > 0 && compareVersions(version, than) > 0)) &&
        (!tool || tool.partial !== undefined || tool.models.some((m) => m.model === lane.model)) &&
        facts.eligible(name, agent)
      );
    })
    .sort(([, a], [, b]) => compareVersions(familyOf(b.model).version, familyOf(a.model).version));
  return found[0]?.[0];
}

/** What to do with a name in a file: nothing, or what takes its place and why. */
function replacement(
  facts: Facts,
  name: string,
  agent: string | undefined,
): { kind: 'gone' | 'newer'; old: string; to: string; why: string } | undefined {
  const full = nameIn(facts.lanes, name);
  const lane = facts.lanes.lanes[full];
  const old: KnownLane | undefined = lane ?? facts.known[full];
  if (!old) return undefined;
  const tool = facts.tools[old.tool];
  const label = tool?.label ?? old.tool;
  const gone =
    !lane ||
    (tool !== undefined &&
      tool.partial === undefined &&
      !tool.models.some((m) => m.model === old.model) &&
      (facts.offered[old.tool] ?? []).includes(old.model));
  if (!gone) {
    const to = newestOf(facts, old, agent, familyOf(old.model).version);
    return to === undefined
      ? undefined
      : {
          kind: 'newer',
          old: full,
          to,
          why: 'a newer model of the same family and level is ready',
        };
  }
  const groups = similarGroups(facts.lanes, facts.similar);
  const equals = groups.get(old.tier)?.models ?? [];
  const inGroup = lane
    ? groupsOf(facts.lanes, groups, full).flatMap((g) => groups.get(g)!.models)
    : [];
  const to =
    newestOf(facts, old, agent, undefined) ??
    [...inGroup, ...equals].find((one) => one !== full && facts.eligible(one, agent));
  if (to === undefined) return undefined;
  const why = lane ? `${label} no longer offers ${full}` : `${full} is no longer among your models`;
  return { kind: 'gone', old: full, to, why };
}

function modelSuggestions(facts: Facts): { out: Suggestion[]; touched: Set<string> } {
  const out: Suggestion[] = [];
  /** `<file>` or `<file>#<step>` whose model already has a suggestion. */
  const touched = new Set<string>();
  for (const subject of subjects(facts)) {
    const found = new Map<string, { s: Suggestion; to: string }>();
    for (const place of subject.places) {
      for (const name of list(place.value)) {
        if (!name.includes('/')) continue;
        const one = replacement(facts, name, place.agent);
        if (!one) continue;
        let entry = found.get(one.old);
        if (!entry) {
          entry = {
            to: one.to,
            s: {
              id: idOf(`model|${subject.file}|${one.old}`),
              kind: one.kind,
              sig: one.to,
              title: `${subject.about}: use ${one.to} in place of ${one.old}?`,
              why: one.why,
              file: subject.file,
              edits: [],
              done: `${subject.about} now uses ${one.to}`,
            },
          };
          found.set(one.old, entry);
        }
        if (place.path[0] === 'step') touched.add(`${subject.file}#${place.path[1]}`);
        else touched.add(subject.file);
      }
    }
    for (const [old, { s, to }] of found) {
      for (const place of subject.places) {
        const names = list(place.value);
        if (!names.some((name) => nameIn(facts.lanes, name) === old)) continue;
        // Another step's agent may be barred from it: its place stays as it is.
        if (!facts.eligible(to, place.agent)) {
          s.why = `${s.why.split('; ')[0]!}; a step whose agent may not use it keeps its model`;
          continue;
        }
        const next = names.map((name) => (nameIn(facts.lanes, name) === old ? to : name));
        s.edits!.push({
          file: subject.file,
          path: place.path,
          value: Array.isArray(place.value) ? next : next[0]!,
        });
      }
      out.push(s);
    }
  }
  return { out, touched };
}

function newToYou(facts: Facts): Suggestion[] {
  const have = new Set(Object.values(facts.lanes.lanes).map((l) => `${l.tool}\u0000${l.model}`));
  return Object.entries(facts.tools).flatMap(([tool, report]) => {
    if (report.partial !== undefined || facts.pausedTools.has(tool)) return [];
    const models = report.models
      .map((m) => m.model)
      .filter((m) => !have.has(`${tool}\u0000${m}`) && !(`${tool}/${m}` in facts.lanes.lanes))
      .sort();
    if (models.length === 0) return [];
    const n = models.length === 1 ? 'the model' : `the ${models.length} models`;
    return [
      {
        id: idOf(`new|${tool}`),
        kind: 'new' as const,
        sig: models.join(' '),
        title: `add ${n} ${report.label} offers: ${models.join(', ')}?`,
        why: "your models don't have them yet",
        add: { tool, models },
        done: `added ${models.map((m) => `${tool}/${m}`).join(', ')}. \`${COMMAND} checkup\` may now have more`,
      },
    ];
  });
}

function groupSuggestions(facts: Facts): Suggestion[] {
  const groups = similarGroups(facts.lanes, facts.similar);
  const grouped = new Set([...groups.values()].flatMap((g) => g.models));
  const out: Suggestion[] = [];
  for (const [name, written] of Object.entries(facts.similar)) {
    const members = groups.get(name)?.models ?? [];
    for (const [model, lane] of Object.entries(facts.lanes.lanes)) {
      if (members.includes(model) || !facts.eligible(model, undefined)) continue;
      let why: string | undefined;
      if ((LEVELS as readonly string[]).includes(name)) {
        if (lane.tier === name && !grouped.has(model)) why = `a ${name} model that no group holds`;
      } else {
        const { family, version } = familyOf(lane.model);
        const older = members.find((one) => {
          const member = facts.lanes.lanes[one]!;
          const its = familyOf(member.model);
          return (
            member.tool === lane.tool &&
            member.tier === lane.tier &&
            its.family === family &&
            its.version.length > 0 &&
            version.length > 0 &&
            compareVersions(version, its.version) > 0
          );
        });
        if (older) why = `a newer version of ${older}, which the group holds`;
      }
      if (why === undefined) continue;
      out.push({
        id: idOf(`group|${name}|${model}`),
        kind: 'group',
        sig: lane.tier,
        title: `group ${name}: add ${model}?`,
        why,
        edits: [{ file: SETTINGS_FILE, path: ['similar', name], value: [...written, model] }],
        done: `group ${name} now holds ${model}`,
      });
    }
  }
  return out;
}

/** Who would take over once a list that can't help is gone; none when nobody would. */
function takers(
  facts: Facts,
  own: string,
  upper: Said | undefined,
  agent: AgentFacts | undefined,
): string[] {
  if (upper && 'none' in upper) return [];
  const anyVendor = (agent?.table['fallback_any_vendor'] as boolean | undefined) ?? facts.anyVendor;
  const order =
    upper && 'lanes' in upper
      ? upper.lanes.map((one) => nameIn(facts.lanes, one))
      : fallbackOrder(
          { lanes: facts.lanes, similar: facts.similar },
          {
            lane: own,
            fallbacks: [],
            anyVendor,
            ...(upper && 'group' in upper ? { group: upper.group } : {}),
          },
        );
  const pool = facts.lanes.lanes[own]?.pool;
  return order.filter(
    (one) => facts.lanes.lanes[one]?.pool !== pool && facts.eligible(one, agent?.name),
  );
}

function fallbackSuggestions(facts: Facts): Suggestion[] {
  const out: Suggestion[] = [];
  const add = (input: {
    key: string;
    about: string;
    file: string;
    own: string | undefined;
    said: Said | undefined;
    upper: Said | undefined;
    agent: AgentFacts | undefined;
    edits: Edit[];
  }): void => {
    const { said, own } = input;
    if (!said || !('lanes' in said) || own === undefined) return;
    if (uselessList(facts.lanes, own, said.lanes) === undefined) return;
    // A name that isn't there is another kind of suggestion.
    if (said.lanes.some((one) => !facts.lanes.lanes[nameIn(facts.lanes, one)])) return;
    const next = takers(facts, nameIn(facts.lanes, own), input.upper, input.agent);
    if (next.length === 0) return;
    out.push({
      id: idOf(`fallback|${input.key}`),
      kind: 'fallback',
      sig: `${said.lanes.join(' ')} for ${own}`,
      title: `${input.about}: drop its fallbacks, so ${next[0]} takes over when its plan is empty?`,
      why: `${said.lanes.join(', ')} is on the same plan as its own model, so it can't help then`,
      file: input.file,
      edits: input.edits,
      done: `${input.about} has no fallbacks of its own now`,
    });
  };
  for (const agent of facts.agents) {
    const { table } = agent;
    add({
      key: agent.file,
      about: agent.name,
      file: agent.file,
      own: agentModel(agent),
      said: saidOf(table['fallback'], table['fallback_lanes']),
      upper: agent.projectSaid.find((s) => 'none' in s) ?? agent.projectSaid[0] ?? facts.everywhere,
      agent,
      // Both keys: an empty `fallback` falls through to the list.
      edits: ['fallback', 'fallback_lanes']
        .filter((key) => list(table[key]).length > 0)
        .map((key) => ({ file: agent.file, path: [key], value: [] })),
    });
  }
  for (const flow of facts.flows) {
    for (const step of flow.steps) {
      const agent = stepAgent(facts, step);
      add({
        key: `${flow.file}#${step.id}`,
        about: `flow ${flow.name}, step ${step.id}`,
        file: flow.file,
        own: stepModel(facts, step),
        said: saidOf(step.raw['fallback']),
        upper:
          (agent && saidOf(agent.table['fallback'], agent.table['fallback_lanes'])) ??
          agent?.projectSaid[0] ??
          facts.everywhere,
        agent,
        edits: [{ file: flow.file, path: ['step', step.index, 'fallback'], value: [] }],
      });
    }
  }
  return out;
}

/** A step that looks at work and changes nothing: its own answer says nothing of its model. */
const judges = (step: FlowStep): boolean =>
  step.raw['cmd'] !== undefined ||
  step.raw['review'] !== undefined ||
  ['read', 'none'].includes(levelOfTools(step.raw['tools']) ?? '');

export interface Passed {
  n: number;
  passed: number;
}

/**
 * How each model did on one step: only jobs with a result. A job's result is your rating, else its
 * check, else a report that says failed, else the pass or fail of the step that judged it next,
 * else its own pass or fail when it changes things. A model that failed before another one took the
 * job over has that failure.
 */
export function measured(
  flow: FlowFacts,
  step: FlowStep,
  jobs: readonly StepJob[],
): Map<string, Passed> {
  const out = new Map<string, Passed>();
  const count = (lane: string, pass: boolean): void => {
    const at = out.get(lane) ?? { n: 0, passed: 0 };
    at.n++;
    if (pass) at.passed++;
    out.set(lane, at);
  };
  const passFail = (job: StepJob): boolean | undefined =>
    (job.source === 'report' || job.source === 'exit') &&
    (job.answer === 'pass' || job.answer === 'fail')
      ? job.answer === 'pass'
      : undefined;
  for (const job of jobs) {
    if (job.flow !== flow.name || job.step !== step.id) continue;
    if (['stopped', 'cancelled', 'blocked'].includes(job.answer)) continue;
    const last = job.runs.at(-1);
    if (!last) continue;
    const failedBefore = new Set(
      job.runs
        .filter((run) => run.lane !== last.lane && (run.failedReport || run.checked === 'failed'))
        .map((run) => run.lane),
    );
    for (const lane of failedBefore) count(lane, false);
    const judged = jobs
      .filter((next) => next.run === job.run && next.fromEntry === job.entry)
      .filter((next) => {
        const its = flow.steps.find((one) => one.id === next.step);
        return its !== undefined && judges(its);
      })
      .map(passFail)
      .filter((one) => one !== undefined);
    const result =
      job.rating !== null
        ? job.rating === 'good'
        : last.checked !== null
          ? last.checked === 'passed'
          : last.failedReport
            ? false
            : judged.length > 0
              ? judged.every(Boolean)
              : judges(step)
                ? undefined
                : passFail(job);
    if (result !== undefined) count(last.lane, result);
  }
  return out;
}

const rate = (one: Passed): number => one.passed / one.n;

function measuredSuggestions(facts: Facts, touched: ReadonlySet<string>): Suggestion[] {
  const out: Suggestion[] = [];
  const min = facts.numbers.jobs;
  const rank = (lane: string): number => TIER_RANK[facts.lanes.lanes[lane]!.tier];
  for (const flow of facts.flows) {
    for (const step of flow.steps) {
      if (touched.has(`${flow.file}#${step.index}`)) continue;
      const from = stepModel(facts, step);
      if (from === undefined || !facts.lanes.lanes[from]) continue;
      const by = measured(flow, step, facts.jobs);
      const x = by.get(from);
      if (!x || x.n < min) continue;
      const agent = stepAgent(facts, step)?.name;
      const others = [...by]
        .filter(
          ([lane, y]) =>
            lane !== from &&
            y.n >= min &&
            facts.lanes.lanes[lane] !== undefined &&
            facts.lanes.lanes[lane].tier !== 'unconfirmed' &&
            facts.eligible(lane, agent),
        )
        .sort(([a, p], [b, q]) => rate(q) - rate(p) || rank(a) - rank(b) || q.n - p.n);
      const failing = x.passed * 2 <= x.n;
      const found = failing
        ? others.find(([, y]) => rate(y) >= facts.numbers.strongPass)
        : others.find(
            ([lane, y]) => rank(from) >= 0 && rank(lane) < rank(from) && rate(y) >= rate(x),
          );
      if (!found) continue;
      const [to, y] = found;
      const about = `flow ${flow.name}, step ${step.id}`;
      // A step that names a model is changed there: its `lane` wouldn't count.
      const key = whoModel(step) === undefined ? 'lane' : 'who';
      const cheaper = rank(to) < rank(from) ? 'the cheaper ' : '';
      out.push({
        id: idOf(`measured|${flow.name}|${step.id}|${from}|${to}`),
        kind: failing ? 'fails' : 'cheaper',
        sig: String(x.n + y.n),
        title: `${about}: use ${to}?`,
        why: `passed ${x.passed} of ${x.n} on ${from}, ${y.passed} of ${y.n} on ${cheaper}${to} (last ${MEASURED_DAYS} days)`,
        file: flow.file,
        edits: [{ file: flow.file, path: ['step', step.index, key], value: to }],
        done: `${about} now uses ${to}`,
      });
    }
  }
  return out;
}

function unusedNotes(facts: Facts): Suggestion[] {
  const min = facts.numbers.unusedDays;
  const days = (since: number): number => Math.floor((facts.now - since) / DAY_MS);
  const note = (
    key: string,
    name: string,
    lastStart: string | undefined,
    madeAt: number,
    verb: string,
    why: string,
    file: string,
  ): Suggestion[] => {
    const idle = days(lastStart === undefined ? madeAt : Date.parse(lastStart));
    if (idle < min || days(madeAt) < min) return [];
    return [
      {
        id: idOf(`unused|${key}`),
        kind: 'unused',
        sig: lastStart ?? 'never',
        title: `${name}: not ${verb} for ${idle} days`,
        why,
        file,
      },
    ];
  };
  return [
    ...facts.agents
      .filter((agent) => !agent.quiet)
      .flatMap((agent) =>
        note(
          agent.file,
          agent.name,
          agent.lastStart,
          agent.createdAt,
          'run',
          `to retire it (can't be taken back): \`${COMMAND} retire ${agent.kind} ${agent.name}\``,
          agent.file,
        ),
      ),
    ...facts.flows
      .filter((flow) => !flow.quiet)
      .flatMap((flow) =>
        note(
          flow.file,
          `flow ${flow.name}`,
          flow.lastStart,
          flow.changedAt,
          'started',
          `to remove it, delete ${flow.file} (\`${COMMAND} history ${flow.file}\` can bring it back)`,
          flow.file,
        ),
      ),
  ];
}

/** Every suggestion that holds, in the order of the kinds. */
export function findSuggestions(facts: Facts): Suggestion[] {
  const unused = unusedNotes(facts);
  // What is noted as never started gets nothing else.
  const idle = new Set(unused.map((one) => one.file));
  const models = modelSuggestions(facts);
  return [
    ...models.out,
    ...newToYou(facts),
    ...groupSuggestions(facts),
    ...fallbackSuggestions(facts),
    ...measuredSuggestions(facts, models.touched),
  ]
    .filter((one) => one.file === undefined || !idle.has(one.file))
    .concat(unused);
}
