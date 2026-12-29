import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { APP_DIR } from '../app.js';
import { RefusedError } from '../errors.js';

/** The real path of `file`, resolving links in the part of it that exists. */
export function realPath(file: string): string {
  let existing = path.resolve(file);
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    rest.unshift(path.basename(existing));
    existing = parent;
  }
  return path.join(realpathSync.native(existing), ...rest);
}

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative));
}

/** Refuses any write inside the installed app, which is read-only (FR-15.01, FR-04.07, ADR-0004). */
export function assertWritable(file: string, appDir: string = APP_DIR): void {
  if (isInside(realPath(file), realPath(appDir))) {
    throw new RefusedError(
      `won't write ${file}: it's inside the installed app (${appDir}), which is never written to`,
      { fix: `change the file in your colony instead` },
    );
  }
}

/** Codes Windows gives while an editor or virus scanner holds the file. */
const BUSY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RETRY_DELAYS_MS = [10, 20, 50, 100, 200, 400, 800, 1000, 1000];

export interface RenameOptions {
  rename?: (from: string, to: string) => Promise<void>;
  platform?: NodeJS.Platform;
  delaysMs?: readonly number[];
}

/** Renames, retrying on Windows while the target is held by another program (may change: delays). */
export async function renameWithRetry(
  from: string,
  to: string,
  options: RenameOptions = {},
): Promise<void> {
  const doRename = options.rename ?? rename;
  const delays =
    (options.platform ?? process.platform) === 'win32' ? (options.delaysMs ?? RETRY_DELAYS_MS) : [];
  for (let attempt = 0; ; attempt++) {
    try {
      await doRename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      const delay = delays[attempt];
      if (!BUSY_CODES.has(code) || delay === undefined) throw error;
      await sleep(delay);
    }
  }
}

/**
 * Writes a text file safely: LF line endings, a temp file in the same folder flushed to disk, then
 * a rename over the target, so a crash never leaves a half-written file. Refuses paths inside the
 * installed app.
 */
export async function writeTextFile(
  file: string,
  text: string,
  options: { appDir?: string; rename?: RenameOptions } = {},
): Promise<void> {
  assertWritable(file, options.appDir);
  const dir = path.dirname(path.resolve(file));
  await mkdir(dir, { recursive: true });
  const temp = path.join(
    dir,
    `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    const handle = await open(temp, 'wx');
    try {
      await handle.writeFile(text.replace(/\r\n/g, '\n'), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameWithRetry(temp, file, options.rename);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
  await syncDir(dir);
}

/** Flushes the folder entry after a rename; Windows can't open folders, and doesn't need it. */
async function syncDir(dir: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await open(dir, 'r').catch(() => undefined);
  await handle?.sync().catch(() => undefined);
  await handle?.close();
}
