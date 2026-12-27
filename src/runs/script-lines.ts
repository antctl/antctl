// A command of several lines, split so that every line's exit counts (P78 R5): the shell alone gives
// only the last one's. Where the lines can't be told apart safely, the command runs as written and
// `why` says what stood in the way. Pure.

/** One command of the text: a line, or the lines of one block. */
export interface Unit {
  /** Its first and last line, counted from 1. */
  first: number;
  last: number;
  text: string;
  /** Which exits of it stop the command: any failure, only a negative code, or none. */
  check: 'any' | 'negative' | 'none';
  /** Its exit code is cleared, so a later line doesn't take it for its own (Windows). */
  clear: boolean;
}

export type Split =
  /** One command: it runs as written. */
  | { kind: 'one' }
  | { kind: 'units'; units: Unit[]; total: number }
  | { kind: 'whole'; why: string };

interface Piece {
  first: number;
  last: number;
  text: string;
}

export function splitCommand(command: string, windows: boolean): Split {
  const lines = command.replace(/\r\n?/g, '\n').trim().split('\n');
  const comment = windows ? /^\s*@?\s*(rem(\s|$)|::)/i : /^\s*#/;
  if (lines.filter((line) => line.trim() !== '' && !comment.test(line)).length < 2) {
    return { kind: 'one' };
  }
  return windows ? splitCmd(lines, comment) : splitSh(lines, comment);
}

/** A cmd line without what is quoted or escaped, so what is left is its syntax. */
function bareCmd(line: string): string {
  return line.replace(/\^./g, '').replace(/"[^"]*"?/g, '""');
}

/** A line that looks at the exit code of the one before. */
const READS_EXIT = /errorlevel/i;

function splitCmd(lines: readonly string[], comment: RegExp): Split {
  const pieces: Piece[] = [];
  let open: Piece | undefined;
  let depth = 0;
  for (const [at, line] of lines.entries()) {
    if (open === undefined && (line.trim() === '' || comment.test(line))) continue;
    const bare = comment.test(line) ? '' : bareCmd(line);
    if (/^\s*:(?!:)/.test(line) || /\bgoto\b/i.test(bare)) {
      return { kind: 'whole', why: 'it has a label or a goto' };
    }
    if (/\b(setlocal|endlocal)\b/i.test(bare)) return { kind: 'whole', why: 'it uses setlocal' };
    open ??= { first: at + 1, last: at + 1, text: '' };
    open.text += open.text === '' ? line : `\n${line}`;
    open.last = at + 1;
    for (const char of bare) {
      if (char === '(') depth++;
      else if (char === ')') depth--;
      if (depth < 0) return { kind: 'whole', why: "its brackets don't pair up" };
    }
    const continued = !comment.test(line) && /(\^+)$/.exec(line)?.[1]!.length;
    if (depth === 0 && !(continued && continued % 2 === 1)) {
      pieces.push(open);
      open = undefined;
    }
  }
  if (open !== undefined) return { kind: 'whole', why: "its brackets don't pair up" };

  const units: Unit[] = [];
  for (const [at, piece] of pieces.entries()) {
    const bare = bareCmd(piece.text);
    const orElse = bare.includes('||');
    const reads = READS_EXIT.test(piece.text);
    const next = pieces[at + 1];
    const nextReads = next !== undefined && READS_EXIT.test(next.text);
    // An `exit /b` that ends the whole command with success would only end its own line here.
    const guarded =
      orElse ||
      /if\s+errorlevel\s+[1-9]|if\s+not\s+"?%errorlevel%"?\s*==\s*"?0|%errorlevel%"?\s+neq\s/i.test(
        piece.text,
      );
    for (const found of bare.matchAll(/\bexit\s+\/b\b[ \t]*([^\s&|)]*)/gi)) {
      if (next !== undefined && !guarded && !/^-?0*[1-9]\d*$/.test(found[1]!)) {
        return { kind: 'whole', why: 'an `exit /b` in it may end it early' };
      }
    }
    let check: Unit['check'] = 'any';
    // `… || exit`, `if errorlevel 1 exit`: what comes out of it is the failure it was written for.
    if (!(/\bexit\b/i.test(bare) && (reads || orElse))) {
      if (orElse || (reads && next === undefined)) check = 'none';
      else if (reads || nextReads) check = 'negative';
    }
    units.push({
      ...piece,
      check,
      clear: check !== 'any' && next !== undefined && !nextReads,
    });
  }
  return { kind: 'units', units, total: lines.length };
}

/** A sh line without what is quoted and its comment; `open` when a quote doesn't end on it. */
function bareSh(line: string): { bare: string; open: boolean } {
  let bare = '';
  let quote = '';
  for (let at = 0; at < line.length; at++) {
    const char = line[at]!;
    if (char === '\\' && quote !== "'") {
      at++;
    } else if (quote !== '') {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'" || char === '`') {
      quote = char;
    } else if (char === '#' && (at === 0 || /\s/.test(line[at - 1]!))) {
      break;
    } else {
      bare += char;
    }
  }
  return { bare: bare.trim(), open: quote !== '' };
}

/** True when the brackets of a sh line pair up on it. */
function paired(bare: string): boolean {
  const count = (char: string): number => bare.split(char).length - 1;
  return count('(') === count(')') && count('{') === count('}');
}

// sh stops at a failing line by itself (`set -e`), blocks included. Lines are told apart only to
// name the failing one, and to stop at a `a && b` that fails, which `set -e` lets by.
function splitSh(lines: readonly string[], comment: RegExp): Split {
  const units: Unit[] = [];
  for (const [at, line] of lines.entries()) {
    if (line.trim() === '' || comment.test(line)) continue;
    const { bare, open } = bareSh(line);
    if (
      open ||
      !paired(bare) ||
      /\\$|(\||&&)\s*$|<<|;;|\$\?|\bset\s+\+|\btrap\b/.test(line) ||
      /^(if|then|else|elif|fi|for|while|until|do|done|case|esac|function|select|[{}()])(\s|;|$)/.test(
        bare,
      )
    ) {
      return { kind: 'whole', why: 'it has a block, a continued line or `$?`' };
    }
    units.push({
      first: at + 1,
      last: at + 1,
      text: line,
      // A test before `&&` is a condition, not a failure.
      check: /^(\[|test\s)/.test(bare) ? 'none' : 'any',
      clear: false,
    });
  }
  return { kind: 'units', units, total: lines.length };
}
