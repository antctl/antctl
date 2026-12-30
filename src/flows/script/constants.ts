// The plain constants of a flow script: `const NAME = 'text';`, `const NAME = \`text\`;`, and one made
// of other such constants. `flow explain` and `flow start --dry-run` show what they stand for where the
// script names a command, an agent or a part. Only what is certain is filled in: a constant of the
// script itself, not of a block, that is used nowhere else than in such places. Anything else is left
// as it is written. Pure: the script is never run.

/** What a script is given by name; a constant can't stand for these. */
const GIVEN = new Set(
  'agent open cmd ask wait part parts all first merge group log input before'.split(' '),
);

/** A script larger than this isn't filled in, nor a text longer than this. */
export const LARGEST = 32 * 1024;
const LONGEST = 1000;

/** After one of these a `/` begins a pattern, as it does after a sign; otherwise it divides. */
const BEFORE_PATTERN =
  /(?:^|[(,=:[!&|?{};+\-*%~^<>]|\b(?:return|typeof|case|in|of|await|else|void))$/;

export interface Scan {
  /** The code with comments and the text of its literals blanked; a template's `${…}` stays. */
  visible: string;
  /** The code with only its comments blanked. */
  bare: string;
  /** Where each literal ends, by where it starts. */
  ends: Map<number, number>;
  /** Whether the script itself is at that place: in no block, call or list. */
  top: boolean[];
}

/** Reads the code once, from its start; undefined when it can't be told apart. */
export function scan(code: string): Scan | undefined {
  const visible = code.split('');
  const bare = code.split('');
  const ends = new Map<number, number>();
  const top: boolean[] = [];
  const blank = (from: number, to: number, ...lists: string[][]): void => {
    for (const list of lists) {
      for (let at = from; at < to; at += 1) if (list[at] !== '\n') list[at] = ' ';
    }
  };
  let depth = 0;
  // The templates being read, each with where it starts and the depth its `${` was met at.
  const templates: { start: number; hole: number | undefined }[] = [];
  for (let at = 0; at < code.length;) {
    const inside = templates.at(-1);
    const ch = code[at]!;
    if (inside && inside.hole === undefined) {
      if (ch === '`') {
        ends.set(inside.start, at + 1);
        templates.pop();
        at += 1;
      } else if (code.startsWith('${', at)) {
        inside.hole = depth;
        at += 2;
      } else {
        const length = ch === '\\' ? 2 : 1;
        blank(at, Math.min(at + length, code.length), visible);
        at += length;
      }
      continue;
    }
    top[at] = depth === 0 && templates.length === 0;
    if (code.startsWith('//', at) || code.startsWith('/*', at)) {
      const close =
        ch + code[at + 1]! === '//' ? code.indexOf('\n', at) : code.indexOf('*/', at + 2);
      if (close < 0 && code[at + 1] === '*') return undefined;
      const end = close < 0 ? code.length : code[at + 1] === '*' ? close + 2 : close;
      blank(at, end, visible, bare);
      at = end;
    } else if (ch === "'" || ch === '"' || (ch === '/' && patternAt(visible, at))) {
      const end = endOf(code, at);
      if (end === undefined) return undefined;
      blank(at + 1, end - 1, visible);
      ends.set(at, end);
      at = end;
    } else if (ch === '`') {
      templates.push({ start: at, hole: undefined });
      at += 1;
    } else if (ch === '}' && inside?.hole === depth) {
      inside.hole = undefined;
      at += 1;
    } else {
      if ('({['.includes(ch)) depth += 1;
      if (')}]'.includes(ch)) depth -= 1;
      if (depth < 0) return undefined;
      at += 1;
    }
  }
  if (depth !== 0 || templates.length > 0) return undefined;
  return { visible: visible.join(''), bare: bare.join(''), ends, top };
}

/** Whether the `/` at `at` begins a pattern, going by what stands before it. */
const patternAt = (visible: readonly string[], at: number): boolean =>
  BEFORE_PATTERN.test(
    visible
      .slice(Math.max(0, at - 200), at)
      .join('')
      .trimEnd(),
  );

/** Where the string or pattern that begins at `at` ends; undefined when its line does first. */
function endOf(code: string, at: number): number | undefined {
  let list = false;
  for (let to = at + 1; to < code.length && code[to] !== '\n'; to += 1) {
    if (code[to] === '\\') to += 1;
    else if (code[at] === '/' && code[to] === '[') list = true;
    else if (code[at] === '/' && code[to] === ']') list = false;
    else if (code[to] === code[at] && !list) return to + 1;
  }
  return undefined;
}

/** The opening bracket around `at`, of the kind `open`; -1 when the nearest one is another. */
function bracketAround(visible: string, at: number, open: string): number {
  let depth = 0;
  for (let to = at - 1; to >= 0; to -= 1) {
    if (')}]'.includes(visible[to]!)) depth += 1;
    else if ('({['.includes(visible[to]!)) {
      if (depth === 0) return visible[to] === open ? to : -1;
      depth -= 1;
    }
  }
  return -1;
}

/** As much of the code as is looked at around a place; more than that between two words is no plain use. */
const NEAR = 200;

/** Whether the `(` at `open` calls one of `names`: not a function made here, nor one of an object. */
export function calls(visible: string, open: number, names: string): boolean {
  if (open < 0) return false;
  const before = visible.slice(Math.max(0, open - NEAR), open);
  if (!new RegExp(`(?<![\\w$.])(?:${names})\\s*$`).test(before)) return false;
  if (/(?:\.|\bfunction\b\s*\*?)\s*\w+\s*$/.test(before)) return false;
  let depth = 0;
  for (let to = open; to < visible.length; to += 1) {
    if ('({['.includes(visible[to]!)) depth += 1;
    if (')}]'.includes(visible[to]!) && --depth === 0) {
      const body = /\s*(?:\{|=>)/y;
      body.lastIndex = to + 1;
      return !body.test(visible);
    }
  }
  return false;
}

/** How the use of a constant at `at` is filled in: its text alone, or as a literal; undefined when it isn't. */
function useAt(visible: string, at: number, name: string): 'text' | 'literal' | undefined {
  const before = visible.slice(Math.max(0, at - NEAR), at).trimEnd();
  const after = visible.slice(at + name.length, at + name.length + NEAR).trimStart();
  if (before.endsWith('${') && after.startsWith('}')) return 'text';
  if (before.endsWith('(') && /^[,)]/.test(after)) {
    const open = visible.lastIndexOf('(', at);
    return calls(visible, open, 'cmd|open|part') ? 'literal' : undefined;
  }
  if (!/[{,]\s*who\s*:$/.test(before) || !/^[,}]/.test(after)) return undefined;
  const object = bracketAround(visible, at, '{');
  return object >= 0 && calls(visible, bracketAround(visible, object, '('), 'agent')
    ? 'literal'
    : undefined;
}

interface Constant {
  literal: string;
  uses: { start: number; end: number; as: 'text' | 'literal' }[];
}

/** The end of a declaration: a next line that goes on with its value is none. */
const ENDS = /[ \t]*(?:;|$|\r?\n(?!\s*(?:[.,?([`+\-*/%&|^=!<>:]|in\b|instanceof\b)))/y;

/** The constants of the script itself that are used only where they can be filled in. */
export function constantsOf({ visible, bare, ends, top }: Scan): Map<string, Constant> {
  const out = new Map<string, Constant>();
  for (const match of visible.matchAll(/\bconst\s+([A-Za-z_]\w*)\s*=\s*(?=['"`])/g)) {
    const name = match[1]!;
    const start = match.index + match[0].length;
    const end = ends.get(start);
    if (!top[match.index] || end === undefined || GIVEN.has(name)) continue;
    ENDS.lastIndex = end;
    if (!ENDS.test(visible)) continue;
    const declared = match.index + match[0].indexOf(name, 'const'.length);
    const uses: Constant['uses'] = [];
    const every = [...visible.matchAll(new RegExp(`(?<![\\w$])${name}(?![\\w$])`, 'g'))]
      .map((use) => use.index)
      .filter((at) => at !== declared)
      .every((at) => {
        const as = useAt(visible, at, name);
        if (as === 'literal') uses.push({ start: at, end: at + name.length, as });
        if (as === 'text') {
          uses.push({
            start: visible.lastIndexOf('${', at),
            end: visible.indexOf('}', at) + 1,
            as,
          });
        }
        return as !== undefined;
      });
    if (every) out.set(name, { literal: bare.slice(start, end), uses });
  }
  return out;
}

/**
 * The text each constant stands for, when it is plain: nothing in it that means more than itself. In
 * the order they stand, since one can be made only of those before it.
 */
export function textsOf(constants: ReadonlyMap<string, Constant>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [name, { literal }] of constants) {
    if (literal.includes('\\')) continue;
    let known = true;
    let text = literal.slice(1, -1);
    if (literal.startsWith('`')) {
      text = text.replace(/\$\{\s*(\w+)\s*\}/g, (_, other: string) => {
        const part = out.get(other);
        if (part === undefined) known = false;
        return part ?? '';
      });
    }
    if (known && text !== '' && text.length <= LONGEST && !/['"`$\n]/.test(text))
      out.set(name, text);
  }
  return out;
}

/**
 * A script's code without its comments, its plain constants filled in where it names something. One
 * that can't be read for certain comes back as it is, without the lines that are only a remark.
 */
export function plainCode(source: string): string {
  const read = source.length > LARGEST ? undefined : scan(source);
  if (read === undefined) return source.replace(/^\s*\/\/.*$/gm, '');
  const constants = constantsOf(read);
  const texts = textsOf(constants);
  const edits = [...constants].flatMap(([name, { uses }]) => {
    const text = texts.get(name);
    return text === undefined
      ? []
      : uses.map((use) => ({ ...use, text: use.as === 'text' ? text : `'${text}'` }));
  });
  let out = read.bare;
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, start) + text + out.slice(end);
  }
  return out;
}
