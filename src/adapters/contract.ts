// The adapter contract (ADR-0017, FR-08.12, FR-08.16): what an adapter's functions take and return,
// as schemas the harness checks every result against before using it (ADR-0010). An adapter only
// describes: it returns data, and the harness runs every program and reads every file.
import * as v from 'valibot';
import { EFFORTS, type Effort } from '../lanes/effort.js';
import { PERIODS, TIERS } from '../lanes/lanes-file.js';
import { COMMAND } from '../name.js';

const text = v.pipe(v.string(), v.minLength(1, "can't be empty"));
const env = v.record(
  v.pipe(v.string(), v.regex(/^[A-Za-z_][A-Za-z0-9_()]*$/, 'must be a variable name')),
  v.string(),
);

/** How to find the tool's program (ADR-0003, ADR-0020). */
export const ProgramSpecSchema = v.object({
  /** The command name on PATH, e.g. `claude`. */
  command: v.pipe(text, v.regex(/^[A-Za-z0-9._-]+$/, 'must be a plain command name')),
  /**
   * Where the native program sits inside the npm package of a shim's JS entry, relative to the
   * package's root, first match wins (e.g. Codex's platform package).
   */
  native: v.optional(v.array(text)),
  /** Other places it's installed, with `${VAR}` for an environment variable. */
  paths: v.optional(v.array(text)),
});

/** One command `detect` asks the harness to run. */
export const DetectCommandSchema = v.object({
  id: v.pipe(text, v.regex(/^[a-z][a-z0-9-]*$/, 'must be a lowercase word')),
  args: v.array(v.string()),
  /** Text written to the program's stdin, which is then closed. */
  stdin: v.optional(v.string()),
  /** Variables added for this command; `${cwd}` is the folder it runs in. */
  env: v.optional(env),
  timeoutSeconds: v.optional(v.pipe(v.number(), v.minValue(0.1), v.maxValue(120))),
});

/** What `detect()` returns: the program to find and the commands to run with it. */
export const DetectPlanSchema = v.pipe(
  v.object({
    program: ProgramSpecSchema,
    /** Variables added for every command, e.g. a tool's switch for its self-updater. */
    env: v.optional(env),
    commands: v.pipe(v.array(DetectCommandSchema), v.minLength(1), v.maxLength(10)),
  }),
  v.check(
    (plan) => new Set(plan.commands.map((c) => c.id)).size === plan.commands.length,
    'command ids must be unique',
  ),
);

/** What one command did, as the harness hands it to the adapter's parser. */
export interface CommandOutput {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Why it couldn't run at all, e.g. the program vanished. */
  error?: string;
  ms: number;
}

/** What the harness hands to `parseDetect(input)`. */
export type DetectInput =
  { found: false } | { found: true; program: string; outputs: Record<string, CommandOutput> };

export const ModelInfoSchema = v.object({
  model: text,
  /** The name the tool shows, if it gives one. */
  name: v.optional(v.string()),
  vendor: text,
  tier: v.picklist(TIERS),
  /** The effort levels the tool says the model offers, on the scale (FR-08.24); none if unsaid. */
  efforts: v.optional(v.array(v.picklist(EFFORTS))),
  strengths: v.array(v.string()),
  pool: text,
});

export const WindowSchema = v.object({
  /** The tool's own name for the window (e.g. `five_hour`); a default window's is its period. */
  name: v.optional(text),
  period: v.optional(v.picklist(PERIODS)),
  source: v.picklist(['reported', 'default']),
  quota_estimate: v.optional(v.pipe(v.number(), v.minValue(0))),
});

export const PoolInfoSchema = v.object({
  name: text,
  windows: v.array(WindowSchema),
});

export const TOOL_STATUSES = ['not-installed', 'not-logged-in', 'ready'] as const;

/** What `parseDetect` returns (FR-15.09, FR-15.11). */
export const DetectResultSchema = v.pipe(
  v.object({
    status: v.picklist(TOOL_STATUSES),
    version: v.optional(v.string()),
    /** The models it offers as lanes, with the adapter's model-table metadata (FR-08.06). */
    models: v.array(ModelInfoSchema),
    /** The pools those models bill to, with their limit windows (ADR-0030). */
    pools: v.array(PoolInfoSchema),
    /** True for a `ready` tool when nothing looked whether it is logged in. */
    loginUnchecked: v.optional(v.boolean()),
    /** How to fix a missing tool or login. */
    fix: v.optional(text),
    /** Models the tool lists that the adapter doesn't offer as lanes by itself. */
    skipped: v.optional(
      v.object({ count: v.pipe(v.number(), v.integer(), v.minValue(1)), note: text }),
    ),
    /**
     * Why `models` may be short: the tool's own model list didn't answer (R05 m4), so it holds
     * only the models the adapter knows, or none; init says so, and running it again adds the rest.
     */
    partial: v.optional(text),
  }),
  v.check((result) => result.status === 'ready' || result.fix !== undefined, 'a gap needs its fix'),
  v.check(
    (result) =>
      result.models.every((model) => result.pools.some((pool) => pool.name === model.pool)),
    "every model's pool must be in pools",
  ),
);

/**
 * What `supports()` returns: the kinds of ability need it can turn on (FR-08.16), `web` being the
 * tool's own web tools (P08 point 0.4).
 */
export const SupportsSchema = v.array(
  v.picklist(['program', 'tool-server', 'browser', 'credential', 'web']),
);

/**
 * A run's needs as the harness hands them to the adapter (P08 point 0.4, ADR-0017): its abilities'
 * tool servers with every placeholder filled, whether the tool's own web tools are on, and each
 * ability's data for adapters. Empty when the agent has no abilities.
 */
export interface RunNeeds {
  servers: { name: string; command: string; args: string[]; env: Record<string, string> }[];
  web: boolean;
  browser: boolean;
  /** Each ability's `[adapters.<adapter>]` data, by ability. */
  adapters: Record<string, Record<string, unknown>>;
}

/** No abilities: no tool servers, and the tool's own web tools off. */
export const NO_RUN_NEEDS: RunNeeds = { servers: [], web: false, browser: false, adapters: {} };

/** What `testModel(models)` returns: the model a test task uses, or null to take the first. */
export const TestModelSchema = v.nullable(v.string());

const OWN_KINDS = [
  'skill',
  'subagent',
  'command',
  'server',
  'hook',
  'plugin',
  'instructions',
] as const;
const ownKinds = v.array(v.picklist(OWN_KINDS));

/** A settings file that names servers, hooks, plug-ins or online accounts. */
const OwnTableSchema = v.object({
  kind: v.picklist(['server', 'hook', 'plugin', 'accounts']),
  /** `~` and `${VAR:-other}` in your places; from the project's folders in a project's. */
  file: text,
  format: v.picklist(['json', 'toml']),
  /** The table or list in the file, dots between keys. */
  key: text,
  /** A key whose table has one entry per folder, and `key` under the project's. */
  byFolder: v.optional(text),
  /** For plug-ins: the file that says where each is installed. */
  installed: v.optional(text),
});
export type OwnTable = v.InferOutput<typeof OwnTableSchema>;

const ownPlace = v.object({
  skills: v.optional(v.array(text)),
  subagents: v.optional(v.array(text)),
  commands: v.optional(v.array(text)),
  /** Folders whose every folder is a plug-in. */
  plugins: v.optional(v.array(text)),
  /** Your own instruction files, or folders of them. */
  instructions: v.optional(v.array(text)),
  tables: v.optional(v.array(OwnTableSchema)),
});

/**
 * What `ownSetup()` returns: where the tool keeps what you and a project set up, and what a run can
 * get of it. An adapter without the function gets its runs the skills only, listed by antctl.
 */
export const OwnPlacesSchema = v.object({
  project: v.optional(ownPlace),
  personal: v.optional(ownPlace),
  /** The kinds the tool loads by itself at `project` and at `all`. */
  loads: v.object({ project: ownKinds, all: ownKinds }),
  /** The kinds, besides skills, a run can be given by name. */
  named: ownKinds,
  /** The kinds it can leave out of what it loads by itself; none when not said. */
  leaves: v.optional(ownKinds),
  /** It can't turn one skill off: to leave one out it loads none, and antctl lists the others. */
  leavesByListing: v.optional(v.boolean()),
  /** The kinds that still load below the `full` tool level, where nothing may widen it. */
  belowFull: ownKinds,
  /** At `project` it loads only the skills under these folders, when not all of the project's. */
  projectSkills: v.optional(v.array(text)),
  /** It opens a skill only at the `full` level; below it antctl lists them all. */
  skillsNeedFull: v.optional(v.boolean()),
  /**
   * What the project set up loads only at the `full` level, unless it is named: the project's
   * settings, which can start programs, can't be loaded without the rest.
   */
  projectNeedsFull: v.optional(v.boolean()),
  /** The repo instruction files it reads by itself once it loads a project: antctl leaves them out. */
  instructionFiles: v.optional(v.array(text)),
  /**
   * The tool's home is moved for a run, so it finds nothing of yours: antctl hands it your
   * instructions, and your tool servers that hold no secret.
   */
  moved: v.optional(v.boolean()),
  /** It brings online accounts of yours unless it is told not to. */
  accounts: v.optional(v.boolean()),
});
export type OwnPlaces = v.InferOutput<typeof OwnPlacesSchema>;

/**
 * What of your setup a run gets, as the harness worked it out; absent is none of it (`skills` and
 * `none` too: a skill list is in the start-up context). An adapter only turns it into its tool's
 * flags and files.
 */
export interface OwnRun {
  level: 'all' | 'project' | 'named';
  /** The run's tool level is `full`: only then may servers and hooks of yours load. */
  full: boolean;
  /** Your online accounts may load. */
  accounts: boolean;
  /** What of the tool's own is to be left out, by the names it knows them by. */
  out?: {
    skills: string[];
    subagents: string[];
    servers: string[];
    /** Full names, e.g. `notes@market`. */
    plugins: string[];
    /** All hooks: they have no names. */
    hooks: boolean;
    /** Load no skills at all; antctl lists the ones that stay. */
    allSkills: boolean;
  };
  /** Tool servers not to start: not named, or the run's level is below `full`. */
  off: string[];
  /** The project's folders, for a tool that reads a project's setup only once it trusts it. */
  folders: string[];
  /** Repo instruction files antctl loads itself, so the tool must not load them again. */
  hide: string[];
  /** The project's own tool server files. */
  serverFiles: string[];
  /** Named tool servers, secret values replaced by `${NAME}` of a variable in `env`. */
  servers: { name: string; config: Record<string, unknown> }[];
  /** Named plug-ins' folders. */
  plugins: string[];
  /** Files to write into the task's folder: named subagents and commands, or your own files. */
  files: { path: string; content: string }[];
  /** Your own instructions, for a tool that takes them only from antctl. */
  instructions: string;
  env: Record<string, string>;
}

/**
 * One run's turn, as the harness hands it to `startCommand`, `resumeCommand`, `afterTurn` and
 * `cleanup` (plain data).
 */
export interface RunSpec {
  run: string;
  task: string;
  kind: string;
  lane: string;
  model: string;
  /**
   * The effort level the run uses, picked by the harness from the lane's levels (ADR-0017); every
   * turn of the run gets it. Absent when the lane lists none: the tool gets no effort setting.
   */
  effort?: Effort;
  /** The task's folder, `runs/<task-id>/`; config file paths are relative to it. */
  dir: string;
  /** The folder the tool starts in. */
  cwd: string;
  /** The start-up context file (ADR-0008). */
  context: string;
  /** The start-up context's text, for a tool that takes it another way than by its file. */
  contextText: string;
  /** The first turn's prompt (the brief); a later turn's message is `resumeCommand`'s. */
  prompt: string;
  /** A fresh UUID, for a tool whose session id is chosen up front. */
  uuid: string;
  /** 1 for the first turn. */
  turn: number;
  /** The tool's session id, once known (resume, after a turn, cleanup). */
  session?: string;
  /** The OS, as Node names it. */
  platform: string;
  /**
   * The run's needs (P08 point 0.4): every turn's command carries what `abilityConfig(needs)` returns
   * for them. None is the same as no abilities.
   */
  needs?: RunNeeds;
  /**
   * The owner's own "don't ask" flags for this tool, in place of the adapter's `permissionFlags()`;
   * present only when the owner set them, and then may be empty. `InteractiveOptions.dontAsk` is
   * something else: only whether an interactive session gets such flags at all.
   */
  dontAskFlags?: string[];
  /** What of your setup it gets (`own_setup`). */
  own?: OwnRun;
  /** A review by the tool's own reviewer (`reviewer()`), which changes no file. */
  review?: boolean;
  /**
   * The run's tool level (P22), as far as this tool's `trim()` allows: the harness hands `full`
   * to a tool whose `trim().tools` is `none`. Absent is `full`.
   */
  tools?: ToolLevel;
  /**
   * The run's base (P22): `slim` only to a tool whose `trim().base` is true. With `slim`, the tool's
   * own base prompt is replaced by `baseText`; with `full` (or absent) it's kept, and the start-up
   * context is added as before.
   */
  base?: Base;
  /** With `base: 'slim'`: antctl's slim prompt (or a `--base` file's text), then the start-up context. */
  baseText?: string;
}

/**
 * What `reviewer()` returns: the tool's own reviewer, or null when it has none, and then antctl's
 * review text is used. An adapter without the function has none.
 */
export const ReviewerSchema = v.nullable(
  v.object({
    /** What it is called, e.g. `/code-review`. */
    name: text,
    /** The tool's skill of this name is what runs, so one of yours mustn't stand in for it. */
    skill: v.optional(text),
    /** Told to the agent before the change; `{change}` is its file, `{effort}` the run's effort. */
    ask: v.optional(text),
    /** The answer isn't the agent's to write: `reviewResult` reads it from what the tool kept. */
    reads: v.optional(v.boolean()),
  }),
);
export type Reviewer = v.InferOutput<typeof ReviewerSchema>;

/** What `reviewResult(output, after)` returns: what the reviewer found; null when unreadable. */
export const ReviewResultSchema = v.nullable(
  v.object({
    findings: v.array(
      v.object({ file: v.string(), line: v.optional(v.number()), what: v.string() }),
    ),
  }),
);
export type ReviewResult = v.InferOutput<typeof ReviewResultSchema>;

/** What `startCommand` and `resumeCommand` return: one turn, which the harness starts. */
export const TurnCommandSchema = v.object({
  /** The tool's arguments; the program comes from `detect` (ADR-0020). */
  args: v.array(v.string()),
  /** The prompt (and for some tools the start-up context), written to stdin. */
  stdin: v.string(),
  /** The tool's own setting variables, plain values (ADR-0012); never a credential. */
  env: v.optional(env),
  /**
   * Programs (`pwsh`) the tool can't use as Microsoft Store apps: on Windows, the Store's folders
   * that hold one are left out of the turn's PATH, so the tool finds another copy or does without.
   */
  notFromStore: v.optional(v.array(text)),
  /** Config files written into the task's folder before the turn, then hashed. */
  files: v.optional(v.array(v.object({ path: text, content: v.string() }))),
  /** The session id, when it's chosen up front (ADR-0020). */
  session: v.optional(text),
});

/** What `interactiveCommand` is asked for (P11 point 0.6): a session to open, and the context. */
export interface InteractiveOptions {
  /** The session to open; none for a new one. */
  session?: string;
  /** The start-up context's file, for a tool that takes it by file or flag. */
  contextFile: string;
  /** Whether to pass "don't ask" auto-approve flags (true by default for take-overs; opt-in for desk, FR-08.14). */
  dontAsk?: boolean;
}

/**
 * What `interactiveCommand(run, options)` returns (ADR-0017, ADR-0019; P11 point 0.6): the tool's own
 * interactive mode, with only antctl's setup, the context delivered its way and the tool's own
 * permission prompts on: on the session given (a desk resumed, a terminal taken over by hand), else
 * on a new one, named when it's chosen up front. `firstTurn` when the tool takes the context only as
 * a first message or names a new session only after a turn: the harness opens the session with a
 * headless turn and asks again with it. None when the tool has no interactive mode.
 */
export const InteractiveCommandSchema = v.nullable(
  v.union([
    v.strictObject({ firstTurn: v.literal(true) }),
    v.object({
      /** The tool's arguments; the program comes from `detect` (ADR-0020). */
      args: v.array(v.string()),
      /** The tool's own setting variables, plain values (ADR-0012); never a credential. */
      env: v.optional(env),
      /** Config files written into the run's folder before it starts, then hashed. */
      files: v.optional(v.array(v.object({ path: text, content: v.string() }))),
      /** The new session's id, when it's chosen up front. */
      session: v.optional(text),
    }),
  ]),
);

/** What a turn did, as the harness hands it to the output readers. */
export interface TurnOutput {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  /** Why the program couldn't start. */
  error?: string;
}

const ACTION_KINDS = ['command', 'tool', 'message', 'other'] as const;

/** What `parseTurn(output)` returns. */
export const ParsedTurnSchema = v.object({
  /** The tool's session id, read from its output. */
  session: v.optional(text),
  /** The run's actions, for its action list (ADR-0019). */
  actions: v.array(
    v.object({
      kind: v.picklist(ACTION_KINDS),
      text: v.string(),
      ok: v.optional(v.boolean()),
      /**
       * The files it wrote, created or removed, as the tool gave them (absolute, or relative to
       * the turn's working folder): an edit or write tool call's, or a command's the adapter reads
       * as writing (ADR-0029 point 3, P05 point 0.14). File history counts a changed file as the
       * run's only when one of its actions shows it.
       */
      writes: v.optional(v.array(v.string())),
    }),
  ),
  /** Actions the tool refused (ADR-0021). */
  refusals: v.array(v.string()),
  /**
   * The turn resumed a session its tool doesn't have, so nothing ran: the harness starts the run
   * fresh. Only for that.
   */
  sessionGone: v.optional(v.boolean()),
  /** A failure, and whether it points at the adapter (FR-08.18) or the login. */
  failure: v.optional(
    v.object({ kind: v.picklist(['adapter', 'login', 'other']), message: v.string() }),
  ),
});

/** What `parseReport(output)` returns: the run's last output, where a report may be. */
export const ReportTextSchema = v.object({ text: v.nullable(v.string()) });

/** Files named after the session, found in `dir` (`${VAR}` for an environment variable). */
const SessionFilesSchema = v.object({
  dir: text,
  /** Folder levels below `dir` to look in (default 1: only `dir` itself). */
  depth: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(6))),
  /** Remove a folder that's left with nothing but empty folders (cleanup only). */
  removeEmpty: v.optional(v.boolean()),
  /**
   * For `quotaCheck` only (P32): read the newest this many files under `dir`, whatever their
   * names, instead of those named after a session.
   */
  newest: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(10))),
});

/**
 * What `afterTurn(run)`, `cleanup(run)` and `quotaCheck()` return: commands to run, session files
 * to find.
 */
export const ToolStepsSchema = v.object({
  commands: v.optional(v.pipe(v.array(DetectCommandSchema), v.maxLength(5))),
  files: v.optional(v.pipe(v.array(SessionFilesSchema), v.maxLength(5))),
});

/** A command that tells whether a session is there, and the text it prints when it isn't. */
export const SessionCheckSchema = v.object({ command: DetectCommandSchema, gone: text });

/** What the harness hands to `parseUsage` from `afterTurn`'s steps. */
export interface AfterTurnInput {
  outputs: Record<string, CommandOutput>;
  files: { path: string; content: string }[];
}

/** A limit window the tool reported, with the share used. */
export const ReportedWindowSchema = v.object({
  /** The tool's name for it, e.g. `five_hour`. */
  name: text,
  period: v.optional(v.picklist(PERIODS)),
  /** Its length, when the tool gives it. */
  minutes: v.optional(v.pipe(v.number(), v.minValue(1))),
  /** Share used, 0 to 1. */
  used: v.pipe(v.number(), v.minValue(0)),
  resetsAt: v.optional(v.string()),
  /**
   * The pool it belongs to, named as in `parseDetect`'s pools: a tool with more than one pool says
   * it, so a window never counts on another's.
   */
  pool: v.optional(text),
});

/** What `parseUsage(output, after, previous)` returns; null when the output shows none. */
export const UsageSchema = v.nullable(
  v.object({
    unit: v.picklist(['tokens', 'runs']),
    source: v.picklist(['reported', 'estimated']),
    /** This turn's amounts, e.g. `input`, `output`, `cache_read`, `cost_usd`. */
    amounts: v.record(v.string(), v.number()),
    /** Running totals of the session, for the next turn's difference (Codex, Antigravity). */
    totals: v.optional(v.record(v.string(), v.number())),
    /** How big the conversation is now: the tokens of the turn's last model call (P57). */
    context: v.optional(v.number()),
    windows: v.optional(v.array(ReportedWindowSchema)),
  }),
);

/** What `isLimitError(output)` returns (ADR-0030 point 5). */
export const LimitSchema = v.object({
  limited: v.boolean(),
  /** The reset time the tool gave (ISO-8601). */
  resetAt: v.optional(v.string()),
  /** The plan is used up and the turn went on for money; `limited` or not. */
  paid: v.optional(v.boolean()),
  message: v.optional(v.string()),
});

/**
 * What `parseQuota(after)` returns: the pool's window shares in `quotaCheck`'s outputs, for the
 * reset check (ADR-0030 point 6); none when they show none.
 */
export const WindowSharesSchema = v.array(ReportedWindowSchema);

/**
 * What `sessionUsage(run, input)` reads (P11 point 0.6): what `sessionRecord`'s steps gave before the
 * interactive session started (its commands; the files of a resumed session) and after it ended.
 */
export interface SessionRecordInput {
  before: AfterTurnInput;
  after: AfterTurnInput;
}

/**
 * What `permissionFlags()` returns: arguments every turn's argv must hold, in this order; empty for
 * a tool that never asks.
 */
export const PermissionFlagsSchema = v.array(text);

/**
 * What `askFlags()` returns (P21 part 1): the arguments that make the tool's interactive mode ask
 * first, passed explicitly when auto-approve is off so the tool's own default mode doesn't apply;
 * an empty list when the tool asks by default; null when the tool has no ask mode at all.
 */
export const AskFlagsSchema = v.nullable(v.array(text));

/** A run's tool level (P22): `full` is the tool's own tools; each lower level gives fewer. */
export const TOOL_LEVELS = ['none', 'read', 'edit', 'shell', 'full'] as const;
export type ToolLevel = (typeof TOOL_LEVELS)[number];

// A list of tools where a tool level is meant, as in a flow's step: it becomes the smallest level
// that covers every tool named. A name no level covers can't be kept to, so it gives no level.

/** The level each tool comes with; a level's own name counts too. */
const LEVEL_OF = new Map<string, ToolLevel>([
  ...TOOL_LEVELS.map((level) => [level, level] as const),
  ['glob', 'read'],
  ['grep', 'read'],
  ['write', 'edit'],
  ['bash', 'shell'],
]);

/** The tools a list may name, as an error says them. */
export const LISTED_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'] as const;

const levelOf = (name: string): ToolLevel | undefined => LEVEL_OF.get(name.trim().toLowerCase());

/** The names in a list that no level covers. */
export function unknownTools(names: readonly string[]): string[] {
  return names.filter((name) => levelOf(name) === undefined);
}

/**
 * The level a `tools` value stands for: a level itself, or the smallest one that covers a list
 * (`["Read", "Grep"]`, or `Read,Grep` as an older flow run keeps it). None when it names something
 * else.
 */
export function levelOfTools(value: unknown): ToolLevel | undefined {
  const names = typeof value === 'string' ? (value === '' ? [] : value.split(',')) : value;
  if (!Array.isArray(names)) return undefined;
  const levels = names.map((name) => (typeof name === 'string' ? levelOf(name) : undefined));
  if (levels.includes(undefined)) return undefined;
  return TOOL_LEVELS.findLast((level) => levels.includes(level)) ?? 'none';
}

/** A run's base prompt (P22): `slim` replaces the tool's own with antctl's; `full` keeps it. */
export const BASES = ['slim', 'full'] as const;
export type Base = (typeof BASES)[number];

/**
 * What `trim()` returns (P22): whether the tool can take antctl's base in place of its own, and how
 * closely it can keep a run to a tool level: `exact` (only the level's tools), `coarse` (by a
 * sandbox, not by tool) or `none`.
 */
export const TrimSchema = v.object({
  base: v.boolean(),
  tools: v.picklist(['exact', 'coarse', 'none']),
  /** False when the slim base comes only with a level below `full` (e.g. a tool list it must name). */
  baseAtFull: v.optional(v.boolean()),
  /** Levels that run with every tool on this platform, so a request for them isn't honoured. */
  allTools: v.optional(v.array(v.picklist(TOOL_LEVELS))),
  /** False when a level without a shell can only open files it's told of: it gets the list of them. */
  lists: v.optional(v.boolean()),
});
export type Trim = v.InferOutput<typeof TrimSchema>;

/** What an adapter without `trim()` can trim: nothing. */
export const NO_TRIM: Trim = { base: false, tools: 'none' };

/**
 * What `abilityConfig(needs)` returns (ADR-0017, P08 point 0.4): the run's tool servers and the
 * tool's own web tools on or off, in this tool's format: arguments, setting variables (plain values)
 * and config files in the task's folder. A turn's command carries them in the tool's own places.
 */
export const AbilityConfigSchema = v.object({
  args: v.array(v.string()),
  env: v.optional(env),
  files: v.optional(v.array(v.object({ path: text, content: v.string() }))),
});

/** What `userFiles()` returns: your user-level files of the tool (`${VAR}` paths). */
export const UserFilesSchema = v.array(text);

/** A regular expression's source, checked to compile. */
const pattern = v.pipe(
  text,
  v.check((source) => {
    try {
      new RegExp(source);
      return true;
    } catch {
      return false;
    }
  }, 'must be a regular expression'),
);

/**
 * Folders to look in (`${VAR}` for an environment variable; the last level may hold `*`, matched
 * ignoring case on Windows and macOS). Each one that exists is used, the same folder once.
 */
const historyDirs = v.pipe(v.array(text), v.minLength(1), v.maxLength(6));
const historyDepth = v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(6)));

/** One read-only query of a tool's own database: a single `select`. */
const selectSql = v.pipe(
  text,
  v.regex(/^\s*(?:select|with)\b[^;]*;?\s*$/i, 'must be one select statement'),
);

/** Session files, one session per file (ADR-0017 `historySource`, FR-08.26). */
export const SessionFilesPlaceSchema = v.object({
  kind: v.literal('files'),
  dirs: historyDirs,
  /** Folder levels below each folder to look in (default 1: only the folder itself). */
  depth: historyDepth,
  /** The session files' names, as a regular expression. */
  name: pattern,
  /**
   * How a file is matched to the folder: `place` when the folder it's in is the folder's own
   * (named from the folder's path, so it decides even when the session names an older path of a
   * moved folder), `field` when the folder its text names (`parseSession`'s `folder`) must be it.
   */
  match: v.picklist(['place', 'field']),
});

/**
 * Sessions in the tool's own database file, read only. `sessions` lists every session with the
 * columns `id`, `folder`, `start`, `end` (ISO-8601 or epoch milliseconds) and `bytes`; the harness
 * keeps those of the folder. `read` reads one session (`:id`): each row is handed to
 * `parseSession` as one JSON line, `{"query": <name>, "row": {...}}`, the queries in order.
 */
export const SessionDatabasePlaceSchema = v.object({
  kind: v.literal('sqlite'),
  /** The database file, by its usual places; the first one found is used. */
  files: historyDirs,
  sessions: selectSql,
  read: v.pipe(
    v.array(
      v.object({
        name: v.pipe(text, v.regex(/^[a-z][a-z0-9_-]*$/, 'must be a lowercase word')),
        sql: selectSql,
      }),
    ),
    v.minLength(1),
    v.maxLength(8),
  ),
});

/** The tool's own instruction or memory files for the folder (e.g. a project memory folder). */
export const ToolFilesPlaceSchema = v.object({
  kind: v.picklist(['instructions', 'memory']),
  dirs: historyDirs,
  depth: historyDepth,
  name: pattern,
});

/**
 * What `historySource(folder)` returns (ADR-0017, ADR-0034; FR-08.26): where the tool keeps its
 * sessions for the folder and how one is matched to it, and its own instruction and memory files
 * for it; `none` (with why) when the tool's history can't be found or read. The harness lists and
 * reads the files; the adapter never does, and nothing there is ever written.
 */
export const HistorySourceSchema = v.union([
  v.strictObject({ none: text }),
  v.object({
    /** Where the tool keeps its history at all, for `doctor`: found when one of them exists. */
    roots: v.pipe(v.array(text), v.minLength(1), v.maxLength(6)),
    sessions: v.pipe(
      v.array(v.variant('kind', [SessionFilesPlaceSchema, SessionDatabasePlaceSchema])),
      v.maxLength(6),
    ),
    files: v.pipe(v.array(ToolFilesPlaceSchema), v.maxLength(6)),
  }),
]);

const isoTime = v.pipe(
  text,
  v.check((time) => !Number.isNaN(Date.parse(time)), 'must be a time (ISO-8601)'),
);

/**
 * One message of a session, in order: yours (`user`), the agent's (`agent`), or a tool call the
 * agent made, as one line (`tool`).
 */
export const SessionMessageSchema = v.object({
  role: v.picklist(['user', 'agent', 'tool']),
  text: v.string(),
  at: v.optional(isoTime),
});

/**
 * What `parseSession(text)` returns (ADR-0017): one session from its file (or its database rows),
 * which may be only its first part when the harness lists sessions: its id, folder, start and
 * end, the model and its vendor when it says, and the messages in order.
 */
export const ParsedSessionSchema = v.object({
  id: v.optional(text),
  folder: v.optional(text),
  start: v.optional(isoTime),
  end: v.optional(isoTime),
  model: v.optional(text),
  vendor: v.optional(text),
  messages: v.array(SessionMessageSchema),
});

export type ProgramSpec = v.InferOutput<typeof ProgramSpecSchema>;
export type DetectCommand = v.InferOutput<typeof DetectCommandSchema>;
export type DetectPlan = v.InferOutput<typeof DetectPlanSchema>;
export type ModelInfo = v.InferOutput<typeof ModelInfoSchema>;
export type PoolInfo = v.InferOutput<typeof PoolInfoSchema>;
export type DetectResult = v.InferOutput<typeof DetectResultSchema>;
export type ToolStatus = (typeof TOOL_STATUSES)[number];
export type Supports = v.InferOutput<typeof SupportsSchema>;
export type TurnCommand = v.InferOutput<typeof TurnCommandSchema>;
export type InteractiveCommand = v.InferOutput<typeof InteractiveCommandSchema>;
export type ParsedTurn = v.InferOutput<typeof ParsedTurnSchema>;
export type ReportText = v.InferOutput<typeof ReportTextSchema>;
export type SessionCheck = v.InferOutput<typeof SessionCheckSchema>;
export type ToolSteps = v.InferOutput<typeof ToolStepsSchema>;
export type ReportedWindow = v.InferOutput<typeof ReportedWindowSchema>;
export type Usage = v.InferOutput<typeof UsageSchema>;
export type Limit = v.InferOutput<typeof LimitSchema>;
export type AbilityConfig = v.InferOutput<typeof AbilityConfigSchema>;
export type HistorySource = v.InferOutput<typeof HistorySourceSchema>;
export type SessionFilesPlace = v.InferOutput<typeof SessionFilesPlaceSchema>;
export type SessionDatabasePlace = v.InferOutput<typeof SessionDatabasePlaceSchema>;
export type ToolFilesPlace = v.InferOutput<typeof ToolFilesPlaceSchema>;
export type SessionMessage = v.InferOutput<typeof SessionMessageSchema>;
export type ParsedSession = v.InferOutput<typeof ParsedSessionSchema>;

/** How a step, a job or a script names the tool's own reviewer (`review`). */
export const BUILT_IN = 'built-in';

/**
 * Every function of the contract (ADR-0017), each called by this app through the host: what it takes
 * and returns in words, and for an optional one what the tool can't do without it (read after
 * "without <name>: ").
 */
export const ADAPTER_FUNCTIONS = {
  detect: {
    takes: '',
    returns: 'the commands that tell installed, logged in and models',
  },
  parseDetect: {
    takes: 'whether the program was found, its path and what the commands printed',
    returns: "the tool's state, version, models and pools",
  },
  supports: {
    takes: '',
    returns: 'the kinds of ability need it can turn on',
    without:
      'it gets no agent whose abilities need a program, a tool server, a browser, a credential or the web',
  },
  testModel: {
    takes: 'the model names, the cheapest tier first',
    returns: 'the model a test task uses: the cheapest',
    without: 'a test task uses the first model of its cheapest tier',
  },
  startCommand: {
    takes: 'the run',
    returns:
      'argv with the model and effort, stdin, setting variables, config files, the session id',
  },
  resumeCommand: {
    takes: 'the run, the session id and the new message',
    returns: 'the same for the next turn of the same session',
  },
  sessionCheck: {
    takes: 'the run and the session id',
    returns:
      'how to tell that a session to go on in is gone, when the tool makes a new one silently',
    without: "a tool that silently replaces a lost session isn't noticed",
  },
  interactiveCommand: {
    takes: 'the run, and the session to open, the context file and whether not to ask',
    returns:
      "argv, variables and files for the tool's interactive mode on a session, or a first turn first",
    without: "its terminal can't be taken over",
  },
  ownSetup: {
    takes: '',
    returns:
      'where the tool keeps the skills, subagents, commands, tool servers, hooks and plug-ins you set up, and which a run can get',
    without: `its runs get only your skills, listed by ${COMMAND}`,
  },
  reviewer: {
    takes: '',
    returns: "the tool's own reviewer, or null",
    without: `a built-in review uses ${COMMAND}'s review text`,
  },
  reviewResult: {
    takes: "the review turn's output and what afterTurn's steps read",
    returns: "what the tool's own reviewer found",
    without: "findings its own reviewer keeps outside its answer can't be read",
  },
  abilityConfig: {
    takes: "the run's needs",
    returns: "the run's tool servers and web tools as the tool's arguments, variables and files",
    without: 'its tool servers and web tools are only what its turn commands set',
  },
  permissionFlags: {
    takes: '',
    returns: 'the tool\'s "don\'t ask" flags',
  },
  askFlags: {
    takes: '',
    returns: 'the tool\'s "ask first" flags for its interactive mode, or null',
    without: "it counts as a tool that can't ask first",
  },
  trim: {
    takes: 'the platform',
    returns: `whether the tool can take ${COMMAND}'s short base prompt, and how closely it keeps a tool level`,
    without: 'it keeps its own base prompt and all of its tools',
  },
  parseTurn: {
    takes: "the turn's output",
    returns: 'session id, actions, refusals, and what a failure points at',
    without: "its session id, actions and refusals aren't read, only whether a turn failed",
  },
  parseReport: {
    takes: "the turn's output",
    returns: "the run's last output, where a report may be",
  },
  afterTurn: {
    takes: 'the run',
    returns: 'commands and session files to read for usage',
    without: 'nothing more is read after a turn to count its use',
  },
  parseUsage: {
    takes: "the turn's output, what afterTurn's steps read and the session's earlier totals",
    returns: 'tokens or runs, reported or estimated, and window shares',
    without: 'its use is counted as runs',
  },
  isLimitError: {
    takes: "the turn's output",
    returns: 'whether the tool hit its quota, and the reset time',
    without: "a used-up quota isn't told apart from other failures",
  },
  quotaCheck: {
    takes: '',
    returns: "commands that tell the pool's window shares with no model call",
    without: "its limits can't be checked without a run",
  },
  parseQuota: {
    takes: "what quotaCheck's steps read",
    returns: "the window shares in quotaCheck's outputs",
    without: "what its quota check reads isn't understood",
  },
  cleanup: {
    takes: 'the run',
    returns: "how to remove a final task's sessions from the tool",
    without: 'its sessions stay in the tool',
  },
  userFiles: {
    takes: '',
    returns: 'your user-level files of the tool',
    without: "changes to your own files of the tool aren't noted",
  },
  sessionRecord: {
    takes: 'the run and the session id',
    returns: "what tells a finished interactive session's usage",
    without: "the use of a session you run by hand isn't read",
  },
  sessionUsage: {
    takes: "the run, and what sessionRecord's steps read before and after",
    returns: "an interactive session's tokens or runs, from its record before and after",
    without: "the use of a session you run by hand isn't counted from its record",
  },
  finalText: {
    takes: "the turn's output",
    returns: "a headless turn's last answer",
    without: 'its last answer is what parseReport finds',
  },
  historySource: {
    takes: 'the folder',
    returns:
      "where the tool keeps a folder's sessions, how one is matched, and its own instruction and memory files",
    without: 'it has no history of past sessions to read',
  },
  trustFolder: {
    takes: "the folder, your home folder, the platform and the tool's variables",
    returns:
      "the edits to the tool's own settings that mark a folder trusted, before a main session opens",
    without: 'it may ask you to trust a folder when its terminal opens',
  },
  parseSession: {
    takes: "a session's text",
    returns: 'one session: id, folder, start and end, model and vendor, the messages in order',
    without: "its past sessions can't be read",
  },
} as const satisfies Record<keyof Adapter, { takes: string; returns: string; without?: string }>;

export type AdapterFunction = keyof typeof ADAPTER_FUNCTIONS;

/** The functions every adapter needs; each other one has a default or a way without it. */
export const REQUIRED_FUNCTIONS: readonly AdapterFunction[] = [
  'detect',
  'parseDetect',
  'startCommand',
  'resumeCommand',
  'parseReport',
  'permissionFlags',
];

/** The optional functions whose lack you notice most: `check --tool` and `doctor` name these. */
export const MOST_MISSED: readonly AdapterFunction[] = [
  'interactiveCommand',
  'supports',
  'trim',
  'parseUsage',
  'isLimitError',
  'historySource',
];

type Defaults = {
  [F in keyof Adapter]?: (
    ...args: Parameters<NonNullable<Adapter[F]>>
  ) => ReturnType<NonNullable<Adapter[F]>>;
};

/** The last line of `text` that isn't empty. */
const lastLine = (text: string): string | undefined =>
  text
    .split('\n')
    .map((line) => line.trim())
    .findLast((line) => line !== '');

/**
 * What an adapter without a function answers, for the ones the app calls with no way of its own
 * without them (`callChecked`).
 */
export const ADAPTER_DEFAULTS = {
  supports: () => [],
  testModel: (models) => models[0] ?? null,
  abilityConfig: () => ({ args: [] }),
  parseTurn: (output) => {
    const turn: ParsedTurn = { actions: [], refusals: [] };
    if (!output.timedOut && output.error === undefined && output.code === 0) return turn;
    const what = output.timedOut
      ? 'timed out'
      : output.error !== undefined
        ? `couldn't start: ${output.error}`
        : 'failed';
    const line = lastLine(output.stderr) ?? lastLine(output.stdout);
    const exit = `exit code ${output.code ?? output.signal ?? 'none'}`;
    const message = `the turn ${what} (${exit})${line === undefined ? '' : `: ${line}`}`;
    return { ...turn, failure: { kind: 'other', message } };
  },
  afterTurn: () => ({}),
  parseUsage: () => ({ unit: 'runs', source: 'estimated', amounts: { runs: 1 } }),
  isLimitError: () => ({ limited: false }),
  quotaCheck: () => ({}),
  parseQuota: () => [],
  cleanup: () => ({}),
  userFiles: () => [],
} satisfies Defaults;

/** The shape of any adapter module: six functions are required (`REQUIRED_FUNCTIONS`). */
export interface Adapter {
  detect(): DetectPlan;
  parseDetect(input: DetectInput): DetectResult;
  /** Optional: without it the tool turns on no kind of ability need. */
  supports?(): Supports;
  /** Optional: without it a test task uses the first model of its cheapest tier. */
  testModel?(models: string[]): string | null;
  startCommand(run: RunSpec): TurnCommand;
  resumeCommand(run: RunSpec, session: string, message: string): TurnCommand;
  /**
   * Optional: for a tool that silently makes a new session when the one to go on in is gone. The
   * harness runs `command` before the first resumed turn, and `gone` in what it printed says so.
   */
  sessionCheck?(run: RunSpec, session: string): SessionCheck;
  /**
   * Optional: an adapter without it opens no desk, and makes `take` only stop the run (ADR-0019).
   */
  interactiveCommand?(run: RunSpec, options: InteractiveOptions): InteractiveCommand;
  /** Optional: without it a run gets only your skills, listed by antctl. */
  ownSetup?(): OwnPlaces;
  /** Optional: without it a built-in review is antctl's review text. */
  reviewer?(): Reviewer;
  /** With `reviewer().reads`: the findings of a review turn, from its output and session files. */
  reviewResult?(output: TurnOutput, after: AfterTurnInput): ReviewResult;
  /** Optional: without it there are no arguments for abilities (`{ args: [] }`). */
  abilityConfig?(needs: RunNeeds): AbilityConfig;
  permissionFlags(): string[];
  /**
   * Optional (P21 part 1): the flags of the tool's interactive "ask first" mode; none when it asks
   * by default, null when it can't ask. An adapter without it counts as one that can't ask.
   */
  askFlags?(): string[] | null;
  /**
   * Optional (P22): what the tool can trim. An adapter without it trims nothing, and the harness
   * hands it `base: 'full'` and `tools: 'full'` whatever the run asked for. `platform` is the OS as
   * Node names it, for a tool whose sandbox differs there.
   */
  trim?(platform: string): Trim;
  /** Optional: without it no session, action or refusal is read, only whether the turn failed. */
  parseTurn?(output: TurnOutput): ParsedTurn;
  parseReport(output: TurnOutput): ReportText;
  /** Optional: without it nothing is run or read after a turn. */
  afterTurn?(run: RunSpec): ToolSteps;
  /** Optional: without it each turn counts as one estimated run. */
  parseUsage?(
    output: TurnOutput,
    after: AfterTurnInput,
    previous: Record<string, number> | null,
  ): Usage;
  /** Optional: without it no failure is taken for a used-up quota. */
  isLimitError?(output: TurnOutput): Limit;
  /** Optional: without it the pool's window shares aren't checked without a run. */
  quotaCheck?(): ToolSteps;
  /** Optional: without it the quota check shows no window shares. */
  parseQuota?(after: AfterTurnInput): ReportedWindow[];
  /** Optional: without it the tool's sessions are left where they are. */
  cleanup?(run: RunSpec): ToolSteps;
  /** Optional: without it changes to your own files of the tool aren't noted. */
  userFiles?(): string[];
  /** Optional, with `sessionUsage`: without them a desk counts as one estimated run. */
  sessionRecord?(run: RunSpec, session: string): ToolSteps;
  sessionUsage?(run: RunSpec, input: SessionRecordInput): Usage;
  /** Optional: without it, `antctl ask` prints what `parseReport` finds. */
  finalText?(output: TurnOutput): ReportText;
  /**
   * Optional, with `parseSession` (FR-08.26): without them the tool has no history source.
   * `folder` is absolute, as the harness was given it.
   */
  historySource?(folder: string): HistorySource;
  parseSession?(text: string): ParsedSession;
  /**
   * Optional (FR-17.34, ADR-0021): the edits that mark `input.folder` trusted in the tool's own
   * settings, so its interactive mode opens without asking; none when it never asks.
   */
  trustFolder?(input: TrustInput): TrustEdit[];
}

/** A shipped adapter: it also has every function the app has only a default for. */
export type AdapterModule = Adapter & Required<Pick<Adapter, keyof typeof ADAPTER_DEFAULTS>>;

/** What `trustFolder` is asked about: the main session's folder, your home folder and the tool's variables. */
export interface TrustInput {
  folder: string;
  homedir: string;
  platform: NodeJS.Platform;
  /** The tool's own setting variables as the main session would get them (e.g. one moving its config). */
  env: Record<string, string>;
}

/**
 * One edit `trustFolder` returns (FR-17.34, ADR-0021): set the value at `path` (keys from the top)
 * in the tool's own settings file, a JSON or TOML file, unless it's already set. The harness makes
 * the edit, never rewriting what else the file holds.
 */
export const TrustEditSchema = v.object({
  file: text,
  format: v.picklist(['json', 'toml']),
  path: v.pipe(v.array(text), v.minLength(1)),
  value: v.union([v.string(), v.boolean(), v.number()]),
});
export type TrustEdit = v.InferOutput<typeof TrustEditSchema>;
export const TrustEditsSchema = v.array(TrustEditSchema);
