import { readFileSync, statSync } from 'node:fs';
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

async function letOthersIn(): Promise<void> {
  if (performance.now() - turnAt < TURN_MS) return;
  await othersTurn();
  turnAt = performance.now();
}

/**
 * The file's bytes. A small regular file is read at once: an asynchronous read waits for Node's
 * worker threads at each of its steps, which on a busy machine takes tens of milliseconds a file,
 * over a hundred files in one `status`. A larger one is read without holding everything else, and
 * what can keep a reader waiting for ever isn't opened at all.
 */
async function bytesOf(file: string): Promise<Uint8Array> {
  // Looks at the file without opening it: opening a pipe waits for its writer.
  const stats = statSync(file);
  if (stats.isFIFO() || stats.isSocket() || stats.isCharacterDevice() || stats.isBlockDevice()) {
    throw new FileError(file, "it isn't a regular file, but a pipe, a socket or a device");
  }
  // A folder goes the other way too, and fails there as it always has.
  return stats.isFile() && stats.size <= AT_ONCE_BYTES ? readFileSync(file) : readFile(file);
}

/** Reads one of antctl's text files (see decodeText). */
export async function readTextFile(file: string): Promise<string> {
  await letOthersIn();
  let bytes: Uint8Array;
  try {
    bytes = await bytesOf(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new FileError(file, 'the file is missing');
    }
    throw error;
  }
  return decodeText(bytes, file);
}
