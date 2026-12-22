// How many runs may start on each agent tool now (FR-11.05, ADR-0027): at most `tool_start_rate` in
// any 60 s, counting the starts in the ledger from any process. Each tool has its own count, since
// its vendor sees only its own requests, so one tool's full minute never holds another's work. For
// ten minutes after a run ended because its tool said it gets too many requests, at most three.
import type { LanesFile } from '../lanes/lanes-file.js';
import type { Ledger } from '../ledger/ledger.js';

const MINUTE = 60_000;
/** Starts a minute on a tool that just said it gets too many requests. */
export const SLOWED_RATE = 3;
/** How long a tool stays slowed after it said so. */
export const SLOWED_MS = 10 * MINUTE;

/** An agent tool's words for "too many requests", as opposed to a plan that is used up. */
const TOO_MANY = /too many requests|\b429\b|rate[ _-]?limit/i;

/** The agent tool of `lane`: lanes.toml's, else the name's first part. */
export function toolOfLane(lanes: LanesFile, lane: string): string {
  return lanes.lanes[lane]?.tool ?? lane.split('/')[0]!;
}

export class StartRate {
  private constructor(
    private readonly lanes: LanesFile,
    private readonly rate: number,
    private readonly now: number,
    /** Each tool's starts in the last minute, in ms, oldest first. */
    private readonly starts: Map<string, number[]>,
    private readonly slowed: ReadonlySet<string>,
  ) {}

  /** Reads the last minute's starts, and which tools asked for fewer, at `now`. */
  static async read(
    ledger: Ledger,
    lanes: LanesFile,
    rate: number,
    now: number,
  ): Promise<StartRate> {
    const starts = new Map<string, number[]>();
    for (const one of await ledger.runStartsSince(new Date(now - MINUTE).toISOString())) {
      const tool = toolOfLane(lanes, one.lane);
      starts.set(tool, [...(starts.get(tool) ?? []), Date.parse(one.at)]);
    }
    const slowed = new Set<string>();
    for (const one of await ledger.runFailuresSince(new Date(now - SLOWED_MS).toISOString())) {
      if (TOO_MANY.test(one.why)) slowed.add(toolOfLane(lanes, one.lane));
    }
    return new StartRate(lanes, Math.max(1, Math.floor(rate)), now, starts, slowed);
  }

  /**
   * Why no run may start on `lane` now, with when one may (ms); undefined when one may. Work it
   * holds waits for its turn: it isn't moved to another tool.
   */
  full(lane: string): { why: string; until: number } | undefined {
    const tool = toolOfLane(this.lanes, lane);
    const slowed = this.slowed.has(tool);
    const rate = slowed ? Math.min(this.rate, SLOWED_RATE) : this.rate;
    const starts = this.starts.get(tool) ?? [];
    if (starts.length < rate) return undefined;
    return {
      why: `${tool} already started ${starts.length} runs in the last minute (at most ${rate}${slowed ? ', after it said it gets too many requests' : ''})`,
      until: starts[starts.length - rate]! + MINUTE,
    };
  }

  /** Counts a run just started on `lane`. */
  take(lane: string): void {
    const tool = toolOfLane(this.lanes, lane);
    this.starts.set(tool, [...(this.starts.get(tool) ?? []), this.now]);
  }
}
