// Awake time (ADR-0020, ADR-0021, FR-11.23; P06 point 0.14): each serving process and launcher
// keeps a clock that a tick moves on by the time since the last tick, at most 15 s, so a sleep (or a
// stalled loop) adds at most one tick. Turn time limits, start timeouts, quiet timers and the
// launcher's heartbeat count on it, so a laptop that slept for an hour doesn't stop a run on waking.
import { performance } from 'node:perf_hooks';

/** How often a clock ticks while something waits on it. */
export const AWAKE_TICK_MS = 5_000;
/** The most one tick adds. */
export const AWAKE_MAX_STEP_MS = 15_000;

export class AwakeClock {
  private total = 0;
  private last: number;

  constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly maxStepMs: number = AWAKE_MAX_STEP_MS,
  ) {
    this.last = now();
  }

  /** Moves the clock on by the time since the last tick, at most `maxStepMs`; the awake ms so far. */
  tick(): number {
    const at = this.now();
    this.total += Math.min(Math.max(0, at - this.last), this.maxStepMs);
    this.last = at;
    return this.total;
  }
}

/** A point `ms` of awake time from now on `clock`. */
export class AwakeDeadline {
  private at: number;

  constructor(
    private readonly clock: AwakeClock,
    private readonly ms: number,
  ) {
    this.at = clock.tick() + ms;
  }

  /** Awake ms left (the clock ticks); 0 or less once it has passed. */
  left(): number {
    return this.at - this.clock.tick();
  }

  /** Starts it again from now, e.g. when a heartbeat comes. */
  renew(): void {
    this.at = this.clock.tick() + this.ms;
  }
}

/**
 * Calls `fn` once `deadline` has passed, checking at least every `tickMs` (each check ticks the
 * clock); returns a function that cancels it. The timers don't keep the process alive.
 */
export function whenPassed(
  deadline: AwakeDeadline,
  fn: () => void,
  tickMs: number = AWAKE_TICK_MS,
): () => void {
  let handle: NodeJS.Timeout | undefined;
  let done = false;
  const check = (): void => {
    if (done) return;
    const left = deadline.left();
    if (left <= 0) {
      done = true;
      fn();
      return;
    }
    handle = setTimeout(check, Math.min(left, tickMs));
    handle.unref();
  };
  check();
  return () => {
    done = true;
    if (handle) clearTimeout(handle);
  };
}
