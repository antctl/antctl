// `flow start --dry-run` (P24 point 6, core-design section 9): the explanation, plus which steps call a
// model, every default that applied, a cost range per step, inputs raised to read, and what can't be
// forecast. Pure: costs come from a reader the caller supplies.
import { explainFlow, explainLines, type Explained, type ExplainedStep } from './explain.js';
import type { ParsedFlow, ParsedStep } from './parse.js';
import { tokensPhrase, tokensText } from '../scorecard/tokens.js';
import { sizeText } from '../units.js';

/** What a step is forecast to cost, in dollars (or in tokens), and where the forecast comes from. */
export interface CostRange {
  low: number;
  high: number;
  /** The scorecard per flow step, the lane's own per-run range, or no history at all. */
  basis: 'flow-step' | 'lane' | 'none';
  /** The runs the range is built from. */
  runs?: number;
  lane?: string;
}

export interface DryRunOptions {
  /** Inputs up to this many bytes are inlined; larger ones are read from files. */
  inlineMax: number;
  /** The size of `--input` or `--input-file`, measured by the caller; none when neither was given. */
  inputBytes?: number;
  /** A step's range in tokens, as `costs` gives it in dollars. */
  tokens?: (step: ParsedStep) => CostRange | undefined;
}

export interface DryRunStep {
  id: string;
  /** True when the step is a model step: not `you`, not a `cmd`, not a sub-flow. */
  callsModel: boolean;
  cost: CostRange;
  /** The same forecast in tokens: what the text shows. */
  tokens: CostRange;
  /** Raised to read: its `gets` hold the oversized input and its tools were `none`. */
  raisedToRead: boolean;
  /** Every default that applied to the step, in words. */
  defaults: string[];
}

export interface DryRun {
  explained: Explained;
  steps: DryRunStep[];
  /** One pass through the model steps, summed over the steps that have a range; none when none do. */
  total?: { low: number; high: number; steps: number; of: number };
  /** `total` in tokens. */
  totalTokens?: { low: number; high: number; steps: number; of: number };
  input: {
    bytes?: number;
    inlineMax: number;
    /** True when the input is over `inlineMax`. */
    raised: boolean;
  };
  /** Steps that run a command, and steps with every tool: listed, never blocked. */
  listed: { cmd: string[]; full: string[] };
  /** What can't be forecast. */
  unforecast: { step?: string; what: string }[];
}

const NO_COST: CostRange = { low: 0, high: 0, basis: 'none' };

function callsModel(step: ExplainedStep): boolean {
  return step.actor.kind === 'who' || step.actor.kind === 'pick';
}

function defaultsOf(step: ExplainedStep): string[] {
  const out: string[] = [];
  if (step.idDefaulted) out.push(`id is ${step.id}`);
  if (step.actor.kind !== 'cmd' && step.tools.default)
    out.push("tools are the actor's own setting");
  if (step.actor.kind !== 'cmd' && step.base.default) out.push(`base is ${step.base.value}`);
  if (step.answers.default) out.push(`answers are ${step.answers.value.join(', ')}`);
  for (const route of step.routes) {
    if (route.default) out.push(`next goes to ${route.to}`);
  }
  if (step.loop?.max.default) out.push(`loop max is ${step.loop.max.value}`);
  if (step.loop?.then.default) out.push(`loop then is ${step.loop.then.value}`);
  if (step.on_error.retries.default || step.on_error.then.default) {
    out.push(
      `on_error is ${step.on_error.retries.value} retries, then ${step.on_error.then.value}`,
    );
  }
  if (step.exit?.default) out.push('exit codes map 0 to pass, 1 to fail, other to error');
  return out;
}

/** Whether the step has a back edge: a `next` to itself or an earlier step. */
function loops(step: ExplainedStep, order: Map<string, number>): boolean {
  const at = order.get(step.id) ?? 0;
  return step.routes.some((route) => (order.get(route.to) ?? Infinity) <= at);
}

/**
 * The dry run of a parsed flow. `costs` gives a step's range from the scorecard (or the lane), and
 * undefined when there's no history.
 */
export function dryRun(
  parsed: ParsedFlow,
  costs: (step: ParsedStep) => CostRange | undefined,
  options: DryRunOptions,
): DryRun {
  const explained = explainFlow(parsed);
  const order = new Map(explained.steps.map((step, index) => [step.id, index]));
  const raised = options.inputBytes !== undefined && options.inputBytes > options.inlineMax;
  const steps: DryRunStep[] = [];
  const unforecast: DryRun['unforecast'] = [];
  const listed: DryRun['listed'] = { cmd: [], full: [] };
  let low = 0;
  let high = 0;
  let counted = 0;
  let models = 0;
  const tokenSum = { low: 0, high: 0, steps: 0 };
  explained.steps.forEach((step, index) => {
    const source = parsed.steps[index];
    const model = callsModel(step);
    const range = model && source !== undefined ? costs(source) : undefined;
    const cost = range ?? NO_COST;
    const spent = (model && source !== undefined ? options.tokens?.(source) : undefined) ?? NO_COST;
    if (spent.basis !== 'none') {
      tokenSum.low += spent.low;
      tokenSum.high += spent.high;
      tokenSum.steps += 1;
    }
    if (model) {
      models += 1;
      if (range !== undefined && range.basis !== 'none') {
        low += range.low;
        high += range.high;
        counted += 1;
      }
    }
    const gotInput = step.gets.some((name) => name === 'input' || name.startsWith('input@'));
    steps.push({
      id: step.id,
      callsModel: model,
      cost,
      tokens: spent,
      raisedToRead: raised && gotInput && step.tools.value === 'none',
      defaults: defaultsOf(step),
    });
    if (step.actor.kind === 'cmd') listed.cmd.push(step.id);
    if (step.tools.value === 'full') listed.full.push(step.id);
    if (loops(step, order)) {
      unforecast.push({
        step: step.id,
        what: `it goes back to an earlier step, so it may run again (up to ${step.loop?.max.value ?? 3} times a pass)`,
      });
    }
    if (step.actor.kind === 'you') {
      unforecast.push({ step: step.id, what: 'it waits for you, for as long as you take' });
    }
    if (step.timeout !== undefined) {
      unforecast.push({ step: step.id, what: 'a timeout may send the flow another way' });
    }
    if (step.actor.kind === 'pick') {
      unforecast.push({
        step: step.id,
        what: 'the actor is picked at run time, so its price is open',
      });
    }
  });
  const result: DryRun = {
    explained,
    steps,
    input: { inlineMax: options.inlineMax, raised },
    listed,
    unforecast,
  };
  if (options.inputBytes !== undefined) result.input.bytes = options.inputBytes;
  if (counted > 0) result.total = { low, high, steps: counted, of: models };
  if (tokenSum.steps > 0) result.totalTokens = { ...tokenSum, of: models };
  return result;
}

function rangeText(low: number, high: number): string {
  return low === high ? tokensPhrase(low) : `${tokensText(low)} to ${tokensPhrase(high)}`;
}

function costText(cost: CostRange): string {
  if (cost.basis === 'none') {
    return cost.lane === undefined ? 'no history' : `no history on ${cost.lane}`;
  }
  const range = rangeText(cost.low, cost.high);
  const runs = cost.runs === undefined ? '' : `${cost.runs} runs`;
  const from =
    cost.basis === 'flow-step'
      ? `from ${runs || 'earlier runs'} of this step`
      : `from ${runs || 'earlier runs'} on ${cost.lane ?? 'its lane'}`;
  return `${range} (${from})`;
}

/** The dry run as text lines: the explanation, then the forecast. */
export function dryRunLines(run: DryRun): string[] {
  const lines = [...explainLines(run.explained), '', 'Dry run: nothing starts.'];
  lines.push('');
  lines.push('Per step');
  for (const step of run.steps) {
    const who = step.callsModel ? 'calls a model' : 'no model call';
    lines.push(`  ${step.id}: ${who}; tokens ${step.callsModel ? costText(step.tokens) : 'none'}`);
    if (step.raisedToRead) lines.push('    the input is too big to inline: raised to read');
    if (step.defaults.length > 0) lines.push(`    defaults: ${step.defaults.join('; ')}`);
  }
  lines.push('');
  const total = run.totalTokens;
  if (total === undefined) {
    lines.push('Tokens: no history for any model step.');
  } else {
    const missing = total.of - total.steps;
    lines.push(
      `Tokens, one pass with no loops: ${rangeText(total.low, total.high)}` +
        (missing > 0
          ? ` for ${total.steps} of ${total.of} model steps (${missing} have no history)`
          : ''),
    );
  }
  if (run.input.bytes === undefined) {
    lines.push(
      `Input: its size isn't known; a start gives it with --input or --input-file (over ${sizeText(run.input.inlineMax)} is raised to read).`,
    );
  } else if (run.input.raised) {
    lines.push(
      `Input: ${sizeText(run.input.bytes)}, over ${sizeText(run.input.inlineMax)}: steps that get it with no tools are raised to read, and read the file's cost on top.`,
    );
  } else {
    lines.push(`Input: ${sizeText(run.input.bytes)}, inlined.`);
  }
  if (run.listed.cmd.length > 0)
    lines.push(`Runs a command: ${run.listed.cmd.join(', ')} (listed, never blocked)`);
  if (run.listed.full.length > 0)
    lines.push(`Full tools: ${run.listed.full.join(', ')} (listed, never blocked)`);
  if (run.unforecast.length > 0) {
    lines.push('');
    lines.push("Can't be forecast");
    for (const item of run.unforecast) {
      lines.push(`  ${item.step === undefined ? '' : `${item.step}: `}${item.what}`);
    }
  }
  return lines;
}
