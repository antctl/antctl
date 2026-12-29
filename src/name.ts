// Every string derived from the product name, antctl, so the name lives in one place.

/** The name shown to people in messages: lowercase everywhere, as the command is. */
export const PRODUCT_NAME = 'antctl';

/** The command people type, and the package's `bin` entry. */
export const COMMAND = 'antctl';

/** The name in two parts, as the logo's wordmark colours it: the first plain, the second in the brand green. */
export const WORDMARK = ['ant', 'ctl'] as const;

/** The npm package name (ADR-0003). Kept in sync with package.json by a test. */
export const PACKAGE_NAME = 'antctl';

/** The nest: your per-user antctl folder, under your home folder (ADR-0004). */
export const NEST_FOLDER = '.antctl';

/** The nest's folder of colonies, each one fleet with its own folder, ledger and daemon. */
export const COLONIES_FOLDER = 'colonies';

/** The colony used when none is named: `<nest>/colonies/main/`. */
export const DEFAULT_COLONY = 'main';

/** The list of colonies you've opened, in the nest (FR-15.21, ADR-0033 point 7). */
export const COLONIES_FILE = 'colonies.toml';

/** Prefix of every environment variable antctl reads or sets. */
export const ENV_PREFIX = 'ANTCTL_';

/** Prefix of run tokens (ADR-0023). */
export const TOKEN_PREFIX = 'ant_';

/** The global settings file at the root of a colony (FR-15.04). */
export const SETTINGS_FILE = `${COMMAND}.toml`;

/** Environment variable naming the nest itself, instead of `~/.antctl` (ADR-0004; tests set it). */
export const NEST_ENV = `${ENV_PREFIX}HOME`;

/**
 * Set by antctl's own tests so their throwaway colonies don't wait for the disk; it counts only for
 * a nest and a ledger in the system's temp folder (`synchronousMode`, ledger/db.ts).
 */
export const NO_DISK_WAIT_ENV = `${ENV_PREFIX}TEST_NO_DISK_WAIT`;

/** Environment variable naming the colony, by name or path, as `--colony` does (ADR-0004). */
export const COLONY_ENV = `${ENV_PREFIX}COLONY`;

/** Set to 1, `assign` doesn't start the daemon when none runs (P19 point 13; for tests that spawn the CLI). */
export const NO_AUTO_DAEMON_ENV = `${ENV_PREFIX}NO_AUTO_DAEMON`;

/** Environment variable carrying a run's token (ADR-0023). */
export const RUN_TOKEN_ENV = `${ENV_PREFIX}RUN_TOKEN`;

/** The ledger's file name inside a colony's `ledger/` folder (ADR-0028). */
export const LEDGER_FILE = `${COMMAND}.db`;

/** Environment variable naming the local pipe that serves a run's `antctl` calls (ADR-0012). */
export const PIPE_ENV = `${ENV_PREFIX}PIPE`;

/** A run's own task id, so it can give out parts of it (`assign --part-of`). */
export const TASK_ENV = `${ENV_PREFIX}TASK`;

/** Environment variable naming a task's outputs folder, `outputs/<task>/` (ADR-0020, FR-12.18). */
export const OUTPUTS_ENV = `${ENV_PREFIX}OUTPUTS`;

/** The start of every local pipe or socket name antctl opens (ADR-0012). */
export const PIPE_PREFIX = COMMAND;

/** Environment variable carrying a launcher's one-time handle into a terminal (ADR-0020). */
export const LAUNCH_HANDLE_ENV = `${ENV_PREFIX}LAUNCH_HANDLE`;

/** The start of every agent terminal's name under a terminal manager (ADR-0019): `ac-ana-1234abcd`. */
export const TERMINAL_PREFIX = 'ac';

/** The label naming the colony an agent terminal belongs to (ADR-0019): `antctl=<8 hex>`. */
export const TERMINAL_LABEL = COMMAND;

/** The start of every credential's name in the OS credential store (ADR-0012): `antctl:<name>`. */
export const CREDENTIAL_TARGET_PREFIX = `${COMMAND}:`;

/** The folder in your OS's local app data that holds antctl's own machine files (ADR-0012). */
export const LOCAL_DATA_FOLDER = COMMAND;

/** The start of every branch a worktree is made on (ADR-0013 §4): `antctl/<agent>/<task8>`. */
export const BRANCH_PREFIX = COMMAND;

/** Environment variable naming the folder holding a flow `cmd` step's `gets`, one file per name (P26 point 7). */
export const GETS_DIR_ENV = `${ENV_PREFIX}GETS_DIR`;
