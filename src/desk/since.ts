// "Since you last looked" (FR-12.22, P11 point 0.2): what changed in the ledger since your last
// look, built by code from its rows with no model call and no modification-host call. The cursor is
// the latest `desk.looked` row (the place history had reached), written each time a desk opens or
// `desk --print` runs as you. Sections in order: a first line when the daemon is off; what needs
// you (your requests and inbox items raised since, urgent first, then by time); what failed or got
// stuck (tasks that failed, or went to their assigner after `stuck`, `refused` or `adapter-failure`,
// paused lanes, pools out of quota, switched-off modifications); what finished (tasks and goals
// done); then one line counting the other rows. Nothing since the cursor is "nothing new". What a
// run's lane may not see is counted as hidden (ADR-0018).
import {
  firstLine,
  howToAnswer,
  inboxStandings,
  itemText,
  standingOf,
  taskMerged,
} from '../cli/inbox.js';
import { hasUnmergedWork, mergeLookup, mergeStateOf } from '../merge/state.js';
import { shortId } from '../cli/ids.js';
import {
  DESK_EVENTS,
  LANE_STATE,
  MOD_EVENTS,
  QUOTA_EVENTS,
  type Ledger,
} from '../ledger/ledger.js';
import type { Visible } from '../ledger/visible.js';
import { COMMAND } from '../name.js';
import { tokensPhrase, usageTokens } from '../scorecard/tokens.js';

/** The daemon's line when it's off. */
export const DAEMON_OFF = 'the daemon is off: work waits in the ledger';
export const NOTHING_NEW = 'nothing new';

/** Why a task's move to its assigner counts as failed or stuck. */
const STUCK_CAUSES = new Set(['stuck', 'refused', 'adapter-failure']);

/** The switched-off modification's row (P11 point 0.12). */
const ROLLED_BACK = MOD_EVENTS.rolledBack;

export interface Since {
  /** When you last looked; none the first time. */
  last: { place: number; at: string } | undefined;
  /** Where history ends now: the next cursor. */
  place: number;
  daemonOff: boolean;
  needsYou: string[];
  failed: string[];
  finished: string[];
  /** Alerts raised since: told, waiting for nothing (FR-12.36). */
  notes: string[];
  /** The rows counted under no section. */
  others: number;
}

/** A time as `2030-01-01 05:00Z`. */
function minute(iso: string): string {
  // Your own clock, as the rest of the console says times: e.g. Sat 21:38.
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const day = at.toLocaleDateString('en-GB', { weekday: 'short' });
  const time = at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return `${day} ${time}`;
}

/** At most `max` characters of a text's first line. */
const clip = (text: string, max = 80): string => firstLine(text, max);

/** The tokens a task's runs used (P38 point 9: tokens, never prices); 0 when none were reported. */
async function taskSpent(ledger: Ledger, task: string): Promise<number> {
  const usage = [];
  for (const run of await ledger.runs(task)) {
    const one = await ledger.usage(run.id);
    if (one) usage.push(one);
  }
  return usageTokens(usage);
}

/** The kinds of rows "since you last looked" lists; all others are only counted. */
const LISTED = [
  'inbox.item',
  'transition',
  LANE_STATE,
  QUOTA_EVENTS.threshold,
  QUOTA_EVENTS.check,
  ROLLED_BACK,
];

/** A task's tokens as a phrase (`41k tokens`); empty when none were reported. */
async function taskCost(ledger: Ledger, task: string): Promise<string> {
  const spent = await taskSpent(ledger, task);
  return spent > 0 ? tokensPhrase(spent) : '';
}

/** True when the daemon holding the folder's lease is alive. */
export async function daemonIsUp(ledger: Ledger): Promise<boolean> {
  const daemon = await ledger.daemon();
  return daemon !== undefined && (await ledger.holderAlive(daemon.holder));
}

/**
 * What changed since your last look, as data (FR-12.22). `daemonUp` is the daemon's state when the
 * caller knows it already; else its holder is looked up, which is slow.
 */
export async function sinceYouLooked(
  ledger: Ledger,
  visible: Visible,
  daemonUp?: boolean,
): Promise<Since> {
  const last = await ledger.lastLooked();
  const place = await ledger.historyEnd();
  const rows = await ledger.historyOfAfter(LISTED, last?.place ?? 0, place);
  const since: Since = {
    last,
    place,
    daemonOff: !(daemonUp ?? (await daemonIsUp(ledger))),
    needsYou: [],
    failed: [],
    finished: [],
    notes: [],
    others: 0,
  };
  const items = new Set<string>();
  const counted = new Set<string>();
  const failed: string[] = [];
  const finished: string[] = [];
  // Lanes paused since, said in one line: pausing a tool pauses each of its lanes.
  const paused = new Set<string>();
  const title = async (id: string): Promise<string> => {
    const task = await ledger.task(id);
    return task ? `"${clip(task.title, 60)}"` : '';
  };
  for (const row of rows) {
    const body = (row.body ?? {}) as Record<string, unknown>;
    const text = (key: string): string => (typeof body[key] === 'string' ? body[key] : '');
    if (row.type === 'inbox.item' && body.to === 'you') {
      items.add(text('item'));
      counted.add(row.id);
      continue;
    }
    let line: string | undefined;
    let list: string[] | undefined;
    if (row.type === 'transition' && body.entity === 'task') {
      const to = text('to');
      if (to === 'failed' || (to === 'awaiting-assigner' && STUCK_CAUSES.has(text('cause')))) {
        line = `task ${shortId(text('id'))} ${await title(text('id'))} went ${to}: ${text('cause')}`;
        list = failed;
      } else if (to === 'done') {
        const spent = await taskCost(ledger, text('id'));
        line = `task ${shortId(text('id'))} ${await title(text('id'))} is done${spent ? ` (${spent})` : ''}`;
        list = finished;
      }
    } else if (row.type === 'transition' && body.entity === 'goal' && text('to') === 'done') {
      const goal = await ledger.goal(text('id'));
      line = `goal ${shortId(text('id'))} "${clip(goal?.text ?? '', 60)}" is done`;
      list = finished;
    } else if (row.type === LANE_STATE && body.state === 'paused') {
      // A tool you turned off isn't a failure: only a pause antctl made itself is listed.
      const pauses = Array.isArray(body.pauses) ? body.pauses : [];
      if (!pauses.includes('you')) paused.add(text('lane'));
      counted.add(row.id);
      continue;
    } else if (
      (row.type === QUOTA_EVENTS.threshold || row.type === QUOTA_EVENTS.check) &&
      body.state === 'out'
    ) {
      const until = text('until');
      line = `pool ${text('pool')} is out of quota${until ? ` until ${minute(until)}` : ''}`;
      list = failed;
    } else if (row.type === ROLLED_BACK) {
      line = `modification ${text('part')} was switched off${text('why') ? `: ${text('why')}` : ''}`;
      list = failed;
    }
    if (line === undefined || list === undefined) continue;
    counted.add(row.id);
    // A row's project label, else its task's or goal's (ADR-0018 point 1).
    const about = text('id');
    const project =
      row.project ??
      (body.entity === 'task'
        ? (await ledger.task(about))?.project
        : body.entity === 'goal'
          ? (await ledger.goal(about))?.project
          : undefined);
    if (await visible.hide(project)) continue;
    list.push(`- ${line.replace(/ {2,}/g, ' ')}`);
  }
  const merges = mergeLookup(ledger);
  // Your items raised since, still waiting, in the inbox's order: urgent first, then by time.
  // Skip plain `done` reports/notices that are already listed under Finished (matches Home Needs you, R06 M4).
  for (const item of await ledger.inbox('you')) {
    if (!items.has(item.id)) continue;
    const taskRow = item.task ? await ledger.task(item.task) : undefined;
    // Reports and notices of finished work are listed under Finished, not as needing you (P30 point 2).
    const standing = await standingOf(ledger, item, merges);
    if (standing !== 'needs-you' && standing !== 'note') continue;
    const project = taskRow
      ? taskRow.project
      : item.goal
        ? (await ledger.goal(item.goal))?.project
        : undefined;
    if (await visible.hide(project)) continue;
    if (standing === 'note') {
      since.notes.push(`- ${clip(await itemText(ledger, item, undefined, { merges }), 110)}`);
      continue;
    }
    const what = item.kind === 'request' ? 'request' : item.kind;
    since.needsYou.push(
      `- ${what} ${shortId(item.request ?? item.id)} (${item.priority}) from ${item.sender}: ${clip(await itemText(ledger, item, undefined, { merges }))}; ${howToAnswer(item, taskRow?.state, taskRow?.state === 'done' && (await taskMerged(ledger, taskRow.id, merges)))}`,
    );
  }
  if (paused.size > 0) {
    const names = [...paused];
    const shown = names.slice(0, 2).join(', ');
    const more = names.length > 2 ? ` and ${names.length - 2} more` : '';
    failed.push(
      `- ${names.length === 1 ? 'lane' : `${names.length} lanes`} paused: ${shown}${more} (\`${COMMAND} status\` lists them)`,
    );
  }
  since.failed = failed;
  since.finished = finished;
  since.others =
    (await ledger.countAfter(last?.place ?? 0, place, DESK_EVENTS.looked)) - counted.size;
  return since;
}

/** The summary as lines (Markdown), the daemon's line first when it's off. */
export function sinceLines(since: Since, visible: Visible): string[] {
  const out: string[] = [];
  if (since.daemonOff) out.push(DAEMON_OFF, '');
  const sections: [string, string[]][] = [
    ['Needs you:', since.needsYou],
    ['Failed or stuck:', since.failed],
    ['Finished:', since.finished],
    ['Notes:', since.notes],
  ];
  const any = sections.some(([, lines]) => lines.length > 0);
  if (!any && (since.others === 0 || !since.last) && visible.hidden.size === 0) {
    out.push(NOTHING_NEW);
    return out;
  }
  for (const [head, lines] of sections) {
    if (lines.length > 0) out.push(head, ...lines, '');
  }
  // A first look has no "since then" to count (R05 m2).
  if (since.others > 0 && since.last) {
    out.push(
      `${since.others} other change${since.others === 1 ? '' : 's'} since then, none that needs you`,
    );
  }
  out.push(...visible.lines());
  while (out.at(-1) === '') out.pop();
  return out;
}

/** How many finished tasks the plain summary lists before it says how many more. */
const SUMMARY_LISTED = 10;

/**
 * "Since you last looked" in plain text, for `status` to print first (P30 point 1): the work that
 * finished (merged or not, each not-yet-merged one with its merge command), what it cost, what
 * failed, and what waits for you. Read-only: it never writes the last-looked mark. `daemonUp` is the
 * state `status` already knows (adjustment 1), never the holder's start-time walk; leave it out to
 * say nothing about the background helper. `inbox` is your items when they are read already. Empty
 * when there is nothing to say.
 */
export async function sinceSummaryLines(
  ledger: Ledger,
  visible: Visible,
  options: { daemonUp?: boolean; inbox?: Awaited<ReturnType<typeof inboxStandings>> } = {},
): Promise<string[]> {
  const last = await ledger.lastLooked();
  const place = await ledger.historyEnd();
  const rows = await ledger.historyOfAfter(['transition'], last?.place ?? 0, place);
  const doneTasks = new Set<string>();
  const failedTasks = new Set<string>();
  for (const row of rows) {
    const body = (row.body ?? {}) as Record<string, unknown>;
    if (body.entity !== 'task' || typeof body.id !== 'string') continue;
    if (body.to === 'done') doneTasks.add(body.id);
    else if (body.to === 'failed') failedTasks.add(body.id);
  }
  const finished: string[] = [];
  const failed: string[] = [];
  let listed = 0;
  let more = 0;
  let tokens = 0;
  for (const id of doneTasks) {
    const task = await ledger.task(id);
    if (!task || task.state !== 'done' || (await visible.hide(task.project))) continue;
    if (listed >= SUMMARY_LISTED) {
      more += 1;
      continue;
    }
    listed += 1;
    const short = shortId(id);
    const merge = await mergeStateOf(ledger, id);
    const unmerged = await hasUnmergedWork(ledger, id);
    const how =
      merge === 'merged'
        ? 'merged'
        : merge === 'undone'
          ? `merge undone: \`${COMMAND} merge ${short}\` applies it again`
          : unmerged
            ? `not merged yet: \`${COMMAND} merge ${short}\` brings it in (\`${COMMAND} diff ${short}\` shows it first)`
            : `done: \`${COMMAND} outputs ${short}\` shows what it made`;
    const spent = await taskSpent(ledger, id);
    tokens += spent;
    finished.push(
      `- ${clip(task.title, 60)} (task ${short}): ${how}${spent > 0 ? `; ${tokensPhrase(spent)}` : ''}`,
    );
  }
  if (more > 0) finished.push(`- and ${more} more finished`);
  for (const id of failedTasks) {
    const task = await ledger.task(id);
    if (!task || task.state !== 'failed' || (await visible.hide(task.project))) continue;
    failed.push(
      `- ${clip(task.title, 60)} (task ${shortId(id)}) failed: \`${COMMAND} task ${shortId(id)}\``,
    );
  }
  // What waits for you: only what needs a decision or an answer, with its command.
  const waiting: string[] = [];
  const merges = mergeLookup(ledger);
  for (const { item, standing } of options.inbox ?? (await inboxStandings(ledger))) {
    if (standing !== 'needs-you') continue;
    const taskRow = item.task ? await ledger.task(item.task) : undefined;
    const project = taskRow
      ? taskRow.project
      : item.goal
        ? (await ledger.goal(item.goal))?.project
        : undefined;
    if (await visible.hide(project)) continue;
    waiting.push(
      `- ${clip(await itemText(ledger, item, undefined, { commands: false, merges }))}: ${howToAnswer(item, taskRow?.state)}`,
    );
  }
  const out: string[] = [];
  const when = last ? minute(last.at) : 'the first time';
  if (finished.length > 0) {
    out.push('finished:', ...finished);
    if (tokens > 0) out.push(`tokens for that: ${tokensPhrase(tokens)}`);
  }
  if (failed.length > 0) out.push('failed:', ...failed);
  if (waiting.length > 0) out.push(`waiting for you (${waiting.length}):`, ...waiting);
  if (out.length === 0) return [];
  if (options.daemonUp === false) {
    out.push(
      `the background helper isn't running, so queued work waits: \`${COMMAND} daemon --detach\``,
    );
  }
  return [`since you last looked (${when}):`, ...out];
}

/** The section's heading: since when. */
export function sinceHeading(since: Since): string {
  return since.last
    ? `## Since you last looked (${minute(since.last.at)})`
    : '## Since you last looked (the first look)';
}

/** The rows of a summary as one text block. */
export function sinceText(since: Since, visible: Visible): string {
  return [sinceHeading(since), '', ...sinceLines(since, visible)].join('\n');
}
