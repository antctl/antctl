// The ledger's views and the activity feed (FR-12.21; P11 point 0.9 and phase 5): `ledger show
// <id>` one goal, plan version, task, run, request or message with its history rows; `ledger list
// goals|tasks|runs|requests` with `status`'s filters; `ledger feed` one line per history row as
// it's written, `--follow` to keep watching. Read from the caches and the history rows, which are
// stored redacted; a run's call (a desk's included) sees only what its lane's vendor may (ADR-0018
// point 3, P11 point 0.3), the rest counted as hidden.
import type { Command } from 'commander';
import { AppError, UsageError } from '../errors.js';
import {
  REQUEST_STATES,
  type GoalRow,
  type HistoryRow,
  type Origin,
  type Ledger,
  type RequestRow,
  type RunRow,
  type TaskRow,
} from '../ledger/ledger.js';
import { END_REASONS, GOAL_STATES, RUN_STATES } from '../ledger/states.js';
import { RESTRICTED_GOAL, visibleFor, type Visible } from '../ledger/visible.js';
import { COMMAND } from '../name.js';
import { filesLine } from '../history/project.js';
import { listOutputs } from '../outputs/outputs.js';
import type { CommandSpec } from './context.js';
import { filteredTaskLines, filteredTasks, sinceTime, type TaskFilters } from './goals-status.js';
import { MIN_PREFIX, shortId } from './ids.js';
import { formatRow, localTime } from './rows.js';
import { withLedger } from './open.js';
import { withReadLedger } from './read-ledger.js';
import { table } from './status.js';
import { runtimeMoves } from './task-result.js';

/** What `ledger show` can show. */
type Kind = 'goal' | 'plan' | 'task' | 'run' | 'request' | 'item' | 'message';

/** One thing `text` names: an id's end of 6 or more, or `<goal>@<n>` for a plan version. */
async function resolveAny(ledger: Ledger, text: string): Promise<{ kind: Kind; id: string }> {
  const given = text.trim().toLowerCase();
  const at = /^([0-9a-f-]+)@(\d+)$/.exec(given);
  const end = at ? at[1]! : given;
  if (end.length < MIN_PREFIX) {
    throw new UsageError(`give at least ${MIN_PREFIX} characters of an id, not "${text}"`);
  }
  if (at) {
    const goals = await ledger.idsEndingWith('goals', end);
    if (goals.length !== 1) throw new AppError(`there's no goal ${end}`);
    const version = (await ledger.planVersions(goals[0]!)).find(
      (one) => one.version === Number(at[2]),
    );
    if (!version) throw new AppError(`goal ${end} has no plan version ${at[2]}`);
    return { kind: 'plan', id: version.row };
  }
  const found: { kind: Kind; id: string }[] = [];
  const add = (kind: Kind, ids: string[]): void => {
    for (const id of ids) found.push({ kind, id });
  };
  add('goal', await ledger.idsEndingWith('goals', end));
  add('task', await ledger.idsEndingWith('tasks', end));
  add('run', await ledger.idsEndingWith('runs', end));
  add('request', await ledger.idsEndingWith('requests', end));
  add('item', await ledger.idsEndingWith('inbox', end));
  add('message', await ledger.messageIdsEndingWith(end));
  add('plan', await ledger.rowIdsEndingWith('plan.version', end));
  if (found.length === 0) {
    throw new AppError(`there's no goal, plan version, task, run, request or message ${text}`, {
      fix: `\`${COMMAND} ledger list goals\` and \`${COMMAND} ledger feed\` show ids`,
    });
  }
  if (found.length > 1) {
    throw new UsageError(
      `"${text}" ends more than one id: ${found.map((one) => `${one.kind} ${one.id}`).join(', ')}`,
      { fix: 'give more of the id' },
    );
  }
  return found[0]!;
}

const indent = (text: string): string[] => text.split('\n').map((line) => `  ${line}`);
const when = (iso: string | null): string => (iso === null ? '-' : localTime(iso));

function taskLine(task: TaskRow): string {
  return `${shortId(task.id)} ${task.title}: ${task.owner ?? 'no one'}, ${task.state}, on ${task.lane ?? 'no lane'}`;
}

function requestLine(request: RequestRow): string {
  return `${shortId(request.id)} ${request.state} from ${request.asker} to ${request.addressee}: ${request.question}`;
}

/** A run's line; `moved` is why it left the runtime it was to start in. */
function runLine(run: RunRow, moved?: string): string {
  return `${shortId(run.id)} ${run.kind}${run.agent ? ` of ${run.agent}` : ''} on ${run.lane}: ${run.endReason ?? run.state}, started ${when(run.startedAt)}${moved ? `; ${moved}` : ''}`;
}

/** A shown thing: its lines, and its data for `--json`. */
interface Shown {
  lines: string[];
  data: Record<string, unknown>;
}

function section(title: string, lines: string[]): string[] {
  return ['', `${title}:`, ...(lines.length > 0 ? lines.map((line) => `  ${line}`) : ['  none'])];
}

/** The project a thing belongs to, for the desk's filter. */
async function projectOf(ledger: Ledger, kind: Kind, id: string): Promise<string | null> {
  if (kind === 'goal') return (await ledger.goal(id))?.project ?? null;
  if (kind === 'task') return (await ledger.task(id))?.project ?? null;
  if (kind === 'run') {
    const run = await ledger.run(id);
    return run?.task ? ((await ledger.task(run.task))?.project ?? null) : null;
  }
  if (kind === 'request') {
    const request = await ledger.request(id);
    if (request?.task) return (await ledger.task(request.task))?.project ?? null;
    return request?.goal ? ((await ledger.goal(request.goal))?.project ?? null) : null;
  }
  if (kind === 'item') {
    const item = await ledger.inboxItem(id);
    if (item?.task) return (await ledger.task(item.task))?.project ?? null;
    return item?.goal ? ((await ledger.goal(item.goal))?.project ?? null) : null;
  }
  const row = await ledger.row(id).catch(() => undefined);
  return row?.project ?? null;
}

async function showGoal(ledger: Ledger, goal: GoalRow): Promise<Shown> {
  const plan = (await ledger.planVersions(goal.id)).at(-1) ?? null;
  const tasks = await ledger.tasks({ goal: goal.id });
  const ids = new Set(tasks.map((task) => task.id));
  const requests = (await ledger.requests()).filter(
    (request) => request.goal === goal.id || (request.task !== null && ids.has(request.task)),
  );
  return {
    lines: [
      `goal ${shortId(goal.id)} (${goal.id}): ${goal.text}`,
      `${goal.state}, priority ${goal.priority}${goal.project ? `, project ${goal.project}` : ''}, planned by ${goal.planner}, created by ${goal.creator} at ${when(goal.createdAt)}`,
      plan
        ? `plan version ${plan.version} by ${plan.by} at ${when(plan.at)} (\`${COMMAND} ledger show ${shortId(goal.id)}@${plan.version}\`)`
        : 'no plan yet',
      ...section('tasks', tasks.map(taskLine)),
      ...section('requests', requests.map(requestLine)),
    ],
    data: { goal, plan, tasks, requests },
  };
}

async function showTask(
  ledger: Ledger,
  home: string,
  task: TaskRow,
  visible: Visible,
): Promise<Shown> {
  const brief = (await ledger.brief(task.id))?.text ?? null;
  const runs = await ledger.runs(task.id);
  const reports = [];
  for (const run of runs) {
    const report = await ledger.report(run.id);
    if (report) reports.push(report);
  }
  const outputs = await listOutputs(ledger, home, visible, { task: task.id });
  const requests = await ledger.requests({ task: task.id });
  // Its worktrees, with their branches (the Goals view's selected task, P12 phase 9).
  const worktrees = (await ledger.worktrees())
    .filter((row) => row.task === task.id)
    .map((row) => ({
      path: row.path,
      kind: row.kind,
      branch: row.branch,
      base: row.base,
      createdAt: row.createdAt,
      removedAt: row.removedAt,
    }));
  const waits = [
    ...task.waitsFor.map((id) => `task ${shortId(id)}`),
    ...(task.blockedOn ? [`${task.blockedOn.kind} ${task.blockedOn.value}`] : []),
  ];
  const moved = await runtimeMoves(ledger, task.id);
  return {
    lines: [
      `task ${shortId(task.id)} (${task.id}): ${task.title}`,
      `${task.state}, owner ${task.owner ?? 'no one'}, assigned by ${task.assigner}, on ${task.lane ?? 'no lane'}${task.effort ? ` at ${task.effort}` : ''}`,
      `${task.goal ? `goal ${shortId(task.goal)}` : 'a test task'}${task.project ? `, project ${task.project}` : ''}${task.parent ? `, part of task ${shortId(task.parent)}` : ''}${task.kind ? `, kind ${task.kind}` : ''}`,
      ...(waits.length > 0 ? [`waits for ${waits.join(', ')}`] : []),
      '',
      'brief:',
      ...(brief === null ? ['  none'] : indent(brief.trimEnd())),
      ...section(
        'runs',
        runs.map((run) => runLine(run, moved.get(run.id))),
      ),
      ...section(
        'reports',
        reports.map(
          (report) =>
            `run ${shortId(report.run)} ${report.status ?? '?'}${report.by === COMMAND ? ` (report written by ${COMMAND})` : ''}: ${report.summary ?? ''}${report.unsure && report.unsure !== 'none' ? `; unsure: ${report.unsure}` : ''}${report.next && report.next !== 'none' ? `; next: ${report.next}` : ''}${report.files ? `; files changed: ${filesLine(report.files)}` : ''}`,
        ),
      ),
      ...section(
        'outputs',
        outputs.map(
          (output) =>
            `${output.type} ${output.value}${output.state === 'here' ? `  at ${output.where}` : output.state === 'gone' ? `  gone${output.gone ? `: ${output.gone}` : ''}` : ''}`,
        ),
      ),
      ...section('requests', requests.map(requestLine)),
      ...(worktrees.length === 0
        ? []
        : section(
            'worktrees',
            worktrees.map(
              (one) =>
                `${one.path}${one.branch ? `  branch ${one.branch}` : ''}${one.removedAt ? '  removed' : ''}`,
            ),
          )),
    ],
    // `report`: the last one, e.g. a done task's in the simple view (P16 phase 3).
    data: {
      task,
      brief,
      runs,
      reports,
      report: reports.at(-1) ?? null,
      outputs,
      requests,
      worktrees,
    },
  };
}

async function showRun(ledger: Ledger, run: RunRow): Promise<Shown> {
  const report = await ledger.report(run.id);
  const usage = await ledger.usage(run.id);
  return {
    lines: [
      `run ${shortId(run.id)} (${run.id}): a ${run.kind} run${run.agent ? ` of ${run.agent}` : ''}${run.task ? ` for task ${shortId(run.task)}` : ''}`,
      `on ${run.lane}${run.effort ? ` at ${run.effort}${run.effortUsed && run.effortUsed !== run.effort ? ` (used ${run.effortUsed})` : ''}` : ''}, ${run.state}${run.endReason ? ` (${run.endReason})` : ''}`,
      `started ${when(run.startedAt)}, ended ${when(run.endedAt)}${run.session ? `, session ${run.session}` : ''}${run.runtime ? `, ${run.runtime}` : ''}`,
      ...section(
        'report',
        report
          ? [
              `${report.status ?? '?'}: ${report.summary ?? ''}`,
              ...(report.by === COMMAND ? [`report written by ${COMMAND}`] : []),
              ...report.outputs.map((output) => `output ${output.type} ${output.value}`),
              // Added by the harness (P16 phase 2): what it changed in its project's folder.
              ...(report.files ? [`files changed: ${filesLine(report.files)}`] : []),
            ]
          : [],
      ),
      ...section(
        'usage',
        usage
          ? [
              `${usage.source}, ${Object.entries(usage.amounts)
                .map(([key, value]) => `${key} ${value}`)
                .join(', ')} (${usage.unit}, pool ${usage.pool})`,
            ]
          : [],
      ),
    ],
    data: { run, report: report ?? null, usage: usage ?? null },
  };
}

function showRequest(request: RequestRow): Shown {
  return {
    lines: [
      `request ${shortId(request.id)} (${request.id}): from ${request.asker} to ${request.addressee}, ${request.state}, ${request.priority}`,
      `${request.goal ? `goal ${shortId(request.goal)}` : 'no goal'}${request.task ? `, task ${shortId(request.task)}` : ''}, asked ${when(request.createdAt)}`,
      '',
      'question:',
      ...indent(request.question),
      ...(request.answer === null
        ? []
        : ['', `answer (by ${request.answeredBy ?? '?'}):`, ...indent(request.answer)]),
    ],
    data: { request },
  };
}

/** One thing with its history rows (FR-12.21). */
async function show(
  ledger: Ledger,
  home: string,
  visible: Visible,
  target: { kind: Kind; id: string },
): Promise<Shown> {
  const hidden = await visible.hide(await projectOf(ledger, target.kind, target.id));
  if (hidden) {
    const what =
      target.kind === 'goal' ? RESTRICTED_GOAL : `a ${target.kind} in a restricted project`;
    return {
      lines: [`${target.kind} ${shortId(target.id)}: ${what}`, ...visible.lines()],
      data: { kind: target.kind, id: target.id, hidden: visible.lines() },
    };
  }
  let shown: Shown;
  let about = [target.id];
  switch (target.kind) {
    case 'goal':
      shown = await showGoal(ledger, (await ledger.goal(target.id))!);
      break;
    case 'task':
      shown = await showTask(ledger, home, (await ledger.task(target.id))!, visible);
      break;
    case 'run':
      shown = await showRun(ledger, (await ledger.run(target.id))!);
      break;
    case 'request':
      shown = showRequest((await ledger.request(target.id))!);
      break;
    case 'item': {
      const item = (await ledger.inboxItem(target.id))!;
      const row = await ledger.row(item.about);
      about = [item.id, item.about];
      shown = {
        lines: [
          `${item.kind} ${shortId(item.id)} (${item.id}) for ${item.recipient} from ${item.sender}: ${item.state}, ${item.priority}`,
          `${item.goal ? `goal ${shortId(item.goal)}` : 'no goal'}${item.task ? `, task ${shortId(item.task)}` : ''}, ${when(item.createdAt)}`,
          ...section('about', row ? [formatRow(row)] : []),
        ],
        data: { item, about: row ?? null },
      };
      break;
    }
    case 'message': {
      const sent = (await ledger.history({ type: 'message.sent' })).find(
        (row) => (row.body as { message?: string }).message === target.id,
      );
      const body = (sent?.body ?? {}) as Record<string, unknown>;
      shown = {
        lines: [
          `message ${shortId(target.id)} (${target.id}) from ${sent?.actor ?? '?'} to ${String(body.to ?? '?')}, sent ${when(sent?.at ?? null)}`,
          '',
          'text:',
          ...indent(String(body.text ?? '')),
        ],
        data: { message: target.id, row: sent ?? null },
      };
      break;
    }
    case 'plan': {
      const row = (await ledger.row(target.id))!;
      const body = row.body as { goal: string; version: number };
      const plan = (await ledger.planVersions(body.goal)).find(
        (one) => one.version === body.version,
      )!;
      about = [];
      shown = {
        lines: [
          `plan version ${plan.version} of goal ${shortId(plan.goal)}, by ${plan.by} at ${when(plan.at)}${plan.why ? `: ${plan.why}` : ''}`,
          ...section(
            'tasks',
            Object.entries(plan.tasks).map(([key, id]) => `${key}: task ${shortId(id)}`),
          ),
          ...(plan.added.length > 0 ? [`added ${plan.added.join(', ')}`] : []),
          ...(plan.dropped.length > 0 ? [`dropped ${plan.dropped.join(', ')}`] : []),
          '',
          'plan:',
          ...indent(plan.text.trimEnd()),
          ...section('history', [formatRow(row)]),
        ],
        data: { plan, history: [row] },
      };
      break;
    }
  }
  if (about.length > 0) {
    const rows = await ledger.rowsAbout(about);
    shown.lines.push(...section('history', rows.map(formatRow)));
    shown.data = { kind: target.kind, ...shown.data, history: rows };
  } else {
    shown.data = { kind: target.kind, ...shown.data };
  }
  return shown;
}

const showCommand: CommandSpec = {
  name: 'show',
  // Only reads: a console view may read from it (ADR-0033 point 2).
  reads: true,
  sameForAll: true,
  summary: 'show one goal, plan version, task, run, request or message, with its history rows',
  needsHome: true,
  configure(command) {
    command.argument(
      '<id>',
      'its id, 6 or more of its last characters, or <goal>@<n> for a plan version',
    );
  },
  async run(ctx, args) {
    const shown = await withReadLedger(ctx, async (ledger) => {
      const visible = await visibleFor(ledger, ctx.home.dir);
      return show(ledger, ctx.home.dir, visible, await resolveAny(ledger, String(args[0])));
    });
    ctx.io.stdout(
      ctx.json
        ? `${JSON.stringify(shown.data, null, 2)}\n`
        : shown.lines.map((line) => `${line}\n`).join(''),
    );
  },
};

/**
 * A view's options with `--since` and `--type` too when `ledger` itself took them: Commander gives
 * an option both a command and its parent have to the parent when it comes after the view's name.
 */
function withParent(
  options: Record<string, unknown>,
  command: Command | undefined,
): Record<string, unknown> {
  const parent = command?.parent?.opts() ?? {};
  const out = { ...options };
  for (const key of ['since', 'type']) {
    if (out[key] === undefined && parent[key] !== undefined) out[key] = parent[key];
  }
  return out;
}

/** What `ledger list` lists. */
const LISTS = ['goals', 'tasks', 'runs', 'requests'] as const;
type ListKind = (typeof LISTS)[number];

interface ListOptions {
  goal?: string;
  person?: string;
  project?: string;
  state?: string;
  since?: string;
}

function checkStates(states: string[] | undefined, known: readonly string[], what: string): void {
  for (const state of states ?? []) {
    if (!known.includes(state)) {
      throw new UsageError(`"${state}" isn't a ${what} state`, {
        fix: `use one of ${known.join(', ')}`,
      });
    }
  }
}

/** The rows of `kind`, filtered as `status` filters tasks (FR-12.21, FR-12.17). */
async function list(
  ledger: Ledger,
  kind: ListKind,
  options: ListOptions,
  visible: Visible,
): Promise<{ lines: string[]; data: unknown[] }> {
  const goal =
    options.goal === undefined
      ? undefined
      : await (async () => {
          const ids = await ledger.idsEndingWith('goals', options.goal!.trim().toLowerCase());
          if (ids.length !== 1) throw new AppError(`there's no one goal ${options.goal}`);
          return ids[0]!;
        })();
  const states = options.state?.split(',').map((one) => one.trim());
  const since = options.since === undefined ? undefined : sinceTime(options.since);
  const person = options.person === undefined ? undefined : `person:${options.person}`;
  const tasks = new Map((await ledger.tasks()).map((task) => [task.id, task]));
  const projectOfTask = (id: string | null): string | null =>
    id === null ? null : (tasks.get(id)?.project ?? null);
  switch (kind) {
    case 'tasks': {
      const filters: TaskFilters = {};
      if (goal !== undefined) filters.goal = goal;
      if (options.person !== undefined) filters.person = options.person;
      if (options.project !== undefined) filters.project = options.project;
      if (states) filters.states = states;
      if (since !== undefined) filters.since = since;
      const shown = await filteredTasks(ledger, filters, visible);
      return { lines: filteredTaskLines(shown, table), data: shown };
    }
    case 'goals': {
      checkStates(states, GOAL_STATES, 'goal');
      const goals = (await ledger.goals()).filter(
        (one) =>
          (goal === undefined || one.id === goal) &&
          (person === undefined || one.planner === person || one.creator === person) &&
          (options.project === undefined || one.project === options.project) &&
          (!states || states.includes(one.state)) &&
          (since === undefined || one.updatedAt >= since),
      );
      const shown = await visible.filter(goals, (one) => one.project);
      return {
        lines:
          shown.length === 0
            ? ['no goals']
            : table([
                ['goal', 'state', 'priority', 'project', 'planner', 'text'],
                ...shown.map((one) => [
                  shortId(one.id),
                  one.state,
                  one.priority,
                  one.project ?? '-',
                  one.planner,
                  one.text.split('\n')[0]!,
                ]),
              ]),
        data: shown,
      };
    }
    case 'runs': {
      checkStates(states, [...RUN_STATES, ...END_REASONS], 'run');
      const runs = (await ledger.allRuns()).filter(
        (run) =>
          (goal === undefined || (run.task !== null && tasks.get(run.task)?.goal === goal)) &&
          (person === undefined || run.agent === person) &&
          (options.project === undefined || projectOfTask(run.task) === options.project) &&
          (!states || states.includes(run.state) || states.includes(run.endReason ?? '')) &&
          (since === undefined || run.startedAt >= since),
      );
      const shown = await visible.filter(runs, (run) => projectOfTask(run.task));
      return {
        lines:
          shown.length === 0
            ? ['no runs']
            : table([
                ['run', 'kind', 'agent', 'task', 'lane', 'state', 'started'],
                ...shown.map((run) => [
                  shortId(run.id),
                  run.kind,
                  run.agent ?? '-',
                  run.task === null ? '-' : shortId(run.task),
                  run.lane,
                  run.endReason ?? run.state,
                  when(run.startedAt),
                ]),
              ]),
        data: shown,
      };
    }
    case 'requests': {
      checkStates(states, REQUEST_STATES, 'request');
      const goals = new Map((await ledger.goals()).map((one) => [one.id, one]));
      const goalOf = (request: RequestRow): string | null =>
        request.goal ?? (request.task === null ? null : (tasks.get(request.task)?.goal ?? null));
      const projectOfRequest = (request: RequestRow): string | null =>
        projectOfTask(request.task) ?? goals.get(goalOf(request) ?? '')?.project ?? null;
      const requests = (await ledger.requests()).filter(
        (request) =>
          (goal === undefined || goalOf(request) === goal) &&
          (person === undefined || request.asker === person || request.addressee === person) &&
          (options.project === undefined || projectOfRequest(request) === options.project) &&
          (!states || states.includes(request.state)) &&
          (since === undefined || request.updatedAt >= since),
      );
      const shown = await visible.filter(requests, projectOfRequest);
      return {
        lines:
          shown.length === 0
            ? ['no requests']
            : table([
                ['request', 'state', 'from', 'to', 'task', 'question'],
                ...shown.map((request) => [
                  shortId(request.id),
                  request.state,
                  request.asker,
                  request.addressee,
                  request.task === null ? '-' : shortId(request.task),
                  request.question.split('\n')[0]!,
                ]),
              ]),
        data: shown,
      };
    }
  }
}

const listCommand: CommandSpec = {
  name: 'list',
  // Only reads: a console view may read from it (ADR-0033 point 2).
  reads: true,
  sameForAll: true,
  summary: "list goals, tasks, runs or requests, with status's filters",
  needsHome: true,
  configure(command) {
    command
      .argument('<what>', LISTS.join(' | '))
      .option('--goal <id>', "only this goal's")
      .option('--person <name>', "only this person's")
      .option('--project <name>', "only this project's")
      .option('--state <states>', 'only these states (comma-separated)')
      .option(
        '--since <time>',
        'only those changed since: an ISO time, 30m, 2h or 1d ago, or today',
      );
  },
  async run(ctx, args, given, command) {
    const options = withParent(given, command);
    const what = String(args[0]);
    if (!(LISTS as readonly string[]).includes(what)) {
      throw new UsageError(`"${what}" isn't something \`ledger list\` lists`, {
        fix: `use ${LISTS.join(', ')}`,
      });
    }
    const result = await withReadLedger(ctx, async (ledger) => {
      const visible = await visibleFor(ledger, ctx.home.dir);
      const listed = await list(ledger, what as ListKind, options as ListOptions, visible);
      return { ...listed, hidden: visible.lines() };
    });
    ctx.io.stdout(
      ctx.json
        ? `${JSON.stringify({ [what]: result.data, hidden: result.hidden }, null, 2)}\n`
        : [...result.lines, ...result.hidden].map((line) => `${line}\n`).join(''),
    );
  },
};

/** Rows shown by `ledger feed` with no `--since` (may change). */
export const FEED_LATEST = 20;
/** How many of the latest rows `ledger feed` with no `--since` looks through (may change). */
const FEED_SCAN = 5_000;
/** How often `ledger feed --follow` looks for new rows (may change). */
export const FEED_POLL_MS = 1_000;

/** `--type`'s glob as a test: `task.*` matches `task.moved`; no glob matches everything. */
export function typeMatcher(glob: string | undefined): (type: string) => boolean {
  if (glob === undefined) return () => true;
  const pattern = glob
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  const test = new RegExp(`^${pattern}$`, 'u');
  return (type) => test.test(type);
}

/** The ids a goal's rows name: the goal, its tasks, their runs and the requests about them. */
async function goalIds(ledger: Ledger, goal: string): Promise<Set<string>> {
  const ids = new Set([goal]);
  for (const task of await ledger.tasks({ goal })) {
    ids.add(task.id);
    for (const run of await ledger.runs(task.id)) ids.add(run.id);
  }
  for (const request of await ledger.requests()) {
    if (request.goal === goal || (request.task !== null && ids.has(request.task))) {
      ids.add(request.id);
    }
  }
  return ids;
}

/** True when a row's body names one of `ids`. */
function aboutAny(row: HistoryRow, ids: ReadonlySet<string>): boolean {
  const body = (row.body ?? {}) as Record<string, unknown>;
  return ['goal', 'task', 'run', 'request', 'id'].some(
    (key) => typeof body[key] === 'string' && ids.has(body[key]),
  );
}

/** The origins a row may have (ADR-0006, ADR-0018), for `--origin`. */
export const FEED_ORIGINS: readonly Origin[] = [
  'you',
  'local',
  'outside',
  'agent',
  'core',
  'external',
];

/**
 * The ids a person's or process's rows name: its runs, the tasks it owns and those tasks' runs;
 * with the actors of its runs (`run:<id>`).
 */
async function agentIds(
  ledger: Ledger,
  ref: string,
): Promise<{ ids: Set<string>; actors: Set<string> }> {
  const ids = new Set<string>();
  const actors = new Set<string>([ref]);
  const owned = new Set(
    (await ledger.tasks()).filter((task) => task.owner === ref).map((task) => task.id),
  );
  for (const id of owned) ids.add(id);
  for (const run of await ledger.allRuns()) {
    if (run.agent === ref || (run.task !== null && owned.has(run.task))) {
      ids.add(run.id);
      actors.add(`run:${run.id}`);
    }
  }
  return { ids, actors };
}

/** The ids a project's rows name: its goals, their tasks, their runs and requests. */
async function projectIds(ledger: Ledger, project: string): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const goal of await ledger.goals()) if (goal.project === project) ids.add(goal.id);
  const tasks = (await ledger.tasks()).filter(
    (task) => task.project === project || (task.goal !== null && ids.has(task.goal)),
  );
  for (const task of tasks) ids.add(task.id);
  for (const run of await ledger.allRuns())
    if (run.task !== null && ids.has(run.task)) ids.add(run.id);
  for (const request of await ledger.requests()) {
    if (
      (request.goal !== null && ids.has(request.goal)) ||
      (request.task !== null && ids.has(request.task))
    ) {
      ids.add(request.id);
    }
  }
  return ids;
}

export interface FeedOptions {
  since?: string;
  type?: string;
  goal?: string;
  /**
   * A person's or process's name (FR-12.21): rows its runs wrote, and rows about its runs and the
   * tasks it owns.
   */
  person?: string;
  /** A project's name: rows of the project, and about its goals, tasks, runs and requests. */
  project?: string;
  /** Rows with this origin (ADR-0018): `you`, `local`, `outside`, `agent`, `core` or `external`. */
  origin?: string;
  follow: boolean;
  json: boolean;
  out: (line: string) => void;
  signal?: AbortSignal;
  pollMs?: number;
}

/** Prints the feed (FR-12.21): the rows asked for, then, with `follow`, each new one as it comes. */
export async function feed(ledger: Ledger, home: string, options: FeedOptions): Promise<string[]> {
  const visible = await visibleFor(ledger, home);
  const matches = typeMatcher(options.type);
  const goal =
    options.goal === undefined
      ? undefined
      : await (async () => {
          const ids = await ledger.idsEndingWith('goals', options.goal!.trim().toLowerCase());
          if (ids.length !== 1) throw new AppError(`there's no one goal ${options.goal}`);
          return ids[0]!;
        })();
  if (
    options.origin !== undefined &&
    !(FEED_ORIGINS as readonly string[]).includes(options.origin)
  ) {
    throw new UsageError(`"${options.origin}" isn't an origin`, {
      fix: `use one of ${FEED_ORIGINS.join(', ')}`,
    });
  }
  const person =
    options.person === undefined
      ? undefined
      : await (async () => {
          const agent = await ledger.agent(options.person!);
          if (!agent) {
            throw new AppError(`there's no person or process "${options.person}"`, {
              fix: `see them with \`${COMMAND} status\``,
            });
          }
          return agent.ref;
        })();
  if (options.project !== undefined && !(await ledger.project(options.project))) {
    throw new AppError(`there's no project "${options.project}"`, {
      fix: `see the projects with \`${COMMAND} project list\``,
    });
  }
  /**
   * The rows of `rows` the options pick and the caller may see. The ids each filter names are
   * worked out again for each batch, so `--follow` picks up new tasks and runs.
   */
  const pick = async (rows: HistoryRow[]): Promise<HistoryRow[]> => {
    if (rows.length === 0) return [];
    const ids = goal === undefined ? undefined : await goalIds(ledger, goal);
    const own = person === undefined ? undefined : await agentIds(ledger, person);
    const ofProject =
      options.project === undefined ? undefined : await projectIds(ledger, options.project);
    const out: HistoryRow[] = [];
    for (const row of rows) {
      if (!matches(row.type)) continue;
      if (ids && !aboutAny(row, ids)) continue;
      if (options.origin !== undefined && row.origin !== options.origin) continue;
      if (own && !own.actors.has(row.actor) && !aboutAny(row, own.ids)) continue;
      if (ofProject && row.project !== options.project && !aboutAny(row, ofProject)) continue;
      if (await visible.hide(row.project)) continue;
      out.push(row);
    }
    return out;
  };
  const print = (rows: HistoryRow[]): void => {
    for (const row of rows) options.out(options.json ? JSON.stringify(row) : formatRow(row));
  };
  let place = await ledger.historyEnd();
  // From `--since`, or the latest few that match.
  const first =
    options.since === undefined
      ? (await pick(await ledger.history({ limit: FEED_SCAN }))).slice(-FEED_LATEST)
      : await pick(await ledger.history({ since: options.since }));
  // Without --follow, `--json` is one value, the rows (FR-15.27); following, one row per line.
  if (options.json && !options.follow) options.out(JSON.stringify(first));
  else print(first);
  while (options.follow && !options.signal?.aborted) {
    await sleep(options.pollMs ?? FEED_POLL_MS, options.signal);
    if (options.signal?.aborted) break;
    const next = await ledger.historyAfter(place);
    if (next.length === 0) continue;
    place = next.at(-1)!.place;
    print(await pick(next.map((one) => one.row)));
  }
  return visible.lines();
}

/** Waits `ms`, or less when `signal` ends it. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

const feedCommand: CommandSpec = {
  name: 'feed',
  // Only reads: a console view may read from it (ADR-0033 point 2).
  reads: (_args, options) => options.follow !== true,
  readsSpec: { unless: ['--follow'] },
  sameForAll: true,
  terminal: (_args, options) =>
    options.follow === true
      ? {
          kind: 'holds',
          hint: 'run it in your own terminal; without --follow it prints the feed once',
        }
      : undefined,
  summary: 'the activity feed: one line per history row, --follow to keep watching',
  needsHome: true,
  configure(command) {
    command
      .option(
        '--since <time>',
        'rows from this time on: a date or time, 30m, 2h or 7d ago, or today',
      )
      .option('--type <glob>', 'only rows of these types, e.g. task.* or goal.done')
      .option('--goal <id>', "only this goal's rows: its own, its tasks', runs' and requests'")
      .option(
        '--person <name>',
        "only this person's or process's rows: its runs' own, and those about its runs and tasks",
      )
      .option(
        '--project <name>',
        "only this project's rows: about its goals, tasks, runs and requests",
      )
      .option('--origin <origin>', `only rows of this origin: ${FEED_ORIGINS.join(', ')}`)
      .option('--follow', 'keep watching and print each new row as it is written')
      .addHelpText(
        'after',
        `\nExamples:\n  ${COMMAND} ledger feed --person reviewer --origin agent\n  ${COMMAND} ledger feed --project acme --since 1d\n  ${COMMAND} ledger feed --follow --person coder`,
      );
  },
  async run(ctx, _args, given, command) {
    const options = withParent(given, command);
    const stop = new AbortController();
    const unlisten = options.follow ? ctx.io.signals?.(() => stop.abort()) : undefined;
    try {
      const hidden = await withLedger(
        ctx,
        (ledger) =>
          feed(ledger, ctx.home.dir, {
            ...(options.since === undefined ? {} : { since: sinceTime(String(options.since)) }),
            ...(options.type === undefined ? {} : { type: String(options.type) }),
            ...(options.goal === undefined ? {} : { goal: String(options.goal) }),
            ...(options.person === undefined ? {} : { person: String(options.person) }),
            ...(options.project === undefined ? {} : { project: String(options.project) }),
            ...(options.origin === undefined ? {} : { origin: String(options.origin) }),
            follow: options.follow === true,
            json: ctx.json,
            out: (line) => ctx.io.stdout(`${line}\n`),
            signal: stop.signal,
          }),
        { snapshot: false },
      );
      for (const line of hidden) ctx.io.stderr(`${line}\n`);
    } finally {
      unlisten?.();
    }
  },
};

/** `ledger show`, `list` and `feed`. */
export const VIEW_COMMANDS: CommandSpec[] = [showCommand, listCommand, feedCommand];
