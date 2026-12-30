// The dispatcher (ADR-0027; FR-09.14–FR-09.18, FR-11.05, FR-13.09–FR-13.13, FR-13.18, FR-13.19,
// FR-03.09, FR-03.11, FR-03.15; P06 points 0.15, 0.16 and 0.23): one pass over the ledger,
// `dispatch(now)`, that starts the runs whose time has come through `start.ts`. The intents are rows
// that exist already: a `queued` task with its lane and effort. A pass first queues the `blocked`
// tasks whose time has come and makes `probing` each out pool whose reset has passed; then it goes
// through the ready tasks (queued, no live run, every task they wait for `done`) and the ones
// waiting for quota, in queue order: urgent, normal, low; within one, a task whose request was
// answered first; then goals in turn, the one whose last start is oldest first; then the oldest
// queued. Each gets the checks at the start in ADR-0027's order: the assignment's limits (a failure
// is a `refused` run, once), `max_parallel` over the creation tree (stays queued), the lane picker
// (none: `waiting-quota`, and an urgent task asks you which ready lane below its tier to use), the
// `budget` of the lane's pool (`waiting-quota`, its assigner alerted), and no `stop --all` hold. At
// most `tool_start_rate` runs start on one agent tool in any 60 s (`start-rate.ts`). Persons'
// pending items are intents too (`wake.ts`): a group whose collection window has passed is a wake
// run, first within its priority, started on the person's lane after its own checks.
import { goesOnLine } from '../lanes/fallback-words.js';
import { noteCompany } from '../lanes/review.js';
import { allowedCompanies, outsiders } from '../limits/companies.js';
import { adapterSupports } from '../abilities/supports.js';
import { parseAgentRef } from '../agents/names.js';
import { effortOfTask } from '../agents/effort.js';
import { loadAgents } from '../agents/load.js';
import type { AgentRef } from '../agents/names.js';
import { assignmentProblems } from '../goals/assignment.js';
import { linksOf } from '../goals/assign.js';
import type { Effort } from '../lanes/effort.js';
import {
  pickLane,
  pickRequestFor,
  readPickFacts,
  taskLanePicker,
  type PickFacts,
  type Picked,
  type PickRequest,
} from '../lanes/pick.js';
import { DEFAULT_SPARE_THRESHOLD } from '../lanes/lanes-file.js';
import { type KeptRow, type Ledger, type RunRow, type TaskRow } from '../ledger/ledger.js';
import { PRIORITIES, type Priority } from '../ledger/states.js';
import { checkBudget, checkParallel } from '../limits/check.js';
import { budgetInput, parallelInput } from '../limits/check-data.js';
import { checkReset } from '../quota/pools.js';
import { capVerdict } from '../quota/capped.js';
import { planWait } from '../quota/wait.js';
import { HANDOVER_PROMPT, keptOfTask, keptWait, noteRenewal, renewalDue } from '../runs/kept.js';
import { wakeRested } from '../runs/rest.js';
import {
  refuseStart,
  startTask,
  toolOf,
  startWake,
  type StartDeps,
  type StartOutcome,
  type TaskStart,
  type WakeStart,
} from '../runs/start.js';
import { worktreeKey, worktreeWait } from '../worktrees/worktrees.js';
import { startCmd } from '../flows/cmd.js';
import { cmdStepOf, isHarnessStep } from '../flows/run.js';
import { budgetWait, Turns } from '../flows/script/turns.js';
import { copyWait, needsNewCopy } from '../browser/copies.js';
import { gitEnvOf } from '../worktrees/git.js';
import {
  anyBudget,
  diskWaits,
  endDiskWait,
  needsNewWorktree,
  overBudget,
  waitForDisk,
  type DiskOver,
} from '../disk/budget.js';
import { cleanUpDisk } from '../disk/cleanup.js';
import { diskUse } from '../disk/measure.js';
import { StartRate } from './start-rate.js';
import { noteStartFailed } from '../runs/start-failed.js';
import { endStoreWait, storeWaits, waitForStore } from '../credentials/wait.js';
import { storeWaitWhy } from '../runs/outgoing.js';
import { scanWakes, wakeLane, wakePrompt, type WakeCandidate } from './wake.js';

export interface DispatchDeps extends StartDeps {
  /** The time now, in ms; for tests. */
  clock?: () => number;
  /**
   * Starts a task's run and resolves once it has started (or was refused); `start.ts` by default.
   * Its end is `done`.
   */
  start?: (input: TaskStart) => Promise<{ run: RunRow; done: Promise<unknown> }>;
  /** Starts a person's wake run, the same way; `startWake` by default (P06 point 0.17). */
  wake?: (input: WakeStart) => Promise<{ run: RunRow; done: Promise<unknown> }>;
  /**
   * Starts a flow's `cmd` step, the same way; `startCmd` by default (P26 point 7). A pass with no
   * daemon never gets here: a `cmd` step stays queued until one runs.
   */
  cmd?: (input: TaskStart) => Promise<{ run: RunRow; done: Promise<unknown> }>;
  /**
   * Why no run can start in the runtime asked for now (a forced terminal manager that isn't
   * running, P07 point 0.3): tasks stay `queued` and items pending, and nothing starts. A function
   * is asked only when something is there to start, so an idle pass asks the terminal manager
   * nothing.
   */
  runtimeDown?: string | (() => Promise<string | undefined>);
  /**
   * The disk cleanup job, run once in a pass when a budget is used up (ADR-0013 §9); the full job
   * by default, tests fake it.
   */
  cleanUp?: () => Promise<unknown>;
}

/** What one pass did, task by task. */
export interface DispatchResult {
  started: { task: string; run: string; lane: string; why: string }[];
  refused: { task: string; why: string }[];
  /** Tasks that went to `waiting-quota`, with why. */
  waiting: { task: string; why: string }[];
  /** Tasks that stay as they are this pass, with why (a slot, a probe, the start rate). */
  held: { task: string; why: string }[];
  /** Requests raised to you for urgent work with no lane left (FR-13.13). */
  asked: string[];
  /** Each started run's end. */
  done: Promise<unknown>[];
  /** Set when a `stop --all` hold keeps everything from starting (FR-11.27). */
  hold?: string;
  /** Set when the runtime asked for can't start runs now: everything waits (P07 point 0.3). */
  runtimeWait?: string;
  /** Wake runs started (FR-09.25), each with the items it took. */
  woken: { person: string; goal: string | null; run: string; lane: string; items: string[] }[];
  /** Kept conversations that start anew: the run that writes each one's note (P57). */
  renewing: { agent: string; run: string; why: string }[];
  /** Persons' groups of items that wait this pass, with why. */
  sleeping: { person: string; goal: string | null; why: string }[];
  /** When a group of items still collecting, or work held by the start rate, is due (ms). */
  nextAt?: number;
}

const RANK: Record<Priority, number> = Object.fromEntries(
  PRIORITIES.map((priority, at) => [priority, at]),
) as Record<Priority, number>;

/** A start through `start.ts` that resolves once its run has started; its end is `done`. */
function resolvingAtStart<I extends { onStarted?: ((run: RunRow) => void) | undefined }>(
  begin: (input: I) => Promise<StartOutcome>,
) {
  return (input: I): Promise<{ run: RunRow; done: Promise<unknown> }> =>
    new Promise((resolve, reject) => {
      let started: RunRow | undefined;
      const done = begin({
        ...input,
        onStarted: (run) => {
          started = run;
          resolve({ run, done });
        },
      }).then(
        (result) => {
          if (!started) resolve({ run: result.run, done: Promise.resolve(result) });
          return result;
        },
        (error: unknown) => {
          if (!started) {
            reject(error instanceof Error ? error : new Error(String(error)));
            return undefined;
          }
          // Passed on: whoever waits for the run's end hears of it (P78 R6).
          throw error;
        },
      );
    });
}

/** Starts a task's run through `start.ts`, resolving once it has started. */
export function startThroughRunner(deps: StartDeps) {
  return resolvingAtStart((input: TaskStart) => startTask(deps, input));
}

/** Starts a flow's `cmd` step through `flows/cmd.ts`, resolving once its run has started. */
export function cmdThroughRunner(deps: StartDeps) {
  return resolvingAtStart((input: TaskStart) => startCmd(deps, input));
}

/** Starts a person's wake run through `start.ts`, resolving once it has started. */
export function wakeThroughRunner(deps: StartDeps) {
  return resolvingAtStart((input: WakeStart) => startWake(deps, input));
}

/** One pass of the dispatcher (ADR-0027). */
export async function dispatch(deps: DispatchDeps): Promise<DispatchResult> {
  const { ledger, settings } = deps;
  const now = deps.clock?.() ?? Date.now();
  const result: DispatchResult = {
    started: [],
    refused: [],
    waiting: [],
    held: [],
    asked: [],
    done: [],
    woken: [],
    renewing: [],
    sleeping: [],
  };
  const hold = await ledger.holdActive();
  if (hold) {
    result.hold = hold;
    return result;
  }
  if (typeof deps.runtimeDown === 'string') {
    result.runtimeWait = deps.runtimeDown;
    return result;
  }
  const runtimeDown = async (): Promise<boolean> => {
    if (typeof deps.runtimeDown !== 'function') return false;
    const why = await deps.runtimeDown();
    if (why === undefined) return false;
    result.runtimeWait = why;
    return true;
  };
  // Blocked tasks whose time has come are queued first (FR-09.27).
  await ledger.arriveTimes(new Date(now).toISOString());
  // Parents that ended their turn go on once a helper has news (P57).
  await wakeRested(ledger);
  // Each adapter's kinds of need, asked once a pass when something is to start: a lane that lacks
  // one is never picked (FR-08.16).
  let supports: Map<string, string[]> | undefined;
  /** The pick facts now, with each adapter's kinds of need when `abilities` has any. */
  const factsFor = async (abilities: readonly string[]): Promise<PickFacts> =>
    readPickFacts(
      ledger,
      deps.home,
      abilities.length > 0
        ? (supports ??= await adapterSupports(deps.host, deps.loader))
        : undefined,
      now,
    );
  // An out pool whose reset has passed lets one run through (FR-13.18).
  let facts = await readPickFacts(ledger, deps.home, undefined, now);
  await probePools(deps, facts, now);
  facts = await readPickFacts(ledger, deps.home, undefined, now);

  // How many runs may start on each agent tool now (FR-11.05).
  const rate = await StartRate.read(ledger, facts.lanes, settings.runs.toolStartRate, now);
  const wakeAt = (at: number): void => {
    result.nextAt = result.nextAt === undefined ? at : Math.min(result.nextAt, at);
  };
  // A run's end asks the lane picker after out-of-quota or an adapter failure (FR-13.10).
  const start =
    deps.start ?? startThroughRunner({ ...deps, pickLane: deps.pickLane ?? endPicker(deps) });
  const candidates = await readyTasks(deps);
  const backlog = await ledger.backlog();
  for (const one of candidates) one.first = backlog.first.get(one.id) ?? 0;
  // Persons' items whose window has passed: one wake run per (person, goal) (P06 point 0.17).
  const wakes = await scanWakes({ ledger, settings }, now);
  if (wakes.nextAt !== undefined) result.nextAt = wakes.nextAt;
  for (const wake of wakes.ready) {
    candidates.push({
      wake,
      priority: wake.priority,
      answered: true,
      goal: wake.goal?.id ?? null,
      since: wake.oldest,
      id: `${wake.person}|${wake.goal?.id ?? ''}`,
    });
  }
  const wakeStart = deps.wake ?? wakeThroughRunner(deps);
  const cmdStart = deps.cmd ?? cmdThroughRunner(deps);
  const lastStarts = await ledger.goalLastStarts(candidates.flatMap((one) => one.goal ?? []));
  const agents = await loadAgents({
    home: deps.home,
    lanes: facts.lanes,
    registry: await ledger.agents(),
    projects: new Set((await ledger.projects()).map((project) => project.name)),
    loader: deps.loader,
    // A person from before P17 with no project folder gets `everywhere = true` written.
    ledger,
  });

  // A paused person or process gets no new run; its running one ends normally (FR-11.32).
  const pauses = await ledger.pauses();
  const pausedWhy = (ref: string): string | undefined => {
    const pause = pauses.get(ref);
    return pause ? `${ref} is paused by ${pause.by}` : undefined;
  };
  const processesStarted = new Set<string>();
  /** The kept conversations a run started in this pass goes on in (P57). */
  const keptTaken = new Set<string>();
  /**
   * Has a kept conversation's last session write its handover note, when the next has to be a new
   * one: it got long, or (with `lane`) goes on on another lane or by other rules. True when the note
   * is being written, and what waits goes on after it. A lane that can't run now writes none: the
   * new session gets the last messages and reports instead.
   */
  const renewFirst = async (kept: KeptRow | undefined, lane?: string): Promise<boolean> => {
    if (!kept || keptTaken.has(kept.id)) return false;
    const next = lane === undefined ? undefined : { lane };
    const due = await renewalDue(ledger, deps.home, kept, settings.on.renewTokens, next);
    const pool = due && facts.lanes.lanes[due.lane]?.pool;
    const state = pool === undefined ? undefined : facts.pools.get(pool)?.state;
    if (!due || pool === undefined || state === 'out' || state === 'probing') return false;
    // A lock set since: the old model's company may not see the project now, so it writes nothing.
    const about = kept.project;
    if (
      about &&
      outsiders(await allowedCompanies(ledger, about), facts.lanes.lanes[due.lane]!).length
    ) {
      await noteRenewal(ledger, kept, kept.runs.at(-1)!, due.why, '');
      return false;
    }
    if (rate.full(due.lane) || (await runtimeDown())) return false;
    try {
      const { run, done } = await wakeStart({
        person: kept.agent.slice(kept.agent.indexOf(':') + 1),
        goal: kept.goal,
        prompt: HANDOVER_PROMPT,
        items: [],
        lane: due.lane,
        why: `writes a note for its new session: ${due.why}`,
        kept,
        handover: due.why,
      });
      result.done.push(done.catch(() => undefined));
      rate.take(due.lane);
      keptTaken.add(kept.id);
      result.renewing.push({ agent: kept.agent, run: run.id, why: due.why });
      return true;
    } catch {
      await noteRenewal(ledger, kept, kept.runs.at(-1)!, due.why, '');
      return false;
    }
  };
  /** The person worktrees a run started in this pass takes (P08 point 0.8). */
  const worktreesTaken = new Set<string>();
  /** What the steps of a script's run leave free for the next one (P74). */
  const turns = await Turns.read(ledger, (task) =>
    task.owner?.startsWith('bare:')
      ? settings.runs.tools
      : (agents.find((one) => one.ref === task.owner)?.person?.tools ?? settings.runs.tools),
  );
  /** Whether this pass ran the cleanup job for a budget already. */
  const disk = { cleaned: false };
  // A task that waited for disk and isn't queued any more waits no longer.
  for (const id of await diskWaits(ledger)) {
    if ((await ledger.task(id))?.state !== 'queued') await endDiskWait(ledger, id);
  }
  /** Why the password store can't be read, asked once a pass: no model is sent anything then. */
  let asking: Promise<string | undefined> | undefined;
  const storeProblem = (): Promise<string | undefined> =>
    (asking ??= (async () => {
      const why = await deps.credentials?.problem();
      return why === undefined ? undefined : storeWaitWhy(why);
    })());
  for (const id of await storeWaits(ledger)) {
    const state = (await ledger.task(id))?.state;
    if (state !== 'queued' && state !== 'waiting-quota') await endStoreWait(ledger, id);
  }
  // A conversation that got long is renewed at once, while its tool still has it at hand.
  for (const kept of await ledger.kept()) {
    if (kept.state !== 'on' || pausedWhy(kept.agent) || (await keptWait(ledger, kept))) continue;
    if (await storeProblem()) continue;
    await renewFirst(kept);
  }
  if (candidates.length > 0 && (await runtimeDown())) return result;
  while (candidates.length > 0) {
    // Queue order (point 0.15), worked out again after each start so goals take turns.
    candidates.sort((a, b) => order(a, b, lastStarts));
    const next = candidates.shift()!;
    if (next.wake) {
      const paused = pausedWhy(`person:${next.wake.person}`);
      if (paused) {
        result.sleeping.push({ person: next.wake.person, goal: next.goal, why: paused });
        continue;
      }
      const unreadable = await storeProblem();
      if (unreadable) {
        result.sleeping.push({ person: next.wake.person, goal: next.goal, why: unreadable });
        continue;
      }
      const person = next.wake.person;
      const out = await budgetWait(ledger, { flowEntry: null, lane: null, goal: next.goal });
      if (out !== undefined) {
        result.sleeping.push({ person, goal: next.goal, why: out });
        continue;
      }
      const waking = agents.find((one) => one.kind === 'person' && one.name === person);
      facts = await factsFor(waking?.person?.abilities ?? []);
      const pass = { facts, agents, now, start: wakeStart, result, rate, wakeAt };
      if (next.wake.kept && keptTaken.has(next.wake.kept.id)) continue;
      const { kept } = next.wake;
      if (await wakeOne(deps, next.wake, { ...pass, renew: (lane) => renewFirst(kept, lane) })) {
        if (next.wake.kept) keptTaken.add(next.wake.kept.id);
        if (next.goal !== null) lastStarts.set(next.goal, new Date(now).toISOString());
      }
      continue;
    }
    const task = (await ledger.task(next.task!.id))!;
    if (task.state !== 'queued' && task.state !== 'waiting-quota') continue;
    const paused = task.owner === null ? undefined : pausedWhy(task.owner);
    if (paused) {
      result.held.push({ task: task.id, why: paused });
      continue;
    }
    // What antctl does itself for a script, another flow's run or joining copies, is the script
    // driver's (P74); and a script's steps go so many at once, those that write one after another.
    if (await isHarnessStep(ledger, task)) continue;
    const spent = await budgetWait(ledger, task);
    if (spent !== undefined) {
      result.held.push({ task: task.id, why: spent });
      continue;
    }
    const turn = await turns.why(task);
    if (turn !== undefined) {
      result.held.push({ task: task.id, why: turn });
      continue;
    }
    // A flow's `cmd` step (P26 point 7): the daemon runs it itself, so it's told apart here, before
    // any lane, pool, quota or limit lookup. It works in the flow run's worktree or the project's
    // folder, which must be free first.
    if (await cmdStepOf(ledger, task)) {
      const busyTree = await worktreeWait(ledger, deps.home, task, worktreesTaken);
      if (busyTree) {
        result.held.push({ task: task.id, why: busyTree.why });
        continue;
      }
      try {
        const { run, done } = await cmdStart({
          task,
          why: 'a cmd step: the background helper runs it',
        });
        await turns.take(task);
        result.done.push(done.catch(() => undefined));
        result.started.push({
          task: task.id,
          run: run.id,
          lane: run.lane,
          why: 'a cmd step: the background helper runs it',
        });
      } catch (error) {
        result.held.push({
          task: task.id,
          why: error instanceof Error ? error.message : String(error),
        });
      }
      continue;
    }
    const owner = task.owner!;
    // A person that is on does one thing at a time in its kept conversation, and none asleep (P57).
    const kept = await keptOfTask(ledger, task);
    if (kept) {
      const wait = keptTaken.has(kept.id)
        ? `${owner} is on and busy`
        : await keptWait(ledger, kept);
      if (wait) {
        result.held.push({ task: task.id, why: wait });
        continue;
      }
    }
    if (owner.startsWith('process:') && processesStarted.has(owner)) {
      result.held.push({ task: task.id, why: `another firing of ${owner} runs` });
      continue;
    }
    // Before anything of it is prepared: with the password store unreadable it waits (P78).
    const unreadable = await storeProblem();
    if (unreadable) {
      await waitForStore(ledger, task.id, unreadable);
      result.held.push({ task: task.id, why: unreadable });
      continue;
    }
    const bare = owner.startsWith('bare:');
    const effort: Effort = await effortOfTask(deps.home, task, settings.runs.effort);
    // 2. The assignment's limits, again, since limits change.
    const givenBy = await ledger.assignedBy(task);
    const problems = await assignmentProblems(
      { ledger, home: deps.home, lanes: facts.lanes, agents, loader: deps.loader },
      {
        // A flow's step is given out by whoever started the flow, with that one's limits (P74).
        assigner: givenBy,
        chain: task.chain,
        links: await linksOf(ledger, task),
        laneByAssigner: await ledger.taskLanePicked(task.id),
        owner,
        lane: task.lane ?? '',
        effort,
        project: task.project,
      },
    );
    if (problems.length > 0 && task.state === 'queued') {
      const why = problems.map((problem) => problem.why).join('; ');
      await refuseStart(deps, task, why);
      result.refused.push({ task: task.id, why });
      continue;
    }
    // 3. A slot under `max_parallel` (bare lanes count against their assigner).
    const counted = bare ? (parseAgentRef(givenBy) ? givenBy : undefined) : owner;
    if (counted) {
      const parallel = checkParallel(await parallelInput(ledger, counted, task.id));
      if (!parallel.allowed) {
        result.held.push({ task: task.id, why: parallel.why });
        continue;
      }
    }
    // Work handed on counts against the agent that handed it, as well as against the one doing it
    // (P44 point 4); the tasks above this one, which wait on it, aren't counted.
    const handedBy = parseAgentRef(givenBy) ? givenBy : undefined;
    if (handedBy !== undefined && handedBy !== counted) {
      const parallel = checkParallel(await parallelInput(ledger, handedBy, task.id, true));
      if (!parallel.allowed) {
        result.held.push({ task: task.id, why: parallel.why });
        continue;
      }
    }
    // A person's reused worktree, or one it takes over, free of another task's live run.
    const busy = await worktreeWait(ledger, deps.home, task, worktreesTaken);
    if (busy) {
      result.held.push({ task: task.id, why: busy.why });
      continue;
    }
    // 4. A lane that can take the run: the task's, or a fallback.
    const request = await pickRequestFor(
      {
        ...deps,
        anyVendor: settings.runs.fallbackAnyVendor,
        fallback: settings.runs.fallback,
        paidUse: settings.runs.paidUse,
      },
      task,
      { effort, low: next.priority === 'low' },
    );
    // Its browser copy free of a window, and a new one not made while the main profile is open.
    const browser = await copyWait(
      ledger,
      deps.home,
      task,
      request.abilities,
      request.abilityParts,
    );
    if (browser) {
      result.held.push({ task: task.id, why: browser });
      continue;
    }
    facts = await factsFor(request.abilities);
    const picked = pickLane(facts, request);
    if (picked.lane === null) {
      if (picked.busy) {
        result.held.push({ task: task.id, why: picked.why });
        continue;
      }
      const wait = poolWait(facts, task, request, picked);
      // One already waiting is written again only when your cap starts or stops being why.
      if (task.state === 'queued' || (await capChanged(ledger, task.id, wait))) {
        if (task.state !== 'queued') await ledger.moveTask(task.id, 'queued', 'cap changed');
        await ledger.waitForQuota(task.id, picked.why, false, wait);
        result.waiting.push({ task: task.id, why: picked.why });
        if (next.priority === 'urgent') {
          const asked = await askForLane(deps, task, facts, effort);
          if (asked) result.asked.push(asked);
        }
      }
      continue;
    }
    // Past its usual threshold a plan takes one low job at a time: its share is known late (P55).
    if (next.priority === 'low') {
      const one = await lowRunOn(ledger, facts, picked.lane);
      if (one !== undefined) {
        result.held.push({ task: task.id, why: one });
        continue;
      }
    }
    // The tool's start rate (FR-11.05): the task waits its turn on that lane, never on another's.
    const full = rate.full(picked.lane);
    if (full) {
      result.held.push({ task: task.id, why: full.why });
      wakeAt(full.until);
      continue;
    }
    // The pool's `budget` for the agent's whole tree (FR-13.19) and for the task's project
    // (FR-03.24, P19 point 10).
    if (counted || task.project || handedBy !== undefined) {
      const input = await budgetInput(
        ledger,
        deps.home,
        counted ?? 'you',
        picked.lane,
        now,
        task.project ?? undefined,
      );
      let budget = input ? checkBudget(input) : ({ allowed: true } as const);
      // The pool's `budget` of the agent that handed the task on counts it too (P44 point 4).
      if (budget.allowed && handedBy !== undefined && handedBy !== counted) {
        const above = await budgetInput(ledger, deps.home, handedBy, picked.lane, now);
        if (above) budget = checkBudget(above);
      }
      if (!budget.allowed) {
        if (task.state === 'queued') {
          await ledger.waitForQuota(task.id, budget.why, true, {
            pool: facts.lanes.lanes[picked.lane]?.pool ?? null,
            window: budget.window ?? null,
            budget: budget.on,
          });
          result.waiting.push({ task: task.id, why: budget.why });
        }
        continue;
      }
    }
    // 5. A new worktree fits every disk budget that's set (ADR-0027 point 5, FR-06.08).
    const noRoom = await diskProblem(deps, task, counted, request.abilities, now, disk);
    if (noRoom) {
      result.held.push({ task: task.id, why: `disk: ${noRoom.why}` });
      if (task.state === 'queued') await waitForDisk(ledger, task.id, noRoom);
      continue;
    }
    if (task.state === 'waiting-quota') await ledger.moveTask(task.id, 'queued', 'quota back');
    if (await renewFirst(kept, picked.lane)) {
      result.held.push({ task: task.id, why: `${owner} writes a note for its new session first` });
      continue;
    }
    const fresh = (await ledger.task(task.id))!;
    await endDiskWait(ledger, task.id);
    await endStoreWait(ledger, task.id);
    try {
      const pool = facts.lanes.lanes[picked.lane]?.pool;
      const { run, done } = await start({
        task: fresh,
        lane: picked.lane,
        why: picked.why,
        ...(picked.skipped.length > 0 ? { skipped: picked.skipped } : {}),
        ...(picked.probe && pool ? { probe: pool } : {}),
      });
      result.done.push(done.catch(() => undefined));
      // Said once per start, and never in the way of the run.
      if (run.endReason !== 'refused') {
        if (request.review) {
          await noteCompany(ledger, task.id, picked.sameCompany === true).catch(() => undefined);
        }
        if (task.lane !== null && picked.lane !== task.lane && !request.emptiest) {
          const why = goesOnLine(facts, {
            who: parseAgentRef(owner)?.name ?? `task ${task.id.slice(-8)}`,
            own: task.lane,
            lane: picked.lane,
            why: picked.skipped[0]?.why ?? picked.why,
            sameCompany: picked.sameCompany,
            conversation: kept !== undefined && kept !== null,
          });
          await ledger
            .recordHarness(
              FALLBACK_EVENT,
              { task: task.id, run: run.id, lane: picked.lane, why },
              { project: task.project, tell: 'you', kind: 'notice' },
            )
            .catch(() => undefined);
        }
      }
      if (owner.startsWith('process:')) processesStarted.add(owner);
      if (kept) keptTaken.add(kept.id);
      const key = await worktreeKey(ledger, deps.home, task);
      if (key) worktreesTaken.add(key);
      if (run.endReason === 'refused') {
        result.refused.push({ task: task.id, why: 'refused at the start' });
      } else {
        rate.take(picked.lane);
        await turns.take(task);
        result.started.push({ task: task.id, run: run.id, lane: picked.lane, why: picked.why });
      }
      if (task.goal !== null) lastStarts.set(task.goal, new Date(now).toISOString());
    } catch (error) {
      // A pool's gate taken meanwhile, or a start that couldn't begin: the task waits.
      const why = error instanceof Error ? error.message : String(error);
      await noteStartFailed(ledger, task.id, why).catch(() => undefined);
      result.held.push({ task: task.id, why });
    }
  }
  return result;
}

/** The row saying a job goes on with another model than its own. */
const FALLBACK_EVENT = 'lane.fallback';

/**
 * What a task with no lane left waits for (FR-13.12, P10 point 0.9): its own lane's pool, with the
 * window its tool reports used up (else the pool's highest) and the reset when it's out. With its
 * own model capped: `capped` when only the cap is why, else the pool of one that comes back.
 */
function poolWait(
  facts: PickFacts,
  task: TaskRow,
  request: PickRequest,
  picked: Picked,
): Record<string, unknown> {
  const own = task.lane ?? '';
  const cap = capVerdict(facts, request, picked);
  if (!cap) return planWait(facts, own);
  if (cap.capped) return { ...planWait(facts, own), capped: cap.capped };
  return { ...planWait(facts, cap.back[0]!), capped_own: own };
}

/** Whether your cap has started or stopped being why `task` waits, since its wait was written. */
async function capChanged(
  ledger: Ledger,
  task: string,
  now: Record<string, unknown>,
): Promise<boolean> {
  const before = (await ledger.quotaWait(task))?.wait ?? {};
  return Boolean(before.capped) !== Boolean(now.capped) || before.capped_own !== now.capped_own;
}

/**
 * The disk budget a task's new worktree would go over (ADR-0013 §9), or undefined: none set, no new
 * worktree needed, or room. Over one, the cleanup job runs first, once a pass.
 */
async function diskProblem(
  deps: DispatchDeps,
  task: TaskRow,
  counted: string | undefined,
  abilities: readonly string[],
  now: number,
  pass: { cleaned: boolean },
): Promise<DiskOver | undefined> {
  const { ledger, settings } = deps;
  if (!(await anyBudget(ledger, settings, counted))) return undefined;
  if (
    !(await needsNewWorktree(ledger, deps.home, task, abilities)) &&
    !(await needsNewCopy(
      ledger,
      deps.home,
      task,
      abilities,
      await deps.loader.effective('ability', task.project ?? undefined),
    ))
  ) {
    return undefined;
  }
  const over = await overBudget(
    ledger,
    settings,
    counted,
    await diskUse(ledger, deps.home, { now }),
  );
  if (!over || pass.cleaned) return over;
  pass.cleaned = true;
  await (
    deps.cleanUp ??
    (() =>
      cleanUpDisk({ ledger, home: deps.home, git: gitEnvOf(deps), settings, now }, { full: true }))
  )();
  return overBudget(ledger, settings, counted, await diskUse(ledger, deps.home, { now }));
}

/** An intent the pass may start: a ready task, or a person's items to wake it for. */
interface Candidate {
  /** A job of the backlog that was put first (P55). */
  first?: number;
  task?: TaskRow;
  wake?: WakeCandidate;
  priority: Priority;
  /** A wake run, or a task a request of which was answered since its last run: they unblock others. */
  answered: boolean;
  goal: string | null;
  /** When it became ready: the task's last change, or the wake's oldest item. */
  since: string;
  id: string;
}

/** Why a low job waits for another on the plan of `lane` that is past its usual threshold (P55). */
async function lowRunOn(
  ledger: Ledger,
  facts: PickFacts,
  lane: string,
): Promise<string | undefined> {
  const pool = facts.lanes.lanes[lane]?.pool ?? '';
  const usual = facts.lanes.pools[pool]?.spare_threshold ?? DEFAULT_SPARE_THRESHOLD;
  if ((facts.percents?.get(pool) ?? 0) < usual) return undefined;
  for (const run of await ledger.runningRuns()) {
    if (facts.lanes.lanes[run.lane]?.pool !== pool || run.task === null) continue;
    const goal = (await ledger.task(run.task))?.goal ?? null;
    if (goal !== null && (await ledger.goal(goal))?.priority === 'low') {
      return `another low job runs on pool ${pool}, past its usual ${usual}%`;
    }
  }
  return undefined;
}

/** Queue order (point 0.15). */
function order(a: Candidate, b: Candidate, lastStarts: ReadonlyMap<string, string>): number {
  const last = (one: Candidate): string => lastStarts.get(one.goal ?? '') ?? '';
  return (
    RANK[a.priority] - RANK[b.priority] ||
    (b.first ?? 0) - (a.first ?? 0) ||
    Number(b.answered) - Number(a.answered) ||
    last(a).localeCompare(last(b)) ||
    a.since.localeCompare(b.since) ||
    a.id.localeCompare(b.id)
  );
}

/**
 * Starts one wake run when its checks pass (ADR-0027): the person ready and under its
 * `max_parallel`, a lane, the pool's `budget`. True when it started.
 */
async function wakeOne(
  deps: DispatchDeps,
  wake: WakeCandidate,
  pass: {
    facts: PickFacts;
    agents: Awaited<ReturnType<typeof loadAgents>>;
    now: number;
    start: (input: WakeStart) => Promise<{ run: RunRow; done: Promise<unknown> }>;
    result: DispatchResult;
    rate: StartRate;
    wakeAt: (at: number) => void;
    /** Starts the person's handover note first, when its conversation has to start anew (P57). */
    renew: (lane: string) => Promise<boolean>;
  },
): Promise<boolean> {
  const goal = wake.goal?.id ?? null;
  const checked = await wakeLane(deps, wake, pass.facts, pass.agents, pass.now);
  if ('held' in checked) {
    pass.result.sleeping.push({ person: wake.person, goal, why: checked.held });
    return false;
  }
  const full = pass.rate.full(checked.lane);
  if (full) {
    pass.result.sleeping.push({ person: wake.person, goal, why: full.why });
    pass.wakeAt(full.until);
    return false;
  }
  if (await pass.renew(checked.lane)) return true;
  const own = pass.agents.find((one) => one.kind === 'person' && one.name === wake.person)?.person
    ?.default_lane;
  try {
    const { run, done } = await pass.start({
      person: wake.person,
      goal,
      prompt: await wakePrompt(deps.ledger, wake, deps.settings),
      items: wake.items.map((item) => item.id),
      lane: checked.lane,
      why: checked.why,
      kept: wake.kept,
    });
    pass.result.done.push(done.catch(() => undefined));
    if (own !== undefined && own !== checked.lane) {
      const why = goesOnLine(pass.facts, {
        who: wake.person,
        own,
        lane: checked.lane,
        why: checked.why,
        conversation: wake.kept !== undefined,
      });
      await deps.ledger
        .recordHarness(
          FALLBACK_EVENT,
          { run: run.id, lane: checked.lane, why },
          {
            project: wake.goal?.project ?? wake.kept?.project ?? null,
            tell: 'you',
            kind: 'notice',
          },
        )
        .catch(() => undefined);
    }
    pass.rate.take(checked.lane);
    pass.result.woken.push({
      person: wake.person,
      goal,
      run: run.id,
      lane: checked.lane,
      items: wake.items.map((item) => item.id),
    });
    return true;
  } catch (error) {
    pass.result.sleeping.push({
      person: wake.person,
      goal,
      why: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * The tasks a pass may start (ADR-0027 point 1): a goal's task, `queued` or `waiting-quota`, with
 * no live run, every task it waits for `done`, its goal open.
 */
async function readyTasks(deps: DispatchDeps): Promise<Candidate[]> {
  const { ledger } = deps;
  const live = await ledger.runningRuns();
  const running = new Set(live.map((run) => run.task));
  // A process's firings run one at a time (FR-01.08).
  const busy = new Set(
    live.map((run) => run.agent).filter((agent) => agent?.startsWith('process:')),
  );
  const out: Candidate[] = [];
  const goals = new Map<string, Priority | null>();
  for (const task of await ledger.tasksIn(['queued', 'waiting-quota'])) {
    if (task.goal === null || task.owner === null || running.has(task.id)) continue;
    if (busy.has(task.owner as AgentRef)) continue;
    if (!goals.has(task.goal)) {
      const goal = await ledger.goal(task.goal);
      goals.set(
        task.goal,
        goal && goal.state !== 'cancelled' && goal.state !== 'done' ? goal.priority : null,
      );
    }
    const priority = goals.get(task.goal);
    if (!priority) continue;
    let waiting = false;
    for (const other of task.waitsFor) {
      if ((await ledger.task(other))?.state !== 'done') waiting = true;
    }
    if (waiting) continue;
    out.push({
      task,
      priority,
      answered: (await ledger.answersFor(task.id)).length > 0,
      goal: task.goal,
      since: task.updatedAt,
      id: task.id,
    });
  }
  return out;
}

/**
 * Checks each out pool whose reset time has passed (FR-13.18, ADR-0030 point 6): through its tool's
 * own quota report where the adapter has one, else it's `probing` at once. A pool still out waits
 * for its next back-off step, so the check runs at those steps only, never every pass.
 */
async function probePools(deps: DispatchDeps, facts: PickFacts, now: number): Promise<void> {
  for (const pool of facts.pools.values()) {
    if (pool.state !== 'out' || pool.until === null || Date.parse(pool.until) > now) continue;
    const lanes = Object.entries(facts.lanes.lanes).filter(([, lane]) => lane.pool === pool.pool);
    let tool: Exclude<Awaited<ReturnType<typeof toolOf>>, string> | undefined;
    for (const [, lane] of lanes) {
      // A tool that can't be found or asked makes no check: the pool's next run is its probe.
      const found = await toolOf(deps, lane).catch(() => 'no tool');
      if (typeof found !== 'string') {
        tool = found;
        break;
      }
    }
    await checkReset(
      { ...deps, clock: () => now },
      { name: lanes[0]?.[0] ?? '', pool: pool.pool },
      pool,
      tool,
    );
  }
}

/**
 * Asks you about an urgent task with no lane left (FR-13.13, point 0.23): the ready lanes below
 * its tier it could use. `decide <id> wait` keeps it waiting; `decide <id> use <lane>` queues it
 * on that lane, still within every other check.
 */
async function askForLane(
  deps: DispatchDeps,
  task: TaskRow,
  facts: PickFacts,
  effort: Effort,
): Promise<string | undefined> {
  const own = facts.lanes.lanes[task.lane ?? ''];
  const TIER = { cheap: 0, mid: 1, strong: 2, unconfirmed: -1 } as const;
  const below = Object.entries(facts.lanes.lanes)
    .filter(([, lane]) => lane.tier !== 'unconfirmed' && own && TIER[lane.tier] < TIER[own.tier])
    .map(([name]) => name);
  const request = await pickRequestFor(
    {
      ...deps,
      anyVendor: deps.settings.runs.fallbackAnyVendor,
      fallback: deps.settings.runs.fallback,
      paidUse: deps.settings.runs.paidUse,
    },
    task,
    { effort, low: false },
  );
  const usable = below.filter(
    (name) => pickLane(facts, { ...request, lane: name, fallbacks: [name] }).lane === name,
  );
  return deps.ledger.askForLane(task.id, usable);
}

/** The lane picker for a run's end, for runs the dispatcher starts (FR-13.10). */
export function endPicker(deps: StartDeps): StartDeps['pickLane'] {
  return taskLanePicker({
    ...deps,
    effort: deps.settings.runs.effort,
    anyVendor: deps.settings.runs.fallbackAnyVendor,
    fallback: deps.settings.runs.fallback,
    paidUse: deps.settings.runs.paidUse,
  });
}
