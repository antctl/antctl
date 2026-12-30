// The flow checker (core-design section 3, P24 point 4): every error and warning, each with its line
// and a concrete fix. Pure: the known persons, processes and lanes come in as lists.
import { addToolHint } from '../adapters/facts.js';
import { LISTED_TOOLS, levelOfTools, unknownTools } from '../adapters/contract.js';
import { scheduleProblem } from '../agents/schedule.js';
import { EFFORTS, isEffort } from '../lanes/effort.js';
import { nearest, nearestModel } from '../files/nearest.js';
import { COMMAND } from '../name.js';
import { ownSetupValue } from '../own/value.js';
import { splitCommand, type Split } from '../runs/script-lines.js';
import { flowSchedule } from './when.js';
import type { ParsedFlow, ParsedStep } from './parse.js';
import {
  ACTOR_KEYS,
  CMD_ANSWERS,
  DEFAULT_ANSWERS,
  ERROR_THEN_EXTRA,
  FLOW_KEYS,
  LOOP_MAX,
  RESERVED_ANSWERS,
  SPECIAL_TARGETS,
  STEP_KEYS,
  TOOL_LEVELS,
  UNREAD_STEP_KEYS,
  durationMs,
  keyDef,
  type Finding,
  type KeyDef,
} from './schema.js';

export type { Finding } from './schema.js';

/** The names the checker looks actors up in. */
export interface Known {
  persons: string[];
  processes: string[];
  lanes: string[];
}

type Table = Record<string, unknown>;

function isTable(value: unknown): value is Table {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isCount(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min;
}

/** How many errors and warnings a check found. */
export function summary(findings: readonly Finding[]): { errors: number; warnings: number } {
  const errors = findings.filter((finding) => finding.level === 'error').length;
  return { errors, warnings: findings.length - errors };
}

/** The problem with a key's value, in words, or undefined when it has the right shape. */
type Validator = (value: unknown) => string | undefined;

const nonEmpty: Validator = (value) =>
  typeof value === 'string' && value !== '' ? undefined : 'a non-empty string';
const text: Validator = (value) => (typeof value === 'string' ? undefined : 'a string');
const strings: Validator = (value) => (isStrings(value) ? undefined : 'a list of strings');
const table: Validator = (value) => (isTable(value) ? undefined : 'a table');

/** The shape of `then`, `retries` and `after` in a timeout, loop or error key. */
function thenShape(allowed: readonly string[]): Validator {
  return (value) => {
    if (!isTable(value)) return 'a table';
    for (const [name, item] of Object.entries(value)) {
      if (!allowed.includes(name)) return `a table with only ${allowed.join(', ')}`;
      if (name === 'retries' && !isCount(item, 0)) return '`retries` as a whole number';
      if (name === 'max' && !isCount(item, 1)) return '`max` as a whole number of 1 or more';
      if ((name === 'after' || name === 'then') && typeof item !== 'string') {
        return `\`${name}\` as a string`;
      }
    }
    return undefined;
  };
}

const FLOW_VALIDATORS: Record<string, Validator> = {
  name: nonEmpty,
  when: (value) => {
    if (typeof value === 'string') return undefined;
    if (!isTable(value)) return 'a schedule, or a table with one';
    const { schedule, project } = value;
    if (project !== undefined && typeof project !== 'string')
      return "a project's name in `project`";
    if (schedule === undefined || scheduleProblem(schedule as string) === undefined)
      return undefined;
    return 'a table whose `schedule` has five fields (minute, hour, day of the month, month, day of the week)';
  },
  driver: nonEmpty,
  watchers: strings,
  input: (value) =>
    typeof value === 'string' || isTable(value) ? undefined : 'a string or a table',
  caps: table,
};

const STEP_VALIDATORS: Record<string, Validator> = {
  id: nonEmpty,
  who: (value) => {
    if (typeof value === 'string' && value !== '') return undefined;
    if (isTable(value)) {
      const extra = Object.keys(value).filter((name) => name !== 'pick' && name !== 'where');
      if (extra.length > 0) return 'a string or `{ pick = [...], where = "..." }`';
      if (!isStrings(value['pick']) || value['pick'].length === 0) {
        return '`pick` as a non-empty list of actors';
      }
      if (value['where'] !== undefined && typeof value['where'] !== 'string') {
        return '`where` as a string';
      }
      return undefined;
    }
    return 'a string or `{ pick = [...], where = "..." }`';
  },
  cmd: nonEmpty,
  flow: nonEmpty,
  does: text,
  gets: strings,
  gives: strings,
  tools: (value) => {
    // The names in a list are looked at in `checkToolList`.
    if (isStrings(value)) return undefined;
    return typeof value === 'string' && (TOOL_LEVELS as readonly string[]).includes(value)
      ? undefined
      : `one of ${TOOL_LEVELS.join(', ')} or a list of tools`;
  },
  base: nonEmpty,
  answers: (value) =>
    isStrings(value) && value.length > 0 ? undefined : 'a non-empty list of strings',
  next: (value) => {
    // A list is warned about in `checkStep`: such a flow goes to the first of them.
    if (typeof value === 'string' || isStrings(value)) return undefined;
    if (isTable(value) && Object.values(value).every((item) => typeof item === 'string')) {
      return undefined;
    }
    return 'a step id, or a table from answer to step id';
  },
  for: text,
  fits: text,
  important: (value) => (typeof value === 'boolean' ? undefined : 'true or false'),
  loop: thenShape(['max', 'then']),
  timeout: thenShape(['after', 'retries', 'then']),
  on_error: thenShape(['after', 'retries', 'then']),
  lane: nonEmpty,
  effort: (value) => (isEffort(value) ? undefined : `one of ${EFFORTS.join(', ')}`),
  cwd: nonEmpty,
  exit: (value) => {
    if (!isTable(value)) return 'a table from exit code to answer';
    if (!Object.keys(value).every((name) => name === 'other' || /^\d+$/.test(name))) {
      return 'a table with exit codes and `other` as keys';
    }
    return Object.values(value).every((item) => typeof item === 'string')
      ? undefined
      : 'answers as strings';
  },
  idempotent: (value) => (typeof value === 'boolean' ? undefined : 'true or false'),
  resume: (value) => (typeof value === 'boolean' ? undefined : 'true or false'),
  paid_use: (value) => (typeof value === 'boolean' ? undefined : 'true or false'),
  fallback: (value) =>
    typeof value === 'string' || (Array.isArray(value) && value.every((v) => typeof v === 'string'))
      ? undefined
      : 'a list of models, a group or "none"',
  review: (value) =>
    value === 'built-in' || value === 'words' ? undefined : '"built-in" or "words"',
  own_setup: (value) =>
    ownSetupValue(value) === undefined
      ? '"all", "project", "skills", "none" or a list of names'
      : undefined,
  was: nonEmpty,
};

function typeFix(def: KeyDef): string {
  return `write \`${def.name}\` as ${def.type}, e.g. \`${def.name} = ${def.example}\``;
}

/** Where a step's `next` goes: one answer's target, or all of one kind. */
export interface Edge {
  /** The answer it is for; none for a plain `next`. */
  answer?: string;
  to: string;
}

/** How the finding about an actor that doesn't exist ends. */
const UNKNOWN_ACTOR = 'is no known person, process or lane';

/** How the error about a time limit that can't be read ends. */
const UNREAD_TIME = 'is no time';

/** Whether an actor name is a known person, process or lane, read as the engine reads it. */
function actorKnown(name: string, { persons, processes, lanes }: Known): boolean {
  if (name.startsWith('process:')) return processes.includes(name.slice('process:'.length));
  // The registry says when a person's name is a process's.
  const bare = name.replace(/^person:/, '');
  return persons.includes(bare) || processes.includes(bare) || lanes.includes(name);
}

/**
 * What to say of a name that is no known person, process or model, in a step and in a script alike;
 * undefined for one that is there. A model that isn't there is an error. A person or a process may
 * be made later, and with no models known at all nothing is certain: those are warnings.
 */
export function actorProblem(
  name: string,
  known: Known,
): Pick<Finding, 'level' | 'what' | 'fix'> | undefined {
  if (actorKnown(name, known)) return undefined;
  const listed = `use a model from \`${COMMAND} status --lanes\``;
  const kind = name.startsWith('process:') ? 'process' : 'person';
  const bare = name.replace(/^(person|process):/, '');
  const create = `create it with \`${COMMAND} create ${kind} ${bare}\``;
  // A name with a slash is a model's: only one of its own family is near, and no person has it.
  const model = name.includes('/');
  const person = model
    ? undefined
    : nearest(bare, [...(kind === 'process' ? [] : known.persons), ...known.processes]);
  const close = person ?? nearestModel(name, known.lanes);
  const meant = `did you mean \`${close}\`? otherwise ${person === undefined ? listed : create}`;
  const other = model ? `${listed}${addToolHint(name)}` : `${create}, or ${listed}`;
  return {
    level: model && bare === name && known.lanes.length > 0 ? 'error' : 'warning',
    what: `\`${name}\` ${UNKNOWN_ACTOR}`,
    fix: close === undefined ? other : meant,
  };
}

/** The checker's working state for one flow. */
class Checker {
  readonly findings: Finding[] = [];
  /** The first step of each id. */
  readonly byId = new Map<string, ParsedStep>();

  constructor(
    readonly parsed: ParsedFlow,
    private readonly known: Known,
  ) {
    for (const step of parsed.steps) if (!this.byId.has(step.id)) this.byId.set(step.id, step);
  }

  add(
    level: Finding['level'],
    step: ParsedStep | undefined,
    key: string | undefined,
    what: string,
    fix: string,
  ): void {
    const line = this.parsed.lineOf(step === undefined ? 'flow' : step.index, key);
    const finding: Finding = { level, what, fix };
    if (line !== undefined) finding.line = line;
    if (step !== undefined) finding.step = step.id;
    if (key !== undefined) finding.key = key;
    this.findings.push(finding);
  }

  error(step: ParsedStep | undefined, key: string | undefined, what: string, fix: string): void {
    this.add('error', step, key, what, fix);
  }

  warn(step: ParsedStep | undefined, key: string | undefined, what: string, fix: string): void {
    this.add('warning', step, key, what, fix);
  }

  /** Checks the keys of a table: known names, then each value's shape. */
  keys(
    step: ParsedStep | undefined,
    values: Table,
    defs: readonly KeyDef[],
    validators: Record<string, Validator>,
  ): void {
    const where = step === undefined ? 'flow' : 'step';
    for (const key of Object.keys(values)) {
      if (keyDef(where, key) !== undefined) {
        const problem = validators[key]?.(values[key]);
        const def = keyDef(where, key);
        if (problem !== undefined && def !== undefined) {
          this.error(step, key, `\`${key}\` must be ${problem}`, typeFix(def));
        }
        continue;
      }
      if (where === 'step' && (UNREAD_STEP_KEYS as readonly string[]).includes(key)) {
        this.warn(
          step,
          key,
          `\`${key}\` is not read: a flow of steps does one at a time`,
          `remove it; work side by side is for a flow written as a script (\`${COMMAND} flow schema\`)`,
        );
        continue;
      }
      const other = keyDef(where === 'flow' ? 'step' : 'flow', key);
      const close = nearest(
        key,
        defs.map((def) => def.name),
      );
      if (other !== undefined) {
        this.error(
          step,
          key,
          `\`${key}\` is a ${other.where} key, not a ${where} key`,
          where === 'step'
            ? `move \`${key}\` above the first [[step]], or remove it`
            : `move \`${key}\` into the step it belongs to, or remove it`,
        );
      } else if (close !== undefined) {
        this.error(step, key, `unknown key \`${key}\``, `did you mean \`${close}\`? rename it`);
      } else {
        this.error(
          step,
          key,
          `unknown key \`${key}\``,
          `remove it; \`${COMMAND} flow schema\` lists the keys`,
        );
      }
    }
  }

  actor(step: ParsedStep | undefined, key: string, name: string): void {
    if (name === 'you') return;
    if (name.startsWith('session:')) {
      if (name === 'session:') {
        this.error(
          step,
          key,
          '`session:` names no session',
          'write `session:<id>`, e.g. `session:abc123`',
        );
      }
      return;
    }
    const found = actorProblem(name, this.known);
    if (found === undefined) return;
    // A watcher that isn't there stops nothing.
    const level = key === 'watchers' ? 'warning' : found.level;
    this.add(level, step, key, found.what, found.fix);
  }
}

/** The findings that keep a flow from working: its errors, and each actor that doesn't exist (a person or process is a warning, since it may be made later). */
export function blocking(findings: readonly Finding[]): Finding[] {
  return findings.filter((one) => one.level === 'error' || one.what.endsWith(UNKNOWN_ACTOR));
}

/** The errors about a time limit that can't be read, which counts as 24 hours where a flow starts anyway. */
export function unreadTimes(findings: readonly Finding[]): Finding[] {
  return findings.filter((one) => one.key === 'timeout' && one.what.endsWith(UNREAD_TIME));
}

/** The errors about a model that isn't there, of a flow of steps and of a script. */
export function unknownModels(findings: readonly Finding[]): Finding[] {
  return findings.filter((one) => one.level === 'error' && one.what.endsWith(UNKNOWN_ACTOR));
}

/** How the error about an option a script's call doesn't take goes. */
export const NO_OPTION = 'has no option';

/** How the error about a module a script asks for begins. */
export const NO_MODULE = 'a script has no `';

/** The errors of a script that `--force` may pass over: models and options that aren't there. */
export function forceable(findings: readonly Finding[]): Finding[] {
  const models = unknownModels(findings);
  return findings.filter(
    (one) => models.includes(one) || (one.key === 'option' && one.what.includes(NO_OPTION)),
  );
}

/**
 * The errors the background helper passes over, with a note to you: there was no check for them
 * before, and what runs by itself must not stop for it.
 */
export function passedByHelper(findings: readonly Finding[]): Finding[] {
  const passed = [...unreadTimes(findings), ...forceable(findings)];
  return findings.filter(
    (one) => passed.includes(one) || (one.key === 'module' && one.what.startsWith(NO_MODULE)),
  );
}

/** The findings about steps nobody can do: who they name, or first pick, doesn't exist. */
export function undoable(flow: ParsedFlow, findings: readonly Finding[]): Finding[] {
  return findings.filter((one) => {
    if (one.key !== 'who' || !one.what.endsWith(UNKNOWN_ACTOR)) return false;
    const who = flow.steps.find((step) => step.id === one.step)?.raw['who'];
    const pick = isTable(who) ? who['pick'] : [who];
    return Array.isArray(pick) && one.what === `\`${String(pick[0])}\` ${UNKNOWN_ACTOR}`;
  });
}

export function answersOf(raw: Table): string[] {
  const exit = raw['exit'];
  const given = raw['answers'];
  if (isStrings(given)) return given;
  if (raw['review'] === 'built-in') return ['pass', 'fail'];
  if (typeof raw['cmd'] === 'string') {
    const extra = isTable(exit)
      ? Object.values(exit).filter((item): item is string => typeof item === 'string')
      : [];
    return [...new Set([...CMD_ANSWERS, ...extra.filter((item) => item !== 'error')])];
  }
  return [...DEFAULT_ANSWERS];
}

/** The edges a step's `next` makes, with the implicit ones the default adds. */
export function nextEdges(step: ParsedStep, ids: string[]): Edge[] {
  const following = ids[step.index + 1] ?? 'end';
  const next = step.raw['next'];
  if (typeof next === 'string') return [{ to: next }];
  if (isStrings(next)) return next.map((to) => ({ to }));
  if (isTable(next)) {
    const edges: Edge[] = [];
    for (const [answer, to] of Object.entries(next))
      if (typeof to === 'string') edges.push({ answer, to });
    const mapped = new Set(Object.keys(next));
    if (answersOf(step.raw).some((answer) => !mapped.has(answer))) edges.push({ to: following });
    return edges;
  }
  return [{ to: following }];
}

/** The `then` targets of a step's loop, timeout and error keys. */
function thenTargets(raw: Table): string[] {
  const out: string[] = [];
  for (const key of ['loop', 'timeout', 'on_error']) {
    const value = raw[key];
    if (isTable(value) && typeof value['then'] === 'string') out.push(value['then']);
  }
  return out;
}

function checkThen(
  c: Checker,
  step: ParsedStep,
  key: 'loop' | 'timeout' | 'on_error',
  answers: string[],
): void {
  const value = step.raw[key];
  if (!isTable(value) || typeof value['then'] !== 'string') return;
  const then = value['then'];
  const extra: readonly string[] = key === 'on_error' ? ERROR_THEN_EXTRA : [];
  const allowed = [...c.byId.keys(), ...SPECIAL_TARGETS, ...answers, ...extra];
  if (allowed.includes(then)) return;
  const close = nearest(then, allowed);
  const named = [...SPECIAL_TARGETS, ...extra].map((name) => `\`${name}\``).join(', ');
  c.error(
    step,
    key,
    `\`${key}.then\` names \`${then}\`, which is no step, answer or ${named}`,
    close === undefined
      ? `use a step id, one of this step's answers, or ${named}`
      : `did you mean \`${close}\`? change \`then\` to it`,
  );
}

/** Warns of the flow keys that do nothing yet; a value of the wrong shape has its error already. */
function checkNotRun(c: Checker, flow: Table): void {
  const given = (key: string): boolean =>
    flow[key] !== undefined && FLOW_VALIDATORS[key]?.(flow[key]) === undefined;
  if (given('when') && flowSchedule(flow['when']) === undefined) {
    c.warn(
      undefined,
      'when',
      'only a schedule starts a flow by itself, and this `when` has none, so nothing starts it',
      `write \`when = { schedule = "0 7 * * 1-5", project = "<name>" }\`, or start it by hand: \`${COMMAND} flow start <name>\``,
    );
  }
  if (given('watchers')) {
    c.warn(
      undefined,
      'watchers',
      "`watchers` isn't run yet: nobody is woken by this flow",
      'remove `watchers`',
    );
  }
  if (given('caps')) {
    c.warn(
      undefined,
      'caps',
      "`caps` isn't run yet: nothing limits this flow run",
      'remove `caps`',
    );
  }
  const driver = flow['driver'];
  if (typeof driver === 'string' && driver !== '' && driver !== 'harness') {
    c.warn(
      undefined,
      'driver',
      `\`driver\` = "${driver}" isn't run yet: only "harness" moves a flow`,
      'remove `driver`, or set it to "harness"',
    );
  }
}

/** Checks a parsed flow. Every finding has a fix; errors and warnings come in file order. */
export function checkFlow(parsed: ParsedFlow, known: Known): Finding[] {
  if (parsed.syntax !== undefined) return [parsed.syntax];
  const c = new Checker(parsed, known);
  const ids = parsed.steps.map((step) => step.id);

  c.keys(undefined, parsed.flow, FLOW_KEYS, FLOW_VALIDATORS);
  const watchers = parsed.flow['watchers'];
  if (isStrings(watchers)) for (const name of watchers) c.actor(undefined, 'watchers', name);
  checkNotRun(c, parsed.flow);
  // Only the flow's own keys are checked so far: put their findings in file order.
  c.findings.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
  if (parsed.steps.length === 0) {
    c.error(
      undefined,
      undefined,
      'the flow has no steps',
      `add a step: \`[[step]]\` with \`who = "<lane>"\` and \`does = "<the brief>"\``,
    );
  }

  const firstOf = new Map<string, ParsedStep>();
  for (const step of parsed.steps) {
    const earlier = firstOf.get(step.id);
    if (earlier === undefined) {
      firstOf.set(step.id, step);
      continue;
    }
    const defaulted = earlier.idDefaulted ? ' (its default id)' : '';
    c.error(
      step,
      step.idDefaulted ? undefined : 'id',
      `step id \`${step.id}\` is used twice: already step ${earlier.index + 1}${defaulted}`,
      `give this step its own \`id = "..."\``,
    );
  }

  for (const step of parsed.steps) {
    checkStep(c, step, ids);
    // Here, so the findings stay in file order.
    if (step.index === 0) checkInput(c, step);
  }
  checkReach(c, ids);
  checkLines(c, parsed.steps);
  return c.findings;
}

/** Said once for a flow: steps whose command has several lines, which now all have to work (P78). */
function checkLines(c: Checker, steps: readonly ParsedStep[]): void {
  const windows = process.platform === 'win32';
  const several: { step: ParsedStep; split: Split }[] = [];
  for (const step of steps) {
    const cmd = step.raw['cmd'];
    if (typeof cmd !== 'string') continue;
    const split = splitCommand(cmd, windows);
    if (split.kind !== 'one') several.push({ step, split });
  }
  const first = several[0];
  if (first === undefined) return;
  const names = (of: typeof several): string => of.map((one) => `\`${one.step.id}\``).join(', ');
  const notes = [
    `commands of several lines (${names(several)}): each line has to work now, not only the last one`,
  ];
  const blocks = several.filter(
    (one) => one.split.kind === 'units' && one.split.units.some((unit) => unit.first < unit.last),
  );
  if (blocks.length > 0) {
    notes.push(`a block counts as one line, by how it ends (${names(blocks)})`);
  }
  // sh stops at a failing line whatever the shape; only Windows runs such a command as before.
  for (const one of several) {
    if (windows && one.split.kind === 'whole') {
      notes.push(
        `\`${one.step.id}\` runs as before, only its last line counting: ${one.split.why}`,
      );
    }
  }
  c.warn(
    first.step,
    'cmd',
    notes.join('; '),
    'see that no line fails when all is well, e.g. end a line that may fail with `|| ver >nul` (Windows) or `|| true` (sh)',
  );
}

/** A list of tools runs as the smallest level that covers it; a name none covers is an error. */
function checkToolList(c: Checker, step: ParsedStep, tools: readonly string[]): void {
  const level = levelOfTools(tools);
  if (level === undefined) {
    const names = unknownTools(tools).map((name) => `\`${name}\``);
    c.error(
      step,
      'tools',
      `no tool level covers ${names.join(', ')}, so the step can't be kept to this list`,
      `use a level (${TOOL_LEVELS.join(', ')}), or name only ${LISTED_TOOLS.join(', ')}`,
    );
    return;
  }
  c.warn(
    step,
    'tools',
    `a list of tools runs as the smallest level that covers it, here \`${level}\``,
    `write \`tools = "${level}"\``,
  );
}

function checkStep(c: Checker, step: ParsedStep, ids: string[]): void {
  const raw = step.raw;
  c.keys(step, raw, STEP_KEYS, STEP_VALIDATORS);

  const isCmd = typeof raw['cmd'] === 'string';
  const present = ACTOR_KEYS.filter((key) => raw[key] !== undefined);
  if (present.length !== 1) {
    c.error(
      step,
      present[1],
      present.length === 0
        ? 'the step has none of `who`, `cmd` and `flow`'
        : `the step has ${present.map((key) => `\`${key}\``).join(' and ')}: only one is allowed`,
      present.length === 0
        ? 'add `who = "<lane or person>"`, `cmd = "<command>"` or `flow = "<flow>"`'
        : `keep one of ${present.map((key) => `\`${key}\``).join(', ')} and remove the rest`,
    );
  }

  const who = raw['who'];
  if (typeof who === 'string' && who !== '') c.actor(step, 'who', who);
  if (isTable(who) && isStrings(who['pick'])) {
    c.warn(
      step,
      'who',
      '`who = { pick }` is a sketch: the first engine does not run it',
      'name one actor with `who = "<name>"` for now',
    );
    for (const name of who['pick']) c.actor(step, 'who', name);
  }
  if (typeof raw['flow'] === 'string') {
    c.warn(
      step,
      'flow',
      "a step of a file can't be another flow",
      "write this flow as a script: part('<flow>', …) runs another one",
    );
  }
  if (typeof raw['does'] === 'string' && /^\s*(SIDE|RETRY):/m.test(raw['does'])) {
    c.warn(
      step,
      'does',
      'the brief names a `SIDE` or `RETRY` line: both are sketches the first engine does not run',
      'remove the line from the brief',
    );
  }
  if (!isCmd) {
    for (const key of ['cwd', 'exit', 'idempotent']) {
      if (raw[key] !== undefined) {
        c.warn(
          step,
          key,
          `\`${key}\` only applies to a \`cmd\` step`,
          `remove \`${key}\`, or make the step a \`cmd\` step`,
        );
      }
    }
  }
  // Resume is about a model session, so a cmd, `you` or session step has none (P27 point 5).
  if (
    raw['resume'] !== undefined &&
    (isCmd || who === 'you' || (typeof who === 'string' && who.startsWith('session:')))
  ) {
    c.warn(
      step,
      'resume',
      '`resume` only applies to a step run by a lane, person or process',
      'remove `resume`',
    );
  }
  // Only a model has an effort: refused, so nobody counts on one that does nothing (P69).
  if (
    raw['effort'] !== undefined &&
    (isCmd ||
      typeof raw['flow'] === 'string' ||
      who === 'you' ||
      (typeof who === 'string' && who.startsWith('session:')))
  ) {
    c.error(
      step,
      'effort',
      '`effort` only applies to a step run by a lane, person or process',
      'remove `effort`',
    );
  }
  if (
    raw['review'] === 'built-in' &&
    (isCmd ||
      typeof raw['flow'] === 'string' ||
      who === 'you' ||
      (typeof who === 'string' && who.startsWith('session:')))
  ) {
    c.error(
      step,
      'review',
      '`review = "built-in"` needs a model to review with',
      'set `who` to a model, a person or a process',
    );
  }
  // A command has no tools, and a built-in review always reads.
  if (!isCmd && raw['review'] !== 'built-in' && isStrings(raw['tools'])) {
    checkToolList(c, step, raw['tools']);
  }
  if (raw['review'] === 'built-in' && raw['tools'] !== undefined && raw['tools'] !== 'read') {
    c.warn(
      step,
      'tools',
      'a built-in review only reads and changes no file, so it runs with `tools = "read"`',
      'remove `tools`',
    );
  }
  // `cmd` steps and `tools = "full"` aren't findings: `--dry-run` and `fleet apply` list them.

  const answers = answersOf(raw);
  const next = raw['next'];
  const allowedAnswers = [...answers, ...RESERVED_ANSWERS];

  if (typeof raw['answers'] === 'undefined' || isStrings(raw['answers'])) {
    if (who === 'you' && isTable(next)) {
      const given = Array.isArray(raw['answers']) ? raw['answers'] : [];
      if (given.every((name) => name === 'done')) {
        const keys = Object.keys(next).filter((name) => !RESERVED_ANSWERS.includes(name as never));
        const list = keys.length === 0 ? '"yes", "no"' : keys.map((name) => `"${name}"`).join(', ');
        c.error(
          step,
          'next',
          'a `you` step maps `next` by answer but gives no answer beyond `done`',
          `add \`answers = [${list}]\`, or make \`next\` a single step id`,
        );
      }
    }
  }

  if (isTable(next)) {
    for (const answer of Object.keys(next)) {
      if (allowedAnswers.includes(answer)) continue;
      const close = nearest(answer, allowedAnswers);
      c.error(
        step,
        'next',
        `\`next\` maps \`${answer}\`, which the step can't give (its answers: ${answers.join(', ')})`,
        close === undefined
          ? `add \`${answer}\` to \`answers\`, or remove it from \`next\``
          : `did you mean \`${close}\`? otherwise add \`${answer}\` to \`answers\``,
      );
    }
  }
  if (isStrings(next) && next.length > 1) {
    c.warn(
      step,
      'next',
      'a list in `next`: a flow of steps does one at a time and goes to the first of them',
      'name one step; work side by side is for a flow written as a script',
    );
  }

  const edges = nextEdges(step, ids);
  // Only a written `next`: the default one always names a real step.
  const explicit = next === undefined ? [] : edges;
  for (const edge of explicit) {
    if ((SPECIAL_TARGETS as readonly string[]).includes(edge.to)) continue;
    if (edge.to === 'fail') {
      c.error(
        step,
        'next',
        '`fail` is an answer, never a `next` target',
        'map the answer instead, e.g. `next = { fail = "<step>" }`, or send it to `end` or `escalate`',
      );
      continue;
    }
    if (c.byId.has(edge.to)) continue;
    const close = nearest(edge.to, [...c.byId.keys(), ...SPECIAL_TARGETS]);
    c.error(
      step,
      'next',
      `\`next\` names \`${edge.to}\`, which is no step`,
      close === undefined
        ? `use a step id, \`end\` or \`escalate\``
        : `did you mean \`${close}\`? change \`next\` to it`,
    );
  }

  for (const key of ['loop', 'timeout', 'on_error'] as const) {
    checkThen(c, step, key, answers);
  }
  const timeout = raw['timeout'];
  const after = isTable(timeout) ? timeout['after'] : undefined;
  if (typeof after === 'string' && durationMs(after) === undefined) {
    c.error(
      step,
      'timeout',
      `\`timeout.after\` = ${JSON.stringify(after)} ${UNREAD_TIME}`,
      'write a number and a unit (ms, s, m, h, d or w), e.g. `30s`, `15m`, `24h`, `2d` or `1w`',
    );
  }

  const back = explicit
    .map((edge) => c.byId.get(edge.to))
    .filter((target): target is ParsedStep => target !== undefined && target.index <= step.index);
  if (back.length > 0 && raw['loop'] === undefined) {
    const names = [...new Set(back.map((target) => target.id))].map((id) => `\`${id}\``).join(', ');
    c.warn(
      step,
      'next',
      `\`next\` goes back to ${names} with no \`loop\`, so the default \`loop_max\` of ${LOOP_MAX} applies`,
      `add \`loop = { max = ${LOOP_MAX} }\` to set it yourself`,
    );
  }

  checkGets(c, step);
}

function checkGets(c: Checker, step: ParsedStep): void {
  const gets = step.raw['gets'];
  if (!isStrings(gets)) return;
  const givers = new Set<string>();
  for (const other of c.byId.values()) {
    const gives = other.raw['gives'];
    if (isStrings(gives)) for (const name of gives) givers.add(name);
  }
  for (const item of gets) {
    const at = item.indexOf('@');
    if (at === -1) {
      // `changes` is the run's diff (P27 point 6): no step gives it.
      if (item === 'input' || item === 'side' || item === 'changes' || givers.has(item)) continue;
      const close = nearest(item, [...givers, 'input', 'side', 'changes']);
      c.warn(
        step,
        'gets',
        `\`gets\` names \`${item}\`, which no step gives`,
        close === undefined
          ? `add \`gives = ["${item}"]\` to the step that writes it, or remove it from \`gets\``
          : `did you mean \`${close}\`? otherwise add \`gives = ["${item}"]\` to the step that writes it`,
      );
      continue;
    }
    const name = item.slice(0, at);
    const from = item.slice(at + 1);
    const source = c.byId.get(from);
    if (source === undefined) {
      const close = nearest(from, [...c.byId.keys()]);
      c.warn(
        step,
        'gets',
        `\`gets\` names \`${item}\`, and no step has the id \`${from}\``,
        close === undefined
          ? 'use the id of the step that gives it'
          : `did you mean \`${name}@${close}\`?`,
      );
      continue;
    }
    const gives = source.raw['gives'];
    if (!isStrings(gives) || !gives.includes(name)) {
      c.warn(
        step,
        'gets',
        `\`gets\` names \`${item}\`, but step \`${from}\` doesn't give \`${name}\``,
        `add \`gives = ["${name}"]\` to step \`${from}\`, or change \`gets\``,
      );
    }
  }
}

/**
 * Warns when what a flow is started with reaches no step. Only for a flow you start by hand whose
 * first step is a `who` step: a `cmd` step gets its work from the command.
 */
function checkInput(c: Checker, first: ParsedStep): void {
  if (c.parsed.flow['when'] !== undefined || first.raw['who'] === undefined) return;
  const getsInput = c.parsed.steps.some((step) => {
    const gets = step.raw['gets'];
    return (
      Array.isArray(gets) &&
      gets.some(
        (name) => name === 'input' || (typeof name === 'string' && name.startsWith('input@')),
      )
    );
  });
  if (getsInput) return;
  c.warn(
    first,
    'gets',
    "no step gets the flow's input, so what it is started with reaches no one",
    'add `gets = ["input"]` to this step',
  );
}

function checkReach(c: Checker, ids: string[]): void {
  const steps = [...c.byId.values()];
  if (steps.length === 0) return;
  const reached = new Set<string>();
  const queue = [ids[0] ?? ''];
  while (queue.length > 0) {
    const id = queue.pop() ?? '';
    if (reached.has(id)) continue;
    const step = c.byId.get(id);
    if (step === undefined) continue;
    reached.add(id);
    for (const edge of nextEdges(step, ids)) queue.push(edge.to);
    for (const to of thenTargets(step.raw)) queue.push(to);
  }
  for (const step of steps) {
    if (reached.has(step.id)) continue;
    c.warn(
      step,
      undefined,
      `no path reaches step \`${step.id}\` from the first step`,
      `point a \`next\` at \`${step.id}\`, or remove the step`,
    );
  }
}
