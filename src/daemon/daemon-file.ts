// The daemon's file, `<colony>/ledger/daemon.json`: where its pipe is, who it is and which build it
// runs, written once the pipe listens and removed when the daemon stops (P25). The thin client
// and `wait` read it to reach the daemon without opening the ledger. It imports only node: modules
// and two tiny ones, so the client loads nothing heavy for it.
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { APP_DIR } from '../app.js';
import { LEDGER_DIR } from '../home/home.js';

/** The file's name inside the colony's `ledger/` folder. */
export const DAEMON_FILE = 'daemon.json';

/** What the daemon file says. */
export interface DaemonFile {
  /** The daemon's pipe address. */
  pipe: string;
  pid: number;
  /** The build the daemon runs (`currentBuild`). */
  build: string;
  /** When the daemon started (ISO-8601). */
  startedAt: string;
  /** It stops itself when quiet (`--idle-stop`), so `update` starts it that way again (P67). */
  idleStop?: boolean;
}

/** The daemon file of the colony in `colonyDir`. */
export function daemonFilePath(colonyDir: string): string {
  return path.join(colonyDir, LEDGER_DIR, DAEMON_FILE);
}

let known: { appDir: string; build: string } | undefined;

/**
 * This build's id, from `dist/build-id.json` (`{ "build": "<id>" }`, written by the build); `dev`
 * when the file is missing, as when running from `src/`. Read once per process.
 */
export function currentBuild(appDir: string = APP_DIR): string {
  if (known?.appDir === appDir) return known.build;
  let build = 'dev';
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(path.join(appDir, 'dist', 'build-id.json'), 'utf8'),
    );
    const id = (parsed as { build?: unknown } | null)?.build;
    if (typeof id === 'string' && id !== '') build = id;
  } catch {
    // No build id: a run from src/.
  }
  known = { appDir, build };
  return build;
}

/** The colony's daemon file, or undefined when it's missing or isn't one. */
export function readDaemonFile(colonyDir: string): DaemonFile | undefined {
  try {
    const parsed = JSON.parse(
      readFileSync(daemonFilePath(colonyDir), 'utf8'),
    ) as Partial<DaemonFile>;
    if (
      typeof parsed.pipe === 'string' &&
      typeof parsed.pid === 'number' &&
      typeof parsed.build === 'string' &&
      typeof parsed.startedAt === 'string'
    ) {
      return {
        pipe: parsed.pipe,
        pid: parsed.pid,
        build: parsed.build,
        startedAt: parsed.startedAt,
        ...(parsed.idleStop === true ? { idleStop: true } : {}),
      };
    }
  } catch {
    // Missing, or half-written by a process that died.
  }
  return undefined;
}

/** Writes the daemon file whole (a temporary file, then a rename), so a reader never sees half. */
export function writeDaemonFile(colonyDir: string, info: DaemonFile): void {
  const file = daemonFilePath(colonyDir);
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(info)}\n`);
  renameSync(temporary, file);
}

/**
 * Removes the daemon file when it still holds `pid`, so a restarted daemon's file is never taken
 * away by the one before it or by a client that read the old one; true when it removed it.
 */
export function removeDaemonFile(colonyDir: string, pid: number): boolean {
  const held = readDaemonFile(colonyDir);
  if (held?.pid !== pid) return false;
  try {
    rmSync(daemonFilePath(colonyDir), { force: true });
    return true;
  } catch {
    return false;
  }
}
