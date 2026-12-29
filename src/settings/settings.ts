// The global settings in your colony's settings file (FR-15.04, ADR-0004). The code's defaults are
// the same values the default file ships with (a test keeps them equal), so a missing file or key
// behaves exactly like the file as `init` wrote it.
import { existsSync } from 'node:fs';
import path from 'node:path';
import * as v from 'valibot';
import { AppError } from '../errors.js';
import { TOOL_LEVELS, type ToolLevel } from '../adapters/contract.js';
import { loadTomlFile } from '../files/toml.js';
import { EFFORTS, type Effort } from '../lanes/effort.js';
import type { FallbackValue } from '../lanes/fallback.js';
import { DEFAULT_OWN_SETUP, OwnSetupSchema, type OwnSetup } from '../own/value.js';
import { COLONY_ENV, NEST_ENV, SETTINGS_FILE } from '../name.js';
import { RUNTIME_SETTINGS, type RuntimeSetting } from '../runtime/names.js';

/** The values this app reads from the settings file, in the units the code uses. */
export interface Settings {
  /** How agents are started: "auto", "native" or a terminal manager's name (ADR-0019). */
  runtime: RuntimeSetting;
  terminalManager: {
    /** Labels added to every agent's terminal, `key=value` (P07 point 0.4). */
    labels: readonly string[];
  };
  ledger: {
    busyTimeoutMs: number;
    /** Date-named snapshots kept in `ledger/backups/` (FR-12.24). */
    snapshots: number;
    /** `forever`, or days earlier file versions are kept (ADR-0029). */
  };
  /** File history of runs in project folders without version control (ADR-0029 point 11). */
  history: {
    /**
     * Folders left out, by name at any depth, when the project's setup recipe names none:
     * dependency and build output folders.
     */
    skipFolders: string[];
    /** Files bigger than this are listed but not copied, so they can't be undone. */
    maxFileBytes: number;
  };
  logs: { fullLogDays: number };
  modifications: {
    /** Failures in a row before a modification is rolled back (ADR-0010). */
    rollbackAfter: number;
    /** A call into the modification host times out after this long, unless a part asks for longer. */
    callTimeoutMs: number;
  };
  runs: {
    /** The effort of a run whose starter names none (FR-08.23). */
    effort: Effort;
    /**
     * The tool level of a run whose task and person name none (P22): `full` is the tool's own tools,
     * each lower level gives fewer.
     */
    tools: ToolLevel;
    /** Variables every agent process gets from yours (ADR-0012); names not set are skipped. */
    baseEnvironment: readonly string[];
    /** New runs started per minute at most on each agent tool (FR-11.05, ADR-0027). */
    toolStartRate: number;
    /** Times a run is asked again for a valid report before it counts as stuck (ADR-0025). */
    reportRedos: number;
    /** A turn's time limit (ADR-0020). */
    turnTimeoutMs: number;
    /** A test task's turn's time limit. */
    checkTurnTimeoutMs: number;
    /** No output by then and the tool counts as not started: an adapter failure (ADR-0017). */
    startTimeoutMs: number;
    /** Runs of a task ending `interrupted` in a row that send it to its assigner (ADR-0022). */
    interruptionsInARow: number;
    /**
     * `failed` reports of a task on one lane at one effort after which its assigner is told to
     * move it up: a higher effort or a stronger lane (FR-13.02); the harness never does it itself.
     */
    failuresToMoveUp: number;
    /**
     * Another company's equal models may take over; `false` keeps work with its own company.
     * A person's `person.toml` and `assign --fallback` win over it.
     */
    fallbackAnyVendor: boolean;
    /** What takes over where nothing nearer names it; none written means any equal model. */
    fallback?: FallbackValue;
    /** A run may go on for money once a plan is used up; the nearest `paid_use` wins. */
    paidUse: boolean;
    /** What of your agent tools' setup a run gets; the nearest `own_setup` wins. */
    ownSetup: OwnSetup;
  };
  /** The groups of equal models you wrote; each replaces the shipped one of its name. */
  similar: Readonly<Record<string, readonly string[]>>;
  daemon: {
    /** The daemon's interval when nothing wakes it sooner (ADR-0026). */
    cycleMs: number;
    /** How long events for one goal are collected before waking whoever handles them (FR-11.15). */
    wakeWindowMs: number;
    /** Awake time without action before a run counts as quiet and its assigner is told (FR-11.23). */
    quietMs: number;
    /** Times the quiet threshold after which a quiet run is stopped, `stuck` (ADR-0021). */
    quietStopTimes: number;
    /**
     * Quiet minutes after which a daemon that `assign` started stops itself; 0 is
     * off (P30 point 6). A daemon started with plain `daemon --detach` never idles out.
     */
    idleStopMinutes: number;
  };
  /** When a helper's run looks odd, so whoever started it is told. */
  watch: {
    /** Whether anyone is told at all. */
    enabled: boolean;
    /** How long one command may run. */
    commandMs: number;
    /** Times the same command, or the same error, comes before it counts. */
    repeatTimes: number;
    /** How long a repeated command takes, at least, to count. */
    repeatMinMs: number;
    /** Times its expected time, or its siblings', a run may take. */
    expectedTimes: number;
    /** How long whoever was told has to react. */
    reactMs: number;
    /** Messages two agents may send each other with no task, report or file change; 0 for no limit. */
    talkTurns: number;
  };
  ask: {
    /** How long `ask` waits for the answers. */
    timeoutMs: number;
  };
  later: {
    /** The computer doesn't go to sleep while a job of the backlog can run, on mains power. */
    keepAwake: boolean;
  };
  on: {
    /** Tokens past which the conversation of a person that is on starts anew from its note; 0: never. */
    renewTokens: number;
    /** Whether one an agent turned on for a goal turns off when the goal ends. */
    endsWithGoal: boolean;
    /** How long one that finds work by itself waits after it found none. */
    lookAgainMs: number;
  };
  messages: {
    /** Times an item is handed out before it counts as failed and its sender is told (FR-10.15). */
    deliveryAttempts: number;
  };
  quota: {
    /**
     * Minutes between checks for a used-up pool's reset when nothing says when (ADR-0030 point 6):
     * each failed check waits the next, the last one repeating.
     */
    resetCheckMinutes: readonly number[];
    /**
     * Minutes after which a tool's latest window report counts as old, and the daemon (or `status`)
     * checks its limits again, with no model call where the tool allows it (P32, ADR-0030 point 13).
     */
    refreshMinutes: number;
    /**
     * Minutes after which a tool that tells its limits only in a turn gets a one-word check turn on
     * its cheapest lane, while the fleet is on (P32, ADR-0030 point 13).
     */
    turnCheckMinutes: number;
    /**
     * How many solutions in a row, each from a new observation, must agree before a learned window
     * size, lane weight or period is written (ADR-0030 point 4).
     */
    learnAfter: number;
    /** How close they must be, as a share of the larger (0.25: within 25%). */
    learnTolerance: number;
  };
  scorecard: {
    /**
     * Passes in a row that make an effort the one shown for a kind of task on a lane (FR-13.14):
     * the lowest effort whose last this many tasks all passed.
     */
    streak: number;
    /**
     * Final tasks of a kind on a lane in the last 60 days before the scorecard corrects the lane's
     * strengths for it (FR-13.16).
     */
    minTasks: number;
    /** A pass rate at or above this adds the kind to the lane's strengths (0.8: 80%). */
    strongPass: number;
    /** A pass rate below this removes it, when it's listed (0.5: 50%). */
    weakPass: number;
  };
  checkup: {
    /** How often agents and flows are looked over, in days; 0 turns the check-up off. */
    everyDays: number;
    /** Jobs with a result on each of two models before a measured suggestion. */
    jobs: number;
    /** Days without a start after which an agent or flow is noted. */
    unusedDays: number;
  };
  polling: {
    /** How often the built-in `repos` trigger looks for new commits (ADR-0026). */
    reposMs: number;
    /** How often the built-in `pull-requests` trigger looks at open pull requests. */
    pullRequestsMs: number;
  };
  disk: {
    /** Build output untouched this long is stale, and the cleanup job deletes it (ADR-0013 §8). */
    staleOutputMs: number;
    /** What a flow run's steps printed or were given as files is kept this long after it ended. */
    flowFilesMs: number;
    /** Tries at removing a final task's worktree before it's left to the cleanup job. */
    removeTries: number;
    /** The total disk budget for `work/` and `browser/_tmp/`, in bytes; none unless set (§9). */
    budgetBytes: number | null;
  };
  context: {
    /** A person's start-up context past this many tokens makes doctor warn (ADR-0008 point 8). */
    softLimitTokens: number;
    /** The most lines the list of notes an agent may open has at its start (FR-01.12). */
    listLines: number;
    /** A rules file past this many tokens is named by doctor. */
    longFileTokens: number;
  };
  sync: {
    /** How many days back a folder's first sync reads its agent tools' sessions (ADR-0034 point 2). */
    firstDays: number;
    /** The most sessions one sync reads, the newest (and the hint's) first (ADR-0034 point 2). */
    maxSessions: number;
    /** The most tokens one sync reads, all its sources together (ADR-0034 point 2). */
    budgetTokens: number;
    /** The one lane a sync reads on; unset: the cheapest ready lane of the project's last session's vendor. */
    lane?: string;
    /** Each tool's history read only on a lane of its own vendor, instead of one lane for all. */
    perVendor: boolean;
  };
  ui: {
    /** Lines of scrollback the daemon keeps for each live terminal (ADR-0032 point 1). */
    scrollback: number;
    /**
     * How often an open UI reads its data again when the ledger hasn't moved, for values
     * that change with time (ADR-0033 point 6).
     */
    refreshMs: number;
  };
  /** Whether a session that starts work with no UI open for its project opens the UI by itself (P38 point 7, P46 point 5). */
  uiAutoOpen: boolean;
  /** Whether a session is told of the questions that went to it, typed into its terminal and as a banner (P42 point 4, P46 point 3). */
  deliverQuestions: boolean;
  /** How often at most a session is reminded of a question it was told and that still waits (P65); 0 never. */
  remindMs: number;
  /** Flows written as scripts (P74): steps of one run at once, changes of its plan while it runs, and who decides on those. */
  flows: { atOnce: number; maxChanges: number; lead?: string };
  /** Whether the daemon asks npm for a new antctl version once a day and commands tell of it (P53). */
  updateCheck: boolean;
}

const DAY_MS = 24 * 60 * 60_000;

/** The defaults, equal to `defaults/settings.toml`. */
export const DEFAULT_SETTINGS: Settings = {
  runtime: 'auto',
  terminalManager: { labels: [] },
  ledger: {
    busyTimeoutMs: 15_000,
    snapshots: 14,
  },
  history: {
    skipFolders: [
      'node_modules',
      '.venv',
      'venv',
      '__pycache__',
      'target',
      'build',
      'dist',
      'out',
      '.next',
      '.gradle',
    ],
    maxFileBytes: 5 * 1024 ** 2,
  },
  logs: { fullLogDays: 30 },
  modifications: { rollbackAfter: 3, callTimeoutMs: 10_000 },
  runs: {
    effort: 'medium',
    baseEnvironment: [
      'PATH',
      'PATHEXT',
      'HOME',
      'USERPROFILE',
      'HOMEDRIVE',
      'HOMEPATH',
      'TEMP',
      'TMP',
      'TMPDIR',
      'LANG',
      'LC_ALL',
      'LC_CTYPE',
      'TZ',
      'USER',
      'USERNAME',
      'LOGNAME',
      'SHELL',
      'TERM',
      'SYSTEMROOT',
      'SYSTEMDRIVE',
      'WINDIR',
      'COMSPEC',
      'APPDATA',
      'LOCALAPPDATA',
      'PROGRAMDATA',
      'PROGRAMFILES',
      'PROGRAMFILES(X86)',
      'PROGRAMW6432',
      'COMMONPROGRAMFILES',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'XDG_CACHE_HOME',
      'XDG_RUNTIME_DIR',
      COLONY_ENV,
      NEST_ENV,
    ],
    tools: 'full',
    toolStartRate: 10,
    reportRedos: 1,
    turnTimeoutMs: 60 * 60_000,
    checkTurnTimeoutMs: 180_000,
    startTimeoutMs: 60_000,
    interruptionsInARow: 2,
    failuresToMoveUp: 2,
    fallbackAnyVendor: true,
    paidUse: false,
    ownSetup: DEFAULT_OWN_SETUP,
  },
  similar: {},
  daemon: {
    cycleMs: 15_000,
    wakeWindowMs: 60_000,
    quietMs: 10 * 60_000,
    quietStopTimes: 3,
    idleStopMinutes: 30,
  },
  watch: {
    enabled: true,
    commandMs: 5 * 60_000,
    repeatTimes: 3,
    repeatMinMs: 30_000,
    expectedTimes: 2,
    reactMs: 5 * 60_000,
    talkTurns: 20,
  },
  ask: { timeoutMs: 5 * 60_000 },
  later: { keepAwake: false },
  on: { renewTokens: 100_000, endsWithGoal: true, lookAgainMs: 60 * 60_000 },
  messages: { deliveryAttempts: 3 },
  quota: {
    resetCheckMinutes: [5, 15, 30, 60],
    refreshMinutes: 5,
    turnCheckMinutes: 30,
    learnAfter: 2,
    learnTolerance: 0.25,
  },
  scorecard: { streak: 3, minTasks: 5, strongPass: 0.8, weakPass: 0.5 },
  checkup: { everyDays: 30, jobs: 8, unusedDays: 60 },
  polling: { reposMs: 120_000, pullRequestsMs: 120_000 },
  disk: { staleOutputMs: 7 * DAY_MS, flowFilesMs: 30 * DAY_MS, removeTries: 3, budgetBytes: null },
  context: { softLimitTokens: 30_000, listLines: 30, longFileTokens: 2_000 },
  sync: { firstDays: 90, maxSessions: 20, budgetTokens: 200_000, perVendor: false },
  ui: { scrollback: 5_000, refreshMs: 5_000 },
  uiAutoOpen: true,
  deliverQuestions: true,
  remindMs: 30 * 60_000,
  flows: { atOnce: 6, maxChanges: 3 },
  updateCheck: true,
};

const positive = v.pipe(v.number(), v.minValue(0.001, 'must be more than 0'));
const count = v.pipe(v.number(), v.integer(), v.minValue(1, 'must be 1 or more'));
const share = v.pipe(v.number(), v.minValue(0), v.maxValue(1, 'is a share, 0 to 1'));

/**
 * The keys this app reads; every one optional, unknown keys left alone (other plans read them).
 * A key that's there must have the right type.
 */
export const SettingsFileSchema = v.object({
  runtime: v.optional(
    v.picklist(
      RUNTIME_SETTINGS,
      `must be one of ${RUNTIME_SETTINGS.map((name) => `"${name}"`).join(', ')}`,
    ),
  ),
  daemon_idle_stop: v.optional(v.pipe(v.number(), v.minValue(0, "can't be negative"))),
  terminal_manager: v.optional(
    v.object({
      labels: v.optional(
        v.array(
          v.pipe(
            v.string(),
            v.regex(/^[A-Za-z0-9_.-]+=\S*$/, 'each label is key=value, e.g. "show=beside"'),
          ),
        ),
      ),
    }),
  ),
  ledger: v.optional(
    v.object({
      busy_timeout_seconds: v.optional(positive),
      snapshots: v.optional(count),
    }),
  ),
  history: v.optional(
    v.object({
      skip_folders: v.optional(
        v.array(
          v.pipe(
            v.string(),
            v.regex(/^[^\\/]+$/, 'each is a folder name, e.g. "node_modules", with no slashes'),
          ),
        ),
      ),
      max_file_mb: v.optional(positive),
    }),
  ),
  logs: v.optional(v.object({ full_log_days: v.optional(count) })),
  modifications: v.optional(
    v.object({
      rollback_after: v.optional(count),
      call_timeout_seconds: v.optional(positive),
    }),
  ),
  runs: v.optional(
    v.object({
      effort: v.optional(v.picklist(EFFORTS, `must be one of ${EFFORTS.join(', ')}`)),
      tools: v.optional(v.picklist(TOOL_LEVELS, `must be one of ${TOOL_LEVELS.join(', ')}`)),
      base_environment: v.optional(v.array(v.string())),
      extra_environment: v.optional(v.array(v.string())),
      tool_start_rate: v.optional(positive),
      report_redos: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0, "can't be negative"))),
      turn_minutes: v.optional(positive),
      check_turn_seconds: v.optional(positive),
      start_timeout_seconds: v.optional(positive),
      interruptions_in_a_row: v.optional(count),
      failures_to_move_up: v.optional(count),
      fallback_any_vendor: v.optional(v.boolean()),
      fallback: v.optional(
        v.union([v.string(), v.array(v.string())], 'must be a list of models, a group or "none"'),
      ),
      paid_use: v.optional(v.boolean()),
      own_setup: v.optional(OwnSetupSchema),
    }),
  ),
  daemon: v.optional(
    v.object({
      cycle_seconds: v.optional(positive),
      wake_window_seconds: v.optional(v.pipe(v.number(), v.minValue(0, "can't be negative"))),
      quiet_minutes: v.optional(positive),
      quiet_stop_times: v.optional(v.pipe(v.number(), v.minValue(1, 'must be 1 or more'))),
    }),
  ),
  watch: v.optional(
    v.object({
      enabled: v.optional(v.boolean()),
      command_minutes: v.optional(positive),
      repeat_times: v.optional(
        v.pipe(v.number(), v.integer('must be a whole number'), v.minValue(2, 'must be 2 or more')),
      ),
      repeat_min_seconds: v.optional(positive),
      expected_times: v.optional(v.pipe(v.number(), v.minValue(1, 'must be 1 or more'))),
      react_minutes: v.optional(positive),
      talk_turns: v.optional(
        v.pipe(v.number(), v.integer('must be a whole number'), v.minValue(0, 'must be 0 or more')),
      ),
    }),
  ),
  ask: v.optional(v.object({ timeout_minutes: v.optional(positive) })),
  later: v.optional(v.object({ keep_awake: v.optional(v.boolean()) })),
  on: v.optional(
    v.object({
      renew_tokens: v.optional(
        v.pipe(v.number(), v.integer('must be a whole number'), v.minValue(0, 'must be 0 or more')),
      ),
      ends_with_goal: v.optional(v.boolean()),
      look_again_minutes: v.optional(positive),
    }),
  ),
  messages: v.optional(v.object({ delivery_attempts: v.optional(count) })),
  quota: v.optional(
    v.object({
      reset_check_minutes: v.optional(v.pipe(v.array(positive), v.minLength(1, "can't be empty"))),
      refresh_minutes: v.optional(positive),
      turn_check_minutes: v.optional(positive),
      learn_after: v.optional(count),
      learn_tolerance: v.optional(
        v.pipe(v.number(), v.minValue(0), v.maxValue(1, 'is a share, 0 to 1')),
      ),
    }),
  ),
  scorecard: v.optional(
    v.object({
      streak: v.optional(count),
      min_tasks: v.optional(count),
      strong_pass: v.optional(share),
      weak_pass: v.optional(share),
    }),
  ),
  checkup: v.optional(
    v.object({
      every_days: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0, "can't be negative"))),
      jobs: v.optional(count),
      unused_days: v.optional(count),
    }),
  ),
  polling: v.optional(
    v.object({
      repos_seconds: v.optional(positive),
      pull_requests_seconds: v.optional(positive),
    }),
  ),
  disk: v.optional(
    v.object({
      stale_output_days: v.optional(positive),
      flow_files_days: v.optional(positive),
      remove_tries: v.optional(count),
      disk_budget_gb: v.optional(positive),
    }),
  ),
  context: v.optional(
    v.object({
      soft_limit_tokens: v.optional(count),
      list_lines: v.optional(count),
      long_file_tokens: v.optional(count),
    }),
  ),
  sync: v.optional(
    v.object({
      first_days: v.optional(count),
      max_sessions: v.optional(count),
      budget_tokens: v.optional(count),
      lane: v.optional(v.string()),
      per_vendor: v.optional(v.boolean()),
    }),
  ),
  similar: v.optional(v.record(v.string(), v.array(v.string(), 'must be a list of models'))),
  ui_auto_open: v.optional(v.boolean()),
  deliver_questions: v.optional(v.boolean()),
  remind_minutes: v.optional(v.pipe(v.number(), v.minValue(0, "can't be negative"))),
  update_check: v.optional(v.boolean()),
  flows: v.optional(
    v.object({
      at_once: v.optional(
        v.pipe(v.number(), v.integer('must be a whole number'), v.minValue(0, "can't be negative")),
      ),
      max_changes: v.optional(
        v.pipe(v.number(), v.integer('must be a whole number'), v.minValue(0, "can't be negative")),
      ),
      lead: v.optional(v.string()),
    }),
  ),
  ui: v.optional(
    v.object({
      scrollback: v.optional(
        v.pipe(v.number(), v.integer('must be a whole number'), v.minValue(0, "can't be negative")),
      ),
      refresh_seconds: v.optional(positive),
    }),
  ),
});

export type SettingsFile = v.InferOutput<typeof SettingsFileSchema>;

/** The settings from parsed file content, each missing key at its default. */
export function settingsFrom(file: SettingsFile, defaults: Settings = DEFAULT_SETTINGS): Settings {
  const seconds = (value: number | undefined, fallbackMs: number): number =>
    value === undefined ? fallbackMs : Math.round(value * 1000);
  const minutes = (value: number | undefined, fallbackMs: number): number =>
    value === undefined ? fallbackMs : Math.round(value * 60_000);
  return {
    runtime: file.runtime ?? defaults.runtime,
    terminalManager: {
      labels: file.terminal_manager?.labels ?? defaults.terminalManager.labels,
    },
    ledger: {
      busyTimeoutMs: seconds(file.ledger?.busy_timeout_seconds, defaults.ledger.busyTimeoutMs),
      snapshots: file.ledger?.snapshots ?? defaults.ledger.snapshots,
    },
    history: {
      skipFolders: file.history?.skip_folders ?? defaults.history.skipFolders,
      maxFileBytes:
        file.history?.max_file_mb === undefined
          ? defaults.history.maxFileBytes
          : Math.round(file.history.max_file_mb * 1024 ** 2),
    },
    logs: { fullLogDays: file.logs?.full_log_days ?? defaults.logs.fullLogDays },
    modifications: {
      rollbackAfter: file.modifications?.rollback_after ?? defaults.modifications.rollbackAfter,
      callTimeoutMs: seconds(
        file.modifications?.call_timeout_seconds,
        defaults.modifications.callTimeoutMs,
      ),
    },
    runs: {
      effort: file.runs?.effort ?? defaults.runs.effort,
      tools: file.runs?.tools ?? defaults.runs.tools,
      baseEnvironment: [
        ...(file.runs?.base_environment ?? defaults.runs.baseEnvironment),
        ...(file.runs?.extra_environment ?? []),
      ],
      toolStartRate: file.runs?.tool_start_rate ?? defaults.runs.toolStartRate,
      reportRedos: file.runs?.report_redos ?? defaults.runs.reportRedos,
      turnTimeoutMs:
        file.runs?.turn_minutes === undefined
          ? defaults.runs.turnTimeoutMs
          : Math.round(file.runs.turn_minutes * 60_000),
      checkTurnTimeoutMs: seconds(file.runs?.check_turn_seconds, defaults.runs.checkTurnTimeoutMs),
      startTimeoutMs: seconds(file.runs?.start_timeout_seconds, defaults.runs.startTimeoutMs),
      interruptionsInARow: file.runs?.interruptions_in_a_row ?? defaults.runs.interruptionsInARow,
      failuresToMoveUp: file.runs?.failures_to_move_up ?? defaults.runs.failuresToMoveUp,
      fallbackAnyVendor: file.runs?.fallback_any_vendor ?? defaults.runs.fallbackAnyVendor,
      paidUse: file.runs?.paid_use ?? defaults.runs.paidUse,
      ownSetup: file.runs?.own_setup ?? defaults.runs.ownSetup,
      ...(file.runs?.fallback === undefined ? {} : { fallback: file.runs.fallback }),
    },
    similar: file.similar ?? defaults.similar,
    daemon: {
      cycleMs: seconds(file.daemon?.cycle_seconds, defaults.daemon.cycleMs),
      wakeWindowMs: seconds(file.daemon?.wake_window_seconds, defaults.daemon.wakeWindowMs),
      quietMs:
        file.daemon?.quiet_minutes === undefined
          ? defaults.daemon.quietMs
          : Math.round(file.daemon.quiet_minutes * 60_000),
      quietStopTimes: file.daemon?.quiet_stop_times ?? defaults.daemon.quietStopTimes,
      idleStopMinutes: file.daemon_idle_stop ?? defaults.daemon.idleStopMinutes,
    },
    watch: {
      enabled: file.watch?.enabled ?? defaults.watch.enabled,
      commandMs: minutes(file.watch?.command_minutes, defaults.watch.commandMs),
      repeatTimes: file.watch?.repeat_times ?? defaults.watch.repeatTimes,
      repeatMinMs: seconds(file.watch?.repeat_min_seconds, defaults.watch.repeatMinMs),
      expectedTimes: file.watch?.expected_times ?? defaults.watch.expectedTimes,
      reactMs: minutes(file.watch?.react_minutes, defaults.watch.reactMs),
      talkTurns: file.watch?.talk_turns ?? defaults.watch.talkTurns,
    },
    ask: { timeoutMs: minutes(file.ask?.timeout_minutes, defaults.ask.timeoutMs) },
    later: { keepAwake: file.later?.keep_awake ?? defaults.later.keepAwake },
    on: {
      renewTokens: file.on?.renew_tokens ?? defaults.on.renewTokens,
      endsWithGoal: file.on?.ends_with_goal ?? defaults.on.endsWithGoal,
      lookAgainMs: minutes(file.on?.look_again_minutes, defaults.on.lookAgainMs),
    },
    messages: {
      deliveryAttempts: file.messages?.delivery_attempts ?? defaults.messages.deliveryAttempts,
    },
    quota: {
      resetCheckMinutes: file.quota?.reset_check_minutes ?? defaults.quota.resetCheckMinutes,
      refreshMinutes: file.quota?.refresh_minutes ?? defaults.quota.refreshMinutes,
      turnCheckMinutes: file.quota?.turn_check_minutes ?? defaults.quota.turnCheckMinutes,
      learnAfter: file.quota?.learn_after ?? defaults.quota.learnAfter,
      learnTolerance: file.quota?.learn_tolerance ?? defaults.quota.learnTolerance,
    },
    scorecard: {
      streak: file.scorecard?.streak ?? defaults.scorecard.streak,
      minTasks: file.scorecard?.min_tasks ?? defaults.scorecard.minTasks,
      strongPass: file.scorecard?.strong_pass ?? defaults.scorecard.strongPass,
      weakPass: file.scorecard?.weak_pass ?? defaults.scorecard.weakPass,
    },
    checkup: {
      everyDays: file.checkup?.every_days ?? defaults.checkup.everyDays,
      jobs: file.checkup?.jobs ?? defaults.checkup.jobs,
      unusedDays: file.checkup?.unused_days ?? defaults.checkup.unusedDays,
    },
    polling: {
      reposMs: seconds(file.polling?.repos_seconds, defaults.polling.reposMs),
      pullRequestsMs: seconds(file.polling?.pull_requests_seconds, defaults.polling.pullRequestsMs),
    },
    disk: {
      staleOutputMs:
        file.disk?.stale_output_days === undefined
          ? defaults.disk.staleOutputMs
          : Math.round(file.disk.stale_output_days * DAY_MS),
      flowFilesMs:
        file.disk?.flow_files_days === undefined
          ? defaults.disk.flowFilesMs
          : Math.round(file.disk.flow_files_days * DAY_MS),
      removeTries: file.disk?.remove_tries ?? defaults.disk.removeTries,
      budgetBytes:
        file.disk?.disk_budget_gb === undefined
          ? defaults.disk.budgetBytes
          : Math.round(file.disk.disk_budget_gb * 1024 ** 3),
    },
    context: {
      softLimitTokens: file.context?.soft_limit_tokens ?? defaults.context.softLimitTokens,
      listLines: file.context?.list_lines ?? defaults.context.listLines,
      longFileTokens: file.context?.long_file_tokens ?? defaults.context.longFileTokens,
    },
    sync: {
      firstDays: file.sync?.first_days ?? defaults.sync.firstDays,
      maxSessions: file.sync?.max_sessions ?? defaults.sync.maxSessions,
      budgetTokens: file.sync?.budget_tokens ?? defaults.sync.budgetTokens,
      ...(file.sync?.lane ? { lane: file.sync.lane } : {}),
      perVendor: file.sync?.per_vendor ?? defaults.sync.perVendor,
    },
    ui: {
      scrollback: file.ui?.scrollback ?? defaults.ui.scrollback,
      refreshMs: seconds(file.ui?.refresh_seconds, defaults.ui.refreshMs),
    },
    uiAutoOpen: file.ui_auto_open ?? defaults.uiAutoOpen,
    deliverQuestions: file.deliver_questions ?? defaults.deliverQuestions,
    remindMs: file.remind_minutes === undefined ? defaults.remindMs : file.remind_minutes * 60_000,
    updateCheck: file.update_check ?? defaults.updateCheck,
    flows: {
      atOnce: file.flows?.at_once ?? defaults.flows.atOnce,
      maxChanges: file.flows?.max_changes ?? defaults.flows.maxChanges,
      ...(file.flows?.lead ? { lead: file.flows.lead } : {}),
    },
  };
}

export interface LoadedSettings {
  settings: Settings;
  /** What's wrong with the file; the defaults are used meanwhile (may change). */
  error?: AppError;
}

/**
 * Reads the settings file of the folder `home`. A missing file gives the defaults; a broken one
 * gives the defaults and the error, so a command still runs and says what to fix (ADR-0005).
 */
export async function loadSettings(home: string): Promise<LoadedSettings> {
  const file = path.join(home, SETTINGS_FILE);
  if (!existsSync(file)) return { settings: DEFAULT_SETTINGS };
  try {
    return { settings: settingsFrom(await loadTomlFile(file, SettingsFileSchema)) };
  } catch (error) {
    if (error instanceof AppError) return { settings: DEFAULT_SETTINGS, error };
    throw error;
  }
}

/** Parses settings text, for checking the shipped default file against the code. */
export function parseSettingsText(table: unknown): Settings {
  return settingsFrom(v.parse(SettingsFileSchema, table));
}
