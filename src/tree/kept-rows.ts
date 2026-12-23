// The rows of the persons that are on (P57): each is one row, with its one conversation. It waits,
// works or sleeps; it never counts as waiting for you just because it waits.
import type { KeptRow, Ledger } from '../ledger/ledger.js';
import { nextOwn } from '../runs/kept-own.js';
import { usageTokens } from '../scorecard/tokens.js';
import { DEFAULT_SETTINGS, loadSettings } from '../settings/settings.js';
import type { TreeNode } from './build.js';

/** What a row of a person that is on carries beside a task's fields. */
export interface TreeKept {
  turns: number;
  /** When it looks around or for work by itself next. */
  next: string | null;
  /** The tokens of its turns for no task; those of its tasks are on their rows. */
  own: number;
  /** Its goal's id, when it is on for one. */
  goal: string | null;
  /** How to talk to it: its name, and the goal it is on for. */
  since: string;
}

export interface KeptPlace {
  names: ReadonlySet<string>;
  ids: ReadonlySet<string>;
  now: Date;
  home: string;
  pathOf: (project: string | null) => string;
  modelOf: (lane: string | null) => { model: string; tool: string };
  /** The task `agent` worked on at `at`, when it is in the tree. */
  workingAt: (agent: string, at: string) => string | undefined;
}

/** A row for each person that is on or sleeps in the folder's projects, or outside every project. */
export async function keptNodes(ledger: Ledger, place: KeptPlace): Promise<TreeNode[]> {
  const all = await ledger.kept();
  const mine: KeptRow[] = all.filter((one) => one.project === null || place.names.has(one.project));
  if (mine.length === 0) return [];
  const settings = mine.some((one) => one.check)
    ? (await loadSettings(place.home)).settings
    : DEFAULT_SETTINGS;
  const live = new Map((await ledger.runningRuns()).map((run) => [run.id, run] as const));
  const out: TreeNode[] = [];
  for (const kept of mine) {
    const running = kept.runs.map((run) => live.get(run)).find((run) => run !== undefined);
    const last = kept.runs.at(-1);
    const run = last === undefined ? undefined : await ledger.run(last);
    let own = 0;
    let tokens = 0;
    for (const id of kept.runs) {
      const usage = await ledger.usage(id);
      if (!usage) continue;
      const used = usageTokens([usage]);
      tokens += used;
      if (usage.task === null) own += used;
    }
    const goal = kept.goal === null ? undefined : await ledger.goal(kept.goal);
    const next = await nextOwn(ledger, kept, settings, place.now.getTime());
    const up = kept.by === 'you' ? undefined : place.workingAt(kept.by, kept.since);
    const { model, tool } = place.modelOf(run?.lane ?? null);
    out.push({
      id: kept.id,
      parent: up !== undefined && place.ids.has(up) ? up : null,
      agent: kept.agent.slice(kept.agent.indexOf(':') + 1),
      title: goal ? goal.text.trim().split(/\r?\n/)[0]! : '',
      model,
      tool,
      state: running ? 'working' : kept.state === 'sleeping' ? 'sleeping' : 'on',
      asks: null,
      after: null,
      started: kept.since,
      ended: null,
      tokens,
      run: last ?? null,
      path: place.pathOf(kept.project),
      result: null,
      why: null,
      kind: 'kept',
      root: 'none',
      flow: null,
      // A turn for a task is that task's row already.
      running: running !== undefined && running.task === null,
      waitsForYou: false,
      toDecide: false,
      kept: {
        turns: kept.runs.length,
        next: next ? new Date(next.at).toISOString() : null,
        own,
        goal: kept.goal,
        since: kept.since,
      },
    });
  }
  return out;
}
