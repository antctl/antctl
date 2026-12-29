// Firing processes (ADR-0026; FR-01.08, FR-01.13, FR-11.17, FR-11.19, FR-11.20; P06 point 0.18): the
// daemon's own step, with no model. A process fires on its schedule (a time missed while the daemon
// was off fires once), on an event whose type its `[when] events` names (the built-in `task.done`,
// `task.failed` and `goal.done`, or a trigger's own), or on a message to its inbox. Each firing is
// a `process.fired` row. Its `skip_if` check runs first, in the modification host, never as a
// command: when it holds, the firing is a `process.skipped` row and no run. Otherwise the firing is
// a task under the process's own goal (a standing one for an ongoing process, made at its first
// firing; one goal and one firing for a one-time process, which is then finished), assigned by its
// `report_to`, its brief from `process.md` with the firing's cause as its inputs, on the process's
// lane, else the cheapest ready lane of its tier, else the cheapest ready lane. A process's tasks
// run one at a time (the dispatcher), and a schedule adds no firing while one of its own still
// waits. Retired, invalid and finished processes don't fire, and nothing fires under a
// `stop --all` hold: `resume` fires a missed schedule once.
import { allowedCompanies } from '../limits/companies.js';
import { isCapped } from '../lanes/caps.js';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as v from 'valibot';
import { AGENT_FOLDERS, PROCESS_FLOW, REPORT_TO_YOU, skipIfCheck } from '../agents/files.js';
import { effortFor } from '../agents/effort.js';
import { loadAgents, type AgentInfo } from '../agents/load.js';
import type { CreatorRef } from '../agents/names.js';
import { nextTime } from '../agents/schedule.js';
import { writeBrief } from '../briefs/render.js';
import { shortId } from '../cli/ids.js';
import { AppError, RefusedError } from '../errors.js';
import { callChecked, HostCallError, type ModHost } from '../host/client.js';
import { readPickFacts, type PickFacts } from '../lanes/pick.js';
import {
  PROCESS_EVENTS,
  TRIGGER_EVENTS,
  WORK_EVENTS,
  type HistoryRow,
  type InboxItem,
  type Ledger,
} from '../ledger/ledger.js';
import type { PartsLoader } from '../mods/loader.js';
import { COMMAND } from '../name.js';
import type { Settings } from '../settings/settings.js';

export interface FireDeps {
  ledger: Ledger;
  home: string;
  loader: PartsLoader;
  host: ModHost;
  settings: Settings;
  log: (line: string) => void;
}

/** What one pass fired. */
export interface FireResult {
  fired: {
    process: string;
    cause: Cause;
    firing: string;
    task?: string;
    skipped?: string;
  }[];
  /** The next schedule time still to come (ms), so the daemon wakes for it. */
  nextAt?: number;
}

type Cause = 'schedule' | 'event' | 'message' | 'command';

/** An event a process may fire on: a built-in one read from history, or a trigger's. */
export interface FireEvent {
  type: string;
  /** The row it came from. */
  about: string;
  /** `built-in`, or the trigger that returned it. */
  trigger: string;
  goal: string | null;
  project: string | null;
  task: string | null;
  /** The task's owner, so a process never fires on its own task. */
  owner: string | null;
  /** The process whose own goal it's about, if any. */
  goalProcess: string | null;
}

/** The built-in event types (ADR-0026). */
export const BUILT_IN_EVENTS = ['task.done', 'task.failed', 'goal.done'] as const;

/** Where the scan of history for events got to (bookkeeping). */
const EVENTS_CURSOR = 'events:processes';

/** A check's saved state, per process (bookkeeping). */
const checkCursor = (process: string): string => `check:${process}`;

/** Why a process couldn't fire the last time, so it is told once (bookkeeping). */
const problemCursor = (process: string): string => `fire.problem:${process}`;

/** What a check returns (ADR-0026): whether to skip, why, and its state for next time. */
const CheckResultSchema = v.object({
  skip: v.boolean(),
  why: v.optional(v.string()),
  state: v.optional(v.unknown()),
});

/**
 * The events written since the last scan (FR-11.17): a task becoming `done` or `failed`, a goal
 * becoming `done`, and the events triggers returned. The first scan starts from now. The next one
 * brings them again until `seen` is called.
 */
export async function newEvents(
  ledger: Ledger,
): Promise<{ events: FireEvent[]; seen: () => Promise<void> }> {
  const saved = await ledger.cursor(EVENTS_CURSOR);
  if (saved === undefined) {
    await ledger.setCursor(EVENTS_CURSOR, String(await ledger.historyEnd()));
    return { events: [], seen: () => Promise.resolve() };
  }
  let after = Number(saved);
  const events: FireEvent[] = [];
  for (;;) {
    const rows = await ledger.rowsAfter([WORK_EVENTS.transition, TRIGGER_EVENTS.event], after);
    for (const { place, row } of rows) {
      after = place;
      const event = await eventOf(ledger, row);
      if (event) events.push(event);
    }
    if (rows.length < 500) break;
  }
  const seen = async (): Promise<void> => {
    if (String(after) !== saved) await ledger.setCursor(EVENTS_CURSOR, String(after));
  };
  return { events, seen };
}

async function eventOf(ledger: Ledger, row: HistoryRow): Promise<FireEvent | undefined> {
  const body = row.body as Record<string, unknown>;
  const text = (key: string): string | null =>
    typeof body[key] === 'string' ? (body[key] as string) : null;
  if (row.type === TRIGGER_EVENTS.event) {
    const goal = text('goal');
    return {
      type: text('type') ?? '',
      about: row.id,
      trigger: text('trigger') ?? 'trigger',
      goal,
      project: row.project,
      task: null,
      owner: null,
      goalProcess: goal === null ? null : ((await ledger.goal(goal))?.process ?? null),
    };
  }
  const id = text('id');
  if (id === null) return undefined;
  if (body.entity === 'task' && (body.to === 'done' || body.to === 'failed')) {
    const task = await ledger.task(id);
    if (!task || task.goal === null) return undefined;
    return {
      type: `task.${String(body.to)}`,
      about: row.id,
      trigger: 'built-in',
      goal: task.goal,
      project: task.project,
      task: id,
      owner: task.owner,
      goalProcess: (await ledger.goal(task.goal))?.process ?? null,
    };
  }
  if (body.entity === 'goal' && body.to === 'done') {
    const goal = await ledger.goal(id);
    if (!goal) return undefined;
    return {
      type: 'goal.done',
      about: row.id,
      trigger: 'built-in',
      goal: id,
      project: goal.project,
      task: null,
      owner: null,
      goalProcess: goal.process,
    };
  }
  return undefined;
}

/** The lane a process's task goes on (point 0.18), with why. */
export function processLane(
  info: AgentInfo,
  facts: PickFacts,
): { lane: string; why: string } | undefined {
  const settings = info.process!;
  if (settings.lane) return { lane: settings.lane, why: `process ${info.name}'s lane` };
  const lanes = Object.entries(facts.lanes.lanes);
  const tier = settings.tier;
  // A strong lane only when the process names that tier (FR-13.21); never one above its cap.
  const tiers =
    tier === 'strong' ? (['cheap', 'mid', 'strong'] as const) : (['cheap', 'mid'] as const);
  const cheapestFirst = tiers.flatMap((one) =>
    lanes
      .filter(([name, lane]) => lane.tier === one && !isCapped(facts.lanes, name))
      .map(([name]) => name),
  );
  const ready = (name: string): boolean => facts.states.get(name)?.state === 'ready';
  const ofTier = tier ? cheapestFirst.filter((name) => facts.lanes.lanes[name]?.tier === tier) : [];
  const readyOfTier = ofTier.find(ready);
  if (readyOfTier) return { lane: readyOfTier, why: `the cheapest ready lane of tier ${tier}` };
  const anyReady = cheapestFirst.find(ready);
  if (anyReady) {
    return {
      lane: anyReady,
      why: tier ? `no ${tier} lane is ready; the cheapest ready lane` : 'the cheapest ready lane',
    };
  }
  const first = ofTier[0] ?? cheapestFirst[0];
  return first ? { lane: first, why: 'no lane is ready; the cheapest lane' } : undefined;
}

/** What the process does, from `process.md`; its first line names its goal. */
function flowOf(home: string, name: string): string {
  try {
    return readFileSync(path.join(home, AGENT_FOLDERS.process, name, PROCESS_FLOW), 'utf8').trim();
  } catch {
    return '';
  }
}

function firstLine(text: string): string {
  const line =
    text
      .split(/\r?\n/)
      .map((one) => one.replace(/^#+\s*/, '').trim())
      .find((one) => one !== '') ?? '';
  return line.length > 200 ? `${line.slice(0, 197)}...` : line;
}

/** What a process's schedule counts from: its last scheduled firing, else when it was created. */
async function scheduleBase(
  ledger: Ledger,
  name: string,
  createdAt: string | undefined,
  now: number,
): Promise<Date> {
  const last = await ledger.lastFiring(name, 'schedule');
  return new Date(last?.at ?? createdAt ?? new Date(now).toISOString());
}

/**
 * When a process's schedule fires next (FR-12.17, P12 point 0.7), worked out as the daemon does:
 * the first time after its last scheduled firing (or its creation). `due` is true when that time
 * has passed, so it fires at the daemon's next cycle (or start, or when it's resumed). Undefined
 * when it has no schedule, or none comes within eight years.
 */
export async function nextFiring(
  ledger: Ledger,
  name: string,
  schedule: string | undefined,
  createdAt: string | undefined,
  now: number = Date.now(),
): Promise<{ at: string; due: boolean } | undefined> {
  if (!schedule) return undefined;
  const at = nextTime(schedule, await scheduleBase(ledger, name, createdAt, now));
  return at ? { at: at.toISOString(), due: at.getTime() <= now } : undefined;
}

/** One firing waiting to be recorded. */
interface Firing {
  cause: Cause;
  detail: Record<string, unknown>;
  /** In words, for the brief's inputs and the task's title. */
  text: string;
  /** The items it takes. */
  items: InboxItem[];
  /** More for the brief's inputs, after what fired it (e.g. a sync's sources, ADR-0034 point 4). */
  extra?: string;
  /** The main session that asked for it: its task's questions are routed there. */
  session?: string;
  /** The project of what it was given, when that project limits who may see it. */
  project?: string | undefined;
}

/** Fires the processes whose time, event or message has come (ADR-0026). */
export async function fireProcesses(deps: FireDeps, now: number): Promise<FireResult> {
  const { ledger, log } = deps;
  const result: FireResult = { fired: [] };
  // Under a hold nothing fires; the events written meanwhile wait for `resume` (FR-11.14).
  if (await ledger.holdActive()) return result;
  const { events, seen } = await newEvents(ledger);
  const facts = await readPickFacts(ledger, deps.home);
  const registry = await ledger.agents();
  const agents = await loadAgents({
    home: deps.home,
    lanes: facts.lanes,
    registry,
    projects: new Set((await ledger.projects()).map((project) => project.name)),
    loader: deps.loader,
  });
  // An item routed to a run goes with it while the run is live or its task open (P33 point 3).
  const pending: InboxItem[] = [];
  for (const item of await ledger.pendingItems()) {
    if (!item.recipient.startsWith('process:') || item.route === 'task') continue;
    if (item.route === 'run' && (await ledger.itemGoesWithRun(item.id))) continue;
    pending.push(item);
  }
  const pauses = await ledger.pauses();
  // Not before the files above were read: one with a mistake would lose these events. Not after a
  // firing: it would come twice.
  await seen();
  for (const info of agents) {
    if (info.kind !== 'process' || info.state !== 'ready' || !info.process) continue;
    const settings = info.process;
    const ref = `process:${info.name}`;
    // A paused process doesn't fire (FR-11.32): its missed schedule fires once when it's resumed,
    // messages to it wait, and the events meanwhile pass it by.
    if (pauses.has(ref)) continue;
    const once = settings.mode === 'once';
    if (once && (await ledger.processGoal(info.name))) continue;
    const scope = settings.scope === 'global' ? null : settings.scope;
    const firings: Firing[] = [];
    // 1. Its schedule: a time missed since its last firing fires once.
    const schedule = settings.when?.schedule;
    if (schedule) {
      const base = await scheduleBase(ledger, info.name, info.createdAt, now);
      const due = nextTime(schedule, base);
      if (due && due.getTime() <= now) {
        if (!(await ledger.scheduleFiringWaits(info.name))) {
          firings.push({
            cause: 'schedule',
            detail: { due: due.toISOString(), schedule },
            text: `its schedule (${schedule}), due ${due.toISOString()}`,
            items: [],
          });
        }
      }
      const coming = nextTime(schedule, new Date(Math.max(now, base.getTime())));
      if (coming && coming.getTime() > now) {
        result.nextAt = Math.min(result.nextAt ?? Infinity, coming.getTime());
      }
    }
    // 2. Events its `[when] events` names; never its own task's or its own goal's.
    const types = new Set(settings.when?.events ?? []);
    for (const event of events) {
      if (!types.has(event.type) || event.owner === ref || event.goalProcess === info.name)
        continue;
      if (scope !== null && event.project !== scope) continue;
      firings.push({
        cause: 'event',
        detail: {
          type: event.type,
          about: event.about,
          trigger: event.trigger,
          ...(event.task ? { event_task: event.task } : {}),
          ...(event.goal ? { event_goal: event.goal } : {}),
        },
        text: `the event ${event.type} from ${event.trigger}${event.task ? ` (task ${shortId(event.task)})` : event.goal ? ` (goal ${shortId(event.goal)})` : ''}, row ${shortId(event.about)}`,
        items: [],
      });
    }
    // 3. Its inbox: each message is a firing when `[when] messages` is on; otherwise its items
    // go with its next firing.
    const mine = pending.filter((item) => item.recipient === ref);
    let riding = mine;
    if (settings.when?.messages) {
      riding = [];
      for (const item of mine) {
        firings.push({
          cause: 'message',
          detail: { item: item.id },
          text: `a ${item.kind} from ${item.sender}`,
          items: [item],
        });
      }
    }
    try {
      for (const firing of once ? firings.slice(0, 1) : firings) {
        const done = await fireOne(deps, info, firing, riding, facts);
        if (done.task) riding = [];
        result.fired.push({ process: info.name, cause: firing.cause, ...done });
        log(
          `process ${info.name} fired (${firing.cause}): ${done.skipped ? `skipped, ${done.skipped}` : `task ${shortId(done.task ?? '')}`}`,
        );
        if (once && done.task) break;
      }
      if (firings.length > 0 && (await ledger.cursor(problemCursor(info.name)))) {
        await ledger.setCursor(problemCursor(info.name), '');
      }
    } catch (error) {
      // One that can't fire keeps none of the others from it.
      await tellNotFired(deps, info.name, error);
    }
  }
  return result;
}

/** Says why a process didn't fire: you are told once a reason, not at every pass that tries again. */
async function tellNotFired(deps: FireDeps, name: string, error: unknown): Promise<void> {
  const { ledger, log } = deps;
  const problem = error instanceof Error ? error.message : String(error);
  if ((await ledger.cursor(problemCursor(name))) === problem) return;
  log(`process ${name} didn't fire: ${problem}`);
  // A fault of ours is for the log only.
  if (!(error instanceof AppError)) return;
  await ledger.setCursor(problemCursor(name), problem);
  await ledger.recordHarness(
    PROCESS_EVENTS.notFired,
    {
      process: name,
      why: `process ${name} didn't fire: ${problem}${error.fix === undefined ? '' : `; ${error.fix}`}`,
    },
    { project: null, tell: 'you', kind: 'alert' },
  );
}

/**
 * Fires process `name` now, at a command (FR-14.11, FR-11.33, P11 point 0.17): a `process.fired`
 * row naming who fired it (`by`, you by default), with no `skip_if` check, and its task under the
 * process's goal (a new goal when its last one is done, so a one-time process can be run again this
 * way). Returns the task's id.
 */
export async function fireNow(
  deps: FireDeps,
  name: string,
  by = 'you',
  input?: {
    text: string;
    extra: string;
    detail?: Record<string, unknown>;
    session?: string | undefined;
    project?: string | undefined;
  },
  /** The task whose run fired it, so views hang the firing's task under it. */
  fromTask?: string,
): Promise<string> {
  const facts = await readPickFacts(deps.ledger, deps.home);
  const agents = await loadAgents({
    home: deps.home,
    lanes: facts.lanes,
    registry: await deps.ledger.agents(),
    projects: new Set((await deps.ledger.projects()).map((project) => project.name)),
    loader: deps.loader,
  });
  const info = agents.find((agent) => agent.kind === 'process' && agent.name === name);
  if (!info?.process || info.state !== 'ready') {
    const why = info?.problems.map((problem) => problem.why).join('; ');
    throw new AppError(`process ${name} isn't ready${why ? `: ${why}` : ''}`, {
      fix: `\`${COMMAND} status ${name}\` says what's wrong`,
    });
  }
  const fired = await fireOne(
    deps,
    info,
    {
      cause: 'command',
      detail: { by, ...(fromTask === undefined ? {} : { from_task: fromTask }), ...input?.detail },
      text: input?.text ?? (by === 'you' ? 'your command' : `a command of ${by}`),
      items: [],
      ...(input ? { extra: input.extra } : {}),
      ...(input?.session === undefined ? {} : { session: input.session }),
      ...(input?.project === undefined ? {} : { project: input.project }),
    },
    [],
    facts,
  );
  return fired.task!;
}

/**
 * `antctl fire <process>` (FR-11.33, P12 point 0.7), by anyone: refused (exit 3, recorded as
 * `command.refused` with who asked) while the process is paused or a firing of it is running or
 * waiting to start; otherwise one firing with no `skip_if`, as `fireNow`. `asked` is the ledger as
 * the caller, `deps.ledger` as the harness.
 */
export async function fireOnCommand(
  deps: FireDeps,
  asked: Ledger,
  name: string,
): Promise<{ task: string; lane: string | null }> {
  const agent = await asked.agent(name);
  if (!agent || agent.kind !== 'process') {
    throw new AppError(`there's no process "${name}"`, {
      fix: `see the processes with \`${COMMAND} status\``,
    });
  }
  const refuse = async (why: string, fix: string): Promise<never> => {
    await asked.recordCommandRefusal({ command: `fire ${name}`, why });
    throw new RefusedError(why, { fix });
  };
  const pause = (await asked.pauses()).get(`process:${name}`);
  if (pause) {
    await refuse(
      `process ${name} is paused (by ${pause.by}), so it doesn't fire`,
      `\`${COMMAND} resume ${name}\` lets it run again`,
    );
  }
  const live = await asked.processFiringLive(name);
  if (live) {
    await refuse(
      `a firing of process ${name} is ${live.state === 'running' ? 'running' : 'waiting to start'} (task ${shortId(live.task)})`,
      `fire it again once that task has ended; \`${COMMAND} stop ${shortId(live.task)}\` stops it`,
    );
  }
  const task = await fireNow(
    deps,
    name,
    asked.callerRef() ?? 'someone',
    undefined,
    asked.callerTask(),
  );
  return { task, lane: (await deps.ledger.task(task))?.lane ?? null };
}

/** The firing's `skip_if` (never for a message), then its `process.fired` row and its task. */
async function fireOne(
  deps: FireDeps,
  info: AgentInfo,
  firing: Firing,
  riding: readonly InboxItem[],
  facts: PickFacts,
): Promise<{ firing: string; task?: string; skipped?: string }> {
  const { ledger } = deps;
  const settings = info.process!;
  const scope = settings.scope === 'global' ? null : settings.scope;
  const items = [...firing.items, ...riding];
  const detail = { ...firing.detail };
  let check: Record<string, unknown> | undefined;
  // A message or a command fires it whatever its check would say.
  const skip =
    firing.cause === 'message' || firing.cause === 'command'
      ? undefined
      : skipIfCheck(settings.skip_if);
  if (skip) {
    check = { name: skip.check };
    const outcome = await runCheck(deps, info, skip, scope);
    if ('error' in outcome) {
      check.result = 'failed';
      check.why = outcome.error;
    } else if (outcome.skip) {
      check.result = 'skip';
      const why = outcome.why ?? `${skip.check} holds`;
      const recorded = await ledger.recordFiring({
        process: info.name,
        cause: firing.cause,
        detail,
        check: { ...check, why },
        skipped: why,
        items: firing.items.map((item) => item.id),
      });
      return { firing: recorded.firing, skipped: why };
    } else {
      check.result = 'run';
      if (outcome.why) check.why = outcome.why;
    }
  }
  const reportTo: CreatorRef =
    settings.report_to === undefined || settings.report_to === REPORT_TO_YOU
      ? 'you'
      : (`person:${settings.report_to}` as CreatorRef);
  // Before its goal is made: a one-time process that has one never fires again.
  const lane = processLane(info, facts);
  if (!lane) {
    throw new AppError(
      `process ${info.name} names no model, and there is no cheap or mid one it may use`,
      { fix: 'name one with `lane` in its process.toml' },
    );
  }
  const flow = flowOf(deps.home, info.name);
  let goal = await ledger.processGoal(info.name);
  if (!goal || goal.state === 'done' || goal.state === 'cancelled') {
    goal = await ledger.createProcessGoal({
      process: info.name,
      mode: settings.mode === 'ongoing' ? 'ongoing' : 'once',
      planner: reportTo,
      project: scope,
      text: `Process ${info.name}: ${firstLine(flow) || 'its flow'}`,
    });
  }
  // A process of no project that is given something of a limited one works for it there, so the
  // project's companies hold for every model that reads it.
  let project = scope ?? firing.project ?? null;
  for (const item of items) {
    if (project !== null) break;
    const { projectOfItem } = await import('../ledger/visible.js');
    const about = await projectOfItem(ledger, item);
    if (about !== undefined && (await allowedCompanies(ledger, about))) project = about;
  }
  const inputs = [
    `Fired by ${firing.text}.`,
    ...(firing.extra === undefined ? [] : [firing.extra]),
    ...(await Promise.all(
      items.map(async (item) => {
        const row = await ledger.row(item.about);
        const body = (row?.body ?? {}) as Record<string, unknown>;
        const said =
          typeof body.text === 'string'
            ? body.text
            : typeof body.summary === 'string'
              ? `${String(body.status ?? '')}: ${body.summary}`
              : typeof body.why === 'string'
                ? body.why
                : '';
        const sender = item.kind === 'message' && item.byRun ? ` (run ${shortId(item.byRun)})` : '';
        return `- ${item.kind} from ${item.sender}${sender}${item.task ? ` about task ${shortId(item.task)}` : ''}: ${said}`;
      }),
    )),
  ].join('\n');
  const brief = await writeBrief(ledger, deps.home, {
    owner: info.ref,
    project: scope,
    goal: goal.text,
    input: {
      task: flow || `Do what process ${info.name} is for.`,
      done_when:
        "You followed the flow above for this firing and handed in your report: STATUS done with NEXT none when there's nothing to flag.",
      inputs,
    },
  });
  const recorded = await ledger.recordFiring({
    process: info.name,
    cause: firing.cause,
    detail,
    check,
    items: items.map((item) => item.id),
    assigner: reportTo,
    task: {
      goal: goal.id,
      title: `${info.name}: fired by ${firing.text}`,
      owner: info.ref,
      lane: lane.lane,
      effort: effortFor(undefined, info, deps.settings.runs.effort),
      ...(project === null ? {} : { project }),
      detail: { lane_why: lane.why },
      brief,
      ...(firing.session === undefined ? {} : { session: firing.session }),
    },
  });
  return { firing: recorded.firing, ...(recorded.task ? { task: recorded.task.id } : {}) };
}

/** Runs a `skip_if` check in the modification host (FR-04.06): never a command. */
async function runCheck(
  deps: FireDeps,
  info: AgentInfo,
  skip: { check: string; args: Record<string, unknown> },
  project: string | null,
): Promise<{ skip: boolean; why?: string | undefined } | { error: string }> {
  const { ledger } = deps;
  const resolution = await deps.loader.resolve('check', skip.check, project ?? undefined);
  if (!resolution) return { error: `there's no check "${skip.check}"` };
  const key = checkCursor(info.name);
  const saved = await ledger.cursor(key);
  let state: unknown;
  try {
    state = saved === undefined ? null : JSON.parse(saved);
  } catch {
    state = null;
  }
  const folder =
    project === null ? deps.home : ((await ledger.project(project))?.path ?? deps.home);
  try {
    const result = await callChecked(
      deps.host,
      resolution.part,
      'check',
      [
        {
          args: skip.args,
          state,
          process: info.name,
          project,
          folder,
          home: deps.home,
          // What's new since its last firing, for checks like `no-new-events` (P11 point 0.17).
          events: await ledger.eventsSinceFiring(info.name),
        },
      ],
      CheckResultSchema,
    );
    await ledger.setCursor(key, JSON.stringify(result.state ?? null));
    return { skip: result.skip, why: result.why };
  } catch (error) {
    if (!(error instanceof HostCallError)) throw error;
    deps.log(`process ${info.name}'s check ${skip.check} failed: ${error.message}; it runs`);
    return { error: error.message };
  }
}
