// `antctl stats [--tokens]` (FR-13.14, FR-13.17; ADR-0030 point 11, ADR-0008 point 8; P10 point
// 0.14 and phase 5). `stats` shows the scorecard of the final tasks since `--since` (30 days by
// default), grouped by lane, effort, person and kind, or by `--by` any of those and project; the
// filters `--lane`, `--person`, `--kind`, `--project` and `--goal`; and a line per agent with its
// latest start-up context size. `--tokens` shows usage per lane, person, goal and pool: tokens the
// tool reported and antctl's estimates apart, weighted units, each window's share antctl used,
// the money figure a tool reports labelled as its own, and each pool's learned values with the
// observations behind them and the values you set that learning disagrees with. Read-only, open
// to anyone.
import { UsageError } from '../errors.js';
import { readLanes, type LanesFile } from '../lanes/lanes-file.js';
import { QUOTA_EVENTS, type Ledger, type ScoreFact } from '../ledger/ledger.js';
import { COMMAND, PRODUCT_NAME } from '../name.js';
import type { WindowState } from '../quota/windows.js';
import {
  COST_HEADER,
  amount,
  costCells,
  costGroups,
  tokensPerModel,
  personOf,
  planShareLine,
  type CostEntry,
  type CostGroup,
  type CostGrouping,
} from '../scorecard/cost.js';
import {
  DEFAULT_GROUPING,
  GROUPINGS,
  NONE,
  scorecard,
  valueOf,
  type Grouping,
  type ScoreGroup,
  checkCounts,
  type CheckCounts,
} from '../scorecard/scorecard.js';
import { tokensText } from '../scorecard/tokens.js';
import type { Settings } from '../settings/settings.js';
import type { CommandSpec, Context } from './context.js';
import { sinceTime } from './since.js';
import { resolveId, shortId } from './ids.js';
import { withReadLedger } from './read-ledger.js';
import { localTime } from './rows.js';
import { table } from './status.js';

/** `--since` when none is given (P10 point 0.14). */
export const DEFAULT_SINCE = '30d';

interface StatsOptions {
  tokens?: boolean;
  full?: boolean;
  by?: string;
  since?: string;
  lane?: string;
  person?: string;
  kind?: string;
  project?: string;
  goal?: string;
}

/** The filters, as given; `goal` resolved to its id. */
interface Filters {
  lane?: string | undefined;
  person?: string | undefined;
  kind?: string | undefined;
  project?: string | undefined;
  goal?: string | undefined;
}

/** `--by lane,kind` (or repeated words) as groupings, in the order given. */
export function parseGrouping(text: string | undefined): Grouping[] {
  if (text === undefined) return [...DEFAULT_GROUPING];
  const words = text
    .split(/[\s,]+/)
    .map((word) => word.trim())
    .filter(Boolean);
  if (words.length === 0) throw new UsageError('--by needs at least one grouping');
  for (const word of words) {
    if (!(GROUPINGS as readonly string[]).includes(word)) {
      throw new UsageError(`can't group by "${word}"`, {
        fix: `use one or more of ${GROUPINGS.join(', ')}, e.g. --by lane,kind`,
      });
    }
  }
  return [...new Set(words as Grouping[])];
}

/** True when `value` (an agent ref, or a desk or test run's kind) is the person asked for. */
function samePerson(value: string, asked: string): boolean {
  return value === asked || value.endsWith(`:${asked}`);
}

function keepFact(fact: ScoreFact, filters: Filters): boolean {
  if (filters.lane !== undefined && fact.lane !== filters.lane) return false;
  if (filters.person !== undefined && !samePerson(fact.person, filters.person)) return false;
  if (filters.kind !== undefined && valueOf(fact, 'kind') !== filters.kind) return false;
  if (filters.project !== undefined && valueOf(fact, 'project') !== filters.project) return false;
  if (filters.goal !== undefined && fact.goal !== filters.goal) return false;
  return true;
}

function keepEntry(entry: CostEntry, filters: Filters): boolean {
  if (filters.lane !== undefined && entry.lane !== filters.lane) return false;
  if (filters.person !== undefined && !samePerson(personOf(entry), filters.person)) return false;
  if (filters.kind !== undefined && (entry.taskKind ?? NONE) !== filters.kind) return false;
  if (filters.project !== undefined && (entry.project ?? NONE) !== filters.project) return false;
  if (filters.goal !== undefined && entry.goal !== filters.goal) return false;
  return true;
}

/** A time in ms as `1h 5m`, `3m 20s` or `12s`. */
export function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

const percent = (share: number): string => `${Math.round(share * 100)}%`;

/** A start-up context's size per agent (ADR-0008 point 8): its latest run's. */
interface ContextSize {
  agent: string;
  tokens: number | null;
  at: string | null;
  run: string | null;
  overSoftLimit: boolean;
}

async function contextSizes(
  ledger: Ledger,
  settings: Settings,
  filters: Filters,
): Promise<ContextSize[]> {
  const sizes: ContextSize[] = [];
  for (const agent of await ledger.agents()) {
    if (agent.retiredAt !== null) continue;
    if (filters.person !== undefined && !samePerson(agent.ref, filters.person)) continue;
    const latest = await ledger.latestContext(agent.ref);
    sizes.push({
      agent: agent.ref,
      tokens: latest?.size.tokens ?? null,
      at: latest?.at ?? null,
      run: latest?.run ?? null,
      overSoftLimit: (latest?.size.tokens ?? 0) > settings.context.softLimitTokens,
    });
  }
  return sizes;
}

function contextLines(sizes: readonly ContextSize[], settings: Settings): string[] {
  if (sizes.length === 0) return [];
  return [
    '',
    "start-up context, each agent's latest:",
    ...table(
      sizes.map((size) => [
        `  ${size.agent}`,
        size.tokens === null
          ? 'no run yet'
          : `${amount(size.tokens)} tokens${size.overSoftLimit ? ` (over the soft limit of ${amount(settings.context.softLimitTokens)})` : ''}`,
        size.at === null ? '' : `${localTime(size.at)}, run ${shortId(size.run!)}`,
      ]),
    ),
  ];
}

/** How much of the finished work was checked, one line (P71); a flow has its own checks. */
function checkLines(checks: CheckCounts): string[] {
  const { passed, failed, notChecked, noReport, fileMissing } = checks;
  if (passed + failed + notChecked === 0) return [];
  const odd = [
    ...(noReport > 0 ? [`${noReport} without a report from the agent`] : []),
    ...(fileMissing > 0 ? [`${fileMissing} with a file missing`] : []),
  ];
  return [
    '',
    `checked: ${passed} passed, ${failed} failed, ${notChecked} not checked${odd.length > 0 ? `; ${odd.join(', ')}` : ''} (jobs outside flows)`,
  ];
}

function scoreLines(groups: readonly ScoreGroup[], by: readonly Grouping[]): string[] {
  if (groups.length === 0) return ['no final task in this span'];
  const header = [
    ...by,
    'tasks',
    'passed',
    'pass rate',
    'failed reports',
    'changes asked',
    'redos',
    'stuck',
    'interrupted',
    'time',
    'tokens',
  ];
  return table([
    header,
    ...groups.map((group) => [
      ...by.map((one) => group.key[one] ?? NONE),
      String(group.tasks),
      String(group.passed),
      percent(group.passRate),
      String(group.failed),
      String(group.changes),
      String(group.redos),
      String(group.stuck),
      String(group.interrupted),
      duration(group.ms),
      group.quota > 0 ? tokensText(group.quota) : '-',
    ]),
  ]);
}

/** A window's line in the cost view: the share antctl used, and the tool's own report. */
function windowLine(window: WindowState): string {
  const used =
    window.size === undefined
      ? `${PRODUCT_NAME} used ${amount(window.counted)} weighted, size unknown`
      : `${PRODUCT_NAME} used ${percent(window.counted / window.size)} of ${amount(window.size)}`;
  const reported = window.reported
    ? `; the tool reported ${percent(window.reported.used)} at ${localTime(new Date(window.reported.at).toISOString())}`
    : '';
  const now = window.known ? `; ${percent(window.used)} used now` : '';
  return `${window.name}: ${used}${reported}${now}`;
}

/** A learned value's key as people read it: `weight:codex/luna` is "weight of codex/luna". */
function keyText(key: string): string {
  return key.replace(':', ' of ');
}

interface PoolCost {
  pool: string;
  usage: CostGroup | null;
  windows: { line: string; name: string; used: number; known: boolean; size: number | null }[];
  learned: {
    key: string;
    value: unknown;
    previous: unknown;
    at: string;
    observations: number;
  }[];
  observations: number;
  yours: { key: string; learned: number; yours: number }[];
}

async function poolCosts(
  ctx: Context,
  ledger: Ledger,
  lanes: LanesFile,
  pools: readonly string[],
  groups: readonly CostGroup[],
  settings: Settings,
): Promise<PoolCost[]> {
  // The quota code loads only for `--tokens` (P20 phase 2).
  const { readPoolViews } = await import('../quota/windows.js');
  const { yoursAgainstLearned } = await import('../quota/observe.js');
  const views = await readPoolViews(ledger, lanes, Date.now(), pools);
  const out: PoolCost[] = [];
  for (const pool of pools) {
    const learnedRows = await ledger.poolRows(pool, [QUOTA_EVENTS.learned]);
    const latest = new Map<string, PoolCost['learned'][number]>();
    for (const row of learnedRows) {
      const body = row.body as Record<string, unknown>;
      if (typeof body.key !== 'string') continue;
      latest.set(body.key, {
        key: body.key,
        value: body.value ?? null,
        previous: body.previous ?? null,
        at: row.at,
        observations: Array.isArray(body.observations) ? body.observations.length : 0,
      });
    }
    out.push({
      pool,
      usage: groups.find((group) => group.key === pool) ?? null,
      windows: (views.get(pool)?.windows ?? []).map((window) => ({
        line: windowLine(window),
        name: window.name,
        used: window.used,
        known: window.known,
        size: window.size ?? null,
      })),
      learned: [...latest.values()],
      observations: (await ledger.poolRows(pool, [QUOTA_EVENTS.observation])).length,
      yours: await yoursAgainstLearned({ ledger, home: ctx.home.dir, settings }, pool),
    });
  }
  return out;
}

function poolLines(pools: readonly PoolCost[]): string[] {
  const lines: string[] = [];
  for (const pool of pools) {
    lines.push('', `pool ${pool.pool}:`);
    for (const window of pool.windows) lines.push(`  ${window.line}`);
    for (const one of pool.learned) {
      if (one.value === null) {
        lines.push(
          `  took back ${keyText(one.key)}: ${String(one.previous)} was too small (${localTime(one.at)})`,
        );
        continue;
      }
      lines.push(
        `  learned ${keyText(one.key)}: ${String(one.value)} (${localTime(one.at)}, from ${one.observations} observation${one.observations === 1 ? '' : 's'}${one.previous === null ? '' : `; was ${String(one.previous)}`})`,
      );
    }
    for (const one of pool.yours) {
      lines.push(`  ${keyText(one.key)}: learned ${one.learned}, yours ${one.yours} (yours stays)`);
    }
    lines.push(`  ${pool.observations} observation${pool.observations === 1 ? '' : 's'} recorded`);
  }
  return lines;
}

/**
 * The compact `stats --tokens` (P30 point 5, P38 point 9): tokens per model, and the plan's share
 * labelled as the plan's. The split, weighted units and the pools' learned values are behind `--full`.
 */
async function compactCost(
  ctx: Context,
  ledger: Ledger,
  since: string,
  filters: Filters,
): Promise<{ lines: string[]; json: unknown }> {
  const { file: lanes } = await readLanes(ctx.home.dir);
  const entries = (await ledger.usageSince(since)).filter((entry) => keepEntry(entry, filters));
  const lines = [`tokens used since ${localTime(since)}:`];
  const perLane = costGroups(entries, 'lane', lanes);
  const rows = tokensPerModel(perLane);
  if (entries.length === 0) lines.push('no usage recorded in this span');
  else {
    lines.push(...table([['model', 'runs', 'tokens'], ...rows]).map((line) => `  ${line}`));
  }
  const { readPoolViews, poolNames } = await import('../quota/windows.js');
  const names = poolNames(lanes, (await ledger.poolWindows()).keys());
  const views = await readPoolViews(ledger, lanes, Date.now(), names);
  const plans: string[] = [];
  for (const [pool, view] of views) {
    const week = view.windows.find(
      (one) => one.reported !== null && (one.period === 'weekly' || one.name === 'seven_day'),
    );
    if (week) plans.push(planShareLine({ pool, used: week.used }));
  }
  if (plans.length > 0) lines.push('', ...plans);
  lines.push('', `\`${COMMAND} stats --tokens --full\` adds the split and each plan's windows.`);
  return { lines, json: { since, models: rows, plans } };
}

async function cost(
  ctx: Context,
  ledger: Ledger,
  since: string,
  filters: Filters,
  full: boolean,
): Promise<{ lines: string[]; json: unknown }> {
  if (!full) return compactCost(ctx, ledger, since, filters);
  const settings = await ctx.settings();
  const { file: lanes } = await readLanes(ctx.home.dir);
  const entries = (await ledger.usageSince(since)).filter((entry) => keepEntry(entry, filters));
  const goals = new Map((await ledger.goals()).map((goal) => [goal.id, goal.text]));
  const goalLabel = (key: string): string =>
    goals.has(key) ? `${shortId(key)} (${goals.get(key)!.split('\n')[0]!.slice(0, 40)})` : key;
  const by = (grouping: CostGrouping): CostGroup[] => costGroups(entries, grouping, lanes);
  const views = { lane: by('lane'), person: by('person'), goal: by('goal'), pool: by('pool') };
  const filtered = Object.values(filters).some((value) => value !== undefined);
  const { poolNames } = await import('../quota/windows.js');
  const pools = filtered
    ? views.pool.map((group) => group.key)
    : poolNames(lanes, (await ledger.poolWindows()).keys());
  const poolCost = await poolCosts(ctx, ledger, lanes, pools, views.pool, settings);
  const lines = [`tokens used since ${localTime(since)}:`];
  if (entries.length === 0) lines.push('no usage recorded in this span');
  else {
    for (const grouping of ['lane', 'person', 'goal', 'pool'] as const) {
      lines.push(
        '',
        `by ${grouping}:`,
        ...table([
          [grouping, ...COST_HEADER],
          ...views[grouping].map((group) =>
            costCells(grouping === 'goal' ? { ...group, key: goalLabel(group.key) } : group),
          ),
        ]).map((line) => `  ${line}`),
      );
    }
    lines.push(
      '',
      `Estimated tokens are ${PRODUCT_NAME}'s count where the tool reports none; "runs only" counts runs with no count at all. New tokens are input and cache writes, cached are cache reads.`,
      `The main session's usage is counted under goal "desk" and person "desk" once the main session has ended.`,
    );
  }
  lines.push(...poolLines(poolCost));
  return {
    lines,
    json: {
      since,
      lanes: views.lane,
      persons: views.person,
      goals: views.goal,
      pools: poolCost,
    },
  };
}

async function run(ctx: Context, options: StatsOptions): Promise<void> {
  const by = parseGrouping(options.by);
  const tokens = options.tokens === true;
  if (tokens && options.by !== undefined) {
    throw new UsageError(
      '--tokens shows every grouping (lane, person, goal and pool); leave --by out',
    );
  }
  const since = sinceTime(options.since ?? DEFAULT_SINCE);
  const settings = await ctx.settings();
  const { lines, json } = await withReadLedger(ctx, async (ledger) => {
    const filters: Filters = {
      lane: options.lane,
      person: options.person,
      kind: options.kind,
      project: options.project,
      goal: options.goal === undefined ? undefined : await resolveId(ledger, 'goal', options.goal),
    };
    if (tokens) return cost(ctx, ledger, since, filters, options.full === true);
    const facts = (await ledger.scoreFacts({ since })).filter((fact) => keepFact(fact, filters));
    const groups = scorecard(facts, by);
    const checks = checkCounts(facts);
    const sizes = await contextSizes(ledger, settings, filters);
    return {
      lines: [
        `scorecard: final tasks since ${localTime(since)}, by ${by.join(', ')}`,
        ...scoreLines(groups, by),
        ...checkLines(checks),
        ...contextLines(sizes, settings),
        '',
        `A task passes when it's done and you didn't rate it bad; rate one with \`${COMMAND} rate <task> good|bad\`. Tokens: \`${COMMAND} stats --tokens\`.`,
      ],
      json: { since, by, groups, checks, contexts: sizes },
    };
  });
  ctx.io.stdout(
    ctx.json ? `${JSON.stringify(json, null, 2)}\n` : lines.map((line) => `${line}\n`).join(''),
  );
}

export const statsCommand: CommandSpec = {
  name: 'stats',
  // Only reads.
  reads: true,
  sameForAll: true,
  summary: 'the scorecard per model, effort, person and kind; --tokens: the tokens used, per model',
  needsHome: true,
  configure(command) {
    command
      .option('--tokens', 'tokens used per lane, person, goal and pool, and what each pool learned')
      .option('--full', 'with --tokens: add the split, the weighted units and each pool in detail')
      .option('--by <groupings>', `group by any of ${GROUPINGS.join(', ')} (e.g. lane,kind)`)
      .option('--since <time>', `from this time, a span ago, or today (default ${DEFAULT_SINCE})`)
      .option('--lane <lane>', 'only this lane')
      .option('--person <name>', 'only this person or process')
      .option('--kind <kind>', `only this kind of task (${NONE} for tasks with none)`)
      .option('--project <project>', `only this project (${NONE} for none)`)
      .option('--goal <id>', 'only this goal');
  },
  async run(ctx, _args, options) {
    await run(ctx, options as StatsOptions);
  },
};
