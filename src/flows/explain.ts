// `flow explain`: a flow in words (P24 point 5). A default that applied is marked, in the fields and in
// the text. Pure: it reads only the parsed flow.
import { levelOfTools } from '../adapters/tool-list.js';
import { scheduleWords } from '../setup/starts.js';
import { answersOf, nextEdges } from './check.js';
import { flowSchedule } from './when.js';
import type { ParsedFlow, ParsedStep } from './parse.js';
import { EXIT_DEFAULT, LOOP_MAX, ON_ERROR_DEFAULT } from './schema.js';

/** A value, and whether it's the default because the file didn't say. */
export interface Valued<T> {
  value: T;
  default: boolean;
}

export interface ExplainedActor {
  kind: 'you' | 'who' | 'pick' | 'cmd' | 'flow';
  /** The actor's name, the command, the sub-flow, or the pick as text. */
  text: string;
}

export interface ExplainedRoute {
  /** The answer it is for; none for a plain `next` or a parallel one. */
  answer?: string;
  to: string;
  /** True when the file didn't say it: the following step, or `end`. */
  default: boolean;
}

export interface ExplainedStep {
  id: string;
  idDefaulted: boolean;
  actor: ExplainedActor;
  /** The brief's first line. */
  brief?: string;
  gets: string[];
  gives: string[];
  tools: Valued<string>;
  base: Valued<string>;
  answers: Valued<string[]>;
  routes: ExplainedRoute[];
  /** True when `next` is a list of parallel branches. */
  parallel: boolean;
  loop?: { max: Valued<number>; then: Valued<string> };
  timeout?: { after?: string; retries?: number; then?: string };
  on_error: { retries: Valued<number>; then: Valued<string> };
  /** For a cmd step: exit code to answer. */
  exit?: Valued<Record<string, string>>;
  lane?: string;
  /** The effort the step names; none when its actor's own, or the default, is used. */
  effort?: string;
  /** The step's `fallback`, when it names one. */
  fallback?: string | string[];
  /** The step's `paid_use`, when it names one. */
  paidUse?: boolean;
  /** Who reviews, when the step's tool's own reviewer does. */
  review?: 'built-in';
  /** The step's `own_setup`, when it names one. */
  ownSetup?: string | string[];
  cwd?: string;
  /** For a model step a loop can come back to: whether it resumes its earlier session (P27 point 5). */
  resume?: Valued<boolean>;
}

export interface Explained {
  name?: string;
  /** What starts the flow, or none for a hand start. */
  when?: unknown;
  driver: Valued<string>;
  watchers: string[];
  input?: unknown;
  caps?: unknown;
  steps: ExplainedStep[];
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function strs(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function tableOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function actorOf(raw: Record<string, unknown>): ExplainedActor {
  const who = raw['who'];
  if (who === 'you') return { kind: 'you', text: 'you' };
  if (typeof who === 'string') return { kind: 'who', text: who };
  const pick = tableOf(who);
  if (pick !== undefined) {
    const where = str(pick['where']);
    const names = strs(pick['pick']).join(', ');
    return { kind: 'pick', text: where === undefined ? names : `${names} (${where})` };
  }
  if (typeof raw['cmd'] === 'string') return { kind: 'cmd', text: raw['cmd'] };
  if (typeof raw['flow'] === 'string') return { kind: 'flow', text: raw['flow'] };
  return { kind: 'who', text: '(nobody)' };
}

function errorOf(
  value: unknown,
  base: { readonly retries: number; readonly then: string },
): { retries: Valued<number>; then: Valued<string> } {
  const table = tableOf(value);
  const retries = typeof table?.['retries'] === 'number' ? table['retries'] : undefined;
  const then = str(table?.['then']);
  return {
    retries: { value: retries ?? base.retries, default: retries === undefined },
    then: { value: then ?? base.then, default: then === undefined },
  };
}

function explainStep(step: ParsedStep, ids: string[], backEntered: boolean): ExplainedStep {
  const raw = step.raw;
  const tools = raw['tools'];
  const base = str(raw['base']);
  const toolsText = Array.isArray(tools)
    ? (levelOfTools(tools) ?? strs(tools).join(', '))
    : str(tools);
  const toolsValue = toolsText ?? "the actor's own setting";
  const answers = Array.isArray(raw['answers']) ? strs(raw['answers']) : undefined;
  const next = raw['next'];
  const parallel = Array.isArray(next) && next.length > 1;
  const edges = nextEdges(step, ids);
  const routes: ExplainedRoute[] = edges.map((edge) => {
    const route: ExplainedRoute = {
      to: edge.to,
      default: next === undefined || (tableOf(next) !== undefined && edge.answer === undefined),
    };
    if (edge.answer !== undefined) route.answer = edge.answer;
    return route;
  });
  const explained: ExplainedStep = {
    id: step.id,
    idDefaulted: step.idDefaulted,
    actor: actorOf(raw),
    gets: strs(raw['gets']),
    gives: strs(raw['gives']),
    tools: { value: toolsValue, default: toolsText === undefined },
    base: {
      // With no tools set the actor's own level decides: slim below full, full at full.
      value:
        base ??
        (toolsText === 'full'
          ? 'full'
          : tools === undefined
            ? 'slim below full, else full'
            : 'slim'),
      default: base === undefined,
    },
    answers: { value: answersOf(raw), default: answers === undefined },
    routes,
    parallel,
    on_error: errorOf(raw['on_error'], ON_ERROR_DEFAULT),
  };
  const does = str(raw['does']);
  const first = does?.split(/\r?\n/).find((line) => line.trim() !== '');
  if (first !== undefined) explained.brief = first.trim();
  const loop = tableOf(raw['loop']);
  if (loop !== undefined) {
    const max = typeof loop['max'] === 'number' ? loop['max'] : undefined;
    const then = str(loop['then']);
    explained.loop = {
      max: { value: max ?? LOOP_MAX, default: max === undefined },
      then: { value: then ?? 'escalate', default: then === undefined },
    };
  }
  const timeout = tableOf(raw['timeout']);
  if (timeout !== undefined) {
    explained.timeout = {};
    const after = str(timeout['after']);
    if (after !== undefined) explained.timeout.after = after;
    if (typeof timeout['retries'] === 'number') explained.timeout.retries = timeout['retries'];
    const then = str(timeout['then']);
    if (then !== undefined) explained.timeout.then = then;
  }
  if (typeof raw['cmd'] === 'string') {
    const exit = tableOf(raw['exit']);
    const value: Record<string, string> = {};
    for (const [code, answer] of Object.entries(exit ?? EXIT_DEFAULT)) {
      if (typeof answer === 'string') value[code] = answer;
    }
    explained.exit = { value, default: exit === undefined };
  }
  if (
    backEntered &&
    raw['cmd'] === undefined &&
    explained.actor.kind !== 'you' &&
    !explained.actor.text.startsWith('session:')
  ) {
    const resume = raw['resume'];
    explained.resume = { value: resume === true, default: typeof resume !== 'boolean' };
  }
  const lane = str(raw['lane']);
  if (lane !== undefined) explained.lane = lane;
  const effort = str(raw['effort']);
  if (effort !== undefined) explained.effort = effort;
  const fallback =
    str(raw['fallback']) ?? (Array.isArray(raw['fallback']) ? strs(raw['fallback']) : undefined);
  if (fallback !== undefined) explained.fallback = fallback;
  if (typeof raw['paid_use'] === 'boolean') explained.paidUse = raw['paid_use'];
  const ownSetup =
    str(raw['own_setup']) ?? (Array.isArray(raw['own_setup']) ? strs(raw['own_setup']) : undefined);
  if (ownSetup !== undefined) explained.ownSetup = ownSetup;
  const cwd = str(raw['cwd']);
  if (cwd !== undefined) explained.cwd = cwd;
  if (raw['review'] === 'built-in') {
    explained.review = 'built-in';
    if (!explained.gets.includes('changes')) explained.gets = [...explained.gets, 'changes'];
    if (explained.gives.length === 0) explained.gives = ['review'];
    explained.tools = { value: 'read', default: toolsText !== 'read' };
  }
  return explained;
}

/** The flow in fields, for `--json`. */
export function explainFlow(parsed: ParsedFlow): Explained {
  const ids = parsed.steps.map((step) => step.id);
  const driver = str(parsed.flow['driver']);
  // The steps some `next` goes back to: a loop can enter them again.
  const backEntered = new Set<string>();
  for (const step of parsed.steps) {
    for (const edge of nextEdges(step, ids)) {
      const target = parsed.steps.find((one) => one.id === edge.to);
      if (target !== undefined && target.index <= step.index) backEntered.add(target.id);
    }
  }
  const explained: Explained = {
    driver: { value: driver ?? 'harness', default: driver === undefined },
    watchers: strs(parsed.flow['watchers']),
    steps: parsed.steps.map((step) => explainStep(step, ids, backEntered.has(step.id))),
  };
  const name = str(parsed.flow['name']);
  if (name !== undefined) explained.name = name;
  if (parsed.flow['when'] !== undefined) explained.when = parsed.flow['when'];
  if (parsed.flow['input'] !== undefined) explained.input = parsed.flow['input'];
  if (parsed.flow['caps'] !== undefined) explained.caps = parsed.flow['caps'];
  return explained;
}

/** A TOML-like value in one line: `{ schedule = "0 2 * * *" }`. */
export function inlineValue(value: unknown): string {
  if (typeof value === 'string') return `"${value}"`;
  if (Array.isArray(value)) return `[${value.map(inlineValue).join(', ')}]`;
  const table = tableOf(value);
  if (table !== undefined) {
    const parts = Object.entries(table).map(([key, item]) => `${key} = ${inlineValue(item)}`);
    return parts.length === 0 ? '{}' : `{ ${parts.join(', ')} }`;
  }
  return String(value);
}

function mark(text: string, isDefault: boolean): string {
  return isDefault ? `${text} (default)` : text;
}

function actorText(actor: ExplainedActor): string {
  switch (actor.kind) {
    case 'you':
      return 'you decide';
    case 'cmd':
      return `runs \`${actor.text}\` (no model)`;
    case 'flow':
      return `runs the flow ${actor.text}`;
    case 'pick':
      return `one of ${actor.text}`;
    default:
      return actor.text;
  }
}

function routeText(step: ExplainedStep): string {
  if (step.parallel) return `forks to ${step.routes.map((route) => route.to).join(' and ')}`;
  const [only] = step.routes;
  if (step.routes.length === 1 && only !== undefined && only.answer === undefined) {
    return mark(`goes to ${only.to}`, only.default);
  }
  return step.routes
    .map((route) =>
      route.answer === undefined
        ? mark(`otherwise ${route.to}`, route.default)
        : `${route.answer} -> ${route.to}`,
    )
    .join('; ');
}

/** What starts a flow, in words, from its `when`. */
export function startsText(when: unknown): string {
  const one = flowSchedule(when);
  if (one === undefined) return 'by hand';
  const where = one.project === null ? 'outside any project' : `in project ${one.project}`;
  return `${scheduleWords(one.schedule).long}, ${where}, or by hand`;
}

/** Ends the line of a key the file sets and nothing runs. */
const NOT_RUN = ' (not run yet)';

/** The explanation as text lines, one block per step. */
export function explainLines(
  explained: Explained,
  /** The line saying who does each step and who takes over, by the step's id. */
  models: ReadonlyMap<string, string> = new Map(),
): string[] {
  const lines: string[] = [];
  lines.push(explained.name === undefined ? 'Flow' : `Flow ${explained.name}`);
  lines.push(`  starts: ${startsText(explained.when)}`);
  const driver = mark(explained.driver.value, explained.driver.default);
  lines.push(`  driver: ${driver}${explained.driver.value === 'harness' ? '' : NOT_RUN}`);
  if (explained.watchers.length > 0) {
    lines.push(`  watchers: ${explained.watchers.join(', ')}${NOT_RUN}`);
  }
  if (explained.input !== undefined) lines.push(`  input: ${inlineValue(explained.input)}`);
  if (explained.caps !== undefined) lines.push(`  caps: ${inlineValue(explained.caps)}${NOT_RUN}`);
  if (explained.steps.length === 0) lines.push('  no steps');
  explained.steps.forEach((step, index) => {
    lines.push('');
    lines.push(
      `${index + 1}. ${mark(step.id, step.idDefaulted)}: ${actorText(step.actor)}${step.lane === undefined ? '' : ` on lane ${step.lane}`}${step.effort === undefined ? '' : ` at ${step.effort} effort`}${step.paidUse === true ? ', may use paid use' : ''}${step.review === undefined ? '' : ", reviews with its tool's built-in reviewer"}${step.ownSetup === undefined ? '' : `, own setup ${[step.ownSetup].flat().join(', ')}`}`,
    );
    if (step.brief !== undefined) lines.push(`   brief: ${step.brief}`);
    const runsOn = models.get(step.id);
    if (runsOn !== undefined) lines.push(`   models: ${runsOn}`);
    else if (step.fallback !== undefined) {
      lines.push(`   fallback: ${inlineValue(step.fallback)}`);
    }
    const io: string[] = [];
    if (step.gets.length > 0) {
      const gets = step.gets.map((name) =>
        name === 'changes' ? 'changes (the changes so far, as a diff)' : name,
      );
      io.push(`gets ${gets.join(', ')}`);
    }
    if (step.gives.length > 0) io.push(`gives ${step.gives.join(', ')}`);
    if (io.length > 0) lines.push(`   ${io.join('; ')}`);
    if (step.actor.kind !== 'cmd') {
      lines.push(
        `   tools: ${mark(step.tools.value, step.tools.default)}; base: ${mark(step.base.value, step.base.default)}`,
      );
    }
    if (step.exit !== undefined) {
      const codes = Object.entries(step.exit.value)
        .map(([code, answer]) => `${code} = ${answer}`)
        .join(', ');
      lines.push(`   exit: ${mark(codes, step.exit.default)}`);
    }
    if (step.resume !== undefined) {
      const how = step.resume.value
        ? 'a loop back resumes its session'
        : 'a loop back starts fresh';
      lines.push(`   resume: ${mark(how, step.resume.default)}`);
    }
    lines.push(`   answers: ${mark(step.answers.value.join(', '), step.answers.default)}`);
    lines.push(`   next: ${routeText(step)}`);
    if (step.loop !== undefined) {
      lines.push(
        `   loop: ${mark(`up to ${step.loop.max.value}`, step.loop.max.default)}, then ${mark(step.loop.then.value, step.loop.then.default)}`,
      );
    }
    if (step.timeout !== undefined) {
      const parts = [
        step.timeout.after === undefined ? undefined : `after ${step.timeout.after}`,
        step.timeout.retries === undefined ? undefined : `${step.timeout.retries} retries`,
        step.timeout.then === undefined ? undefined : `then ${step.timeout.then}`,
      ].filter((part) => part !== undefined);
      lines.push(`   timeout: ${parts.join(', ')}`);
    }
    lines.push(
      `   on error: ${mark(`${step.on_error.retries.value} retries`, step.on_error.retries.default)}, then ${mark(step.on_error.then.value, step.on_error.then.default)}`,
    );
  });
  return lines;
}
