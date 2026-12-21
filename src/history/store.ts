// File history's store of project files (DESIGN A3 "A folder without version control", A6, A9
// "Folder layout"; P16 phase 2): `history/blobs/` in your colony holds the content of files in
// project folders without version control, named by its sha256, each content stored once. The
// ledger's `file.changed` rows name a version by that hash. A project folder's file is named in
// file history `project:<project>/<path>`, which no file in your colony can be.
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../errors.js';

/** The colony's folder for file history's own copies. */
export const HISTORY_DIR = 'history';

/** Inside it: each stored content, by its hash. */
export const BLOBS_DIR = 'blobs';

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

/** Stores `bytes` once (a content already there is kept); its hash. */
export async function putBlob(home: string, bytes: Uint8Array): Promise<string> {
  const hash = sha256(bytes);
  const file = blobFile(home, hash);
  if (existsSync(file)) return hash;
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
