// `antctl inbox [dismiss <id>]` (FR-12.20, FR-10.20, FR-10.21; ADR-0024): from outside every run,
// your inbox; from a run, its own agent's. Urgent first, then by time; each item with its kind,
// priority, sender, what it says and how to answer it. Any item but an open request can be
// dismissed by its recipient: bookkeeping hides it, and its row stays. A notice and the report
// for the same event show as one item (R05 M8); `--json` gives each item's actions for a screen's
// buttons and words without commands to type (R05 M10), and the command line's own in `command`.
import { RefusedError, UsageError } from '../errors.js';
import { plainText } from '../files/text.js';
import {
  CHOICES_IN,
  GOAL_EVENTS,
  type InboxItem,
  type Ledger,
  type Recipient,
  type TaskChoice,
} from '../ledger/ledger.js';
import { projectOfItem, visibleFor } from '../ledger/visible.js';
import {
  fixCommands,
  mergeStandings,
  type Standing as Merge,
  type StandingLookup,
} from '../merge/state.js';
import { COMMAND } from '../name.js';
import { DEFAULT_SETTINGS, type Settings } from '../settings/settings.js';
import { askedById, askedOf } from './asked.js';
import type { CommandSpec, Context } from './context.js';
import { resolveId, shortId } from './ids.js';
import { withReadLedger } from './read-ledger.js';

/** The first line of `text`, at most `max` characters; a command in it that doesn't fit whole is left out. */
export function firstLine(text: string, max = 160): string {
  const line = text.trim().split(/\r?\n/)[0] ?? '';
  if (line.length <= max) return line;
  const cut = line.slice(0, max - 1);
  // After an odd number of backticks the cut is inside a command, when the last one is closed later.
  const open = cut.split('`').length % 2 === 0 && line.includes('`', cut.length);
  const before = open ? cut.slice(0, cut.lastIndexOf('`')).replace(/[\s,;:(]+$/, '') : cut;
  return `${before === '' ? cut : before}…`;
}

/**
 * What an item says, from the row it's about. A `failed` report whose task has failed
 * `[runs] failures_to_move_up` times on that lane at that effort says to move it up, with the
 * scorecard's effort hints for its kind (FR-13.02, P10 points 0.8 and 0.11).
 */
export async function itemText(
  ledger: Ledger,
  item: InboxItem,
  rules: Pick<Settings, 'runs' | 'scorecard'> = DEFAULT_SETTINGS,
  options: { commands?: boolean; merges?: StandingLookup } = {},
): Promise<string> {
  if (item.request !== null && (item.kind === 'request' || item.kind === 'answer')) {
    const request = await ledger.request(item.request);
    if (request) {
      if (item.kind !== 'request') return request.answer ?? '';
      return (await askedOf(ledger, request)).said;
    }
  }
  const about = await ledger.row(item.about);
  const body = (about?.body ?? {}) as Record<string, unknown>;
  const text = (key: string): string => (typeof body[key] === 'string' ? body[key] : '');
  // A new goal for its planner (FR-09.22): what it is, and for a command line how to plan it.
  if (about?.type === GOAL_EVENTS.created) {
    const goal = shortId(text('goal'));
    const how =
      options.commands === false
        ? ''
        : ` (write its plan with \`${COMMAND} plan ${goal} --file <plan.toml>\`)`;
    return `new goal ${goal} for you to plan: ${text('text')}${how}`;
  }
  switch (item.kind) {
    case 'message':
    case 'escalation':
      return text('text');
    case 'report': {
      // A report antctl wrote from the run's work says so (P19 point 10).
      const end = text('run') ? await ledger.runEndBody(text('run')) : undefined;
      const { notSavedIn, notSavedWords, unsavedReposIn } = await import('../reports/saved.js');
      const lost = notSavedIn(end);
      const repos = unsavedReposIn(end)
        .map((line) => `; ${line}`)
        .join('');
      const said = `${text('status')}${lost ? `, ${notSavedWords(lost)}` : ''}: ${text('summary')}${body.by === COMMAND ? ` (report written by ${COMMAND})` : ''}${repos}`;
      const run =
        text('status') === 'failed' && text('run') ? await ledger.run(text('run')) : undefined;
      if (!run || !item.task) return said;
      // The scorecard code loads only for a failed report (P20 phase 2).
      const { moveUpLine, moveUpHints } = await import('../runs/escalation.js');
      const line = await moveUpLine(
        ledger,
        item.task,
        run.lane,
        run.effort,
        rules.runs.failuresToMoveUp,
      );
      if (!line) return said;
      const hints = await moveUpHints(ledger, item.task, rules.scorecard.streak);
      return `${said} (${[line, ...hints].join('; ')})`;
    }
    default:
      if (typeof body.outcome === 'string') return `outcome: ${body.outcome}`;
      if (body.entity === 'task') {
        // What is true now: a finished task isn't shown as the blocked it was.
        const now = (await ledger.task(text('id')))?.state;
        if (now !== undefined && now !== text('to')) return `task ${shortId(text('id'))} is ${now}`;
        const why = text('why') || text('cause');
        return `task ${shortId(text('id'))} is ${text('to')}${why ? ` (${why})` : ''}`;
      }
      if (about?.type === 'merge.done') {
        const commit = text('commit').slice(0, 12);
        const main = text('main') || 'main';
        // The merge may have been undone since (P30 point 2): the notice says what is true now.
        const merges = options.merges ?? mergeStandings(ledger);
        const now = item.task === null ? undefined : await merges(item.task);
        // One whose fix was merged since is back in.
        if (now?.state === 'undone' && now.fixedBy?.state !== 'merged') {
          return `merge undone: ${commit || 'the commit'} is out of ${main} again`;
        }
        return `merged ${commit || 'commit'} into ${main}`;
      }
      if (about?.type === 'merge.undone') {
        const commit = text('commit').slice(0, 12);
        return `undid merge ${commit || 'commit'}`;
      }
      return (
        text('why') || text('text') || (about?.type ? about.type.replace(/\./g, ' ') : 'update')
      );
  }
}

/**
 * True when `task`'s work is merged now: a merge row for it that no later undo follows (P19
 * point 4), or for its fix's, so a screen doesn't offer to merge what's merged.
 */
export async function taskMerged(
  ledger: Ledger,
  task: string,
  merges: StandingLookup = mergeStandings(ledger),
): Promise<boolean> {
  const { state, fixedBy } = await merges(task);
  return state === 'merged' || fixedBy?.state === 'merged';
}

/**
 * Where an item stands (P30 point 2): `needs-you` when it waits for a decision or an answer (an open
 * request, a question or message, a held task's report, a goal to plan); `finished` when it only
 * tells of work that ended (a report or notice of a done, failed or dropped task); `note` for an
 * alert, which tells you something went wrong and waits for nothing (FR-12.36); `cleared` when a
 * merge of its task answered it (a report or notice of merged work).
 *
 * Only an agent waiting on you now needs you: an open request or question, or a task whose agent
 * asked and waits for the answer. Work that ended and wants a decision (stopped short, blocked, an
 * escalation) is `to-decide`: whoever started it decides (the session or agent that gave it out,
 * which `wait` tells), and you can too; it never raises "waits for you".
 */
export type Standing = 'needs-you' | 'to-decide' | 'note' | 'finished' | 'cleared';

export async function standingOf(
  ledger: Ledger,
  item: InboxItem,
  /** The merge states, when the caller goes through a list of items. */
  merges?: StandingLookup,
): Promise<Standing> {
  if (item.kind === 'request') {
    const request = item.request === null ? undefined : await ledger.request(item.request);
    // A question to the agent that started the asker isn't the main session's to answer (P38).
    return request && (request.state !== 'open' || request.toTask !== null)
      ? 'finished'
      : 'needs-you';
  }
  if (item.kind === 'escalation') {
    const task = item.task === null ? undefined : await ledger.task(item.task);
    return task && !CHOICES_IN[task.state]?.length ? 'finished' : 'to-decide';
  }
  if (item.kind === 'alert') return 'note';
  if (item.kind !== 'report' && item.kind !== 'notice') return 'needs-you';
  if ((await ledger.row(item.about))?.type === GOAL_EVENTS.created) return 'needs-you';
  if (item.task === null) return 'finished';
  const task = await ledger.task(item.task);
  if (!task) return 'finished';
  if (task.state === 'done' && (await taskMerged(ledger, task.id, merges))) return 'cleared';
  const choices = CHOICES_IN[task.state];
  if (task.state === 'waiting-decision') {
    const open = (await ledger.requests({ task: task.id, state: 'open' })).at(0);
    return open && open.toTask !== null ? 'finished' : 'needs-you';
  }
  return choices && choices.length > 0 ? 'to-decide' : 'finished';
}

/** Your items, in the inbox's order, each with where it stands. */
export async function inboxStandings(
  ledger: Ledger,
  items?: readonly InboxItem[],
): Promise<{ item: InboxItem; standing: Standing }[]> {
  const merges = mergeStandings(ledger);
  const out: { item: InboxItem; standing: Standing }[] = [];
  for (const item of items ?? (await ledger.inbox('you'))) {
    out.push({ item, standing: await standingOf(ledger, item, merges) });
  }
  return out;
}

/** How many of `items` wait for you, and how many are notes. */
export function countStandings(items: readonly { standing: Standing }[]): {
  needsYou: number;
  notes: number;
} {
  const counts = { needsYou: 0, notes: 0 };
  for (const { standing } of items) {
    if (standing === 'needs-you') counts.needsYou += 1;
    else if (standing === 'note') counts.notes += 1;
  }
  return counts;
}

/**
 * How to act on an item, tailored to the task's actual state (R06 M3); `merged` is true when its
 * task's work is merged already, which leaves out the merge (P19 point 4); with `fixedBy`, the job
 * that fixes its task, the merge offered is that one's.
 */
export function howToAnswer(
  item: InboxItem,
  taskState?: string,
  merged = false,
  hasWork = true,
  fixedBy?: Merge['fixedBy'],
): string {
  const id = shortId(item.id);
  if (item.kind === 'request' && item.request !== null) {
    return `${COMMAND} answer ${shortId(item.request)} "<answer>"`;
  }
  // A message from a run with no agent (a bare run's `run:<id>`) is answered to that run.
  if (item.kind === 'message' && item.byRun !== null && item.sender.startsWith('run:')) {
    return `${COMMAND} message --run ${shortId(item.byRun)} "<reply>", then ${COMMAND} inbox dismiss ${id}`;
  }
  if (item.kind === 'message' && item.sender !== 'core' && !item.sender.startsWith('run:')) {
    // A message from a run can be answered to that run (P33 point 3).
    const toRun =
      item.byRun === null ? '' : `, or ${COMMAND} message --run ${shortId(item.byRun)} "<reply>"`;
    return `${COMMAND} message ${item.sender} "<reply>"${toRun}, then ${COMMAND} inbox dismiss ${id}`;
  }
  if (item.task !== null && item.kind !== 'answer') {
    const choices =
      taskState !== undefined
        ? CHOICES_IN[taskState as keyof typeof CHOICES_IN]
        : ['retry', 'accept', 'fail', 'drop'];
    if (choices && choices.length > 0) {
      // Deciding on the task clears its items (FR-12.20); dismiss is for an item with no decision.
      return `${COMMAND} task ${shortId(item.task)} ${choices.join('|')} (clears this item), or ${COMMAND} inbox dismiss ${id}`;
    }
    // A task that changed no files has nothing to diff or merge.
    if (taskState === 'done' && !hasWork) return `${COMMAND} inbox dismiss ${id}`;
    if (taskState === 'done' && merged) {
      return `${COMMAND} diff ${shortId(item.task)}, or ${COMMAND} inbox dismiss ${id}`;
    }
    if (taskState === 'done' && fixedBy) {
      const by = shortId(fixedBy.task);
      const { go, drop } = fixCommands(fixedBy);
      const next = fixedBy.done
        ? `${COMMAND} diff ${by} / ${COMMAND} merge ${by}`
        : fixedBy.needs
          ? `${go}${drop ? ` or ${drop}` : ''}`
          : `${COMMAND} wait ${by}`;
      return `${next}, or ${COMMAND} inbox dismiss ${id}`;
    }
    if (taskState === 'done') {
      return `${COMMAND} diff ${shortId(item.task)} / ${COMMAND} merge ${shortId(item.task)}, or ${COMMAND} inbox dismiss ${id}`;
    }
  }
  return `${COMMAND} inbox dismiss ${id}`;
}

/** `howToAnswer`, with a held run's or a step's own commands for its request. */
export async function commandFor(
  ledger: Ledger,
  item: InboxItem,
  taskState?: string,
  merged?: boolean,
  hasWork?: boolean,
  merges: StandingLookup = mergeStandings(ledger),
): Promise<string> {
  if (item.kind === 'request' && item.request !== null) {
    const asked = await askedById(ledger, item.request);
    if (asked) return asked.commands.join(', or ');
  }
  const fixedBy =
    taskState === 'done' && item.task !== null ? (await merges(item.task)).fixedBy : undefined;
  return howToAnswer(item, taskState, merged, hasWork, fixedBy);
}

/**
 * One thing to do about an item (R05 M10), for a screen's buttons: `argv` is the `antctl` call
 * (full ids), with `{name}` where `ask` fills in what's typed.
 */
export interface ItemAction {
  /** A stable name: `answer`, `reply`, `retry`, `accept`, `fail`, `drop`, `show`, `dismiss`. */
  id: string;
  /** In plain words, for a button. */
  label: string;
  argv: string[];
  /** What it asks for before it runs, filling `{name}` in `argv`. */
  ask?: { name: string; label: string };
  /** Hard to undo: a screen asks before it runs. */
  confirm?: boolean;
}

const CHOICE_LABELS: Record<TaskChoice, string> = {
  retry: 'try again',
  accept: 'accept',
  fail: 'mark failed',
  drop: 'drop',
};

/** What can be done about an item: answer or reply, decide on its task, see it, dismiss it. */
export async function itemActions(ledger: Ledger, item: InboxItem): Promise<ItemAction[]> {
  const actions: ItemAction[] = [];
  if (item.kind === 'request' && item.request !== null) {
    const request = await ledger.request(item.request);
    if (request?.state === 'open') {
      actions.push({
        id: 'answer',
        label: 'answer',
        argv: ['answer', item.request, '{answer}'],
        ask: { name: 'answer', label: 'your answer' },
      });
      // An open request is answered, never dismissed.
      return actions;
    }
  }
  if (item.kind === 'message' && item.sender !== 'core' && !item.sender.startsWith('run:')) {
    actions.push({
      id: 'reply',
      label: 'reply',
      argv: ['message', item.sender, '{text}'],
      ask: { name: 'text', label: 'your reply' },
    });
  }
  if (item.task !== null && item.kind !== 'answer') {
    const task = await ledger.task(item.task);
    if (task) {
      for (const choice of CHOICES_IN[task.state] ?? []) {
        actions.push({
          id: choice,
          label: CHOICE_LABELS[choice],
          argv: ['task', task.id, choice],
          ...(choice === 'fail' || choice === 'drop' ? { confirm: true } : {}),
        });
      }
      actions.push({ id: 'show', label: 'see the task', argv: ['task', task.id] });
    }
  }
  actions.push({ id: 'dismiss', label: 'dismiss', argv: ['inbox', 'dismiss', item.id] });
  return actions;
}

/** The actions in plain words: `try again, accept, mark failed or drop`. */
function actionWords(actions: readonly ItemAction[]): string {
  const labels = actions.filter((one) => one.id !== 'show').map((one) => one.label);
  if (labels.length <= 1) return labels.join('');
  return `${labels.slice(0, -1).join(', ')} or ${labels.at(-1)}`;
}

/** An item with the items folded into it: one event, one item (R05 M8). */
export interface FoldedItem {
  item: InboxItem;
  folded: InboxItem[];
}

/** How close a notice must be to a report on the same task to be the same event. */
const SAME_EVENT_MS = 60_000;

/**
 * One item per event (R05 M8): the harness's notice that a task moved (it ended, its goal has no
 * open task left) folds into the report its worker handed in for the same task, to the same
 * recipient, written within a minute of it; dismissing the report dismisses both.
 */
export async function foldItems(
  ledger: Ledger,
  items: readonly InboxItem[],
): Promise<FoldedItem[]> {
  const reports = items.filter((one) => one.kind === 'report' && one.task !== null);
  const into = new Map<string, InboxItem[]>();
  const gone = new Set<string>();
  for (const item of items) {
    if (item.kind !== 'notice' || item.sender !== 'core' || item.task === null) continue;
    const about = await ledger.row(item.about);
    if ((about?.body as { entity?: unknown } | undefined)?.entity !== 'task') continue;
    const at = Date.parse(item.createdAt);
    const report = reports.find(
      (one) =>
        one.task === item.task &&
        one.recipient === item.recipient &&
        Math.abs(Date.parse(one.createdAt) - at) <= SAME_EVENT_MS,
    );
    if (!report) continue;
    into.set(report.id, [...(into.get(report.id) ?? []), item]);
    gone.add(item.id);
  }
  return items
    .filter((one) => !gone.has(one.id))
    .map((item) => ({ item, folded: into.get(item.id) ?? [] }));
}

/** Whose inbox the caller reads: yours, or its run's agent's. */
function ownerOf(ledger: Ledger): Recipient {
  const ref = ledger.callerRef();
  if (ref === undefined) {
    throw new RefusedError('a run acting for no person or process has no inbox');
  }
  return ref;
}

async function list(ctx: Context): Promise<void> {
  const settings = await ctx.settings();
  const out = await withReadLedger(ctx, async (ledger) => {
    const recipient = ownerOf(ledger);
    // For a run (a `desk` included), items of a project its lane's vendor may not see are counted
    // as hidden (ADR-0018 point 3).
    const visible = await visibleFor(ledger, ctx.home.dir);
    const items = [];
    for (const item of await ledger.inbox(recipient)) {
      const project = visible.all ? undefined : await projectOfItem(ledger, item);
      if (!(await visible.hide(project))) items.push(item);
    }
    const shown = [];
    const merges = mergeStandings(ledger);
    for (const { item, folded } of await foldItems(ledger, items)) {
      // A merge answered the report and notices of its task: they're cleared (P30 point 2).
      const standing = recipient === 'you' ? await standingOf(ledger, item, merges) : 'needs-you';
      if (standing === 'cleared') continue;
      // What it says, in words a screen can show: no command to type (R05 M10). The command line
      // gets its command on the `answer:` line; a screen gets the actions as buttons.
      let text = await itemText(ledger, item, settings, { commands: false, merges });
      for (const one of folded) {
        const also = await itemText(ledger, one, settings, { commands: false, merges });
        if (also && !text.includes(also)) text = `${text} (${also})`;
      }
      const goalToPlan = (await ledger.row(item.about))?.type === GOAL_EVENTS.created;
      const taskState = item.task !== null ? (await ledger.task(item.task))?.state : undefined;
      const actions = await itemActions(ledger, item);
      const command =
        goalToPlan && item.goal
          ? `${COMMAND} plan ${shortId(item.goal)} --file <plan.toml>, then ${COMMAND} inbox dismiss ${shortId(item.id)}`
          : await commandFor(
              ledger,
              item,
              taskState,
              taskState === 'done' &&
                item.task !== null &&
                (await taskMerged(ledger, item.task, merges)),
              item.task === null || taskState !== 'done'
                ? true
                : (await (await import('../host-api/handed-in.js')).handedIn(ledger, item.task)) !==
                    undefined,
              merges,
            );
      // A finished item shows where its task ended, not a blocked note from earlier.
      if (standing === 'finished' && item.task !== null && taskState !== undefined) {
        if (item.kind === 'report' && /^(blocked|partial):/.test(text)) {
          text = `task ${shortId(item.task)} ended ${taskState} (earlier report, ${firstLine(text)})`;
        }
      }
      // A sync's proposals (FR-14.16): the question alone and each choice, for the console's
      // numbered list and buttons (P16 phase 7).
      const proposals =
        item.kind === 'request' && item.request !== null
          ? await ledger.requestProposals(item.request)
          : undefined;
      shown.push({
        ...item,
        standing,
        // The id `answer` takes (P30 point 2); the item's own id is `id`. Its key keeps its name.
        ...(item.kind === 'request' && item.request !== null ? { decideId: item.request } : {}),
        text,
        answer: actionWords(actions),
        command,
        actions,
        folded: folded.map((one) => one.id),
        ...(proposals
          ? {
              question: text.split(/\r?\n\s*\r?\n/)[0]!.trim(),
              proposals: proposals.map((one) => ({ kind: one.kind, title: one.title })),
            }
          : {}),
      });
    }
    // Lessons waiting for your review are pointed at, not listed (P09 phase 4): only their
    // count, without loading the review module (P20 phase 2).
    const unreviewed =
      recipient === 'you'
        ? (await ledger.lessons()).filter((lesson) => lesson.status === 'unreviewed').length
        : 0;
    return { recipient, shown, unreviewed, hidden: visible.lines() };
  });
  if (ctx.json) {
    ctx.io.stdout(`${JSON.stringify(out.shown, null, 2)}\n`);
    return;
  }
  const whose = out.recipient === 'you' ? 'your inbox' : `${out.recipient}'s inbox`;
  const review =
    out.unreviewed > 0
      ? [
          `${out.unreviewed} unreviewed lesson${out.unreviewed === 1 ? '' : 's'}: \`${COMMAND} review\` lists them`,
        ]
      : [];
  if (out.shown.length === 0) {
    ctx.io.stdout(
      [`${whose} is empty`, ...out.hidden, ...review].map((line) => `${line}\n`).join(''),
    );
    return;
  }
  // Only what waits for a decision or an answer needs you; finished work's reports and notices
  // are listed apart (P30 point 2).
  const waiting = out.shown.filter((item) => item.standing === 'needs-you');
  const deciding = out.shown.filter((item) => item.standing === 'to-decide');
  const notes = out.shown.filter((item) => item.standing === 'note');
  const finished = out.shown.filter((item) => item.standing === 'finished');
  const lines: string[] = [];
  const itemLines = (item: (typeof out.shown)[number]): string[] => {
    const about = [
      item.goal ? `goal ${shortId(item.goal)}` : '',
      item.task ? `task ${shortId(item.task)}` : '',
    ].filter(Boolean);
    // A request leads with the id `answer` takes.
    const id = 'decideId' in item && item.decideId ? item.decideId : item.id;
    return [
      `${shortId(id)}  ${item.priority.padEnd(6)}  ${item.kind} from ${item.sender}${item.kind === 'message' && item.byRun ? ` (run ${shortId(item.byRun)})` : ''}${about.length > 0 ? ` (${about.join(', ')})` : ''}`,
      `  ${firstLine(plainText(item.text))}`,
      `  ${item.standing === 'needs-you' || item.standing === 'to-decide' ? 'answer' : 'next'}: ${item.command}`,
    ];
  };
  if (out.recipient !== 'you') {
    lines.push(`${whose}: ${out.shown.length} item${out.shown.length === 1 ? '' : 's'}`);
    for (const item of out.shown) lines.push(...itemLines(item));
  } else {
    lines.push(
      waiting.length > 0
        ? `waits for you: ${waiting.length} item${waiting.length === 1 ? '' : 's'}`
        : 'waits for you: nothing',
    );
    for (const item of waiting) lines.push(...itemLines(item));
    if (deciding.length > 0) {
      lines.push(
        '',
        `to decide (ended work; whoever started it decides, or you): ${deciding.length} item${deciding.length === 1 ? '' : 's'}`,
      );
      for (const item of deciding) lines.push(...itemLines(item));
    }
    if (notes.length > 0) {
      lines.push(
        '',
        `notes (nothing waits on you): ${notes.length} item${notes.length === 1 ? '' : 's'}`,
      );
      for (const item of notes) lines.push(...itemLines(item));
    }
    if (finished.length > 0) {
      lines.push('', `finished: ${finished.length} item${finished.length === 1 ? '' : 's'}`);
      for (const item of finished) lines.push(...itemLines(item));
    }
    if (notes.length + finished.length > 0) {
      lines.push('', `\`${COMMAND} inbox clear\` dismisses the notes and the finished items`);
    }
  }
  lines.push(...out.hidden, ...review);
  ctx.io.stdout(lines.map((line) => `${plainText(line)}\n`).join(''));
}

async function dismiss(ctx: Context, idText: string): Promise<void> {
  // The write path's modules load only when something is dismissed (P20 phase 2).
  const { withLedger } = await import('./open.js');
  const { item, also } = await withLedger(ctx, async (ledger) => {
    const id = await resolveId(ledger, 'item', idText);
    // The items folded into it go with it: one event, one item (R05 M8).
    const recipient = ledger.callerRef();
    const groups =
      recipient === undefined ? [] : await foldItems(ledger, await ledger.inbox(recipient));
    const folded = groups.find((one) => one.item.id === id)?.folded ?? [];
    const item = await ledger.dismissItem(id);
    const also: string[] = [];
    for (const one of folded) also.push((await ledger.dismissItem(one.id)).id);
    return { item, also };
  });
  if (ctx.json) {
    ctx.io.stdout(`${JSON.stringify({ dismissed: [item.id, ...also] })}\n`);
    return;
  }
  const same = also.length > 0 ? ` (with ${also.map(shortId).join(', ')}, the same event)` : '';
  ctx.io.stdout(`dismissed item ${shortId(item.id)}${same}\n`);
}

/** `inbox clear`: dismisses every finished item (and what a merge cleared), each as `dismiss` does. */
async function clear(ctx: Context): Promise<void> {
  const { withLedger } = await import('./open.js');
  const dismissed = await withLedger(ctx, async (ledger) => {
    const recipient = ledger.callerRef();
    if (recipient === undefined) {
      throw new RefusedError('a run acting for no person or process has no inbox');
    }
    const ids: string[] = [];
    const groups = await foldItems(ledger, await ledger.inbox(recipient));
    for (const { item, folded } of groups) {
      if (
        recipient === 'you' &&
        ['needs-you', 'to-decide'].includes(await standingOf(ledger, item))
      )
        continue;
      if (recipient !== 'you') continue;
      ids.push((await ledger.dismissItem(item.id)).id);
      for (const one of folded) ids.push((await ledger.dismissItem(one.id)).id);
    }
    return ids;
  });
  if (ctx.json) {
    ctx.io.stdout(`${JSON.stringify({ dismissed })}\n`);
    return;
  }
  ctx.io.stdout(
    dismissed.length === 0
      ? 'no notes or finished items to dismiss\n'
      : `dismissed ${dismissed.length} item${dismissed.length === 1 ? '' : 's'} (notes and finished work); what waits for you stays\n`,
  );
}

export const inboxCommand: CommandSpec = {
  name: 'inbox',
  // Only reads: a console view may read from it (ADR-0033 point 2).
  reads: (args) => args[0] === undefined,
  readsSpec: { noArgs: true },
  summary: "list your inbox (a run: its agent's), or dismiss an item",
  needsHome: true,
  configure(command) {
    command
      .argument('[action]', 'dismiss, or clear (dismiss every finished item)')
      .argument('[id]', "the item's id (6 or more of its last characters)");
  },
  async run(ctx, args) {
    const action = args[0] === undefined ? undefined : String(args[0]);
    if (action === undefined) return list(ctx);
    if (action === 'clear' && args[1] === undefined) return clear(ctx);
    if (action !== 'dismiss' || args[1] === undefined) {
      throw new UsageError(`"${action}" isn't something to do with the inbox`, {
        fix: `\`${COMMAND} inbox\` lists it; \`${COMMAND} inbox dismiss <id>\` hides an item; \`${COMMAND} inbox clear\` hides every finished one`,
      });
    }
    return dismiss(ctx, String(args[1]));
  },
};
