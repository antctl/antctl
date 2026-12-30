// The everyday `antctl status` (P89 phase 5): what waits for you, what is to decide, what runs now,
// what is done since you last looked and how much of each plan is used, in the tree's groups and
// words; then one line each for what has something to say. Goals, agents and models are behind
// `status --all`. It only reads, and only what it shows is read. Text wraps by words to the
// terminal's width; a command is never cut.
import path from 'node:path';
import { plainText } from '../files/text.js';
import { unknownKeyText } from '../files/unknown-keys.js';
import { backlogLine } from '../goals/backlog.js';
import { waitingCount } from '../checkup/kept.js';
import { checkupLine } from '../checkup/line.js';
import { daemonAlive } from '../daemon/alive.js';
import { readLanes } from '../lanes/lanes-file.js';
import {
  CHOICES_IN,
  type FlowRunRow,
  type Ledger,
  type RunRow,
  type TaskRow,
} from '../ledger/ledger.js';
import { visibleFor, type Visible } from '../ledger/visible.js';
import { limitsThroughSessions, throughLines } from '../limits/through.js';
import { clashWords, fixCommands, mergeStandings } from '../merge/state.js';
import { COMMAND } from '../name.js';
import { cappedWait } from '../quota/wait.js';
import { startFailed } from '../runs/start-failed.js';
import { envValue } from '../proc/env.js';
import { unknownSettings } from '../settings/unknown.js';
import { tokensPhrase, usageTokens } from '../scorecard/tokens.js';
import { stoppedText } from '../ui/ago.js';
import { keptCopies } from '../worktrees/worktrees.js';
import { askedOf } from './asked.js';
import type { Context } from './context.js';
import { shortId } from './ids.js';
import { commandFor, inboxStandings, itemText } from './inbox.js';
import { withReadLedger } from './read-ledger.js';
import { durationText, sizeText } from '../units.js';

/** At most this many lines of one list before it says how many more. */
const SHOWN = 8;
/** At most this many characters of a text an agent or a flow wrote. */
const CLIPPED = 160;

/** `text`'s first line, cut short when it is long. */
function clip(text: string, max = CLIPPED): string {
  const line = plainText(text).trim().split('\n')[0] ?? '';
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** ` #3`: a run's number among its project's runs of the flow, oldest first, as the tree has it. */
function numberOf(run: FlowRunRow, runs: readonly FlowRunRow[]): string {
  const older = runs.filter(
    (one) =>
      one.flow === run.flow &&
      one.project === run.project &&
      (one.startedAt < run.startedAt || one.id === run.id),
  );
  return ` #${older.length}`;
}

/** `lint failed (exit 3)`, when a held run waits because its last step's command failed. */
async function failedStep(ledger: Ledger, run: FlowRunRow): Promise<string | undefined> {
  const entry = (await ledger.flowEntries(run.id)).at(-1);
  if (entry?.source !== 'exit' || entry.answer !== 'error') return undefined;
  const last = (await ledger.runs(entry.task)).at(-1);
  const exit = /\bexit (-?\d+)\b/.exec((last && (await ledger.runEnding(last.id))?.why) ?? '')?.[1];
  return exit === undefined ? undefined : `${entry.step} failed (exit ${exit})`;
}

/**
 * `text` in lines of at most `width`, broken between words: the first starts with `first`, the
 * others with `hang` spaces. A command in backticks stays on one line, as does any longer word.
 */
export function wrapWords(text: string, width: number, first: string, hang: number): string[] {
  const words = text.match(/(?:[^\s`]*`[^`]*`)+[^\s`]*|\S+/g) ?? [];
  const out: string[] = [];
  let line = first;
  let empty = true;
  for (const word of words) {
    if (!empty && line.length + 1 + word.length > width) {
      out.push(line);
      line = ' '.repeat(hang);
      empty = true;
    }
    line += empty ? word : ` ${word}`;
    empty = false;
  }
  out.push(line.trimEnd());
  return out;
}

interface Row {
  lead: string;
  text: string;
  /** What stands on the right, e.g. a time or a command; never cut. */
  tail?: string;
}

/** Rows with their leads, texts and tails in columns; one that doesn't fit wraps under its text. */
function rowLines(rows: readonly Row[], width: number): string[] {
  const lead = Math.max(0, ...rows.map((row) => row.lead.length));
  const fits = (row: Row): boolean =>
    2 + lead + 2 + row.text.length + (row.tail ? 4 + row.tail.length : 0) <= width;
  const column = Math.max(
    0,
    ...rows.filter((row) => row.tail && fits(row)).map((r) => r.text.length),
  );
  return rows.flatMap((row) => {
    const start = `  ${row.lead.padEnd(lead)}  `;
    if (row.tail && fits(row)) {
      const pad = Math.min(column, width - start.length - row.tail.length - 4);
      return [`${start}${row.text.padEnd(Math.max(pad, row.text.length))}    ${row.tail}`];
    }
    const lines = wrapWords(row.text, width, start, start.length);
    if (row.tail) lines.push(`${' '.repeat(start.length)}${row.tail}`);
    return lines;
  });
}

/** A section's head and rows; nothing without rows. `more` says where the rest is. */
function section(head: string, rows: readonly Row[], width: number, more: string): string[] {
  if (rows.length === 0) return [];
  const left = rows.length - SHOWN;
  return [
    '',
    head,
    ...rowLines(rows.slice(0, SHOWN), width),
    ...(left > 0 ? [`  and ${left} more (\`${more}\`)`] : []),
  ];
}

/** Who works on a task: its person or process, else its model. */
function whoOf(task: TaskRow, run: RunRow | undefined): string {
  const ref = /^(?:person|process):(.+)$/.exec(task.owner ?? '')?.[1];
  if (ref) return ref;
  const lane = run?.lane ?? task.lane ?? (task.owner ?? '').replace(/^bare:/, '');
  return lane.split('/').pop() || 'agent';
}

/** Why work that ended waits for a decision, in two words. */
const STOPPED: Readonly<Record<string, string>> = {
  'awaiting-assigner': 'stopped short',
  blocked: 'is blocked',
  'in-review': 'waits for a review',
  failed: 'failed',
};

interface Lists {
  waiting: Row[];
  /** The footer lines of `waits for you`. */
  answering: string[];
  deciding: Row[];
  decideFooter: string[];
  notes: number;
  /** The tasks listed above, so they aren't listed as working too. */
  listed: Set<string>;
}

/** What waits for you and what is to decide: your inbox's open items. Yours only. */
async function inboxLists(ledger: Ledger, visible: Visible): Promise<Lists> {
  const out: Lists = {
    waiting: [],
    answering: [],
    deciding: [],
    decideFooter: [],
    notes: 0,
    listed: new Set(),
  };
  if (ledger.callerRef() !== 'you') return out;
  const merges = mergeStandings(ledger);
  const seen = new Set<string>();
  const kinds = new Set<'question' | 'go' | 'step'>();
  const choiceSets: { row: Row; choices: string }[] = [];
  let runs: Awaited<ReturnType<Ledger['flowRuns']>> | undefined;
  for (const { item, standing } of await inboxStandings(ledger)) {
    if (standing === 'note') out.notes += 1;
    if (standing !== 'needs-you' && standing !== 'to-decide') continue;
    const task = item.task === null ? undefined : await ledger.task(item.task);
    const project = task
      ? task.project
      : item.goal
        ? (await ledger.goal(item.goal))?.project
        : undefined;
    if (await visible.hide(project)) continue;
    const run = task ? (await ledger.runs(task.id)).at(-1) : undefined;
    const request =
      item.kind === 'request' && item.request !== null
        ? await ledger.request(item.request)
        : undefined;
    const key = request?.id ?? (standing === 'to-decide' ? (task?.id ?? item.id) : item.id);
    if (seen.has(key)) continue;
    seen.add(key);
    if (task) out.listed.add(task.id);
    if (request) {
      const asked = await askedOf(ledger, request, (runs ??= await ledger.flowRuns()));
      let text: string;
      if (asked.kind === 'question') {
        const who = task ? whoOf(task, run) : request.asker.replace(/^(person|process):/, '');
        text = `${who}: ${clip(asked.text)}`;
      } else {
        // `flow nightly-build holds at lint: …` reads as `nightly-build #3 holds at lint: …`.
        const flow = asked.run;
        const named = flow ? `${flow.flow}${numberOf(flow, runs)}` : '$1';
        const failed = asked.kind === 'held' && flow ? await failedStep(ledger, flow) : undefined;
        text = failed
          ? `${named}: ${failed}`
          : clip(
              asked.text
                .replace(/^flow (\S+) (?:asks(?=:|\.?$)|waits for you at [^:\s]+(?=:))/, 'flow $1')
                .replace(/^flow ([^\s:]+)/, named),
            );
        if (asked.answers.length > 0) {
          const last = asked.answers.at(-1)!;
          const rest = asked.answers.slice(0, -1).join(', ');
          text = `${text.replace(/[.]$/, '')} (${rest ? `${rest} or ${last}` : last})`;
        }
      }
      out.waiting.push({ lead: shortId(request.id), text });
      kinds.add(
        asked.kind !== 'held' ? 'question' : asked.run?.driver === 'script' ? 'go' : 'step',
      );
      continue;
    }
    if (standing === 'needs-you') {
      const text = await itemText(ledger, item, undefined, { commands: false, merges });
      out.waiting.push({
        lead: shortId(item.id),
        text: `${clip(text)}:`,
        tail: await commandFor(ledger, item, task?.state, undefined, undefined, merges),
      });
      continue;
    }
    if (!task) {
      out.deciding.push({
        lead: shortId(item.id),
        text: clip(await itemText(ledger, item, undefined, { commands: false, merges })),
        tail: await commandFor(ledger, item),
      });
      continue;
    }
    const summary = run ? (await ledger.report(run.id))?.summary : undefined;
    const row: Row = {
      lead: shortId(task.id),
      text: `${whoOf(task, run)} ${STOPPED[task.state] ?? task.state}: ${clip(summary || task.title, 100)}`,
    };
    out.deciding.push(row);
    choiceSets.push({ row, choices: (CHOICES_IN[task.state] ?? []).join('|') });
  }
  if (kinds.has('question')) out.answering.push(`answer one: ${COMMAND} answer <id> "<answer>"`);
  if (kinds.has('step')) {
    out.answering.push(`a held run: ${COMMAND} answer <id> "<step>" goes on there, or "end"`);
  }
  if (kinds.has('go')) {
    out.answering.push(`a held script: ${COMMAND} answer <id> go tries again, or end`);
  }
  if (new Set(choiceSets.map((one) => one.choices)).size === 1 && choiceSets[0]!.choices) {
    out.decideFooter.push(`decide one: ${COMMAND} task <id> ${choiceSets[0]!.choices}`);
  } else {
    for (const { row, choices } of choiceSets) {
      if (choices) row.tail = `${COMMAND} task ${row.lead} ${choices}`;
    }
  }
  return out;
}

/** What runs or waits its turn now: every job that isn't over and isn't listed above. */
async function queuedWords(ledger: Ledger, task: TaskRow): Promise<string> {
  const failed = await startFailed(ledger, task);
  return failed === undefined ? 'queued' : `can't start: ${clip(failed, 80)}`;
}

async function workingRows(
  ledger: Ledger,
  visible: Visible,
  listed: ReadonlySet<string>,
  tasks: readonly TaskRow[],
  now: number,
): Promise<Row[]> {
  const live = await ledger.runningRuns();
  const byTask = new Map(live.flatMap((run) => (run.task ? [[run.task, run] as const] : [])));
  const rows: (Row & { from: string })[] = [];
  for (const task of tasks) {
    const run = byTask.get(task.id);
    const capped = run ? undefined : await cappedWait(ledger, task);
    const words =
      task.state === 'running' || run
        ? undefined
        : task.state === 'queued'
          ? await queuedWords(ledger, task)
          : task.state === 'waiting-quota'
            ? capped
              ? `waits: ${capped.why} (${capped.lift})`
              : 'waits for quota'
            : task.state === 'waiting-decision'
              ? 'asked its starter'
              : task.state === 'blocked' && task.blockedOn !== null
                ? 'waits'
                : null;
    if (words === null || task.kind === 'check' || listed.has(task.id)) continue;
    if (await visible.hide(task.project)) continue;
    const entry = await ledger.flowEntryOfTask(task.id);
    const flow = entry ? await ledger.flowRun(entry.run) : undefined;
    // A held run starts nothing: what it has queued isn't at work.
    if (flow?.state === 'held' && !run) continue;
    const from = run?.startedAt ?? task.updatedAt;
    rows.push({
      from,
      lead: shortId(task.id),
      text:
        entry && flow
          ? `${flow.flow}, ${entry.step}`
          : `${whoOf(task, run)}: ${clip(task.title, 60)}`,
      tail: words ?? durationText(now - Date.parse(from)),
    });
  }
  // An agent's run with no task of its own (it looks after a goal).
  for (const run of live) {
    if (run.task !== null || run.kind === 'desk') continue;
    rows.push({
      from: run.startedAt,
      lead: shortId(run.id),
      text: `${run.agent?.replace(/^(person|process):/, '') ?? run.lane.split('/').pop()} at work`,
      tail: durationText(now - Date.parse(run.startedAt)),
    });
  }
  return rows.sort((a, b) => a.from.localeCompare(b.from));
}

/** What finished or failed since you last looked: what there is something to do about, and a count. */
async function doneLines(ledger: Ledger, visible: Visible, width: number): Promise<string[]> {
  const last = await ledger.lastLooked();
  const place = await ledger.historyEnd();
  const moved = await ledger.historyOfAfter(['transition'], last?.place ?? 0, place);
  const ids = new Set<string>();
  for (const row of moved) {
    const body = (row.body ?? {}) as Record<string, unknown>;
    if (body.entity === 'task' && (body.to === 'done' || body.to === 'failed')) {
      ids.add(String(body.id));
    }
  }
  const merges = mergeStandings(ledger);
  const rows: Row[] = [];
  let quiet = 0;
  let tokens = 0;
  for (const id of ids) {
    const task = await ledger.task(id);
    if (!task || (task.state !== 'done' && task.state !== 'failed')) continue;
    if (task.kind === 'check' || (await visible.hide(task.project))) continue;
    const short = shortId(id);
    for (const run of await ledger.runs(id)) {
      const usage = await ledger.usage(run.id);
      if (usage) tokens += usageTokens([usage]);
    }
    const row = { lead: short, text: clip(task.title, 50) };
    if (task.state === 'failed') {
      // The failed step of a held run is what waits for you above.
      const entry = await ledger.flowEntryOfTask(id);
      if (entry && (await ledger.flowRun(entry.run))?.state === 'held') continue;
      rows.push({ ...row, tail: `failed: ${COMMAND} task ${short}` });
      continue;
    }
    const { state: merge, part, clash, fixedBy } = await merges(id);
    if (merge === 'merged' || fixedBy?.state === 'merged') {
      quiet += 1;
      continue;
    }
    // Loaded only here: it pulls in the host calls.
    const { handedIn } = await import('../host-api/handed-in.js');
    const handed = (await handedIn(ledger, id)) !== undefined;
    // What brings a fixed job's change in is its fix.
    if (fixedBy && handed) {
      const by = shortId(fixedBy.task);
      const tail =
        fixedBy.state === 'undone'
          ? `merge undone: ${COMMAND} merge ${by}`
          : fixedBy.done
            ? `fixed by ${by}: ${COMMAND} merge ${by}`
            : fixedBy.needs
              ? `its fix ${by} ${fixedBy.needs === 'answer' ? 'waits for an answer' : 'stopped short'}: ${fixCommands(fixedBy).go}`
              : `being fixed by ${by}`;
      rows.push({ ...row, tail });
    } else if (clash) {
      rows.push({ ...row, tail: `${clashWords(clash)}: ${COMMAND} task ${short}` });
    } else if (part) {
      rows.push({ ...row, tail: `only a part in your folder: ${COMMAND} merge ${short}` });
    } else if (merge === 'undone') {
      rows.push({ ...row, tail: `merge undone: ${COMMAND} merge ${short}` });
    } else if (handed) {
      rows.push({ ...row, tail: `not in your folder: ${COMMAND} merge ${short}` });
    } else quiet += 1;
  }
  const total = rows.length + quiet;
  if (total === 0) return [];
  const head = `done since you last looked (${total})`;
  const spent = tokens > 0 ? `    ${tokensPhrase(tokens)}` : '';
  const out = ['', `${head}${spent}`, ...rowLines(rows.slice(0, SHOWN), width)];
  if (rows.length > SHOWN) out.push(`  and ${rows.length - SHOWN} more (\`${COMMAND} tree\`)`);
  if (quiet > 0) {
    const what = rows.length > 0 ? `${quiet} more, nothing to do` : 'nothing to do about them';
    out.push(...wrapWords(`${what}: \`${COMMAND} tree\` lists them`, width, '  ', 2));
  }
  return out;
}

/** How much of each plan is used, by the names Setup uses; a plan with nothing known is left out. */
async function planRows(ledger: Ledger, home: string, width: number): Promise<string[]> {
  const { file } = await readLanes(home);
  const { readPlanStates } = await import('../quota/plan-words.js');
  const { planName } = await import('../setup/model-facts.js');
  const plans = [...(await readPlanStates(ledger, file))].flatMap(([pool, plan]) => {
    // A tool that isn't set up is `doctor`'s to say.
    if (plan.bad ? plan.state.startsWith('not ready') : !plan.known) return [];
    const resets = plan.resets ? `, ${plan.resets}` : '';
    return [
      { name: planName(pool, file), text: `${plan.state}${plan.bad ? '' : ' used'}${resets}` },
    ];
  });
  if (plans.length === 0) return [];
  const name = Math.max(...plans.map((one) => one.name.length));
  return [
    '',
    ...plans.flatMap((plan, at) => {
      const start = `${(at === 0 ? 'plans' : '').padEnd(8)}${plan.name.padEnd(name)}  `;
      return wrapWords(plan.text, width, start, start.length);
    }),
  ];
}

/** The job a schedule starts next, of the flows and the processes, and the processes that can't run. */
async function nextJob(
  ctx: Context,
  ledger: Ledger,
  now: number,
): Promise<{ next?: { name: string; at: string } | undefined; broken: string[] }> {
  const { nextScheduledFlow } = await import('../flows/schedule.js');
  let first: { name: string; at: string } | undefined = await nextScheduledFlow(
    ledger,
    ctx.home.dir,
    now,
  );
  const registry = await ledger.agents();
  if (!registry.some((row) => row.kind === 'process')) return { next: first, broken: [] };
  const { loadAgents } = await import('../agents/load.js');
  const { nextTime } = await import('../agents/schedule.js');
  const { guardedLoader } = await import('./open.js');
  const agents = await loadAgents({
    home: ctx.home.dir,
    lanes: (await readLanes(ctx.home.dir)).file,
    registry,
    projects: new Set((await ledger.projects()).map((project) => project.name)),
    loader: guardedLoader(ctx, ledger),
    kinds: ['process'],
  });
  const pauses = await ledger.pauses();
  const broken: string[] = [];
  const { holdingsOf } = await import('../grants/grants.js');
  const holdings = await holdingsOf(
    ledger,
    agents.map((info) => `process:${info.name}` as const),
  );
  for (const info of agents) {
    // Its settings don't load, or the person it ran as was retired: it won't start, and nobody asked.
    if (
      info.state === 'invalid' ||
      (info.state === 'ready' && holdings.get(`process:${info.name}`)?.held)
    ) {
      broken.push(info.name);
      continue;
    }
    const schedule = info.process?.when?.schedule;
    if (!schedule || info.state !== 'ready' || pauses.has(`process:${info.name}`)) continue;
    if (info.process!.mode === 'once' && (await ledger.processGoal(info.name))) continue;
    const fired = await ledger.lastFiring(info.name, 'schedule');
    const at = nextTime(schedule, new Date(fired?.at ?? info.createdAt ?? now))?.toISOString();
    if (at && (!first || at < first.at)) first = { name: info.name, at };
  }
  return { next: first, broken };
}

/** The line for a disk at 90% of its budget or over. */
async function diskLine(ledger: Ledger, budget: number | null): Promise<string | undefined> {
  if (budget === null) return undefined;
  const { keptUse } = await import('../disk/measure.js');
  const use = await keptUse(ledger);
  if (!use || use.total < budget * 0.9) return undefined;
  const full = use.total >= budget ? '; jobs that need a new copy of your folder wait' : '';
  return `disk: ${sizeText(use.total)} of ${sizeText(budget)} in use (${Math.round((use.total / budget) * 100)}%)${full}`;
}

/** The width to wrap to: the terminal's, or 80 where there is none. */
function widthOf(ctx: Context): number {
  const told = Number(envValue(ctx.io.env, 'COLUMNS'));
  // The helper's own terminal is another than the caller's.
  const own = ctx.ledger === undefined ? process.stdout.columns : undefined;
  return Math.max(40, Number.isInteger(told) && told > 0 ? told : own || 80);
}

/** The lines of the everyday `status`. `openSessions` counts this project's open sessions. */
export async function statusLines(
  ctx: Context,
  openSessions: (ledger: Ledger) => Promise<number>,
): Promise<string[]> {
  const width = widthOf(ctx);
  const now = Date.now();
  const unknown = (await unknownSettings(ctx.home.dir)).filter((one) => !one.retired);
  const settings = await ctx.settings();
  return withReadLedger(ctx, async (ledger) => {
    const visible = await visibleFor(ledger, ctx.home.dir);
    const { alive } = await daemonAlive(ctx.home.dir, ledger);
    const hold = await ledger.hold();
    const open = await openSessions(ledger);
    const { projectOfFolder } = await import('../sync/proposals.js');
    const here =
      projectOfFolder(await ledger.projects(), ctx.io.cwd) ??
      (path.basename(ctx.io.cwd) || ctx.io.cwd);
    const sessions =
      open === 0 ? 'no session open' : `${open} session${open === 1 ? '' : 's'} open`;
    const out = wrapWords(`${here} · ${sessions} · helper ${alive ? 'on' : 'off'}`, width, '', 2);
    const say = (text: string): void => {
      out.push(...wrapWords(text, width, '', 2));
    };

    const lists = await inboxLists(ledger, visible);
    out.push(
      ...section(
        `waits for you (${lists.waiting.length})`,
        lists.waiting,
        width,
        `${COMMAND} inbox`,
      ),
    );
    for (const line of lists.answering) out.push(...wrapWords(line, width, '  ', 4));
    out.push(
      ...section(`to decide (${lists.deciding.length})`, lists.deciding, width, `${COMMAND} inbox`),
    );
    for (const line of lists.decideFooter) out.push(...wrapWords(line, width, '  ', 4));
    const tasks = await ledger.tasks();
    const working = await workingRows(ledger, visible, lists.listed, tasks, now);
    // Nothing of it runs yet: it isn't at work.
    const title =
      working.length > 0 &&
      working.every((row) => row.tail === 'queued' || row.tail?.startsWith("can't start"))
        ? 'queued'
        : 'working now';
    out.push(...section(`${title} (${working.length})`, working, width, `${COMMAND} tree`));
    out.push(...(await doneLines(ledger, visible, width)));
    if (out.length === 1) out.push('', 'nothing waits for you and nothing runs');
    out.push(...(await planRows(ledger, ctx.home.dir, width)));

    // One line each, only when there is something to say.
    const last: string[] = [];
    if (hold) last.push(stoppedText(hold));
    const { next, broken } = await nextJob(ctx, ledger, now);
    if (next) {
      const { atText } = await import('../setup/starts.js');
      const when = Date.parse(next.at) <= now ? 'as soon as the helper runs' : atText(next.at);
      last.push(`next on a schedule: ${next.name}, ${when}`);
    }
    if (broken.length > 0) {
      last.push(`! ${broken.join(', ')} can't run: \`${COMMAND} status --all\` says why`);
    }
    // A stopped helper is said only when something waits for it (P89 question a).
    if (!alive && !hold) {
      const waits =
        next !== undefined ||
        tasks.some((task) => task.state === 'queued' || task.state === 'waiting-quota') ||
        (await ledger.flowRuns()).some(
          (run) => run.state === 'starting' || run.state === 'running' || run.state === 'draining',
        );
      if (waits) {
        last.push(
          `! the background helper is stopped: work waits until \`${COMMAND} daemon --detach\` starts it`,
        );
      }
    }
    if (unknown.length > 0) {
      const [first] = unknown;
      const more = unknown.length > 1 ? `, and ${unknown.length - 1} more` : '';
      last.push(
        `! ${unknownKeyText(first!.file, first!.one)}${more}; \`${COMMAND} doctor\` says more`,
      );
    }
    const disk = await diskLine(ledger, settings.disk.budgetBytes);
    if (disk) last.push(disk);
    const changes = throughLines(await limitsThroughSessions(ledger), new Date(now).toISOString());
    if (changes.length > 0) {
      const more = changes.length > 1 ? `; ${changes.length - 1} more: \`${COMMAND} history\`` : '';
      last.push(`${changes[0]}${more}`);
    }
    const kept = (await keptCopies(ledger, ctx.home.dir)).length;
    if (kept > 0) {
      last.push(
        `${kept} cop${kept === 1 ? 'y' : 'ies'} of your folder kept for unsaved work: \`${COMMAND} status --all\``,
      );
    }
    const backlog = await backlogLine(ledger);
    if (backlog !== undefined) last.push(backlog);
    const checkup = ledger.verifiedCaller.kind === 'run' ? 0 : await waitingCount(ledger, settings);
    if (checkup > 0) last.push(checkupLine(checkup));
    if (lists.notes > 0) last.push(`notes: ${lists.notes} in your inbox (\`${COMMAND} inbox\`)`);
    if (last.length > 0) out.push('');
    for (const line of last) say(line);
    out.push(...visible.lines());
    return out;
  });
}
