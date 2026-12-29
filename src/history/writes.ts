// Which files a turn wrote (ADR-0029 point 3, P05 point 0.14): the paths its actions show, as the
// tool gave them or as their shell commands say, turned into paths in your colony, and whether a
// write covers a changed file.
import path from 'node:path';
import { foldCase, pathIn } from '../files/folders.js';

/**
 * `writes` (absolute, or relative to the turn's working folder `cwd`) as paths relative to your
 * folder `home`, with forward slashes, once each; a write outside your colony is left out, since
 * file history doesn't cover it.
 */
export function folderWrites(writes: readonly string[], cwd: string, home: string): string[] {
  const out = new Set<string>();
  for (const raw of writes) {
    let text = raw.trim().replace(/\\{2,}/g, '\\');
    if (text === '') continue;
    // A Git Bash path (`/c/Users/…`) on Windows.
    const drive = process.platform === 'win32' ? /^\/([a-zA-Z])(\/.*)?$/.exec(text) : null;
    if (drive) text = `${drive[1]}:${drive[2] ?? '/'}`;
    const relative = pathIn(home, path.resolve(cwd, text));
    if (relative !== undefined) out.add(relative);
  }
  return [...out];
}

/** True when a write of `write` (a file, or a folder above it) covers `file`. */
export function coversFile(write: string, file: string): boolean {
  const a = foldCase(write);
  const b = foldCase(file);
  return a === b || b.startsWith(`${a.replace(/\/+$/, '')}/`);
}

/**
 * An action as the app keeps it: the files its shell command writes added to those the adapter
 * gave, and the command itself left out.
 */
export function withCommandWrites<A extends { command?: string; writes?: string[] }>(
  action: A,
): Omit<A, 'command'> {
  const { command, ...kept } = action;
  if (command === undefined) return kept;
  const writes = [...new Set([...(action.writes ?? []), ...commandWrites(command)])];
  return writes.length > 0 ? { ...kept, writes } : kept;
}

/** Where a redirection's output goes that isn't a file. */
const NOT_A_FILE = /^(\/dev\/(null|stdout|stderr)|\$null|nul)$/i;
/** Commands that write, create or remove each file they name. */
const WRITES_EACH = new Set(['tee', 'touch', 'rm', 'del', 'erase', 'rmdir', 'rd', 'mv', 'move']);
/** Commands whose last file named is the one written. */
const WRITES_LAST = new Set(['cp', 'copy', 'copy-item', 'cpi']);
/** PowerShell's, which write the file their path option (or first argument) names. */
const WRITES_PATH = new Set([
  'set-content',
  'sc',
  'add-content',
  'ac',
  'out-file',
  'new-item',
  'ni',
  'clear-content',
  'clc',
  'remove-item',
  'ri',
  'move-item',
  'mi',
]);
const PATH_OPTIONS = new Set(['-path', '-literalpath', '-filepath', '-destination']);
/** PowerShell options that take no value, so the word after one can be the path. */
const SWITCHES = new Set([
  '-force',
  '-recurse',
  '-nonewline',
  '-append',
  '-noclobber',
  '-passthru',
]);

const unquote = (word: string): string => word.replace(/^(["'])([\s\S]*)\1$/, '$2');

/**
 * The files a shell command writes, as far as its text shows (P05 point 0.14): redirections
 * (`>`, `>>`), and the commands that write or remove the files they name (`tee`, `touch`, `rm`,
 * `mv`, `cp`, `sed -i`, PowerShell's `Set-Content`, `Out-File` and the like), in the command and in
 * each quoted script inside it (`bash -lc '…'`, `powershell -Command "…"`). Anything else it
 * writes isn't shown, so a change it makes counts as made outside.
 */
export function commandWrites(command: string): string[] {
  const found = new Set<string>();
  const texts = [command];
  for (let at = 0; at < texts.length && at < 20; at++) {
    const text = texts[at]!;
    for (const quoted of text.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)) {
      const inner = quoted[1] ?? quoted[2] ?? '';
      if (/\s/.test(inner)) texts.push(inner);
    }
    for (const match of text.matchAll(/(?<![<>&\d])>>?\s*("[^"]+"|'[^']+'|[^\s;&|<>()'"]+)/g)) {
      const target = unquote(match[1]!);
      if (!NOT_A_FILE.test(target)) found.add(target);
    }
    // Words, quoted ones whole, split into commands at `;`, `&&`, `||`, `|` and line ends.
    const segments: string[][] = [[]];
    for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|'[^']*'|&&|\|\||[;|\n]|[^\s;|"']+/g)) {
      if (/^(?:&&|\|\||[;|\n])$/.test(token)) segments.push([]);
      else segments.at(-1)!.push(token);
    }
    for (const words of segments) {
      const verb = unquote(words[0] ?? '')
        .replace(/^\(+/, '')
        .replace(/^.*[\\/]/, '')
        .replace(/\.exe$/i, '')
        .toLowerCase();
      const args = words.slice(1).filter((word) => !word.includes('>'));
      const files = args.filter((word) => !word.startsWith('-')).map(unquote);
      if (WRITES_EACH.has(verb)) {
        for (const file of files) found.add(file);
      } else if (WRITES_LAST.has(verb) && files.length >= 2) {
        found.add(files.at(-1)!);
      } else if ((verb === 'sed' || verb === 'perl') && args.some((a) => /^-[a-z]*i/i.test(a))) {
        if (files.length >= 2) found.add(files.at(-1)!);
      } else if (WRITES_PATH.has(verb)) {
        const option = args.findIndex((word) => PATH_OPTIONS.has(word.toLowerCase()));
        const named =
          option >= 0
            ? args[option + 1]
            : args.find((word, i) => {
                const before = args[i - 1]?.toLowerCase();
                return !word.startsWith('-') && (!before?.startsWith('-') || SWITCHES.has(before));
              });
        if (named !== undefined) found.add(unquote(named));
        if (verb === 'move-item' || verb === 'mi') {
          const to = args.findIndex((word) => word.toLowerCase() === '-destination');
          if (to >= 0 && args[to + 1]) found.add(unquote(args[to + 1]!));
        }
      }
    }
  }
  return [...found].filter((file) => file !== '');
}
