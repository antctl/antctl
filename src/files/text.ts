import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  statSync,
  type BigIntStats,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { setImmediate as othersTurn } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { FileError } from './file-error.js';

// PowerShell 5.1's `>` and Out-File write UTF-16 or UTF-8 with a BOM, and agents on Windows use it
// (ADR-0005), so the fix names a PowerShell way to write plain UTF-8.
const ENCODING_FIX =
  'save it as UTF-8 without a BOM (in Windows PowerShell 5.1 use [IO.File]::WriteAllText(path, text), not > or Out-File)';

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Turns a file's bytes into text: UTF-8 (a BOM is skipped) or UTF-16 with its BOM, and CRLF is read as LF.
 * Runs before any parser, since the TOML parser accepts a BOM silently.
 */
export function decodeText(bytes: Uint8Array, file: string): string {
  const [b0, b1, b2] = bytes;
  // What Windows PowerShell 5.1 writes is read as it is: UTF-16 with its BOM, and UTF-8's BOM skipped.
  if ((b0 === 0xff && b1 === 0xfe) || (b0 === 0xfe && b1 === 0xff)) {
    try {
      const wide = new TextDecoder(b0 === 0xff ? 'utf-16le' : 'utf-16be', { fatal: true });
      return wide.decode(bytes).replace(/\r\n/g, '\n');
    } catch {
      throw new FileError(file, "the file isn't valid UTF-16", { fix: ENCODING_FIX });
    }
  }
  if (b0 === 0xef && b1 === 0xbb && b2 === 0xbf) bytes = bytes.subarray(3);
  // Text files never hold NUL; UTF-16 without a BOM is full of them.
  if (bytes.includes(0)) {
    throw new FileError(file, 'the file looks like UTF-16 or binary (it holds NUL bytes)', {
      fix: ENCODING_FIX,
    });
  }
  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch {
    throw new FileError(file, "the file isn't valid UTF-8", { fix: ENCODING_FIX });
  }
  return text.replace(/\r\n/g, '\n');
}

/**
 * Text antctl didn't write (an agent's, a flow's), as it may be typed into a session or printed to a
 * terminal: no escape codes, no control characters but line breaks, and none that turn the reading
 * direction. A lone carriage return is a line break too, so every line shows as one.
 */
export function plainText(text: string): string {
  return stripVTControlCharacters(text.replace(/\r\n?|[\u2028\u2029]/g, '\n'))
    .replace(/\t/g, '  ')
    .replace(/(?!\n)\p{Cc}|[\u202a-\u202e\u2066-\u2069]/gu, '');
}

/**
 * Text of a file somebody else wrote, as one line to look at: a character that can't be seen, or that
 * changes what a terminal shows, stands as its code, so nothing in the text is hidden.
 */
export function visibleText(text: string): string {
  return text.replace(
    /(?!\t)\p{Cc}|(?![\u200c\u200d])\p{Cf}|[\u2028\u2029]/gu,
    (one) => `\\u{${one.codePointAt(0)!.toString(16)}}`,
  );
}

/** Such a text of several lines: each one behind `| `, so none looks like antctl's own. */
export function markedLines(text: string): string[] {
  return text
    .trimEnd()
    .split(/\r?\n/)
    .map((line) => `| ${visibleText(line)}`);
}

/** The largest file read at once, holding everything else for that moment. */
const AT_ONCE_BYTES = 256 * 1024;

/**
 * Files read at once leave no pause between them, so the helper would answer nobody while it reads
 * many: after this long, everything else that waits gets its turn.
 */
const TURN_MS = 10;
let turnAt = 0;
let turning: Promise<void> | undefined;

const turnDue = (): boolean => performance.now() - turnAt >= TURN_MS;

/** One turn for everybody else; files asked for together wait for the same one. */
function letOthersIn(): Promise<void> {
  turning ??= othersTurn().then(() => {
    turning = undefined;
    turnAt = performance.now();
  });
  return turning;
}

/** The largest file whose text is kept, and how many are: at most some 60 MB, in practice under one. */
const KEPT_BYTES = 32 * 1024;
const KEPT_FILES = 1000;
/**
 * A file changed this shortly before it was read isn't kept: some disks tell the time of a change
 * only to two seconds, so a second change right after it could look like none.
 */
const SETTLED_MS = 3000;

/**
 * The texts read before, each with what its file looked like then. Opening a file costs far more than
 * looking at it, and one `status` reads some 60 files, many of them twice or more; the helper reads
 * the same ones again for the next command.
 */
const kept = new Map<string, { looks: string; text: string }>();

/**
 * The disks seen to have a time of change of their own. Without one (a USB stick's FAT gives the time
 * of writing instead) an edit that sets the old time back can't be seen, so nothing there is kept.
 */
const tellsChange = new Set<bigint>();

/** What changes whenever the file does; the last one also when a tool sets the old time back. */
const looksOf = (stats: BigIntStats): string =>
  [
    ...[stats.dev, stats.ino, stats.mode, stats.uid, stats.gid],
    ...[stats.size, stats.mtimeNs, stats.ctimeNs],
  ].join(' ');

/** Exact numbers: a file's own number on Windows is too long for a plain one. */
const EXACT = { bigint: true } as const;

/** A pipe, a socket or a device is refused: reading one can wait for ever. */
function regular(file: string, stats: BigIntStats): BigIntStats {
  if (stats.isFIFO() || stats.isSocket() || stats.isCharacterDevice() || stats.isBlockDevice()) {
    throw new FileError(file, "it isn't a regular file, but a pipe, a socket or a device");
  }
  return stats;
}

/** A regular file's text, read at once; one that didn't change since it was read is not opened. */
function textNow(file: string, stats: BigIntStats): string {
  const known = kept.get(file);
  if (known?.looks === looksOf(stats)) return known.text;
  kept.delete(file);
  // The opened file is looked at, before and after: another may have taken its place meanwhile. It
  // opens without waiting, for the same reason (Windows has no such flag, and no such pipes).
  const opened = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  let bytes: Buffer;
  let after: BigIntStats;
  let keep: boolean;
  try {
    const before = regular(file, fstatSync(opened, EXACT));
    const readAt = BigInt(Date.now()) * 1_000_000n;
    bytes = readFileSync(opened);
    after = fstatSync(opened, EXACT);
    // Windows gives the year 1601 for a time of change the disk doesn't have.
    if (after.ctimeNs > 0n && after.ctimeNs !== after.mtimeNs) tellsChange.add(after.dev);
    const last = after.mtimeNs > after.ctimeNs ? after.mtimeNs : after.ctimeNs;
    keep =
      looksOf(before) === looksOf(after) &&
      after.ino !== 0n &&
      tellsChange.has(after.dev) &&
      readAt - last > BigInt(SETTLED_MS) * 1_000_000n &&
      BigInt(bytes.length) === after.size &&
      bytes.length <= KEPT_BYTES;
  } finally {
    closeSync(opened);
  }
  const text = decodeText(bytes, file);
  if (keep) {
    if (kept.size >= KEPT_FILES) kept.clear();
    kept.set(file, { looks: looksOf(after), text });
  }
  return text;
}

/** `readTextFile` for a caller that can't wait; the file is one of antctl's own small ones. */
export function readTextFileNow(file: string): string {
  return textNow(file, regular(file, statSync(file, EXACT)));
}

/**
 * Reads one of antctl's text files (see decodeText). A small regular file is read at once: an
 * asynchronous read waits for Node's worker threads at each of its steps, which on a busy machine
 * takes tens of milliseconds a file, over a hundred files in one `status`. A larger one is read
 * without holding everything else, and what can keep a reader waiting for ever isn't opened at all.
 */
export async function readTextFile(file: string): Promise<string> {
  // Looked at again right before reading: of many that waited, the first ones may use up the time.
  while (turnDue()) await letOthersIn();
  try {
    // Looks at the file without opening it: opening a pipe waits for its writer.
    const stats = regular(file, statSync(file, EXACT));
    // A folder goes the other way too, and fails there as it always has.
    if (stats.isFile() && stats.size <= BigInt(AT_ONCE_BYTES)) return textNow(file, stats);
    return decodeText(await readFile(file), file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new FileError(file, 'the file is missing');
    }
    throw error;
  }
}
