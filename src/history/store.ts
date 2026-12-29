// File history's store of project files (DESIGN A3 "A folder without version control", A6, A9
// "Folder layout"; P16 phase 2): `history/blobs/` in your colony holds the content of files in
// project folders without version control, named by its sha256, each content stored once. The
// ledger's `file.changed` rows name a version by that hash. A project folder's file is named in
// file history `project:<project>/<path>`, which no file in your colony can be. `history/seen/` holds
// a list per folder of its files as the last start found them, so the next one reads only the rest.
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../errors.js';

/** The colony's folder for file history's own copies. */
export const HISTORY_DIR = 'history';

/** Inside it: each stored content, by its hash. */
export const BLOBS_DIR = 'blobs';

/** Inside it: each folder's files as a run or main session last found them at its start. */
export const SEEN_DIR = 'seen';

/** How a project folder's file is named in file history. */
export const PROJECT_PREFIX = 'project:';

/** `project:<project>/<rel>`: a project folder's file as file history names it. */
export function projectFilePath(project: string, rel: string): string {
  return `${PROJECT_PREFIX}${project}/${rel}`;
}

/** True for a project folder's file, as file history names it. */
export function isProjectPath(file: string): boolean {
  return file.startsWith(PROJECT_PREFIX);
}

/** The project and the path inside its folder of a name made by `projectFilePath`. */
export function parseProjectPath(file: string): { project: string; rel: string } | undefined {
  const match = /^project:([^/]+)\/(.+)$/.exec(file);
  return match ? { project: match[1]!, rel: match[2]! } : undefined;
}

export const sha256 = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

/** The store's folder in your colony. */
export function blobsDir(home: string): string {
  return path.join(home, HISTORY_DIR, BLOBS_DIR);
}

/** Where the content with `hash` is kept: `history/blobs/<first two>/<hash>`. */
export function blobFile(home: string, hash: string): string {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new AppError(`bad content hash ${JSON.stringify(hash)}`);
  return path.join(blobsDir(home), hash.slice(0, 2), hash);
}

export function hasBlob(home: string, hash: string): boolean {
  return existsSync(blobFile(home, hash));
}

/** A content the store has is wanted again: the cleanup leaves what is new here. */
export async function wantBlob(home: string, hash: string): Promise<void> {
  await utimes(blobFile(home, hash), new Date(), new Date()).catch(() => undefined);
}

/** Stores `bytes` once (a content already there is kept); its hash. */
export async function putBlob(home: string, bytes: Uint8Array): Promise<string> {
  const hash = sha256(bytes);
  const file = blobFile(home, hash);
  if (existsSync(file)) {
    await wantBlob(home, hash);
    return hash;
  }
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, bytes);
  try {
    await rename(temp, file);
  } catch (error) {
    // Another process stored the same content meanwhile.
    await rm(temp, { force: true });
    if (!existsSync(file)) throw error;
  }
  return hash;
}

/** A file as a start found it: its hash is its place in the store. */
export interface SeenFile {
  size: number;
  mtimeMs: number;
  /** When anything of it last changed: a copy that keeps a file's time can't keep this one. */
  ctimeMs: number;
  hash: string;
}

/** A file changed this shortly before it was read may change again with the same time. */
const JUST_CHANGED_MS = 2_000;

/** Where a folder's list is kept. */
function seenFile(home: string, folder: string): string {
  const at = path.resolve(folder);
  const key = sha256(Buffer.from(process.platform === 'win32' ? at.toLowerCase() : at));
  return path.join(home, HISTORY_DIR, SEEN_DIR, `${key.slice(0, 16)}.json`);
}

/**
 * The folder's files as the last start found them, by path: none when nothing is kept, or it can't
 * be read. One of the same size and time is unchanged (ADR-0029 point 11).
 */
export function readSeen(home: string, folder: string): Promise<Map<string, SeenFile>> {
  return readList(seenFile(home, folder));
}

async function readList(file: string): Promise<Map<string, SeenFile>> {
  const seen = new Map<string, SeenFile>();
  try {
    const kept = JSON.parse(await readFile(file, 'utf8')) as {
      files: Record<string, [number, number, string, number]>;
    };
    for (const [rel, [size, mtimeMs, hash, ctimeMs]] of Object.entries(kept.files)) {
      if (/^[0-9a-f]{64}$/.test(hash)) seen.set(rel, { size, mtimeMs, ctimeMs, hash });
    }
  } catch {
    // Everything is read again.
  }
  return seen;
}

/** Keeps the folder's files as a start at `since` (ms) found them: those the store has. */
export async function keepSeen(
  home: string,
  folder: string,
  files: ReadonlyMap<string, { size: number; mtimeMs: number; ctimeMs: number; hash?: string }>,
  since: number,
): Promise<void> {
  const kept: Record<string, [number, number, string, number]> = {};
  for (const [rel, { size, mtimeMs, ctimeMs, hash }] of files) {
    if (hash === undefined || mtimeMs > since - JUST_CHANGED_MS || !hasBlob(home, hash)) continue;
    kept[rel] = [size, mtimeMs, hash, ctimeMs];
  }
  const file = seenFile(home, folder);
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(temp, JSON.stringify({ folder, files: kept }));
    await rename(temp, file);
  } catch {
    // Only a help for the next start, which reads everything then.
    await rm(temp, { force: true }).catch(() => undefined);
  }
}

/** Every content the folders' lists name; undefined when there is no list yet. */
async function seenHashes(home: string): Promise<Set<string> | undefined> {
  const dir = path.join(home, HISTORY_DIR, SEEN_DIR);
  const lists = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith('.json'));
  if (lists.length === 0) return undefined;
  const hashes = new Set<string>();
  for (const list of lists) {
    for (const { hash } of (await readList(path.join(dir, list))).values()) hashes.add(hash);
  }
  return hashes;
}

/** At most this many contents are deleted in one pass, so it never holds the daemon for long. */
const DROP_AT_ONCE = 2_000;
/** A content this new may be of a change that is being recorded. */
const NEW_MS = 60 * 60_000;

/**
 * Deletes the contents no history row and no folder's latest files name (ADR-0029 point 11); how
 * many. None while a run works, whose start is known only to the process serving it: `busy` is
 * asked again all along. None either before the first list, when what the folders hold isn't known.
 */
export async function dropUnnamed(
  home: string,
  named: ReadonlySet<string>,
  busy: () => Promise<boolean>,
  now: number,
): Promise<number> {
  const latest = await seenHashes(home);
  if (latest === undefined) return 0;
  let dropped = 0;
  let looked = 0;
  for (const part of await readdir(blobsDir(home)).catch(() => [])) {
    for (const hash of await readdir(path.join(blobsDir(home), part)).catch(() => [])) {
      if (!/^[0-9a-f]{64}$/.test(hash) || named.has(hash) || latest.has(hash)) continue;
      if (dropped >= DROP_AT_ONCE || (looked++ % 20 === 0 && (await busy()))) return dropped;
      const file = blobFile(home, hash);
      const stat = await lstat(file).catch(() => undefined);
      if (!stat || now - stat.mtimeMs < NEW_MS) continue;
      try {
        await rm(file);
        dropped++;
      } catch {
        // Held open: a later pass tries again.
      }
    }
  }
  return dropped;
}

/** The content with `hash`; undefined when the store doesn't have it. */
export async function readBlob(home: string, hash: string): Promise<Buffer | undefined> {
  try {
    return await readFile(blobFile(home, hash));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** A file's sha256, read in pieces (for a file too big to read at once). */
export async function hashFile(abs: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(abs)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** The bytes the store takes now. */
export async function storeBytes(home: string): Promise<number> {
  let sum = 0;
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(abs);
      else if (entry.isFile()) sum += (await lstat(abs).catch(() => undefined))?.size ?? 0;
    }
  };
  await walk(blobsDir(home));
  return sum;
}
