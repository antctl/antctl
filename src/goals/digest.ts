// A goal's digest (ADR-0008 point 9; P11 point 0.10): what a wake run for a goal's events gets
// beside them, built by code from the ledger, not a replay of every row. The goal, its plan
// version, each task's owner, state, lane, effort and its last report's summary and next step,
// what tasks wait for, and the open requests. Filtered by the wake lane's vendor (ADR-0018): a task
// or request of a project hidden from it is counted, not shown. Written to
// `ledger/digests/goal-<id8>.md`, replaced each time.
import path from 'node:path';
import { writeTextFile } from '../files/write.js';
import { LEDGER_DIR } from '../home/home.js';
import type { GoalRow, Ledger, TaskRow } from '../ledger/ledger.js';
import { RESTRICTED_GOAL, type Visible } from '../ledger/visible.js';

const short = (id: string): string => id.slice(-8);

/** The digest's file for `goal`: `ledger/digests/goal-<id8>.md`. */
export function digestFile(home: string, goal: string): string {
  return path.join(home, LEDGER_DIR, 'digests', `goal-${short(goal)}.md`);
}

/** What a task waits for, in words; none when it waits for nothing. */
function waitsText(task: TaskRow): string | undefined {
  const parts: string[] = [];
  if (task.waitsFor.length > 0) parts.push(`tasks ${task.waitsFor.map(short).join(', ')}`);
  if (task.blockedOn) parts.push(`${task.blockedOn.kind} ${task.blockedOn.value}`);
  return parts.length > 0 ? parts.join('; ') : undefined;
}

/** The last report of `task`'s runs, if any handed one in. */
async function lastReport(ledger: Ledger, task: string) {
  const runs = await ledger.runs(task);
  for (const run of [...runs].reverse()) {
    const report = await ledger.report(run.id);
    if (report) return report;
  }
  return undefined;
}

/** The digest's text (Markdown). */
export async function goalDigest(ledger: Ledger, goal: GoalRow, visible: Visible): Promise<string> {
  const head = `# Digest of goal ${short(goal.id)}`;
  if (await visible.hide(goal.project)) {
    return [head, '', RESTRICTED_GOAL, '', ...visible.lines(), ''].join('\n');
  }
  const lines = [
    head,
    '',
    `${goal.text}`,
    '',
    `State ${goal.state}, priority ${goal.priority}${goal.project ? `, project ${goal.project}` : ''}, planned by ${goal.planner}.`,
  ];
  const version = (await ledger.planVersions(goal.id)).at(-1);
  lines.push(
    version
      ? `Plan version ${version.version}, by ${version.by} at ${version.at}.`
      : 'No plan yet.',
  );
  const tasks = await visible.filter(await ledger.tasks({ goal: goal.id }), (task) => task.project);
  lines.push('', '## Tasks', '');
  if (tasks.length === 0) lines.push('none');
  for (const task of tasks) {
    const effort = task.effort ? ` at ${task.effort}` : '';
    lines.push(
      `- ${short(task.id)} ${task.title}: ${task.owner ?? 'no one'}, ${task.state}, on ${task.lane ?? 'no lane'}${effort}`,
    );
    const report = await lastReport(ledger, task.id);
    if (report) {
      lines.push(`  - last report (${report.status ?? '?'}): ${report.summary ?? ''}`);
      if (report.next && report.next !== 'none') lines.push(`  - next: ${report.next}`);
    }
    const waits = waitsText(task);
    if (waits) lines.push(`  - waits for: ${waits}`);
  }
  const ids = new Set((await ledger.tasks({ goal: goal.id })).map((task) => task.id));
  const requests = await visible.filter(
    (await ledger.requests({ state: 'open' })).filter(
      (request) => request.goal === goal.id || (request.task !== null && ids.has(request.task)),
    ),
    (request) =>
      request.task === null
        ? goal.project
        : (tasks.find((t) => t.id === request.task)?.project ?? goal.project),
  );
  lines.push('', '## Open requests', '');
  if (requests.length === 0) lines.push('none');
  for (const request of requests) {
    lines.push(
      `- ${short(request.id)} from ${request.asker} to ${request.addressee}${request.task ? ` (task ${short(request.task)})` : ''}: ${request.question}`,
    );
  }
  const hidden = visible.lines();
  if (hidden.length > 0) lines.push('', ...hidden);
  return `${lines.join('\n')}\n`;
}

/** Builds the digest and writes it to its file, replacing the last; its text. */
export async function writeGoalDigest(
  ledger: Ledger,
  home: string,
  goal: GoalRow,
  visible: Visible,
): Promise<string> {
  const text = await goalDigest(ledger, goal, visible);
  await writeTextFile(digestFile(home, goal.id), text);
  return text;
}
