// The nest is yours alone (Linux and macOS): the ledger, prompts, answers, logs and copies of your
// projects are in it, so other users of the computer can't open it. One made now is made so. One an
// older version left open is closed once, and never again: whoever opens it on purpose keeps it open.
// A nest you placed yourself, and a colony outside the nest, are left as they are.
import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { NEST_FOLDER, PRODUCT_NAME } from '../name.js';
import { nestDir } from './home.js';

/** Its presence in the nest says that this was done. */
const DONE_FILE = '.closed-to-others';

/** Makes or closes the nest; the line to say when one that stood open was closed. */
export function closeNest(io: {
  env: NodeJS.ProcessEnv;
  homedir: string;
  cwd: string;
}): string | undefined {
  if (process.platform === 'win32') return undefined;
  const nest = nestDir(io.env, io.homedir, io.cwd);
  const done = path.join(nest, DONE_FILE);
  try {
    if (existsSync(done)) return undefined;
    const made = !existsSync(nest);
    if (made) mkdirSync(nest, { recursive: true, mode: 0o700 });
    else if (nest !== path.join(io.homedir, NEST_FOLDER)) return undefined;
    const open = (statSync(nest).mode & 0o077) !== 0;
    if (open) chmodSync(nest, 0o700);
    writeFileSync(
      done,
      `${PRODUCT_NAME} closed this folder to other users of this computer, once.\n`,
      'utf8',
    );
    return open && !made
      ? `note: other users of this computer could read ${nest}; it is closed to them now (\`chmod 755 ${nest}\` opens it again)`
      : undefined;
  } catch {
    // Not yours to change, or a disk without such rights: it works as before.
    return undefined;
  }
}
