// A flow run in a folder's tree (P40 points 1 to 3): the run is one row, its step entries are the
// rows under it in the order entered (a step not entered yet has no row). Steps are the entries'
// tasks, so a model step has its run (terminal, log) like any agent; a `cmd` step carries the
// command and what it printed; a `you` step and the run row carry a short summary instead.
import type { FlowSnapshot, SnapStep } from '../flows/engine.js';
import { waitsUntil } from '../flows/script/calls.js';
import type {
  FlowEntryRow,
  FlowOutputRow,
  FlowRunRow,
  Ledger,
  RequestRow,
} from '../ledger/ledger.js';
import type { NodeState, TreeFlowInfo, TreeNode, TreeSummary } from './build.js';

const first = (text: string): string => text.trim().split(/\r?\n/)[0]!.trim();

/** A preview line is cut to this many characters, with `…`. */
const PREVIEW_LINE = 100;
const fit = (text: string, width: number): string =>
  [...text].length <= width ? text : `${[...text].slice(0, width - 1).join('')}…`;

/**
 * The line of an output a preview shows (P42 point 8): the first with content. A line that only
 * introduces what follows (a heading, a line ending in `:`, an empty one) is skipped; when every
 * line is such, the first one that isn't empty.
 */
export function previewLine(text: string): string {
  const lines = text.split(/\r?\n/).map((one) => one.trim());
  const intro = (one: string): boolean => one === '' || one.startsWith('#') || one.endsWith(':');
  return lines.find((one) => !intro(one)) ?? lines.find((one) => one !== '') ?? '';
}

/** The tree keeps this many characters of a text output, enough for a preview (P43); a step's view reads the rest when selected. */
const OUTPUT_CHARS = 512;

/** What the tree reads of the flow runs of one folder, all in a few batch reads (P40: no per-row queries). */
export interface FlowFacts {
  /** The folder's flow runs, newest first. */
  runs: FlowRunRow[];
  /** Where each run hangs: the main session or the task that started it. */
  hangs: Map<string, { session?: string; task?: string }>;
  /** Every entry of those runs, in the order made, by run. */
  entries: Map<string, FlowEntryRow[]>;
  /** The entry of each entry task. */
  entryOfTask: Map<string, FlowEntryRow>;
  /** Every output of those runs, by run, in the order written. */
  outputs: Map<string, FlowOutputRow[]>;
  /** Each run's pinned version of the flow (its steps' actors and answers). */
  snapshots: Map<string, FlowSnapshot | undefined>;
}

/**
 * The flow runs of a folder: those whose project is the folder's, and those started from one of
 * its sessions, whoever started them (P40 point 1).
 */
export async function readFlowFacts(
  ledger: Ledger,
  names: ReadonlySet<string>,
  mine: ReadonlySet<string>,
): Promise<FlowFacts> {
  const hangs = await ledger.flowHangs();
  const runs = (await ledger.flowRuns()).filter(
    (run) =>
      (run.project !== null && names.has(run.project)) ||
      mine.has(hangs.get(run.id)?.session ?? ''),
  );
  const ids = runs.map((run) => run.id);
  const entries = new Map<string, FlowEntryRow[]>();
  const entryOfTask = new Map<string, FlowEntryRow>();
  for (const entry of await ledger.flowEntriesOf(ids)) {
    entries.set(entry.run, [...(entries.get(entry.run) ?? []), entry]);
    entryOfTask.set(entry.task, entry);
  }
  const outputs = new Map<string, FlowOutputRow[]>();
  for (const output of await ledger.flowOutputsOf(ids, OUTPUT_CHARS)) {
    outputs.set(output.run, [...(outputs.get(output.run) ?? []), output]);
  }
  const snapshots = new Map<string, FlowSnapshot | undefined>();
  for (const run of runs) {
    try {
      snapshots.set(run.id, await ledger.flowSnapshot(run.id));
    } catch {
      // A version that can't be read (an old or broken file) leaves the steps unnamed, not the tree broken.
      snapshots.set(run.id, undefined);
    }
  }
  return { runs, hangs, entries, entryOfTask, outputs, snapshots };
}

/** `2nd`, `3rd`, `4th`. */
function ordinal(n: number): string {
  const tail = n % 100;
  if (tail >= 11 && tail <= 13) return `${n}th`;
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'}`;
}

/** A step entry's name: the step, and `, 2nd time` when a loop enters it again. */
export function stepLabel(entry: FlowEntryRow): string {
  return entry.n > 1 ? `${entry.step}, ${ordinal(entry.n)} time` : entry.step;
}

/** Who does a step, in plain words: a name, the model, `command` or `you`. */
export function stepActor(step: SnapStep | undefined, model: string): string {
  switch (step?.actor.kind) {
    case 'you':
      return 'you';
    case 'cmd':
      return 'command';
    case 'person':
    case 'process':
      return step.actor.name;
    case 'lane':
      return model || 'a model';
    case 'session':
      return 'a session';
    case 'harness':
      return { flow: 'a flow', merge: 'joins copies', wait: 'a wait' }[step.actor.what];
    default:
      return model || 'step';
  }
}

/** A step node's flow facts: what it is, who does it, what it gave, what it waits for. */
export function stepInfo(
  run: FlowRunRow,
  entry: FlowEntryRow,
  step: SnapStep | undefined,
  outputs: readonly FlowOutputRow[],
  actor: string,
  asked: RequestRow | undefined,
  facts: { steps: readonly FlowEntryRow[]; allOutputs: readonly FlowOutputRow[] },
): TreeFlowInfo {
  const given = outputs.filter((one) => one.entry === entry.id).at(-1);
  const cmd = step?.actor.kind === 'cmd' ? step.actor.command : null;
  const you = step?.actor.kind === 'you';
  const waiting = you && entry.answer === null && asked !== undefined;
  // The entry this one followed, for the row's second line (P42 point 1).
  const from = facts.steps.find((one) => one.id === entry.fromEntry);
  return {
    run: run.id,
    name: run.flow,
    step: entry.step,
    pass: entry.pass,
    n: entry.n,
    seq: facts.steps.findIndex((one) => one.id === entry.id) + 1,
    actor,
    answer: entry.answer,
    command: cmd,
    output: cmd !== null && given?.kind === 'text' ? given.value.slice(0, OUTPUT_CHARS) : null,
    outputFile: cmd !== null && given?.kind === 'file' ? given.value : null,
    // The run row sets the branch once its steps are known.
    branch: null,
    waitingFor: waiting ? `you: ${step!.answers.join(' or ') || 'your words'}` : null,
    answers: you ? step!.answers : null,
    question: waiting ? asked.id : null,
    summary: you ? summaryOf(run, facts.steps, facts.allOutputs, null, null) : null,
    input: null,
    after: from === undefined ? null : { step: stepLabel(from), answer: from.answer },
    via: entry.via,
    asks:
      step?.call === undefined || cmd !== null
        ? null
        : step.call.kind === 'lead'
          ? 'looks at the plan of the flow'
          : step.call.kind === 'wait'
            ? `wait ${step.call.text}`
            : fit(first(step.call.text), PREVIEW_LINE),
    group: step?.call?.group ?? null,
    reached: null,
    of: null,
    ...(step?.call?.kind === 'wait' && entry.answer === null && entry.dueAt !== null
      ? { until: entry.dueAt }
      : {}),
    // P42 point 4: set from the delivery record once the tree is built
    told: null,
    preview: previewOf(outputs.filter((one) => one.entry === entry.id)),
  };
}

/**
 * What a step gave, for the end of its second line (P43): each output by name with its first line,
 * `plan: "1. Create hello.js…"`; a file by its name only, so nothing is read from disk.
 */
export function previewOf(outputs: readonly FlowOutputRow[]): string | null {
  const latest = new Map<string, FlowOutputRow>();
  for (const one of outputs) latest.set(one.name, one);
  const parts = [...latest.values()].map((one) => {
    if (one.kind === 'file') return `${one.name}: file`;
    const line = fit(previewLine(one.value), PREVIEW_LINE);
    return line === '' ? `${one.name}: (empty)` : `${one.name}: "${line}"`;
  });
  return parts.length === 0 ? null : parts.join(' · ');
}

/** The short summary of a run row or a `you` step: steps so far, outputs by name, branch, what it waits for. */
export function summaryOf(
  run: FlowRunRow,
  entries: readonly FlowEntryRow[],
  outputs: readonly FlowOutputRow[],
  branch: string | null,
  waitingFor: string | null,
): TreeSummary[] {
  const out: TreeSummary[] = [];
  out.push({
    label: 'steps so far',
    value:
      entries.length === 0
        ? 'none yet'
        : entries
            .map((e) => `${stepLabel(e)}${e.answer === null ? '' : ` (${e.answer})`}`)
            .join(', '),
  });
  const latest = new Map<string, FlowOutputRow>();
  for (const one of outputs) latest.set(one.name, one);
  for (const one of latest.values()) {
    out.push({
      label: one.name,
      value: one.kind === 'file' ? `file ${one.value}` : previewLine(one.value) || '(empty)',
    });
  }
  if (branch !== null) out.push({ label: 'branch', value: branch });
  if (waitingFor !== null) out.push({ label: 'waits for', value: waitingFor });
  if (run.state === 'ended' && run.why !== '') out.push({ label: 'ended', value: run.why });
  return out;
}

/** A run's state as the tree shows it: its steps' states, or how it ended. */
export function runState(run: FlowRunRow, steps: readonly TreeNode[]): NodeState {
  if (run.state === 'ended') {
    if (run.why === 'done' || run.why.startsWith('ended by ') || run.why === 'goal done') {
      return 'done';
    }
    return run.why === 'stopped' || run.why === 'goal cancelled' ? 'stopped' : 'failed';
  }
  if (run.state === 'held') return 'asking';
  const open = steps.filter((one) => one.flow?.answer === null || one.flow?.answer === undefined);
  if (open.some((one) => one.state === 'working')) return 'working';
  if (open.some((one) => one.state === 'asking')) return 'asking';
  if (open.length > 0 && open.every((one) => one.state === 'queued')) return 'queued';
  return 'working';
}

/** What a run waits for, or where it is, in words. */
export function runWaiting(
  run: FlowRunRow,
  steps: readonly TreeNode[],
  hold: RequestRow | undefined,
): string | null {
  if (run.state === 'ended') return null;
  if (run.state === 'held') {
    // `held: blocked at plan` (P40): why it holds, and the step it holds at.
    const at = steps.at(-1)?.flow?.step;
    const why = run.why !== '' ? run.why : hold === undefined ? '' : first(hold.question);
    return `held${why === '' ? '' : `: ${why}`}${at ? ` at ${at}` : ''}`;
  }
  const open = steps.filter((one) => one.flow?.answer === null);
  // Nothing else is at work: the run waits for a time, the earliest of them.
  const waits = open.flatMap((one) => one.flow?.until ?? []);
  if (waits.length > 0 && waits.length === open.length) return waitsUntil(waits.sort()[0]!);
  const you = open.find((one) => one.flow?.question !== null && one.flow?.question !== undefined);
  if (you?.flow)
    return `you, at ${you.flow.step}: ${you.flow.answers?.join(' or ') || 'an answer'}`;
  const asking = open.find((one) => one.state === 'asking');
  if (asking?.flow) return `a decision at ${asking.flow.step}`;
  const at = open.at(-1);
  return at?.flow ? `at ${at.flow.step}` : null;
}
