// What the UI's timeline shows of one selected item (P41 point 5): read when the item is selected, not
// with every refresh of the tree. A flow run gives its entries in the order entered with what brought
// each about, each output's first line and each `you` step's question and answer; a task gives the
// questions it asked and got. Each read is one indexed query per run or task.
import type { FlowSnapshot } from '../flows/engine.js';
import { givenAt, type StepGiven } from '../flows/step-gets.js';
import type { FlowEntryRow, Ledger, RequestRow } from '../ledger/ledger.js';
import { planOf } from '../flows/script/plan-changed.js';
import type { TreeNode } from './build.js';
import { previewLine, stepLabel } from './flow-rows.js';

/** How a step entry was reached (P41 point 5). */
export type EntryVia = 'start' | 'forward' | 'back' | 'retry' | 'jump';

export interface TimelineEntry {
  /** The step's task: its node in the tree. */
  task: string;
  seq: number;
  step: string;
  at: string;
  /** The entry before it with its answer, and how it came about. */
  after: { step: string; answer: string | null } | null;
  via: EntryVia;
  answer: string | null;
  answeredAt: string | null;
  /** Each output with its first line (a file shows its path). */
  outputs: { name: string; line: string }[];
  /** A `you` step: its question, and who answered it. */
  brief: string | null;
  answeredBy: string | null;
}

/** A question a task asked, or got from a task under it, with its answer. */
export interface TimelineAsk {
  dir: 'asked' | 'got';
  /** The task asked, or the task that asked; none for the main session or you. */
  other: string | null;
  question: string;
  asked: string;
  answer: string | null;
  answered: string | null;
  by: string | null;
}

export interface Timeline {
  /** The item it was read for. */
  id: string;
  entries: TimelineEntry[];
  asks: TimelineAsk[];
  /** A held run: the request that says how to go on. */
  hold: string | null;
  /** A run: its whole input (P43). */
  input: string | null;
  /** A `cmd` step: what it printed, whole (P43); the tree keeps only a prefix. */
  stepOutput: string | null;
  /** A `you` step that waits for an answer: what it gets to judge; else null. */
  given: StepGiven | null;
  /** A script's run whose plan was changed: what that did to its steps, and the command to see it. */
  plan?: { text: string; command: string };
}

function viaOf(
  entry: FlowEntryRow,
  from: FlowEntryRow | undefined,
  snapshot: FlowSnapshot | undefined,
): EntryVia {
  if (from === undefined || entry.via === 'start') return 'start';
  if (entry.via === 'retry') return 'retry';
  if (entry.via === 'answer') return 'jump';
  const at = (id: string): number => snapshot?.steps.find((one) => one.id === id)?.index ?? -1;
  return at(entry.step) >= 0 && at(entry.step) <= at(from.step) ? 'back' : 'forward';
}

const askOf = (request: RequestRow, dir: 'asked' | 'got', other: string | null): TimelineAsk => ({
  dir,
  other,
  question: request.question,
  asked: request.createdAt,
  // One that was settled another way, as by the merge it asked for, is open no more.
  answer: request.answer ?? (request.state === 'open' ? null : 'no longer asked'),
  answered: request.state === 'open' ? null : request.updatedAt,
  by: request.answeredBy,
});

/** The timeline of a flow run row, a flow step or a task. */
export async function readTimeline(
  ledger: Ledger,
  node: TreeNode,
  kids: readonly TreeNode[],
  holdText: string | null,
  /** What an earlier read of this waiting step found, so it isn't read again. */
  given: StepGiven | null = null,
): Promise<Timeline> {
  const out: Timeline = {
    id: node.id,
    entries: [],
    asks: [],
    hold: holdText,
    input: null,
    stepOutput: null,
    given: null,
  };
  if (node.kind !== 'flow-run') {
    for (const request of (await ledger.requests({ task: node.id })).reverse()) {
      out.asks.push(askOf(request, 'asked', request.toTask));
    }
    for (const kid of kids) {
      for (const request of await ledger.requests({ task: kid.id })) {
        if (request.toTask === node.id) out.asks.push(askOf(request, 'got', kid.id));
      }
    }
    out.asks.sort((a, b) => a.asked.localeCompare(b.asked));
    if (node.kind === 'task') {
      // The whole job: the row keeps its first line only.
      out.input = (await ledger.task(node.id))?.title ?? null;
      return out;
    }
  }
  const run = node.flow?.run;
  if (run === undefined) return out;
  if (node.kind === 'flow-run') {
    const at = await ledger.flowRun(run);
    out.input = at?.input ?? null;
    const script = at?.driver === 'script' ? await ledger.scriptState(run) : undefined;
    const plan = script === undefined ? undefined : await planOf(ledger, script);
    if (plan) out.plan = { text: plan.text, command: plan.fields.command };
  }
  const entries = await ledger.flowEntriesOf([run]);
  const outputs = await ledger.flowOutputsOf([run], 400);
  // A command step's own output, whole; a held run's is its latest step's, shown by its end.
  const step =
    node.kind === 'flow-step'
      ? node
      : node.flow?.waitingFor?.startsWith('held') === true
        ? kids.find((kid) => kid.id === entries.at(-1)?.task)
        : undefined;
  if (step?.flow?.command != null) {
    const mine = entries.find((one) => one.task === step.id);
    const given = (await ledger.flowOutputsOf([run]))
      .filter((one) => one.entry === mine?.id)
      .at(-1);
    out.stepOutput = given?.kind === 'text' ? given.value : null;
  }
  let snapshot: FlowSnapshot | undefined;
  try {
    snapshot = await ledger.flowSnapshot(run);
  } catch {
    snapshot = undefined;
  }
  if (node.kind === 'flow-step' && node.flow?.question != null) {
    const mine = entries.find((one) => one.task === node.id);
    const at = snapshot?.steps.find((one) => one.id === mine?.step);
    const row = at?.actor.kind === 'you' ? await ledger.flowRun(run) : undefined;
    if (at && row) out.given = given ?? (await givenAt(ledger, row, at));
  }
  const byId = new Map(entries.map((one) => [one.id, one] as const));
  for (const [i, entry] of entries.entries()) {
    const from = entry.fromEntry === '' ? undefined : byId.get(entry.fromEntry);
    const you = snapshot?.steps.find((one) => one.id === entry.step)?.actor.kind === 'you';
    const request = you ? (await ledger.requests({ task: entry.task }))[0] : undefined;
    out.entries.push({
      task: entry.task,
      seq: i + 1,
      step: stepLabel(entry),
      at: entry.createdAt,
      after: from === undefined ? null : { step: stepLabel(from), answer: from.answer },
      via: viaOf(entry, from, snapshot),
      answer: entry.answer,
      answeredAt: entry.answeredAt,
      outputs: outputs
        .filter((one) => one.entry === entry.id)
        .map((one) => ({
          name: one.name,
          line: one.kind === 'file' ? `file ${one.value}` : previewLine(one.value) || '(empty)',
        })),
      brief: request?.question ?? null,
      answeredBy: request?.answeredBy ?? null,
    });
  }
  return out;
}
