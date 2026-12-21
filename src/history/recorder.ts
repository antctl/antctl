// The file-history recorder (ADR-0029, FR-12.09–FR-12.13): finds what changed in your colony since
// the ledger last recorded it, and records each new, changed or deleted file as a history row.
import { hash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { outsideCaller } from '../cli/caller.js';
import { AppError } from '../errors.js';
import { LEDGER_DIR } from '../home/home.js';
import { recordMismatches } from '../limits/copies.js';
import { HISTORY_DIR, isProjectPath } from './store.js';
import { coversFile } from './writes.js';
import {
  FILE_CHANGED,
  LEASES,
  type FileChange,
  type FileLatest,
  type Ledger,
  type RecordedFile,
} from '../ledger/ledger.js';

/**
 * Top-level folders file history leaves out (FR-12.12): worktrees, the browser profile, the ledger
 * with its backups and logs, runs, modification state, task outputs, and file history's own store
 * of project files. Kept here, in the harness, not in a file in your colony.
 */
export const LEFT_OUT: readonly string[] = [
  'browser',
  'work',
  LEDGER_DIR,
  'runs',
  'mods-state',
  'outputs',
  HISTORY_DIR,
];

/** Temp files of a safe write in progress (src/files/write.ts): never a change of their own. */
const WRITE_TEMP = /^\..+\.\d+\.[0-9a-f]{8}\.tmp$/;

/** Records at most this many changes per transaction (may change). */
const BATCH = 200;

interface Seen {
  path: string;
  abs: string;
  size: number;
  mtimeMs: number;
}

/**
 * True for a path (relative, forward slashes) inside a left-out folder, and for a project
 * folder's file, which isn't in your colony (P16 phase 2).
 */
export function isLeftOut(relative: string): boolean {
  const top = relative.split('/')[0] ?? '';
  return LEFT_OUT.includes(top) || isProjectPath(relative);
}

/** Every regular file in your colony outside the left-out folders. Links aren't followed. */
async function scan(home: string): Promise<Map<string, Seen>> {
  const seen = new Map<string, Seen>();
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (prefix === '' && LEFT_OUT.includes(entry.name)) continue;
        await walk(abs, relative);
      } else if (entry.isFile() && !WRITE_TEMP.test(entry.name)) {
        const stat = await lstat(abs).catch(() => undefined);
        if (stat?.isFile())
          seen.set(relative, { path: relative, abs, size: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
  };
  await walk(home, '');
  return seen;
}

/** A file's bytes as text: UTF-8 with no NUL bytes; anything else isn't text and has no content kept. */
export function asText(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** What a file holds now, read once: its hash, text and stat; undefined if it's gone. */
export async function readVersion(
  abs: string,
): Promise<
  { hash: string; text: string | null; stat: { size: number; mtimeMs: number } } | undefined
> {
  try {
    const [bytes, stat] = await Promise.all([readFile(abs), lstat(abs)]);
    return {
      hash: hash('sha256', bytes, 'hex'),
      text: asText(bytes),
      stat: { size: stat.size, mtimeMs: stat.mtimeMs },
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export interface FolderChanges {
  changes: FileChange[];
  /** Files whose content is the same as recorded but whose size or modified time moved. */
  stats: { path: string; size: number; mtimeMs: number }[];
}

/**
 * Compares your colony with the latest recorded versions: a file whose size and modified time match
 * the cache is taken as unchanged; any other is hashed and compared (ADR-0029 point 4).
 */
export async function findChanges(
  home: string,
  latest: Map<string, FileLatest>,
): Promise<FolderChanges> {
  const seen = await scan(home);
  const changes: FileChange[] = [];
  const stats: FolderChanges['stats'] = [];
  for (const file of [...seen.values()].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const known = latest.get(file.path);
    if (known?.hash && known.size === file.size && known.mtimeMs === file.mtimeMs) continue;
    const version = await readVersion(file.abs);
    if (!version) continue; // gone since the scan: the next one records it
    if (known?.hash === version.hash) {
      stats.push({ path: file.path, ...version.stat });
    } else {
      changes.push({ path: file.path, ...version });
    }
  }
  for (const known of latest.values()) {
    if (known.hash !== null && !seen.has(known.path) && !isLeftOut(known.path)) {
      changes.push({ path: known.path, hash: null, text: null, stat: null });
    }
  }
  return { changes, stats };
}

export interface Recording {
  recorded: RecordedFile[];
  /** True when another process held the file-history lease, so nothing was recorded this time. */
  busy: boolean;
}

/**
 * The run whose call is recording, and its turn going now (ADR-0029 point 3): a call carrying a
 * run's token (or attributed to it by its process tree), other than a main session's, whose run is
 * running. `since` is when its current turn's agent started (ms).
 */
export interface CallingTurn {
  run: string;
  turn: number;
  since: number;
}

/** The calling run's turn going now, when the ledger's caller is a running run's call. */
export async function callingTurn(ledger: Ledger): Promise<CallingTurn | undefined> {
  const caller = ledger.verifiedCaller;
  if (caller.kind !== 'run' || caller.runKind === 'desk') return undefined;
  const run = await ledger.run(caller.run);
  if (!run || run.state !== 'running') return undefined;
  const since = Math.max(Date.parse(run.startedAt), run.process?.startedAt ?? 0);
  return { run: run.id, turn: caller.turn, since };
}

/**
 * Who each change counts as (ADR-0029 point 3, FR-12.10, FR-12.11): a run's when the action list
 * of one of its turns, live between the file's last recorded version (or the last look at the
 * folder, when later) and `found`, shows it writing the file; every run's whose does, as a shared
 * change. A change no action list claims that the calling run's turn going now made (`by`: the
 * file was modified, or for a deletion last seen, after that turn began), with no other run but a
 * `desk` live meanwhile, is that run's: its action list doesn't exist until the turn ends. Any
 * other change is `outside`, with the runs other than a `desk` live in that time.
 */
export async function attribute(
  ledger: Ledger,
  changes: readonly FileChange[],
  latest: ReadonlyMap<string, FileLatest>,
  lastScan: string | undefined,
  found: string,
  by?: CallingTurn,
): Promise<FileChange[]> {
  if (changes.length === 0) return [];
  const fromOf = (file: string): string => {
    const times = [lastScan, latest.get(file)?.updatedAt].filter((t) => t !== undefined);
    return times.length === 0 ? new Date(0).toISOString() : times.sort().at(-1)!;
  };
  const earliest = changes.map((change) => fromOf(change.path)).sort()[0]!;
  const turns = await ledger.turnWrites(earliest);
  const until = Date.parse(found);
  const out: FileChange[] = [];
  for (const change of changes) {
    const from = fromOf(change.path);
    const since = Date.parse(from);
    const runs: { run: string; turn: number }[] = [];
    for (const turn of turns) {
      if (turn.end < since || turn.start > until) continue;
      if (runs.some((one) => one.run === turn.run)) continue;
      if (turn.writes.some((write) => coversFile(write, change.path))) {
        runs.push({ run: turn.run, turn: turn.turn });
      }
    }
    if (runs.length > 0) {
      out.push({ ...change, runs });
      continue;
    }
    if (by) {
      const madeAt = change.stat ? change.stat.mtimeMs : since;
      if (madeAt >= by.since) {
        const window = new Date(Math.max(since, by.since)).toISOString();
        const others = (await ledger.runsLive(window, found)).filter((run) => run !== by.run);
        if (others.length === 0) {
          out.push({ ...change, runs: [{ run: by.run, turn: by.turn }] });
          continue;
        }
      }
    }
    out.push({ ...change, runsLive: await ledger.runsLive(from, found) });
  }
  return out;
}

/**
 * Changes recorded mid-turn as `outside` that the turn's action list, now there, shows writing
 * (ADR-0029 point 3): a recording made while a run's turn is going (the daemon's cycle, a console,
 * a command) finds its writes before the turn's action list exists. For each turn ended since
 * `since` whose writes cover such a change's file, recorded while the turn went and with that run
 * live, and still the file's latest version with the same content on disk, a change of the same
 * content is recorded as that run's (every such run's, shared), claiming the `outside` one.
 */
export async function lateClaims(
  ledger: Ledger,
  home: string,
  latest: ReadonlyMap<string, FileLatest>,
  since: string | undefined,
): Promise<FileChange[]> {
  if (since === undefined) return [];
  const turns = await ledger.turnWrites(since);
  if (turns.length === 0) return [];
  const earliest = new Date(Math.min(...turns.map((turn) => turn.start))).toISOString();
  const claimed = new Map<
    string,
    { seq: number; hash: string; runs: { run: string; turn: number }[] }
  >();
  for (const row of await ledger.history({ type: FILE_CHANGED, since: earliest })) {
    const body = (row.body ?? {}) as { path?: unknown; hash?: unknown; runs_live?: unknown };
    if (row.actor !== 'outside' || typeof body.path !== 'string') continue;
    if (typeof body.hash !== 'string' || !Array.isArray(body.runs_live)) continue;
    if (latest.get(body.path)?.historyId !== row.id) continue;
    const at = Date.parse(row.at);
    const runs: { run: string; turn: number }[] = [];
    for (const turn of turns) {
      if (at < turn.start || at > turn.end || !body.runs_live.includes(turn.run)) continue;
      if (runs.some((one) => one.run === turn.run)) continue;
      if (turn.writes.some((write) => coversFile(write, body.path as string))) {
        runs.push({ run: turn.run, turn: turn.turn });
      }
    }
    if (runs.length > 0) claimed.set(body.path, { seq: row.seq, hash: body.hash, runs });
  }
  const out: FileChange[] = [];
  for (const [file, claim] of claimed) {
    const version = await readVersion(path.join(home, ...file.split('/')));
    // Changed again since: the newer version is a change of its own, recorded as any.
    if (version?.hash !== claim.hash) continue;
    out.push({ path: file, ...version, runs: claim.runs, claims: claim.seq });
  }
  return out;
}

/**
 * Records what changed in your colony, each change as whoever it counts as (`attribute`), and
 * remembers when it looked. The caller holds the file-history lease.
 */
export async function recordHeld(ledger: Ledger, home: string): Promise<RecordedFile[]> {
  const looked = new Date().toISOString();
  const latest = await ledger.fileLatest();
  const lastScan = await ledger.fileScanAt();
  const found = await findChanges(home, latest);
  const stats = found.stats;
  const changes = await attribute(
    ledger,
    found.changes,
    latest,
    lastScan,
    new Date().toISOString(),
    await callingTurn(ledger),
  );
  // Changes found mid-turn that a turn's action list, ended since the last look, claims.
  const changed = new Set(found.changes.map((change) => change.path));
  for (const claim of await lateClaims(ledger, home, latest, lastScan)) {
    if (!changed.has(claim.path)) changes.push(claim);
  }
  const outside = ledger.as(outsideCaller());
  const recorded: RecordedFile[] = [];
  for (let i = 0; i < changes.length; i += BATCH) {
    recorded.push(...(await outside.recordFiles(changes.slice(i, i + BATCH))));
  }
  await ledger.updateFileStats(stats);
  await outside.setFileScanAt(looked);
  // A settings file changed by hand whose readable copy differs from the ledger (P05 point 0.10).
  await recordMismatches(
    ledger,
    home,
    recorded.filter((file) => file.change !== 'deleted').map((file) => file.path),
  );
  return recorded;
}

/**
 * Runs the recorder under the file-history lease (ADR-0029 point 3). When another live process
 * holds it, that process is recording right now, so this one skips (may change).
 */
export async function recordFolder(ledger: Ledger, home: string): Promise<Recording> {
  const lease = await ledger.takeLease(LEASES.fileHistory);
  if (!lease.taken) return { recorded: [], busy: true };
  try {
    return { recorded: await recordHeld(ledger, home), busy: false };
  } finally {
    await ledger.releaseLease(LEASES.fileHistory);
  }
}

/** How long a command waits for another process to finish recording file history (may change). */
const LEASE_WAIT_MS = 5_000;

/**
 * Takes the file-history lease, waiting up to `LEASE_WAIT_MS` while another process records (the
 * daemon's cycle, an open console); false when it's still held then.
 */
export async function waitForFileHistory(ledger: Ledger): Promise<boolean> {
  const until = Date.now() + LEASE_WAIT_MS;
  while (!(await ledger.takeLease(LEASES.fileHistory)).taken) {
    if (Date.now() > until) return false;
    await sleep(100);
  }
  return true;
}

/**
 * Writes files into your colony and records them as the ledger's caller (ADR-0029), under the
 * file-history lease: changes made outside since the ledger last looked are recorded first, then
 * `write` runs and returns the paths it wrote (forward slashes, from your colony). A run's call
 * writes them for the run, so they're recorded as that run's, by the harness's recorder. With
 * `project`, their rows carry that project label (ADR-0018 point 1).
 */
export async function writeRecorded(
  ledger: Ledger,
  home: string,
  write: () => Promise<string[]>,
  options: { project?: string | undefined } = {},
): Promise<RecordedFile[]> {
  if (!(await waitForFileHistory(ledger))) {
    throw new AppError('another process is recording file history in this folder right now', {
      fix: 'try again in a moment',
    });
  }
  try {
    const recorded = await recordHeld(ledger, home);
    const written = await write();
    const caller = ledger.verifiedCaller;
    const runs = caller.kind === 'run' ? [{ run: caller.run, turn: caller.turn }] : undefined;
    const changes: FileChange[] = [];
    for (const file of written) {
      const version = await readVersion(path.join(home, ...file.split('/')));
      const change: FileChange = version
        ? { path: file, ...version }
        : { path: file, hash: null, text: null, stat: null };
      const labelled =
        options.project === undefined ? change : { ...change, project: options.project };
      changes.push(runs ? { ...labelled, runs } : labelled);
    }
    const writer = runs ? ledger.as(outsideCaller()) : ledger;
    for (let i = 0; i < changes.length; i += BATCH) {
      recorded.push(...(await writer.recordFiles(changes.slice(i, i + BATCH))));
    }
    return recorded;
  } finally {
    await ledger.releaseLease(LEASES.fileHistory);
  }
}
