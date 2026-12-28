import { readFileSync } from 'node:fs';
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
 * Reads one of antctl's text files (see decodeText). The files are small and read at once: an
 * asynchronous read waits for Node's worker threads at each of its steps, which on a busy machine
 * takes tens of milliseconds a file, over a hundred files in one `status`.
 */
export async function readTextFile(file: string): Promise<string> {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new FileError(file, 'the file is missing');
    }
    throw error;
  }
  return decodeText(bytes, file);
}
