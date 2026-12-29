// The flow file's key table (core-design section 3): the one list `flow schema` prints and the parser
// and the checker read, so they can't drift apart.
import { PRODUCT_NAME } from '../name.js';
import { BASES, TOOL_LEVELS } from '../adapters/contract.js';
import { EFFORTS } from '../lanes/effort.js';
import { API_TEXT } from './script/guide.js';

export { BASES, TOOL_LEVELS };

/** One problem a flow check found, with where it is and how to fix it. */
export interface Finding {
  level: 'error' | 'warning';
  /** 1-based line in the file, when the key or step could be placed. */
  line?: number;
  /** The step's id. */
  step?: string;
  key?: string;
  what: string;
  fix: string;
}

const UNIT_MS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

/** The longest time a flow can wait, some 1,000 years: far more is no date any more. */
const LONGEST_MS = 3.2e13;

/** `30s`, `15m`, `24h`, `2d`, `1w` as milliseconds; undefined for anything else. */
export function durationMs(value: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)\s*([smhdw])$/i.exec(value.trim());
  if (match === null) return undefined;
  const ms = Number(match[1]) * (UNIT_MS[match[2]!.toLowerCase()] ?? 0);
  return ms <= LONGEST_MS ? ms : undefined;
}

/** A key of the flow or of a step. */
export interface KeyDef {
  name: string;
  where: 'flow' | 'step';
  /** The value's shape, in words. */
  type: string;
  /** The default, as text. */
  default: string;
  meaning: string;
  /** A value that is right for the type, used in fixes. */
  example: string;
  /** True for a key the first engine checks but won't run. */
  sketch?: true;
}

export const FLOW_KEYS: readonly KeyDef[] = [
  {
    name: 'for',
    where: 'flow',
    type: 'string',
    default: 'none',
    meaning:
      'What the flow does, in a few words; with it or `fits` it is a part other work can take in.',
    example: '"clicks through every screen in a real browser"',
  },
  {
    name: 'fits',
    where: 'flow',
    type: 'string',
    default: 'none',
    meaning: 'When it belongs in a job, in your words.',
    example: '"what a person sees on a screen could have changed"',
  },
  {
    name: 'important',
    where: 'flow',
    type: 'boolean',
    default: 'false',
    meaning: 'As a part, it may be left out of a job only with a reason.',
    example: 'true',
  },
  {
    name: 'projects',
    where: 'flow',
    type: 'string[]',
    default: 'every project',
    meaning: 'The projects its parts are for.',
    example: '["shop"]',
  },
  {
    name: 'name',
    where: 'flow',
    type: 'string',
    default: "the file's name",
    meaning: "The flow's name.",
    example: '"my-flow"',
  },
  {
    name: 'when',
    where: 'flow',
    type: 'string | table',
    default: 'none: started by hand',
    meaning:
      'A schedule that starts the flow by itself (minute, hour, day of the month, month, day of the week; local time), and the project it works in.',
    example: '{ schedule = "0 7 * * 1-5", project = "shop" }',
  },
  {
    name: 'driver',
    where: 'flow',
    type: 'string',
    default: '"harness"',
    meaning: 'Who moves the flow from step to step; only "harness" runs today.',
    example: '"harness"',
  },
  {
    name: 'watchers',
    where: 'flow',
    type: 'string[]',
    default: 'none',
    meaning: 'Persons or processes woken by the flow, as a rule would.',
    example: '["night-watch"]',
    sketch: true,
  },
  {
    name: 'input',
    where: 'flow',
    type: 'string | table',
    default: 'none',
    meaning: "What the flow's input is, when a start gives none.",
    example: '"the task text"',
  },
  {
    name: 'caps',
    where: 'flow',
    type: 'table',
    default: 'none unless set',
    meaning: 'Limits on the whole flow run.',
    example: '{ cost = 5 }',
    sketch: true,
  },
];

export const STEP_KEYS: readonly KeyDef[] = [
  {
    name: 'for',
    where: 'step',
    type: 'string',
    default: 'none',
    meaning:
      'What the step does, in a few words; with it or `fits` it is a part other work can take in.',
    example: '"clicks through every screen in a real browser"',
  },
  {
    name: 'fits',
    where: 'step',
    type: 'string',
    default: 'none',
    meaning: 'When it belongs in a job, in your words.',
    example: '"what a person sees on a screen could have changed"',
  },
  {
    name: 'important',
    where: 'step',
    type: 'boolean',
    default: 'false',
    meaning: 'As a part, it may be left out of a job only with a reason.',
    example: 'true',
  },
  {
    name: 'id',
    where: 'step',
    type: 'string',
    default: 's1, s2, ... by position',
    meaning: "The step's name.",
    example: '"plan"',
  },
  {
    name: 'who',
    where: 'step',
    type: 'string | { pick: string[], where?: string }',
    default: 'none (one of who, cmd, flow)',
    meaning: 'The actor: you, a person, a process, a lane, session:<id>, or a pick among actors.',
    example: '"claude-code/haiku"',
  },
  {
    name: 'cmd',
    where: 'step',
    type: 'string',
    default: 'none (one of who, cmd, flow)',
    meaning: 'A command to run, with no model.',
    example: '"pnpm test"',
  },
  {
    name: 'flow',
    where: 'step',
    type: 'string',
    default: 'none (one of who, cmd, flow)',
    meaning: 'A sub-flow to run.',
    example: '"other-flow"',
    sketch: true,
  },
  {
    name: 'does',
    where: 'step',
    type: 'string',
    default: 'none',
    meaning: "The step's brief.",
    example: '"Plan the change."',
  },
  {
    name: 'gets',
    where: 'step',
    type: 'string[]',
    default: 'none',
    meaning:
      "Named outputs to read, the latest written in this flow run; plan@revise names one step's. `changes` is the run's diff so far.",
    example: '["input"]',
  },
  {
    name: 'gives',
    where: 'step',
    type: 'string[]',
    default: 'none',
    meaning: 'The names of the outputs this step writes.',
    example: '["plan"]',
  },
  {
    name: 'tools',
    where: 'step',
    type: `${TOOL_LEVELS.join(' | ')} | string[]`,
    default: "the actor's own setting",
    meaning: 'How much the step may do. A list of tools becomes the smallest level that covers it.',
    example: '"read"',
  },
  {
    name: 'base',
    where: 'step',
    type: 'slim | full | file path',
    default: 'slim at every level but full',
    meaning: "The worker's base prompt.",
    example: '"slim"',
  },
  {
    name: 'answers',
    where: 'step',
    type: 'string[]',
    default: '["done"]; ["pass","fail"] for cmd steps',
    meaning: 'The answers the step can give.',
    example: '["pass", "fail"]',
  },
  {
    name: 'next',
    where: 'step',
    type: 'step id | { <answer> = step id }',
    default: 'the following step, then end',
    meaning:
      'Where the flow goes: one step, or a step per answer. Work side by side is for a flow written as a script.',
    example: '{ pass = "end", fail = "build" }',
  },
  {
    name: 'loop',
    where: 'step',
    type: '{ max?: number, then?: string }',
    default: '{ max = 3, then = "escalate" }',
    meaning: 'Back-edge entries allowed per pass, then where the flow goes.',
    example: '{ max = 2 }',
  },
  {
    name: 'timeout',
    where: 'step',
    type: '{ after?: string, retries?: number, then: string }',
    default: 'none',
    meaning: 'What happens when the step takes too long.',
    example: '{ after = "24h", then = "no" }',
  },
  {
    name: 'on_error',
    where: 'step',
    type: '{ after?: string, retries?: number, then: string }',
    default: '{ retries = 1, then = "escalate" }',
    meaning: 'What happens when the step breaks.',
    example: '{ retries = 1, then = "escalate" }',
  },
  {
    name: 'lane',
    where: 'step',
    type: 'string',
    default: "the actor's own lane",
    meaning: 'Overrides the lane the step runs on.',
    example: '"claude-code/haiku"',
  },
  {
    name: 'effort',
    where: 'step',
    type: EFFORTS.join(' | '),
    default: "the actor's own, else `[runs] effort` in the settings",
    meaning: 'How hard the step thinks; the nearest level its lane offers is used.',
    example: '"high"',
  },
  {
    name: 'fallback',
    where: 'step',
    type: 'list of models, a group, or "none"',
    default: "the actor's own, else the project's, else `[runs] fallback`, else any equal model",
    meaning:
      'What takes over when its model can\'t be used; "none" waits for its plan. Name it only when the owner asked for one.',
    example: '["claude-code/sonnet"]',
  },
  {
    name: 'paid_use',
    where: 'step',
    type: 'boolean',
    default: "the actor's own, else the project's, else `[runs] paid_use` (false)",
    meaning: 'Whether the step may go on for money once its plan is used up.',
    example: 'true',
  },
  {
    name: 'own_setup',
    where: 'step',
    type: '"all", "project", "skills", "none", or a list of names',
    default: "the actor's own, else the project's, else `[runs] own_setup` (all)",
    meaning:
      'How much of what the owner set up in the agent tools the step gets: skills, subagents, commands, tool servers, hooks, plug-ins. Anything but "skills" and "none" is the owner\'s to allow.',
    example: '"skills"',
  },
  {
    name: 'review',
    where: 'step',
    type: '"built-in" | "words"',
    default: '"words"',
    meaning: `Who reviews the change: \`built-in\` is the own reviewer of the step's tool (${PRODUCT_NAME}'s review text on a tool with none); it gives pass or fail with file and line, only reads, and needs no \`does\`, \`tools\` or \`gets\`. \`words\`: the step's agent does what \`does\` says.`,
    example: '"built-in"',
  },
  {
    name: 'cwd',
    where: 'step',
    type: 'string',
    default: "the flow run's folder",
    meaning: "A cmd step's folder.",
    example: '"."',
  },
  {
    name: 'exit',
    where: 'step',
    type: '{ 0?: string, 1?: string, other?: string }',
    default: '{ 0 = "pass", 1 = "fail", other = "error" }',
    meaning: "A cmd step's map from exit code to answer.",
    example: '{ 0 = "pass", other = "fail" }',
  },
  {
    name: 'idempotent',
    where: 'step',
    type: 'boolean',
    default: 'false',
    meaning: 'Whether a cmd step may run again after a crash.',
    example: 'true',
  },
  {
    name: 'resume',
    where: 'step',
    type: 'boolean',
    default: 'false',
    meaning:
      'Whether a step entered again by a loop back resumes its earlier session (same lane) instead of starting fresh.',
    example: 'true',
  },
  {
    name: 'was',
    where: 'step',
    type: 'string',
    default: 'none',
    meaning: "The step's earlier id, after a rename.",
    example: '"old-id"',
  },
];

/** Every key, flow keys first. */
export const KEYS: readonly KeyDef[] = [...FLOW_KEYS, ...STEP_KEYS];

/** The keys that name a step's actor: exactly one is set. */
export const ACTOR_KEYS = ['who', 'cmd', 'flow'] as const;

/** Targets that aren't steps. */
export const SPECIAL_TARGETS = ['end', 'escalate'] as const;

/** Answers any model step may give, with or without listing them (core-design section 4). */
export const RESERVED_ANSWERS = ['blocked', 'needs-decision'] as const;

/** A step's answers when it lists none, and a cmd step's. */
export const DEFAULT_ANSWERS = ['done'] as const;
export const CMD_ANSWERS = ['pass', 'fail'] as const;

/** Back-edge entries a pass may make when a step has no `loop`. */
export const LOOP_MAX = 3;

/** Inputs up to this size are inlined into a step's brief; larger ones are read from files. */
export const INLINE_MAX_BYTES = 32 * 1024;

export const ON_ERROR_DEFAULT = { retries: 1, then: 'escalate' } as const;

/** A cmd step's exit-code map when it has no `exit`. */
export const EXIT_DEFAULT = { '0': 'pass', '1': 'fail', other: 'error' } as const;

/** What a `then` may name besides a step, end, escalate or the step's own answers. */
export const ERROR_THEN_EXTRA = ['another'] as const;

/** Step keys a file may still hold from before scripts: said, never refused, so such a flow keeps running. */
export const UNREAD_STEP_KEYS = ['fanout', 'join', 'on_worker_error'] as const;

/** The key's definition, if it's one of the flow's or a step's. */
export function keyDef(where: 'flow' | 'step', name: string): KeyDef | undefined {
  return (where === 'flow' ? FLOW_KEYS : STEP_KEYS).find((key) => key.name === name);
}

/** The table as data, for `flow schema --json`. */
export function schemaJson(): {
  flow: readonly KeyDef[];
  step: readonly KeyDef[];
  tools: readonly string[];
  bases: readonly string[];
  special_targets: readonly string[];
  reserved_answers: readonly string[];
  defaults: Record<string, unknown>;
} {
  return {
    flow: FLOW_KEYS,
    step: STEP_KEYS,
    tools: TOOL_LEVELS,
    bases: BASES,
    special_targets: SPECIAL_TARGETS,
    reserved_answers: RESERVED_ANSWERS,
    defaults: {
      answers: DEFAULT_ANSWERS,
      cmd_answers: CMD_ANSWERS,
      loop_max: LOOP_MAX,
      inline_max_bytes: INLINE_MAX_BYTES,
      on_error: ON_ERROR_DEFAULT,
      exit: EXIT_DEFAULT,
    },
  };
}

function section(title: string, keys: readonly KeyDef[]): string[] {
  const rows = keys.map((key) => ({
    name: key.sketch ? `${key.name} (sketch)` : key.name,
    type: key.type,
    default: key.default,
    meaning: key.meaning,
  }));
  const width = (pick: (row: (typeof rows)[number]) => string): number =>
    Math.max(...rows.map((row) => pick(row).length));
  const nameWidth = width((row) => row.name);
  const typeWidth = width((row) => row.type);
  const lines = [title];
  for (const row of rows) {
    lines.push(`  ${row.name.padEnd(nameWidth)}  ${row.type.padEnd(typeWidth)}  ${row.meaning}`);
    lines.push(`  ${' '.repeat(nameWidth)}  default: ${row.default}`);
  }
  return lines;
}

/** The table as text lines, for `flow schema`. */
export function schemaLines(): string[] {
  return [
    ...section('Flow keys', FLOW_KEYS),
    '',
    ...section('Step keys (exactly one of who, cmd, flow)', STEP_KEYS),
    '',
    'Special targets: ' + SPECIAL_TARGETS.join(', '),
    `Reserved answers (always allowed in next): ${RESERVED_ANSWERS.join(', ')}`,
    `Tool levels: ${TOOL_LEVELS.join(', ')}`,
    `Bases: ${BASES.join(', ')}, or a file`,
    `Defaults: loop max ${LOOP_MAX}; inputs up to ${INLINE_MAX_BYTES / 1024} kB are inlined`,
    'Sketch keys are checked but not run.',
    '',
    'Work whose shape is only known while it runs is a flow written as a script, `flows/<name>.js`:',
    '',
    ...API_TEXT.split('\n'),
    '',
    'Lines at the top of a script: // for:, // fits:, // important, // projects:, // input:, // at once:, // starts: <schedule> in <project>, // may change, // lead: <who>.',
  ];
}
