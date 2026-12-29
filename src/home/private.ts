// The nest is yours alone (Linux and macOS): the ledger, prompts, answers, logs and copies of your
// projects are in it, so other users of the computer can't open it. One made now is made so. One an
// older version left open is closed once, and never again: whoever opens it on purpose keeps it open.
// Left as it is: a nest you placed yourself, by its variable or as a link, one that belongs to another
// user (a container's root sees your computer's), and any nest while a colony outside it is used.
import { chmodSync, existsSync, lstatSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { NEST_FOLDER, PRODUCT_NAME } from '../name.js';
import { nestDir } from './home.js';
import { folderWithin } from '../files/folders.js';

/** Its presence in the nest says that this was done. */
const DONE_FILE = '.closed-to-others';

/** True when the nest is antctl's own place for `colony`, and yours to close. */
function isYours(nest: string, homedir: string, colony: string): boolean {
  const at = lstatSync(nest);
  return (
    nest === path.join(homedir, NEST_FOLDER) &&
    folderWithin(colony, nest) &&
    at.isDirectory() &&
    at.uid === process.getuid?.()
  );
}

/**
 * Closes the nest of `colony`, or with `make` makes it; the line to say when one that stood open was
 * closed.
 */
export function closeNest(
  io: { env: NodeJS.ProcessEnv; homedir: string; cwd: string },
  colony: string,
  { make = false }: { make?: boolean } = {},
): string | undefined {
  if (process.platform === 'win32') return undefined;
  const nest = nestDir(io.env, io.homedir, io.cwd);
  const done = path.join(nest, DONE_FILE);
  const isOpen = (): boolean => (statSync(nest).mode & 0o077) !== 0;
  try {
    if (existsSync(done)) return undefined;
    const made = !existsSync(nest);
    if (made) {
      if (!make) return undefined;
      // The folders above it keep the usual rights.
      mkdirSync(path.dirname(nest), { recursive: true });
      mkdirSync(nest, { mode: 0o700 });
    } else if (!isYours(nest, io.homedir, colony)) return undefined;
    const open = isOpen();
    if (open) chmodSync(nest, 0o700);
    writeFileSync(
      done,
      `${PRODUCT_NAME} closed this folder to other users of this computer, once.\n`,
      'utf8',
    );
    // Some disks take the call and change nothing.
    return open && !made && !isOpen()
      ? `note: other users of this computer could read ${nest}; it is closed to them now (\`chmod 755 ${nest}\` opens it again)`
      : undefined;
  } catch {
    // Not yours to change, or a disk without such rights: it works as before.
    return undefined;
  }
}
