// Which UIs are open, and which work the UI was already opened for (P38 point 7). Both are small
// files in the colony's `ui/` folder: `open-<key>.json` while a UI is open for a folder (removed as
// it closes, and touched every minute until then: a left-over one counts for nothing, also when its
// process number has gone to another program since), and `opened-<key>.json`,
// the marker `assign` leaves when it opened the UI for a folder's main session, so a UI the person
// closed is not opened again for the same work.
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { folderWithin, pidAlive } from '../sessions/outside.js';

/** How often an open UI touches its note, and how old a note may be and still count. */
const TOUCH_MS = 60_000;
const FRESH_MS = 3 * TOUCH_MS;

const dirOf = (home: string): string => path.join(home, 'ui');

export function keyOf(folder: string): string {
  const resolved = path.resolve(folder);
  const text = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return createHash('sha1').update(text).digest('hex').slice(0, 12);
}

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** Notes that a UI of this process is open for `folder`; returns how to note it closed. */
export function noteUiOpen(home: string, folder: string): () => void {
  const file = path.join(dirOf(home), `open-${keyOf(folder)}-${process.pid}.json`);
  try {
    mkdirSync(dirOf(home), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        folder: path.resolve(folder),
        pid: process.pid,
        at: new Date().toISOString(),
      }),
    );
  } catch {
    // A UI that can't note itself still works; assign may open a second one.
  }
  const touch = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(file, now, now);
    } catch {
      // Without its note this UI only looks closed.
    }
  }, TOUCH_MS);
  touch.unref();
  return () => {
    clearInterval(touch);
    try {
      rmSync(file, { force: true });
    } catch {
      // Nothing to do.
    }
  };
}

/** Whether a UI is open for any folder. */
export function anyUiOpen(home: string): boolean {
  return uiOpenWhere(home, () => true);
}

/** Whether a UI is open for `folder` (or for a folder holding it or inside it). */
export function uiOpenFor(home: string, folder: string): boolean {
  return uiOpenWhere(home, (at) => folderWithin(at, folder) || folderWithin(folder, at));
}

/** Whether a UI is open for a folder `fits` takes; notes of UIs that are gone are cleared. */
function uiOpenWhere(home: string, fits: (folder: string) => boolean): boolean {
  let names: string[];
  try {
    names = readdirSync(dirOf(home)).filter((name) => name.startsWith('open-'));
  } catch {
    return false;
  }
  for (const name of names) {
    const file = path.join(dirOf(home), name);
    const note = readJson(file);
    const pid = typeof note?.pid === 'number' ? note.pid : null;
    const at = typeof note?.folder === 'string' ? note.folder : '';
    if (pid === null || !pidAlive(pid)) {
      try {
        rmSync(file, { force: true });
      } catch {
        // Left for the next look.
      }
      continue;
    }
    if (!touchedLately(file)) continue;
    if (fits(at)) return true;
  }
  return false;
}

function touchedLately(file: string): boolean {
  try {
    return Date.now() - statSync(file).mtimeMs < FRESH_MS;
  } catch {
    return false;
  }
}

/** The main session the UI was last opened for in `folder`, and when. */
export function openedFor(
  home: string,
  folder: string,
): { session: string; at: number } | undefined {
  const note = readJson(path.join(dirOf(home), `opened-${keyOf(folder)}.json`));
  const at = typeof note?.at === 'string' ? Date.parse(note.at) : NaN;
  return typeof note?.session === 'string' && Number.isFinite(at)
    ? { session: note.session, at }
    : undefined;
}

/** Notes that the UI was opened for `folder` and this main session. */
export function noteOpenedFor(home: string, folder: string, session: string): void {
  try {
    mkdirSync(dirOf(home), { recursive: true });
    writeFileSync(
      path.join(dirOf(home), `opened-${keyOf(folder)}.json`),
      JSON.stringify({ folder: path.resolve(folder), session, at: new Date().toISOString() }),
    );
  } catch {
    // The marker is a courtesy; without it the UI may open once more.
  }
}
