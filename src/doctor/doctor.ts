// `doctor`'s checks of the runtime, your colony and the ledger (FR-15.12, FR-15.13; ADR-0028). They
// change nothing: the ledger is opened only to look (no migration, no checkpoint row, no snapshot),
// and the write test leaves no file behind. The agent-tool checks and lane states are in
// cli/doctor.ts, since they need the modification host.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync, statfsSync } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { coreCaller } from '../cli/caller.js';
import { describeProblem } from '../cli/ledger.js';
import { BRIEF_FILE, templateProblem } from '../briefs/template.js';
import { AppError } from '../errors.js';
import { LEDGER_DIR, homeIsSetUp, ledgerFile, nestDir } from '../home/home.js';
import { openLedger, type Ledger } from '../ledger/ledger.js';
import { dueFullLogs, sizeText } from '../runs/prune.js';
import { DEFAULT_SETTINGS } from '../settings/settings.js';
import { COLONY_ENV, COMMAND, LEDGER_FILE, NEST_ENV, PRODUCT_NAME } from '../name.js';
import { MIN_NODE, RECOMMENDED_NODE, nodeMajor } from '../node-version.js';
import { appVersion } from '../app.js';
import { newerVersion, readUpdateState, UPDATE_COMMAND } from '../update/update.js';
import { folderLocation, realLocationDeps, type LocationDeps } from './location.js';

/**
 * `note` is a finding you can't act on (an optional tool not installed, a Node older than
 * recommended, a quirk of a tool): shown only with `doctor --verbose` (P30 point 4).
 */
export type Level = 'ok' | 'info' | 'note' | 'warning' | 'problem';

/** One result: `ok` says what was checked; a warning or problem says how to fix it. */
export interface Finding {
  check:
    | 'node'
    | 'version'
    | 'folder'
    | 'location'
    | 'ledger'
    | 'busy'
    | 'disk'
    | 'settings'
    | 'brief'
    | 'agent-tool'
    | 'tool-history'
    | 'lanes'
    | 'runtime'
    | 'terminals'
    | 'credentials'
    | 'git'
    | 'stores'
    | 'knowledge'
    | 'browser'
    | 'logs'
    | 'examples'
    | 'procedures'
    | 'mods';
  /** The agent tool (its adapter) an agent-tool finding is about. */
  tool?: string;
  level: Level;
  message: string;
  fix?: string;
  /** True when `init` must not create your colony here (ADR-0028). */
  blocksInit?: boolean;
}

/** Less free disk than this is a warning (may change). */
export const LOW_DISK_BYTES = 1024 ** 3;
/** Busy retries in this many days are reported (may change). */
export const BUSY_DAYS = 7;

export interface DoctorOptions {
  /** Your colony (absolute). */
  home: string;
  env: NodeJS.ProcessEnv;
  homedir: string;
  /** For `init` step 1: a folder or ledger that doesn't exist yet isn't a problem. */
  forInit?: boolean;
  nodeVersion?: string;
  location?: LocationDeps;
  /** Free bytes on the disk holding `dir`. */
  freeBytes?: (dir: string) => number;
  now?: number;
  /** From your settings file (ADR-0028). */
  busyTimeoutMs?: number;
  /** `update_check` from your settings file (P53). */
  updateCheck?: boolean;
  /** The installed version; the package's by default. */
  installedVersion?: string;
  /** `[logs] full_log_days` from your settings file (FR-12.08). */
  fullLogDays?: number;
}

const NODE_URL = 'https://nodejs.org';

export function checkNode(version: string): Finding {
  const shown = version.replace(/^v/, '');
  const major = nodeMajor(version);
  if (major < MIN_NODE) {
    return {
      check: 'node',
      level: 'problem',
      message: `Node ${shown} is too old: ${PRODUCT_NAME} needs Node ${MIN_NODE} or later (Node ${RECOMMENDED_NODE} recommended)`,
      fix: `install Node ${RECOMMENDED_NODE} from ${NODE_URL}`,
    };
  }
  if (major < RECOMMENDED_NODE) {
    return {
      check: 'node',
      level: 'note',
      message: `Node ${shown} works, but Node ${RECOMMENDED_NODE} is recommended`,
      fix: `install Node ${RECOMMENDED_NODE} from ${NODE_URL} when you can`,
    };
  }
  // A newer Node than the one tested is still fine: nothing to do about it (P30 point 4).
  if (major > RECOMMENDED_NODE) {
    return {
      check: 'node',
      level: 'note',
      message: `Node ${shown} is newer than the Node ${RECOMMENDED_NODE} ${PRODUCT_NAME} is tested on`,
    };
  }
  return { check: 'node', level: 'ok', message: `Node ${shown}` };
}

/**
 * The installed version and the latest the background helper found on npm (P53 decision 5), read
 * from the nest's file only: no network call. A newer one is `info`, never a warning or problem.
 */
export function checkVersion(options: DoctorOptions): Finding {
  const installed = options.installedVersion ?? appVersion();
  const mine = `${PRODUCT_NAME} ${installed}`;
  if (options.updateCheck === false) {
    return { check: 'version', level: 'ok', message: `${mine} (update check off)` };
  }
  const state = readUpdateState(nestDir(options.env, options.homedir));
  if (state.latest === undefined) {
    return { check: 'version', level: 'ok', message: `${mine} (latest not checked yet)` };
  }
  const newer = newerVersion(installed, state.latest);
  if (newer !== undefined) {
    return {
      check: 'version',
      level: 'info',
      message: `${mine} (latest ${newer})`,
      fix: `update with \`${UPDATE_COMMAND}\``,
    };
  }
  return { check: 'version', level: 'ok', message: `${mine} (the latest)` };
}

/** The part of `dir` that exists: itself, or its nearest existing parent. */
function nearestExisting(dir: string): string {
  let existing = dir;
  while (!existsSync(existing) && path.dirname(existing) !== existing) {
    existing = path.dirname(existing);
  }
  return existing;
}

/** Writes and removes a temp file named like a safe write's, which file history skips. */
async function canWrite(dir: string): Promise<boolean> {
  const probe = path.join(dir, `.doctor.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    const handle = await open(probe, 'wx');
    await handle.close();
    await unlink(probe);
    return true;
  } catch {
    return false;
  }
}

const OTHER_FOLDER = `pick a colony in a local folder that isn't synced, with --colony or ${COLONY_ENV}, or move the nest with ${NEST_ENV}`;

async function checkFolder(options: DoctorOptions): Promise<Finding[]> {
  const { home } = options;
  const stat = statSync(home, { throwIfNoEntry: false });
  if (!stat) {
    return [
      options.forInit
        ? { check: 'folder', level: 'ok', message: `${home} doesn't exist yet: init creates it` }
        : {
            check: 'folder',
            // Not an error: other commands and `doctor` set a default folder up first (P30 point 4).
            level: 'info',
            message: `not set up yet: no colony at ${home}`,
            fix: `run \`${COMMAND} init\` to create it`,
          },
    ];
  }
  if (!stat.isDirectory()) {
    return [
      {
        check: 'folder',
        level: 'problem',
        message: `${home} is a file, not a folder`,
        fix: `move it away, or pick another colony with --colony or ${COLONY_ENV}`,
        blocksInit: true,
      },
    ];
  }
  if (!(await canWrite(home))) {
    return [
      {
        check: 'folder',
        level: 'problem',
        message: `can't write in ${home}`,
        fix: 'give your user write access to it, or pick another colony with --colony',
        blocksInit: true,
      },
    ];
  }
  if (!options.forInit && !homeIsSetUp(home)) {
    return [
      {
        check: 'folder',
        level: 'info',
        message: `${home} isn't set up as a colony yet`,
        fix: `run \`${COMMAND} init\``,
      },
    ];
  }
  return [{ check: 'folder', level: 'ok', message: `colony ${home}, writable` }];
}

async function checkLocation(options: DoctorOptions): Promise<Finding[]> {
  const deps = options.location ?? realLocationDeps(options.env, options.homedir);
  const where = await folderLocation(options.home, deps);
  const findings: Finding[] = [];
  if (where.network) {
    findings.push({
      check: 'location',
      level: 'problem',
      message: `your colony is on the network (${where.network}): the ledger needs a local disk`,
      fix: OTHER_FOLDER,
      blocksInit: true,
    });
  }
  if (where.synced) {
    findings.push({
      check: 'location',
      level: 'problem',
      message: `your colony is inside a folder ${where.synced.provider} syncs (${where.synced.root}): sync tools can corrupt the ledger`,
      fix: OTHER_FOLDER,
      blocksInit: true,
    });
  }
  if (where.unsure.length > 0) {
    findings.push({
      check: 'location',
      level: 'warning',
      message: `couldn't check ${where.unsure.join(' or ')} of your colony`,
      fix: 'make sure it is on a local disk',
    });
  }
  if (findings.length === 0) {
    findings.push({ check: 'location', level: 'ok', message: 'on a local disk, not synced' });
  }
  return findings;
}

function megabytes(bytes: number): string {
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

/** Busy retries logged in `ledger/logs/ledger.log` since `since` (ADR-0028). */
export function busyRetriesSince(logText: string, since: number): number {
  let count = 0;
  for (const line of logText.split('\n')) {
    const match = /^(\S+) pid \d+ busy retry /.exec(line);
    if (match && Date.parse(match[1]!) >= since) count++;
  }
  return count;
}

async function checkLedger(options: DoctorOptions): Promise<Finding[]> {
  const file = ledgerFile(options.home);
  if (!existsSync(file)) {
    if (options.forInit) {
      return [{ check: 'ledger', level: 'ok', message: 'no ledger yet: init creates it' }];
    }
    return [
      {
        check: 'ledger',
        level: 'info',
        message: `no ledger at ${LEDGER_DIR}/${LEDGER_FILE} yet`,
        fix: `run \`${COMMAND} init\` to create an empty one`,
      },
    ];
  }
  const findings: Finding[] = [];
  let ledger;
  try {
    ledger = await openLedger(file, {
      caller: coreCaller(),
      inspect: true,
      busyTimeoutMs: options.busyTimeoutMs,
    });
  } catch (error) {
    const fix = error instanceof AppError ? error.fix : undefined;
    return [
      {
        check: 'ledger',
        level: 'problem',
        message: `the ledger doesn't open: ${error instanceof Error ? error.message : String(error)}`,
        fix: fix ?? `restore a snapshot with \`${COMMAND} ledger restore <date>\``,
      },
    ];
  }
  try {
    const { version, latest } = ledger.schema;
    if (version < latest) {
      findings.push({
        check: 'ledger',
        level: 'warning',
        message: `the ledger's schema is version ${version}, this app's is ${latest}`,
        fix: `the next command that opens it updates it, e.g. \`${COMMAND} ledger\``,
      });
    }
    // The whole chain, as at daemon start (FR-12.14); no checkpoint row is written.
    const result = await ledger.verify({ full: true, checkpoint: false });
    const rows = result.chains.reduce((sum, chain) => sum + chain.rows, 0);
    const size = statSync(file).size;
    if (result.firstBad) {
      findings.push({
        check: 'ledger',
        level: 'problem',
        message: `the ledger's checksum chain is broken: ${describeProblem(ledger, result.firstBad)}`,
        fix: `look at it with \`${COMMAND} ledger verify --full\`; to accept the ledger as it is now, run \`${COMMAND} ledger reanchor --reason "<why>"\``,
      });
    } else {
      findings.push({
        check: 'ledger',
        level: 'ok',
        message: `ledger schema ${version}, ${rows} rows, checksum chain verified in full, ${megabytes(size)}`,
      });
    }
    const total = Number((await ledger.meta()).busy_retries ?? 0);
    const now = options.now ?? Date.now();
    let logText = '';
    try {
      logText = readFileSync(path.join(path.dirname(file), 'logs', 'ledger.log'), 'utf8');
    } catch {
      // No log yet: nothing was ever slow or busy.
    }
    const recent = busyRetriesSince(logText, now - BUSY_DAYS * 86_400_000);
    findings.push(
      recent > 0
        ? {
            check: 'busy',
            level: 'warning',
            message: `${recent} busy retries on the ledger in the last ${BUSY_DAYS} days (${total} in all): a write waited out the busy timeout`,
            fix: `see ${LEDGER_DIR}/logs/ledger.log for when; if it keeps happening, find what holds the ledger so long`,
          }
        : {
            check: 'busy',
            level: 'ok',
            message: `no busy retries on the ledger in the last ${BUSY_DAYS} days (${total} in all)`,
          },
    );
    findings.push(await checkLogs(options, ledger));
  } finally {
    await ledger.close();
  }
  return findings;
}

/**
 * Full logs past `[logs] full_log_days` (FR-12.08, P11 point 0.11): the daemon deletes them once a
 * day; with it off, how many are due and their size, and that `init` deletes them.
 */
async function checkLogs(options: DoctorOptions, ledger: Ledger): Promise<Finding> {
  const days = options.fullLogDays ?? DEFAULT_SETTINGS.logs.fullLogDays;
  const daemon = await ledger.daemon();
  if (daemon && (await ledger.holderAlive(daemon.holder))) {
    return {
      check: 'logs',
      level: 'ok',
      message: `full logs: the daemon deletes those older than ${days} days once a day`,
    };
  }
  const due = dueFullLogs(options.home, days, options.now ?? Date.now());
  if (due.files.length === 0) {
    return { check: 'logs', level: 'ok', message: `full logs: none older than ${days} days` };
  }
  return {
    check: 'logs',
    level: 'warning',
    message: `${due.files.length} full log(s) older than ${days} days (${sizeText(due.bytes)}) are due to be deleted, and the daemon is off`,
    fix: `\`${COMMAND} init\` deletes them, or the daemon once it runs`,
  };
}

function checkDisk(options: DoctorOptions): Finding {
  const dir = nearestExisting(options.home);
  const freeBytes =
    options.freeBytes ??
    ((at: string) => {
      const stats = statfsSync(at);
      return stats.bavail * stats.bsize;
    });
  let free: number;
  try {
    free = freeBytes(dir);
  } catch {
    return {
      check: 'disk',
      level: 'warning',
      message: `couldn't read the free space on the disk of ${dir}`,
      fix: 'make sure it has at least a few GB free',
    };
  }
  const shown = `${(free / 1024 ** 3).toFixed(1)} GB free`;
  if (free < LOW_DISK_BYTES) {
    return {
      check: 'disk',
      level: 'warning',
      message: `only ${shown} on the disk of your colony`,
      fix: 'free some space: the ledger, its snapshots and worktrees grow',
    };
  }
  return { check: 'disk', level: 'ok', message: `disk: ${shown}` };
}

/**
 * The brief template (FR-10.01, P06 phase 3): a missing `brief.md`, or one with no `##` heading,
 * leaves every brief without its parts. `init` writes a missing one.
 */
async function checkBrief(options: DoctorOptions): Promise<Finding> {
  const file = path.join(options.home, BRIEF_FILE);
  if (options.forInit && !existsSync(file)) {
    return {
      check: 'brief',
      level: 'ok',
      message: `${BRIEF_FILE} doesn't exist yet: init writes it`,
    };
  }
  const problem = await templateProblem(options.home);
  if (!problem) return { check: 'brief', level: 'ok', message: `${BRIEF_FILE} has its parts` };
  return {
    check: 'brief',
    level: 'problem',
    message: problem.message,
    ...(problem.fix ? { fix: problem.fix } : {}),
  };
}

/** Every check of this plan's part of doctor, in order. Changes nothing (FR-15.13). */
export async function runDoctor(options: DoctorOptions): Promise<Finding[]> {
  const findings: Finding[] = [
    checkNode(options.nodeVersion ?? process.versions.node),
    checkVersion(options),
  ];
  const folder = await checkFolder(options);
  findings.push(...folder);
  findings.push(...(await checkLocation(options)));
  const usable = folder.every((finding) => finding.level === 'ok');
  if (usable && (options.forInit || homeIsSetUp(options.home))) {
    findings.push(...(await checkLedger(options)));
  }
  if (usable && homeIsSetUp(options.home)) findings.push(await checkBrief(options));
  findings.push(checkDisk(options));
  return findings;
}

/** One finding as a line: what was found, then how to fix it. */
export function findingLine(finding: Finding): string {
  const text = finding.fix ? `${finding.message}; ${finding.fix}` : finding.message;
  return `${finding.level.padEnd(7)}  ${text}`;
}
