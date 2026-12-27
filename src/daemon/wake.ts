// Waking persons for their events (ADR-0023 §6, ADR-0026, ADR-0027; FR-09.25, FR-10.15, FR-11.14,
// FR-11.15; P06 points 0.9, 0.10, 0.17): every pending inbox item of a person is an intent. Items go
// in groups, one per (person, goal) and one per person for items outside any goal; a group is woken
// once its oldest item is `[daemon] wake_window_seconds` old, in one wake run, and never while a
// wake run of the same pair is live or another holds the goal's claim, so items arriving meanwhile
// wait for the next one, while wake runs for different goals run side by side. An item written by
// a run of its own recipient never wakes it: it's settled at once. An item handed out
// `[messages] delivery_attempts` times without being handled is `failed`, and its sender is told.
// A person's item about a task it started (the task's report, or its end short: stopped, failed)
// wakes nobody while the run that started it is live, or is queued to go on after ending short of a
// report: that run gets it from `antctl wait`, and its own report settles it (`endRun`) when the
// task is final. Any other end of that run, or a task left undecided, leaves it to wake the person.
// Items for you wait in your inbox; a process's items are its firings (P06 phase 11); an item that
// goes with a task's run waits for that run.
import { parseAgentRef } from '../agents/names.js';
import { effortFor } from '../agents/effort.js';
import type { AgentInfo } from '../agents/load.js';
import { howToAnswer, itemText } from '../cli/inbox.js';
import { shortId } from '../cli/ids.js';
import type { Effort } from '../lanes/effort.js';
import { askedOf, fallbackSaid } from '../lanes/fallback.js';
import { fallbackOrder, pickLane, type PickFacts, type Picked } from '../lanes/pick.js';
import {
  KEPT_EVENTS,
  type GoalRow,
  type InboxItem,
  type KeptRow,
  type Ledger,
} from '../ledger/ledger.js';
import { keptWait } from '../runs/kept.js';
import { restingTask } from '../runs/rest.js';
import { PRIORITIES, isFinalTask, type Priority } from '../ledger/states.js';
import { checkBudget, checkParallel, type HeldLimit } from '../limits/check.js';
import { allowedCompanies, outsiders } from '../limits/companies.js';
import { projectOfItem } from '../ledger/visible.js';
import { paidUseOf } from '../quota/paid.js';
import { budgetInput, heldLimits, parallelInput } from '../limits/check-data.js';
import type { PartsLoader } from '../mods/loader.js';
import { COMMAND } from '../name.js';
import type { Settings } from '../settings/settings.js';

/** A group of a person's items to wake it for. */
export interface WakeCandidate {
  person: string;
  /** The goal the items are about; none for items outside any goal. */
  goal: GoalRow | null;
  items: InboxItem[];
  priority: Priority;
  /** When the oldest item came. */
  oldest: string;
  /** The kept conversation they go to, for a person that is on (P57). */
  kept?: KeptRow;
}

/** What a scan of the pending items found and did. */
export interface WakeScan {
  /** Groups whose window has passed, with no wake run of theirs live. */
  ready: WakeCandidate[];
  /** When the next group's window passes, if one is still collecting (ms). */
  nextAt?: number;
  /** Items failed after too many deliveries. */
  failed: string[];
  /** Items settled at once: their own recipient's run wrote them. */
  settled: string[];
}

/** Groups the pending items of persons and finds those to wake now (P06 point 0.17). */
export async function scanWakes(
  deps: { ledger: Ledger; settings: Settings },
  now: number,
): Promise<WakeScan> {
  const { ledger, settings } = deps;
  const scan: WakeScan = { ready: [], failed: [], settled: [] };
  const agents = new Map<string, string | null>();
  const agentOf = async (run: string): Promise<string | null> => {
    if (!agents.has(run)) agents.set(run, (await ledger.run(run))?.agent ?? null);
    return agents.get(run)!;
  };
  const groups = new Map<string, InboxItem[]>();
  const keptOf = new Map<string, KeptRow>();
  for (const item of await ledger.pendingItems()) {
    // Handed out too often without being handled (FR-10.15).
    if (item.attempts >= settings.messages.deliveryAttempts) {
      await ledger.failItem(
        item,
        `item ${shortId(item.id)} for ${item.recipient} was handed out ${item.attempts} times and never handled`,
      );
      scan.failed.push(item.id);
      continue;
    }
    // Going to a run: it takes it itself (P33 point 3), before the check below, so a message from
    // one of a person's runs to another of its runs isn't settled before the target takes it.
    if (item.route !== null && (await ledger.itemGoesWithRun(item.id))) continue;
    // Written by a run of its own recipient: never wakes it.
    if (item.byRun !== null && (await agentOf(item.byRun)) === item.recipient) {
      scan.settled.push(item.id);
      continue;
    }
    if (item.route === 'task' || parseAgentRef(item.recipient)?.kind !== 'person') continue;
    // A helper's report or end, while the run that started the helper is there to take it.
    if (await ledger.itemWaitsForStarter(item.id)) continue;
    // A one-off task's goal is no goal to a person that is on outside goals.
    const about = item.goal !== null && (await ledger.oneOffGoal(item.goal)) ? null : item.goal;
    const kept = await ledger.keptFor(item.recipient, about);
    const key = kept ? kept.id : `${item.recipient}|${item.goal ?? ''}`;
    if (kept) keptOf.set(key, kept);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  await ledger.consumeItems(scan.settled);

  // A live wake run's pair waits; one whose goal isn't recorded yet holds all its person's.
  const live = await ledger.liveWakes();
  const busy = (recipient: string, goal: string | null): boolean =>
    live.some((wake) => wake.agent === recipient && (!wake.known || wake.goal === goal));
  for (const [key, items] of groups) {
    const first = items[0]!;
    const kept = keptOf.get(key);
    const goalId = kept ? kept.goal : first.goal;
    if (kept?.state === 'on' && (await onlyTalk(deps, kept, items))) continue;
    // Its task that waits for news takes what comes, in its next run.
    if (kept && (await restingTask(ledger, kept))) continue;
    // One thing at a time in a kept conversation, and nothing while it sleeps.
    if (kept ? await keptWait(ledger, kept) : busy(first.recipient, goalId)) continue;
    // Another holds the goal's claim (a dead holder's is freed before each pass).
    const claimed = goalId !== null && (await ledger.lease(`goal:${goalId}`));
    const plans = !kept || (goalId && (await ledger.goal(goalId))?.planner === kept.agent);
    if (claimed && plans) continue;
    const oldest = items.reduce(
      (at, item) => (item.createdAt < at ? item.createdAt : at),
      first.createdAt,
    );
    // One that is on is there already: it answers at once.
    const due = kept ? now : Date.parse(oldest) + settings.daemon.wakeWindowMs;
    if (due > now) {
      scan.nextAt = Math.min(scan.nextAt ?? due, due);
      continue;
    }
    const goal = goalId === null ? null : ((await ledger.goal(goalId)) ?? null);
    const priority =
      goal?.priority ??
      PRIORITIES.find((one) => items.some((item) => item.priority === one)) ??
      'normal';
    scan.ready.push({
      person: parseAgentRef(first.recipient)!.name,
      goal,
      items,
      priority,
      oldest,
      ...(kept ? { kept } : {}),
    });
  }
  return scan;
}

/**
 * Two agents that are on and only talk (P57): past `[watch] talk_turns` messages with no task, report
 * or file change both sleep, and whoever turned this one on is asked. True when they were stopped.
 */
async function onlyTalk(
  { ledger, settings }: { ledger: Ledger; settings: Settings },
  kept: KeptRow,
  items: readonly InboxItem[],
): Promise<boolean> {
  const most = settings.watch.talkTurns;
  if (most === 0) return false;
  for (const from of new Set(items.map((item) => item.sender))) {
    if (parseAgentRef(from)?.kind !== 'person' || from === kept.agent) continue;
    const messages = await ledger.talkOf(kept.agent, from);
    if (messages <= most) continue;
    const both = [kept, await ledger.keptFor(from, kept.goal)].filter((one) => one !== undefined);
    for (const one of both) if (one.state === 'on') await ledger.sleepKept(one);
    const names = both.map((one) => one.agent.slice(one.agent.indexOf(':') + 1));
    const goal = kept.goal === null ? '' : ` --goal ${shortId(kept.goal)}`;
    await ledger.recordHarness(
      KEPT_EVENTS.talked,
      {
        agents: both.map((one) => one.agent),
        messages,
        goal: kept.goal,
        why: `${names.join(' and ')} sent each other ${messages} messages with no task, report or file change, so they sleep now; \`${COMMAND} on ${names[0]}${goal}\` lets one go on, \`${COMMAND} off ${names[0]}${goal}\` ends it`,
      },
      {
        project: kept.project,
        tell: parseAgentRef(kept.by)?.kind === 'person' ? (kept.by as `person:${string}`) : 'you',
        kind: 'alert',
      },
    );
    return true;
  }
  return false;
}

/** How to act on an item in a wake run: `howToAnswer`, without dismissing (handled at the end). */
function howToAct(item: InboxItem): string {
  return howToAnswer(item)
    .replace(/, then \S+ inbox dismiss \S+$/, '')
    .replace(/^\S+ inbox dismiss \S+$/, 'nothing; note it');
}

/**
 * The wake run's prompt (P06 point 0.17): the goal, each item with how to act on it, and, for a
 * goal's planner once none of its tasks is open, how to close it or plan more.
 */
export async function wakePrompt(
  ledger: Ledger,
  wake: WakeCandidate,
  rules?: Pick<Settings, 'runs' | 'scorecard'>,
): Promise<string> {
  const lines = [
    `${wake.kept ? 'There is something new for you:' : 'You were woken for'} ${wake.items.length === 1 ? 'an item' : `${wake.items.length} items`} in your inbox${wake.goal ? ` about goal ${shortId(wake.goal.id)}` : ''}.`,
    'Handle each one below, then end your turn. They count as handled when this turn ends; you hand in',
    `no report. A request you raise (\`${COMMAND} request …\`) ends your turn, and its answer wakes you again.`,
    '',
  ];
  if (wake.goal) {
    const goal = wake.goal;
    lines.push(
      '## The goal',
      '',
      `${shortId(goal.id)}: ${goal.text}`,
      `It is ${goal.state}, priority ${goal.priority}, planned by ${goal.planner}${goal.project ? `, in project ${goal.project}` : ''}.`,
      '',
    );
    const tasks = await ledger.tasks({ goal: goal.id });
    const open = tasks.filter((task) => !isFinalTask(task.state));
    const planning =
      goal.planner === `person:${wake.person}` &&
      goal.state !== 'done' &&
      goal.state !== 'cancelled';
    if (planning && tasks.length > 0 && open.length === 0) {
      lines.push(
        `Every task of this goal is final. Close it with \`${COMMAND} goal ${shortId(goal.id)} done\`, or plan more with \`${COMMAND} plan ${shortId(goal.id)} --file <plan.toml>\`.`,
        '',
      );
    } else if (planning && tasks.length === 0) {
      // A new goal it plans (FR-09.22): no task yet.
      lines.push(
        `You plan this goal and it has no plan yet. Write one with \`${COMMAND} plan ${shortId(goal.id)} --file <plan.toml>\`.`,
        '',
      );
    }
  }
  lines.push('## Your items', '');
  for (const item of wake.items) {
    lines.push(
      `- ${item.kind} (${item.priority}) from ${item.sender}${item.kind === 'message' && item.byRun ? ` (run ${shortId(item.byRun)})` : ''}${item.task ? `, task ${shortId(item.task)}` : ''}, item ${shortId(item.id)}: ${await itemText(ledger, item, rules)}`,
      `  To act on it: ${howToAct(item)}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

/** What starting a person's wake run needs checked, beside the start rate and the hold. */
export interface WakeCheckDeps {
  ledger: Ledger;
  home: string;
  loader: PartsLoader;
  settings: Settings;
}

/**
 * The checks at a wake run's start (ADR-0027): the person is ready, under its `max_parallel`, a
 * lane can take the run (its `default_lane`, or its first fallback that passes), and the pool's
 * `budget` holds. The lane with why, or why it waits.
 */
export async function wakeLane(
  deps: WakeCheckDeps,
  wake: WakeCandidate,
  facts: PickFacts,
  agents: readonly AgentInfo[],
  now: number,
): Promise<{ lane: string; why: string; probe: boolean } | { held: string }> {
  const { ledger } = deps;
  const ref = `person:${wake.person}`;
  const info = agents.find((one) => one.kind === 'person' && one.name === wake.person);
  if (!info?.person || info.state !== 'ready') return { held: `${ref} isn't a ready person` };
  const parallel = checkParallel(await parallelInput(ledger, ref));
  if (!parallel.allowed) return { held: parallel.why };
  const effort: Effort = effortFor(undefined, info, deps.settings.runs.effort);
  const project = wake.goal?.project ?? wake.kept?.project ?? undefined;
  const abilities = info.person.abilities;
  // Whoever is woken must be allowed to see the projects of what it is given, goal or no goal.
  const projects = new Set(project ? [project] : []);
  const takes = {
    ...askedOf(
      await fallbackSaid(
        { ledger, home: deps.home },
        { agent: ref, project, everywhere: deps.settings.runs.fallback },
      ),
      facts.lanes,
    ),
    anyVendor: info.person.fallback_any_vendor ?? deps.settings.runs.fallbackAnyVendor,
  };
  const order = [
    info.person.default_lane,
    ...fallbackOrder(facts, { lane: info.person.default_lane, ...takes }),
  ];
  for (const item of [...wake.items]) {
    const about = await projectOfItem(ledger, item);
    const allowed = about === undefined ? undefined : await allowedCompanies(ledger, about);
    if (about === undefined || allowed === undefined) continue;
    const lanes = order.flatMap((name) => facts.lanes.lanes[name] ?? []);
    if (lanes.some((lane) => outsiders(allowed, lane).length === 0)) {
      projects.add(about);
      continue;
    }
    // None of its models may ever see it: the item fails, and the rest go on.
    await ledger.failItem(
      item,
      `item ${shortId(item.id)} for ${ref} is about project ${about}, which only ${allowed.join(', ')} may see, and none of its models is made and run by them`,
    );
    wake.items.splice(wake.items.indexOf(item), 1);
  }
  if (wake.items.length === 0) return { held: 'nothing it may see is left to handle' };
  const projectLimits: HeldLimit[] = [];
  for (const one of projects) {
    projectLimits.push(...(await heldLimits(ledger, `project:${one}`)));
  }
  const picked: Picked = pickLane(facts, {
    lane: info.person.default_lane,
    effort,
    low: wake.priority === 'low',
    ...takes,
    assignee: await heldLimits(ledger, ref),
    assigner: [],
    project: projectLimits,
    abilities,
    paidUse: await paidUseOf(
      { ledger, home: deps.home },
      { agent: ref, project, everywhere: deps.settings.runs.paidUse },
    ),
    abilityParts:
      abilities.length > 0 ? await deps.loader.effective('ability', project) : new Map(),
  });
  if (picked.lane === null) return { held: picked.why };
  const budget = await budgetInput(ledger, deps.home, ref, picked.lane, now);
  if (budget) {
    const verdict = checkBudget(budget);
    if (!verdict.allowed) return { held: verdict.why };
  }
  return {
    lane: picked.lane,
    why: picked.lane === info.person.default_lane ? `${wake.person}'s default lane` : picked.why,
    probe: picked.probe === true,
  };
}
