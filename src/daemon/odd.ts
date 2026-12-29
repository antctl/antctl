// The watch over helpers, in the daemon's own process beside the stuck watcher. Each full cycle it
// reads what every running run does (its `DoingTracker`) and how long it has run, records what looks
// odd as a tap, and passes each open tap up, one place at a time, until someone reacts: who started
// the helper first, then the one above, at the end you. No model is asked and no tokens are used:
// it starts no run and sends no message. Time the computer slept counts in no length of time here.
import type { Ledger, OddTarget, RunRow, Tap } from '../ledger/ledger.js';
import { lastText, nowText, type DoingTracker } from '../runs/doing.js';
import type { Settings } from '../settings/settings.js';
import { sessionOpen } from '../sessions/outside.js';
import { durationText } from '../units.js';

export interface OddDeps {
  ledger: Ledger;
  /** The settings in force (read again each cycle). */
  settings: () => Settings;
  /** The live runs with what each does. */
  followed: () => { run: RunRow; tracker: DoingTracker }[];
  log: (line: string) => void;
  /** The wall clock (Unix ms); for tests. */
  now?: () => number;
}

/** A longer gap than this, and than `SLEPT_CYCLES` cycles, between two looks is a sleep. */
const SLEPT_MS = 60_000;
const SLEPT_CYCLES = 4;
const SLEEPS_KEPT = 20;

/** With no expected time, a run no longer than this is never over time. */
const SIBLINGS_MIN_MS = 5 * 60_000;

const short = (id: string): string => id.slice(-8);
const named = (to: OddTarget): string => to.replace(/:(.*)$/, (_, id: string) => ` ${short(id)}`);
const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export class OddWatcher {
  private checkedAt: number | undefined;
  private readonly sleeps: { from: number; to: number }[] = [];
  /** The case and key of what was recorded, by run: the ledger isn't asked again. */
  private readonly recorded = new Map<string, Set<string>>();

  constructor(private readonly deps: OddDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** The awake ms between two wall times. */
  private readonly elapsed = (from: number, to: number): number =>
    this.sleeps.reduce(
      (ms, sleep) => ms - Math.max(0, Math.min(to, sleep.to) - Math.max(from, sleep.from)),
      to - from,
    );

  /** One look at every running run, then at every open tap (each full daemon cycle). */
  async check(): Promise<void> {
    const now = this.now();
    this.noteSleep(now);
    if (!this.deps.settings().watch.enabled) return;
    const followed = this.deps.followed();
    const live = new Set(followed.map((one) => one.run.id));
    for (const run of this.recorded.keys()) {
      if (!live.has(run)) this.recorded.delete(run);
    }
    for (const { run, tracker } of followed) {
      try {
        await this.look(run, tracker);
      } catch (error) {
        this.deps.log(`run ${short(run.id)}: looking at it failed: ${message(error)}`);
      }
    }
    await this.passUp();
  }

  private noteSleep(now: number): void {
    const from = this.checkedAt;
    this.checkedAt = now;
    if (from === undefined) return;
    const { cycleMs } = this.deps.settings().daemon;
    if (now - from <= Math.max(SLEPT_MS, SLEPT_CYCLES * cycleMs)) return;
    this.sleeps.push({ from, to: now });
    if (this.sleeps.length > SLEEPS_KEPT) this.sleeps.shift();
  }

  /** Records what of one run looks odd. */
  private async look(run: RunRow, tracker: DoingTracker): Promise<void> {
    const { ledger, log } = this.deps;
    const task = run.task;
    if (task === null || (await ledger.run(run.id))?.state !== 'running') return;
    const known = this.recorded.get(run.id) ?? new Set<string>();
    this.recorded.set(run.id, known);
    const findings: { case: Tap['case']; key: string; why: string }[] = tracker.odd(
      this.deps.settings().watch,
      this.elapsed,
    );
    if (!known.has('over-time time')) {
      const why = await this.overTime(run, task);
      if (why !== undefined) findings.push({ case: 'over-time', key: 'time', why });
    }
    for (const finding of findings) {
      const id = `${finding.case} ${finding.key}`;
      if (known.has(id)) continue;
      const doing = tracker.doing;
      const { fresh } = await ledger.recordOdd({
        run: run.id,
        case: finding.case,
        key: finding.key,
        why: finding.why,
        now: nowText(doing, this.now()),
        last: lastText(doing),
      });
      known.add(id);
      if (fresh) log(`run ${short(run.id)}: looks odd: ${finding.why}`);
    }
  }

  /** Why the run is far over time, when it is: against the time expected, else against its like. */
  private async overTime(run: RunRow, task: string): Promise<string | undefined> {
    const { ledger } = this.deps;
    const { expectedTimes } = this.deps.settings().watch;
    const ran = this.elapsed(Date.parse(run.startedAt), this.now());
    const why = (than: string): string =>
      `it runs for ${durationText(ran)}, more than ${expectedTimes} times the ${than}`;
    const minutes = await ledger.expectMinutes(task);
    if (minutes !== null) {
      const expected = minutes * 60_000;
      return ran > expectedTimes * expected ? why(`${durationText(expected)} expected`) : undefined;
    }
    if (ran <= SIBLINGS_MIN_MS) return undefined;
    const times = await ledger.siblingTimes(task);
    if (times.length < 2) return undefined;
    const usual = median(times);
    return ran > expectedTimes * usual ? why(`${durationText(usual)} its like took`) : undefined;
  }

  /** Tells the next one up of each open tap nobody has reacted to in time. */
  private async passUp(): Promise<void> {
    const { ledger, log } = this.deps;
    const taps = await ledger.openTaps();
    for (const tap of taps) {
      try {
        if (await ledger.oddReacted(tap)) continue;
        const next = await this.next(tap, taps);
        if (next === undefined) continue;
        await ledger.recordOddTold(tap.id, next);
        log(`run ${short(tap.run)}: told ${named(next)} that it looks odd`);
      } catch (error) {
        log(`run ${short(tap.run)}: passing up that it looks odd failed: ${message(error)}`);
      }
    }
  }

  /** Who to tell now, if anyone. */
  private async next(tap: Tap, taps: readonly Tap[]): Promise<OddTarget | undefined> {
    const last = tap.told.at(-1);
    let above = tap.way;
    if (last) {
      if (last.to === 'you') return undefined;
      const waited = this.elapsed(Date.parse(last.at), this.now());
      if (waited < this.deps.settings().watch.reactMs && (await this.reachable(last.to, taps))) {
        return undefined;
      }
      const at = tap.way.indexOf(last.to);
      // The way can change under a tap: then the first one not told yet is next.
      above =
        at < 0
          ? tap.way.filter((to) => !tap.told.some((one) => one.to === to))
          : tap.way.slice(at + 1);
    }
    for (const to of above) {
      if (await this.reachable(to, taps)) return to;
    }
    return undefined;
  }

  /** Whether a tap told to `to` can be heard there now. */
  private async reachable(to: OddTarget, taps: readonly Tap[]): Promise<boolean> {
    const { ledger } = this.deps;
    if (to === 'you') return true;
    const id = to.slice(to.indexOf(':') + 1);
    if (to.startsWith('session:')) {
      const session = await ledger.session(id);
      return session !== undefined && session.tool !== 'shell' && sessionOpen(session);
    }
    if ((await ledger.runs(id)).at(-1)?.state !== 'running') return false;
    // One that looks odd itself, with nobody's answer yet, is passed over.
    for (const own of taps) {
      if (own.task === id && !(await ledger.oddReacted(own))) return false;
    }
    return true;
  }
}
