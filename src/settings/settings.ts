// The global settings in your colony's settings file (FR-15.04, ADR-0004). The code's defaults are
// the same values the default file ships with (a test keeps them equal), so a missing file or key
// behaves exactly like the file as `init` wrote it.
import { existsSync } from 'node:fs';
import path from 'node:path';
import * as v from 'valibot';
import { AppError } from '../errors.js';
import { TOOL_LEVELS } from '../adapters/contract.js';
import { loadTomlFile } from '../files/toml.js';
import { EFFORTS } from '../lanes/effort.js';
import { DEFAULT_OWN_SETUP, OwnSetupSchema } from '../own/value.js';
import { COLONY_ENV, NEST_ENV, SETTINGS_FILE } from '../name.js';
import { RUNTIME_SETTINGS } from '../runtime/names.js';

/** One setting: its name in the code, what its value may be, and what holds when it isn't there. */
interface Key<N extends string, T> {
  is: 'key';
  name: N;
  schema: v.GenericSchema;
  fallback: T;
  /** What one of the file's units is in the code's. */
  unit?: number;
}
/** A setting with no default: left out when `has` says the file gives nothing. */
interface Maybe<N extends string, T> {
  is: 'maybe';
  name: N;
  schema: v.GenericSchema;
  has: (value: unknown) => boolean;
  type?: T;
}
/** A key of the file that another setting reads. */
interface Also {
  is: 'also';
  schema: v.GenericSchema;
}
type Entry = Key<string, unknown> | Maybe<string, unknown> | Also;
type Table = Readonly<Record<string, Entry>>;

const key = <const N extends string, S extends v.GenericSchema>(
  name: N,
  schema: S,
  fallback: v.InferOutput<S>,
): Key<N, v.InferOutput<S>> => ({ is: 'key', name, schema, fallback });
const maybe = <const N extends string, S extends v.GenericSchema>(
  name: N,
  schema: S,
  has: (value: unknown) => boolean = Boolean,
): Maybe<N, v.InferOutput<S>> => ({ is: 'maybe', name, schema, has });
const also = (schema: v.GenericSchema): Also => ({ is: 'also', schema });
/** A number the file gives in a larger unit than the code holds it in. */
const scaled =
  (unit: number) =>
  <const N extends string, D extends number | null>(
    name: N,
    fallback: D,
    schema: v.GenericSchema = positive,
  ): Key<N, number | D> => ({ is: 'key', name, schema, fallback, unit });

const seconds = scaled(1000);
const minutes = scaled(60_000);
const days = scaled(24 * 60 * 60_000);
const megabytes = scaled(1024 ** 2);
const gigabytes = scaled(1024 ** 3);

const UI_COLORS = ['auto', 'dark', 'light'] as const;

const positive = v.pipe(v.number(), v.minValue(0.001, 'must be more than 0'));
const count = v.pipe(v.number(), v.integer(), v.minValue(1, 'must be 1 or more'));
const share = v.pipe(v.number(), v.minValue(0), v.maxValue(1, 'is a share, 0 to 1'));
const notNegative = v.pipe(v.number(), v.minValue(0, "can't be negative"));
const whole = v.pipe(
  v.number(),
  v.integer('must be a whole number'),
  v.minValue(0, "can't be negative"),
);
const wholeOrNone = v.pipe(
  v.number(),
  v.integer('must be a whole number'),
  v.minValue(0, 'must be 0 or more'),
);
const flag = v.boolean();
const text = v.string();

/**
 * Every setting, once, as the settings file lays them out: the file's key, then the name in the
 * code, the value it takes and its default. The schema, the defaults and the reading come from
 * this; `defaults/settings.toml` says the same in words. A table's order is the order errors list
 * its keys in.
 */
const FILE = {
  /** How agents are started: "auto", "native" or a terminal manager's name (ADR-0019). */
  runtime: key(
    'runtime',
    v.picklist(
      RUNTIME_SETTINGS,
      `must be one of ${RUNTIME_SETTINGS.map((name) => `"${name}"`).join(', ')}`,
    ),
    'auto',
  ),
  /**
   * Quiet minutes after which a daemon that `assign` started stops itself; 0 is off (P30 point
   * 6). A daemon started with plain `daemon --detach` never idles out. Read into `daemon`.
   */
  daemon_idle_stop: key('idleStopMinutes', notNegative, 30),
  terminal_manager: {
    /** Labels added to every agent's terminal, `key=value` (P07 point 0.4). */
    labels: key(
      'labels',
      v.array(
        v.pipe(
          v.string(),
          v.regex(/^[A-Za-z0-9_.-]+=\S*$/, 'each label is key=value, e.g. "show=beside"'),
        ),
      ),
      [],
    ),
  },
  ledger: {
    busy_timeout_seconds: seconds('busyTimeoutMs', 15_000),
    /** Date-named snapshots kept in `ledger/backups/` (FR-12.24). */
    snapshots: key('snapshots', count, 14),
  },
  /** File history of runs in project folders without version control (ADR-0029 point 11). */
  history: {
    /**
     * Folders left out, by name at any depth, when the project's setup recipe names none:
     * dependency and build output folders.
     */
    skip_folders: key(
      'skipFolders',
      v.array(
        v.pipe(
          v.string(),
          v.regex(/^[^\\/]+$/, 'each is a folder name, e.g. "node_modules", with no slashes'),
        ),
      ),
      [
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
    ),
    /** Files bigger than this are listed but not copied, so they can't be undone. */
    max_file_mb: megabytes('maxFileBytes', 5 * 1024 ** 2),
  },
  logs: { full_log_days: key('fullLogDays', count, 30) },
  modifications: {
    /** Failures in a row before a modification is rolled back (ADR-0010). */
    rollback_after: key('rollbackAfter', count, 3),
    /** A call into the modification host times out after this long, unless a part asks for longer. */
    call_timeout_seconds: seconds('callTimeoutMs', 10_000),
  },
  runs: {
    /** The effort of a run whose starter names none (FR-08.23). */
    effort: key('effort', v.picklist(EFFORTS, `must be one of ${EFFORTS.join(', ')}`), 'medium'),
    /**
     * The tool level of a run whose task and person name none (P22): `full` is the tool's own
     * tools, each lower level gives fewer.
     */
    tools: key(
      'tools',
      v.picklist(TOOL_LEVELS, `must be one of ${TOOL_LEVELS.join(', ')}`),
      'full',
    ),
    /** Variables every agent process gets from yours (ADR-0012); names not set are skipped. */
    base_environment: key('baseEnvironment', v.array(text), [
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
    ]),
    /** Names added to `base_environment`. */
    extra_environment: also(v.array(text)),
    /** New runs started per minute at most on each agent tool (FR-11.05, ADR-0027). */
    tool_start_rate: key('toolStartRate', positive, 10),
    /** Times a run is asked again for a valid report before it counts as stuck (ADR-0025). */
    report_redos: key(
      'reportRedos',
      v.pipe(v.number(), v.integer(), v.minValue(0, "can't be negative")),
      1,
    ),
    /** A turn's time limit (ADR-0020). */
    turn_minutes: minutes('turnTimeoutMs', 60 * 60_000),
    /** A test task's turn's time limit. */
    check_turn_seconds: seconds('checkTurnTimeoutMs', 180_000),
    /** No output by then and the tool counts as not started: an adapter failure (ADR-0017). */
    start_timeout_seconds: seconds('startTimeoutMs', 60_000),
    /** Runs of a task ending `interrupted` in a row that send it to its assigner (ADR-0022). */
    interruptions_in_a_row: key('interruptionsInARow', count, 2),
    /**
     * `failed` reports of a task on one lane at one effort after which its assigner is told to
     * move it up: a higher effort or a stronger lane (FR-13.02); the harness never does it itself.
     */
    failures_to_move_up: key('failuresToMoveUp', count, 2),
    /**
     * Another company's equal models may take over; `false` keeps work with its own company.
     * A person's `person.toml` and `assign --fallback` win over it.
     */
    fallback_any_vendor: key('fallbackAnyVendor', flag, true),
    /** What takes over where nothing nearer names it; none written means any equal model. */
    fallback: maybe(
      'fallback',
      v.union([v.string(), v.array(v.string())], 'must be a list of models, a group or "none"'),
      (value) => value !== undefined,
    ),
    /** A run may go on for money once a plan is used up; the nearest `paid_use` wins. */
    paid_use: key('paidUse', flag, false),
    /** What of your agent tools' setup a run gets; the nearest `own_setup` wins. */
    own_setup: key('ownSetup', OwnSetupSchema, DEFAULT_OWN_SETUP),
  },
  daemon: {
    /** The daemon's interval when nothing wakes it sooner (ADR-0026). */
    cycle_seconds: seconds('cycleMs', 15_000),
    /** How long events for one goal are collected before waking whoever handles them (FR-11.15). */
    wake_window_seconds: seconds('wakeWindowMs', 60_000, notNegative),
    /** Awake time without action before a run counts as quiet and its assigner is told (FR-11.23). */
    quiet_minutes: minutes('quietMs', 10 * 60_000),
    /** Times the quiet threshold after which a quiet run is stopped, `stuck` (ADR-0021). */
    quiet_stop_times: key(
      'quietStopTimes',
      v.pipe(v.number(), v.minValue(1, 'must be 1 or more')),
      3,
    ),
  },
  /** When a helper's run looks odd, so whoever started it is told. */
  watch: {
    /** Whether anyone is told at all. */
    enabled: key('enabled', flag, true),
    /** How long one command may run. */
    command_minutes: minutes('commandMs', 5 * 60_000),
    /** Times the same command, or the same error, comes before it counts. */
    repeat_times: key(
      'repeatTimes',
      v.pipe(v.number(), v.integer('must be a whole number'), v.minValue(2, 'must be 2 or more')),
      3,
    ),
    /** How long a repeated command takes, at least, to count. */
    repeat_min_seconds: seconds('repeatMinMs', 30_000),
    /** Times its expected time, or its siblings', a run may take. */
    expected_times: key('expectedTimes', v.pipe(v.number(), v.minValue(1, 'must be 1 or more')), 2),
    /** How long whoever was told has to react. */
    react_minutes: minutes('reactMs', 5 * 60_000),
    /** Messages two agents may send each other with no task, report or file change; 0 for no limit. */
    talk_turns: key('talkTurns', wholeOrNone, 20),
  },
  /** How long `ask` waits for the answers. */
  ask: { timeout_minutes: minutes('timeoutMs', 5 * 60_000) },
  /** The computer doesn't go to sleep while a job of the backlog can run, on mains power. */
  later: { keep_awake: key('keepAwake', flag, false) },
  on: {
    /** Tokens past which the conversation of a person that is on starts anew from its note; 0: never. */
    renew_tokens: key('renewTokens', wholeOrNone, 100_000),
    /** Whether one an agent turned on for a goal turns off when the goal ends. */
    ends_with_goal: key('endsWithGoal', flag, true),
    /** How long one that finds work by itself waits after it found none. */
    look_again_minutes: minutes('lookAgainMs', 60 * 60_000),
  },
  messages: {
    /** Times an item is handed out before it counts as failed and its sender is told (FR-10.15). */
    delivery_attempts: key('deliveryAttempts', count, 3),
  },
  quota: {
    /**
     * Minutes between checks for a used-up pool's reset when nothing says when (ADR-0030 point 6):
     * each failed check waits the next, the last one repeating.
     */
    reset_check_minutes: key(
      'resetCheckMinutes',
      v.pipe(v.array(positive), v.minLength(1, "can't be empty")),
      [5, 15, 30, 60],
    ),
    /**
     * Minutes after which a tool's latest window report counts as old, and the daemon (or
     * `status`) checks its limits again, with no model call where the tool allows it (P32,
     * ADR-0030 point 13).
     */
    refresh_minutes: key('refreshMinutes', positive, 5),
    /**
     * Minutes after which a tool that tells its limits only in a turn gets a one-word check turn
     * on its cheapest lane, while the fleet is on (P32, ADR-0030 point 13).
     */
    turn_check_minutes: key('turnCheckMinutes', positive, 30),
    /**
     * How many solutions in a row, each from a new observation, must agree before a learned window
     * size, lane weight or period is written (ADR-0030 point 4).
     */
    learn_after: key('learnAfter', count, 2),
    /** How close they must be, as a share of the larger (0.25: within 25%). */
    learn_tolerance: key('learnTolerance', share, 0.25),
  },
  scorecard: {
    /**
     * Passes in a row that make an effort the one shown for a kind of task on a lane (FR-13.14):
     * the lowest effort whose last this many tasks all passed.
     */
    streak: key('streak', count, 3),
    /**
     * Final tasks of a kind on a lane in the last 60 days before the scorecard corrects the lane's
     * strengths for it (FR-13.16).
     */
    min_tasks: key('minTasks', count, 5),
    /** A pass rate at or above this adds the kind to the lane's strengths (0.8: 80%). */
    strong_pass: key('strongPass', share, 0.8),
    /** A pass rate below this removes it, when it's listed (0.5: 50%). */
    weak_pass: key('weakPass', share, 0.5),
  },
  checkup: {
    /** How often agents and flows are looked over, in days; 0 turns the check-up off. */
    every_days: key(
      'everyDays',
      v.pipe(v.number(), v.integer(), v.minValue(0, "can't be negative")),
      30,
    ),
    /** Jobs with a result on each of two models before a measured suggestion. */
    jobs: key('jobs', count, 8),
    /** Days without a start after which an agent or flow is noted. */
    unused_days: key('unusedDays', count, 60),
  },
  polling: {
    /** How often the built-in `repos` trigger looks for new commits (ADR-0026). */
    repos_seconds: seconds('reposMs', 120_000),
    /** How often the built-in `pull-requests` trigger looks at open pull requests. */
    pull_requests_seconds: seconds('pullRequestsMs', 120_000),
  },
  disk: {
    /** Build output untouched this long is stale, and the cleanup job deletes it (ADR-0013 §8). */
    stale_output_days: days('staleOutputMs', 7 * 24 * 60 * 60_000),
    /** What a flow run's steps printed or were given as files is kept this long after it ended. */
    flow_files_days: days('flowFilesMs', 30 * 24 * 60 * 60_000),
    /** Tries at removing a final task's worktree before it's left to the cleanup job. */
    remove_tries: key('removeTries', count, 3),
    /** The total disk budget for `work/` and `browser/_tmp/`, in bytes; none unless set (§9). */
    disk_budget_gb: gigabytes('budgetBytes', null),
  },
  context: {
    /** A person's start-up context past this many tokens makes doctor warn (ADR-0008 point 8). */
    soft_limit_tokens: key('softLimitTokens', count, 30_000),
    /** The most lines the list of notes an agent may open has at its start (FR-01.12). */
    list_lines: key('listLines', count, 30),
    /** A rules file past this many tokens is named by doctor. */
    long_file_tokens: key('longFileTokens', count, 2_000),
  },
  sync: {
    /** How many days back a folder's first sync reads its agent tools' sessions (ADR-0034 point 2). */
    first_days: key('firstDays', count, 90),
    /** The most sessions one sync reads, the newest (and the hint's) first (ADR-0034 point 2). */
    max_sessions: key('maxSessions', count, 20),
    /** The most tokens one sync reads, all its sources together (ADR-0034 point 2). */
    budget_tokens: key('budgetTokens', count, 200_000),
    /** The one lane a sync reads on; unset: the cheapest ready lane of the project's last session's vendor. */
    lane: maybe('lane', text),
    /** Each tool's history read only on a lane of its own vendor, instead of one lane for all. */
    per_vendor: key('perVendor', flag, false),
  },
  /** The groups of equal models you wrote; each replaces the shipped one of its name. */
  similar: key(
    'similar',
    v.record(v.string(), v.array(v.string(), 'must be a list of models')),
    {},
  ),
  /** Whether a session that starts work with no UI open for its project opens the UI by itself (P38 point 7, P46 point 5). */
  ui_auto_open: key('uiAutoOpen', flag, true),
  /** Whether a session is told of the questions that went to it, typed into its terminal and as a banner (P42 point 4, P46 point 3). */
  deliver_questions: key('deliverQuestions', flag, true),
  /** How often at most a session is reminded of a question it was told and that still waits (P65); 0 never. */
  remind_minutes: minutes('remindMs', 30 * 60_000, notNegative),
  /** Whether the daemon asks npm for a new antctl version once a day and commands tell of it (P53). */
  update_check: key('updateCheck', flag, true),
  /** Flows written as scripts (P74): steps of one run at once, changes of its plan while it runs, and who decides on those. */
  flows: {
    at_once: key('atOnce', whole, 6),
    max_changes: key('maxChanges', whole, 3),
    lead: maybe('lead', text),
  },
  ui: {
    /** Lines of scrollback the daemon keeps for each live terminal (ADR-0032 point 1). */
    scrollback: key('scrollback', whole, 5_000),
    /**
     * How often an open UI reads its data again when the ledger hasn't moved, for values that
     * change with time (ADR-0033 point 6).
     */
    refresh_seconds: seconds('refreshMs', 5_000),
    /** The UI's colours: for a dark or a light background; `auto` asks your terminal. */
    colors: key('colors', v.picklist(UI_COLORS, `must be one of ${UI_COLORS.join(', ')}`), 'auto'),
  },
};

/** The names and values a table of the file gives the code. */
type Read<G> = {
  [E in G[keyof G] as E extends Key<infer N, unknown> ? N : never]: E extends Key<string, infer T>
    ? T
    : never;
} & {
  [E in G[keyof G] as E extends Maybe<infer N, unknown> ? N : never]?: E extends Maybe<
    string,
    infer T
  >
    ? T
    : never;
};

type File = typeof FILE;
/** The file's keys that are tables, not settings. */
type Tables = {
  [K in keyof File as File[K] extends { is: string } ? never : K]: Read<File[K]>;
};
type Top = Read<{
  [K in keyof File as File[K] extends { is: string } ? K : never]: File[K];
}>;

/** The values this app reads from the settings file, in the units the code uses. */
export type Settings = Omit<Top, 'idleStopMinutes'> &
  Omit<Tables, 'terminal_manager' | 'daemon'> & {
    terminalManager: Tables['terminal_manager'];
    daemon: Tables['daemon'] & Pick<Top, 'idleStopMinutes'>;
  };

const isEntry = (one: Entry | Table): one is Entry => 'is' in one;

const tableSchema = (table: Table) =>
  v.object(
    Object.fromEntries(Object.entries(table).map(([name, one]) => [name, v.optional(one.schema)])),
  );

/**
 * The keys this app reads; every one optional, unknown keys left alone (other plans read them).
 * A key that's there must have the right type.
 */
export const SettingsFileSchema = v.object(
  Object.fromEntries(
    Object.entries(FILE as Record<string, Entry | Table>).map(([name, one]) => [
      name,
      v.optional(isEntry(one) ? one.schema : tableSchema(one)),
    ]),
  ),
);

export type SettingsFile = v.InferOutput<typeof SettingsFileSchema>;

function readTable(table: Table, given: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, one] of Object.entries(table)) {
    const value = given[name];
    if (one.is === 'maybe') {
      if (one.has(value)) out[one.name] = value;
    } else if (one.is === 'key') {
      out[one.name] =
        value === undefined
          ? one.fallback
          : one.unit === undefined
            ? value
            : Math.round((value as number) * one.unit);
    }
  }
  return out;
}

/** The settings from parsed file content, each missing key at its default. */
export function settingsFrom(file: SettingsFile): Settings {
  const given = file as Record<string, Record<string, unknown> | undefined>;
  const entries = Object.entries(FILE as Record<string, Entry | Table>);
  const top: Table = Object.fromEntries(
    entries.filter((pair): pair is [string, Entry] => isEntry(pair[1])),
  );
  const tables: Record<string, Record<string, unknown>> = {};
  for (const [name, one] of entries) {
    if (!isEntry(one)) tables[name] = readTable(one, given[name]);
  }
  const { idleStopMinutes, ...rest } = readTable(top, given);
  const { terminal_manager: terminalManager, daemon, runs, ...others } = tables;
  const extra = (given.runs?.extra_environment ?? []) as string[];
  return {
    ...rest,
    ...others,
    terminalManager,
    daemon: { ...daemon, idleStopMinutes },
    runs: { ...runs, baseEnvironment: [...(runs!.baseEnvironment as string[]), ...extra] },
  } as unknown as Settings;
}

/** The defaults, equal to `defaults/settings.toml`. */
export const DEFAULT_SETTINGS: Settings = settingsFrom({});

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
