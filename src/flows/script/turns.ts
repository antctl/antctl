// How the steps of a script's run share the folder and the computer (P74): at most so many at once,
// and those that may write take turns in one place, so no edit is lost and no check runs on half a
// change. Read once for a pass of the dispatcher, then kept up as it starts runs.
import type { ToolLevel } from '../../adapters/contract.js';
import type { Ledger, TaskRow } from '../../ledger/ledger.js';
import { tokensText } from '../../scorecard/tokens.js';
import type { SnapStep } from '../engine.js';
import type { ScriptCall } from './calls.js';

/** Where a step works: a project's folder, whichever flow it is in, or the copy a step made. */
type Place = string;
const folderOf = (project: string | null): Place => `folder:${project ?? ''}`;

interface Load {
  live: number;
}

/** Whether a step may change files: a command, or an agent with more than reading. */
export function mayWrite(step: SnapStep, tools: ToolLevel | undefined): boolean {
  if (step.actor.kind === 'cmd') return true;
  if (step.actor.kind === 'harness' && step.actor.what === 'wait') return false;
  const level = step.tools ?? tools ?? 'full';
  return level !== 'none' && level !== 'read';
}

/**
 * Why an agent doesn't start: the `--budget` of the flow it works for is used up. A step of the flow
 * never does then. A job an agent of the run handed out, or a wake of its goal (no `flowEntry`),
 * still starts while an agent of the run works, so that nobody waits for it for ever. Commands go
 * on. The run is held once no agent of it works any more, and then none of these starts until `go`.
 */
export async function budgetWait(
  ledger: Ledger,
  work: Pick<TaskRow, 'flowEntry' | 'lane'> & { goal: string | null },
): Promise<string | undefined> {
  if (work.lane === 'cmd/local') return undefined;
  const entry = work.flowEntry === null ? undefined : await ledger.flowEntry(work.flowEntry);
  const run = entry?.run ?? (work.goal === null ? null : (await ledger.goal(work.goal))?.flow);
  if (!run) return undefined;
  const spent = await ledger.scriptBudget(run);
  if (spent === undefined || spent.used < spent.limit) return undefined;
  await ledger.holdForBudget(spent.run);
  if (!entry && (await ledger.flowRun(spent.run))?.state !== 'held') return undefined;
  return `the budget of its flow is used up (${tokensText(spent.used)} tokens used)`;
}

export class Turns {
  /** By the run at the top: a flow that is a part shares the limit of the run it is a part of. */
  private readonly loads = new Map<string, Load>();
  /** Who writes in each place now. */
  private readonly writers = new Map<Place, string>();
  /** Those that write beside others (`shared`): only joining copies waits for them. */
  private readonly sharers = new Map<Place, string>();
  /** The step that joins copies into a folder now, or waits to. */
  private readonly joins = new Map<Place, string>();
  private readonly tops = new Map<string, { top: string; atOnce: number; script: boolean }>();

  private constructor(
    private readonly ledger: Ledger,
    private readonly toolsOf: (task: TaskRow) => ToolLevel | undefined,
  ) {}

  static async read(
    ledger: Ledger,
    toolsOf: (task: TaskRow) => ToolLevel | undefined = () => undefined,
  ): Promise<Turns> {
    const turns = new Turns(ledger, toolsOf);
    if (!(await ledger.scriptsLive())) return turns;
    for (const run of await ledger.runningRuns()) {
      const task = run.task === null ? undefined : await ledger.task(run.task);
      if (task?.flowEntry) await turns.take(task);
    }
    for (const run of await ledger.flowRuns({ state: 'running' })) {
      if (run.driver !== 'script') continue;
      const joins = (await ledger.scriptState(run.id))?.calls.find(
        (one) => one.call.kind === 'merge' && one.answer === null,
      );
      if (joins !== undefined) turns.joins.set(folderOf(run.project), joins.step);
    }
    return turns;
  }

  /** Which step of a flow may be writing in a project's folder now. */
  writerIn(project: string | null): string | undefined {
    return this.writers.get(folderOf(project)) ?? this.sharers.get(folderOf(project));
  }

  /** Whether a step works in one of these copies of a run now. */
  usesCopy(run: string, copies: readonly string[]): boolean {
    return copies
      .map((one) => `copy:${run}/${one}`)
      .some((place) => this.writers.has(place) || this.sharers.has(place));
  }

  private loadOf(top: string): Load {
    let load = this.loads.get(top);
    if (load === undefined) this.loads.set(top, (load = { live: 0 }));
    return load;
  }

  /** The run at the top of the one a step is in, and what it was started with. */
  private async topOf(id: string): Promise<{ top: string; atOnce: number; script: boolean }> {
    let known = this.tops.get(id);
    if (known !== undefined) return known;
    let run = await this.ledger.flowRun(id);
    while (run?.parentEntry) {
      const parent = await this.ledger.flowEntry(run.parentEntry);
      const above = parent ? await this.ledger.flowRun(parent.run) : undefined;
      if (!above) break;
      run = above;
    }
    const state = run ? await this.ledger.scriptState(run.id) : undefined;
    known = {
      top: run?.id ?? id,
      atOnce: state?.options.atOnce ?? 0,
      script: state !== undefined,
    };
    this.tops.set(id, known);
    return known;
  }

  /** The step of a task, the run it counts for, and where it works; none for a run with no script above it. */
  private async of(
    task: TaskRow,
  ): Promise<
    | { step: SnapStep; top: string; atOnce: number; place: Place; shared: boolean; load: Load }
    | undefined
  > {
    if (task.flowEntry === null) return undefined;
    const entry = await this.ledger.flowEntry(task.flowEntry);
    if (!entry) return undefined;
    const known = await this.topOf(entry.run);
    if (!known.script) return undefined;
    const flow = await this.ledger.flowSnapshot(entry.run);
    const step = flow.steps.find((one) => one.id === entry.step);
    if (!step) return undefined;
    return {
      step,
      ...known,
      place: placeOf(entry.run, task.project, step, flow.steps),
      shared: step.call?.shared === true,
      load: this.loadOf(known.top),
    };
  }

  /** Why a step can't start now, in words for whoever watches; undefined when it can. */
  async why(task: TaskRow): Promise<string | undefined> {
    const one = await this.of(task);
    if (!one) return undefined;
    if (one.atOnce > 0 && one.load.live >= one.atOnce) {
      return `${one.atOnce} of its flow work already (at once: ${one.atOnce})`;
    }
    if (!mayWrite(one.step, this.toolsOf(task))) return undefined;
    const joins = this.joins.get(one.place);
    if (joins !== undefined) {
      return `waits for its turn in the folder: ${joins} joins copies into it`;
    }
    if (one.shared) return undefined;
    const writer = this.writers.get(one.place);
    if (writer === undefined) return undefined;
    const out =
      one.step.actor.kind === 'cmd'
        ? 'shared: true lets it run beside it'
        : "tools: 'read' or copy: true lets it work beside it";
    return `waits for its turn in the ${one.place.startsWith('folder:') ? 'folder' : 'copy'}: ${writer} may write there now (${out})`;
  }

  /** Counts a step that works now. */
  async take(task: TaskRow): Promise<void> {
    const one = await this.of(task);
    if (!one) return;
    one.load.live += 1;
    if (!mayWrite(one.step, this.toolsOf(task))) return;
    (one.shared ? this.sharers : this.writers).set(one.place, one.step.id);
  }
}

/** Where a step works: the copy it is in, or the folder. */
function placeOf(
  run: string,
  project: string | null,
  step: SnapStep,
  steps: readonly SnapStep[],
): Place {
  const call: ScriptCall | undefined = step.call;
  if (call?.in !== undefined) return `copy:${run}/${call.in}`;
  if (call?.copy !== true) return folderOf(project);
  return `copy:${run}/${copyStep(step, steps)}`;
}

/** The step a copy is named by: the one that made it, a conversation's first turn. */
export function copyStep(step: SnapStep, steps: readonly SnapStep[]): string {
  const talk = step.call?.talk;
  if (talk === undefined) return step.id;
  return steps.find((one) => one.call?.talk === talk)?.id ?? step.id;
}
