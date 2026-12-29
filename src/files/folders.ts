// How folders and the files in them are compared. On Linux `/Shop` and `/shop` are two folders; on
// Windows, and on macOS as it comes, they are one.
import path from 'node:path';

/** True when the OS compares paths ignoring case. */
export function caseless(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' || platform === 'darwin';
}

/** `text`, a path or a part of one, as this OS compares it. */
export function foldCase(text: string): string {
  return caseless() ? text.toLowerCase() : text;
}

/** A folder written one way, to compare or to key a map by. Never stored: see `storedFolderKey`. */
export function folderKey(folder: string): string {
  return foldCase(path.resolve(folder));
}

/**
 * A folder as keys kept in the ledger, in file names and on terminals are made of it: lower case
 * on Windows only. Another form would no longer match what is stored.
 */
export function storedFolderKey(folder: string): string {
  const resolved = path.resolve(folder);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** True when two paths name the same folder. */
export function sameFolder(a: string, b: string): boolean {
  return folderKey(a) === folderKey(b);
}

/**
 * True when `inner` is the folder `outer` or inside it. `paths` other than this OS's compare by
 * that module's own rules.
 */
export function folderWithin(
  inner: string,
  outer: string,
  paths: path.PlatformPath = path,
): boolean {
  const key = (one: string): string => (paths === path ? folderKey(one) : paths.resolve(one));
  const step = paths.relative(key(outer), key(inner));
  return step === '' || (step.split(paths.sep)[0] !== '..' && !paths.isAbsolute(step));
}

/**
 * `inner` as a path from the folder `outer`, with forward slashes and in its own case; undefined
 * when it is `outer` itself or not inside it.
 */
export function pathIn(outer: string, inner: string): string | undefined {
  const child = path.resolve(inner);
  const step = path.relative(folderKey(outer), foldCase(child));
  if (step === '' || step.split(path.sep)[0] === '..' || path.isAbsolute(step)) return undefined;
  return child.split(path.sep).slice(-step.split(path.sep).length).join('/');
}
