// What can be told of a flow script's calls before it runs: whom they name, which options they are
// given, and whether the script asks for a module. Only what stands in a real call is read, never
// words in a text or a comment, and what can't be told for certain is left to the run. Pure: the
// script is never run.
import { calls, constantsOf, LARGEST, scan, textsOf, type Scan } from './constants.js';

/** Where the options of each call stand among what it is given, from 0. */
const OPTIONS_AT: Record<string, number> = {
  agent: 1,
  open: 1,
  cmd: 1,
  ask: 1,
  wait: 1,
  part: 2,
  merge: 1,
};

/** What a script's calls say, as written. */
export interface Written {
  /** The names given as `who`, or to `open`, each time one is written. */
  names: { name: string; line: number; fallback?: string }[];
  /** The options written, each with the call it is given to. */
  options: { call: string; key: string; line: number }[];
  /** `require(…)` and `import(…)`, which a script doesn't have. */
  modules: { name: string; line: number }[];
  /** The first line with a `who` that is only known while the script runs. */
  workedOut?: number;
}

/** A part of the code: from the first character that isn't space to after the last. */
interface Span {
  start: number;
  end: number;
}

function trimmed(visible: string, start: number, end: number): Span {
  while (start < end && /\s/.test(visible[start]!)) start += 1;
  while (end > start && /\s/.test(visible[end - 1]!)) end -= 1;
  return { start, end };
}

/** What the bracket at `open` holds, split at its own commas. */
function listAt(visible: string, open: number): { items: Span[]; close: number } | undefined {
  const items: Span[] = [];
  let depth = 0;
  let from = open + 1;
  const take = (to: number): void => {
    const item = trimmed(visible, from, to);
    if (item.end > item.start) items.push(item);
  };
  for (let at = open; at < visible.length; at += 1) {
    const ch = visible[at]!;
    if ('({['.includes(ch)) depth += 1;
    else if (')}]'.includes(ch)) {
      depth -= 1;
      if (depth === 0) {
        take(at);
        return { items, close: at };
      }
    } else if (ch === ',' && depth === 1) {
      take(at);
      from = at + 1;
    }
  }
  return undefined;
}

/** Whether the script has a function, or a name of its own at its top, called `name`. */
function declares({ visible, top }: Scan, name: string): boolean {
  if (new RegExp(`\\bfunction\\b\\s*\\*?\\s*${name}(?![\\w$])`).test(visible)) return true;
  const made = new RegExp(`\\b(?:const|let|var|class)\\s+${name}(?![\\w$])`, 'g');
  return [...visible.matchAll(made)].some(
    (one) =>
      top[one.index] === true ||
      /^\s*=\s*(?:async\b|function\b|\([^()]*\)\s*=>|[\w$]+\s*=>)/.test(
        visible.slice(one.index + one[0].length),
      ),
  );
}

/** The text a `who` is written as; undefined when it is only known while the script runs. */
function textAt(
  read: Scan,
  { start, end }: Span,
  texts: ReadonlyMap<string, string>,
): string | undefined {
  const code = read.bare.slice(start, end);
  if (read.ends.get(start) !== end) return texts.get(code);
  if (code.startsWith('/') || code.includes('\\')) return undefined;
  let known = true;
  let text = code.slice(1, -1);
  if (code.startsWith('`')) {
    text = text.replace(/\$\{\s*(\w+)\s*\}/g, (_, name: string) => {
      const part = texts.get(name);
      if (part === undefined) known = false;
      return part ?? '';
    });
    if (text.includes('${')) known = false;
  }
  return known ? text : undefined;
}

/** One key of an options object; undefined for a spread, a computed key and the like. */
function keyAt(read: Scan, item: Span): { key: string; value?: Span } | undefined {
  const { visible, bare, ends } = read;
  const quoted = visible[item.start] === "'" || visible[item.start] === '"';
  let key: string;
  let after: number;
  if (quoted) {
    after = ends.get(item.start) ?? item.end;
    key = bare.slice(item.start + 1, after - 1);
    if (key.includes('\\')) return undefined;
  } else {
    const word = /^[\p{L}$_][\p{L}\p{N}$_]*/u.exec(visible.slice(item.start, item.end));
    if (word === null) return undefined;
    key = word[0];
    after = item.start + key.length;
  }
  const rest = trimmed(visible, after, item.end);
  if (rest.start === rest.end) return quoted ? undefined : { key };
  if (visible[rest.start] === ':') {
    return { key, value: trimmed(visible, rest.start + 1, item.end) };
  }
  // A method is an option too; `get x()` and the like are left to the run.
  return visible[rest.start] === '(' ? { key } : undefined;
}

/** What the script's calls say; undefined when its code is too large or can't be told apart. */
export function writtenIn(source: string): Written | undefined {
  const read = source.length > LARGEST ? undefined : scan(source);
  if (read === undefined) return undefined;
  const { visible } = read;
  const texts = textsOf(constantsOf(read));
  const out: Written = { names: [], options: [], modules: [] };
  const lineOf = (at: number): number => source.slice(0, at).split('\n').length;
  const who = (span: Span, fallback?: string): void => {
    const name = textAt(read, span, texts);
    if (name === undefined) out.workedOut ??= lineOf(span.start);
    else if (name !== '')
      out.names.push({
        name,
        line: lineOf(span.start),
        ...(fallback === undefined ? {} : { fallback }),
      });
  };

  const own = new Set(Object.keys(OPTIONS_AT).filter((name) => declares(read, name)));
  const asked = new RegExp(`(?<![\\w$.])(${Object.keys(OPTIONS_AT).join('|')})\\s*\\(`, 'g');
  for (const match of visible.matchAll(asked)) {
    const call = match[1]!;
    const open = match.index + match[0].length - 1;
    if (own.has(call) || !calls(visible, open, call)) continue;
    const given = listAt(visible, open)?.items;
    if (given === undefined) continue;
    if (call === 'open' && given[0] !== undefined) who(given[0]);
    const object = given[OPTIONS_AT[call]!];
    if (object === undefined || visible[object.start] !== '{') continue;
    const list = listAt(visible, object.start);
    // Only an object written there in full, not the start of a longer expression.
    if (list === undefined || list.close !== object.end - 1) continue;
    const value = list.items
      .map((item) => keyAt(read, item))
      .find((one) => one?.key === 'fallback')?.value;
    const fallback = value && textAt(read, value, texts);
    for (const item of list.items) {
      const found = keyAt(read, item);
      // `__proto__` sets no option.
      if (found === undefined || found.key === '__proto__') continue;
      out.options.push({ call, key: found.key, line: lineOf(item.start) });
      if (call !== 'agent' || found.key !== 'who') continue;
      // A shorthand `who` holds whatever its variable does by then.
      if (found.value === undefined) out.workedOut ??= lineOf(item.start);
      else who(found.value, fallback);
    }
  }

  for (const match of visible.matchAll(/(?<![\w$.])(require|import)\s*\(/g)) {
    const name = match[1]!;
    const open = match.index + match[0].length - 1;
    if (!calls(visible, open, name)) continue;
    if (name === 'require' && declares(read, name)) continue;
    out.modules.push({ name, line: lineOf(match.index) });
  }
  return out;
}

/** One step as a script writes it: a call that does work, wherever it stands. */
export interface WrittenStep {
  call: 'agent' | 'open' | 'cmd' | 'part' | 'merge';
  /** What it is given first, as written: two that differ are worded differently. */
  code: string;
  /** The same as text, when it is a plain literal or constant. */
  text?: string;
  /** Its `label`, as text when that is plain, else as written. */
  label?: string;
  /** Has its tool's reviewer look at the change. */
  review: boolean;
}

/** The script's steps in the order written; undefined when its code can't be read. */
export function stepsIn(source: string): WrittenStep[] | undefined {
  const read = source.length > LARGEST ? undefined : scan(source);
  if (read === undefined) return undefined;
  const { visible } = read;
  const texts = textsOf(constantsOf(read));
  const calling = ['agent', 'open', 'cmd', 'part', 'merge'] as const;
  const own = new Set(calling.filter((name) => declares(read, name)));
  const asked = new RegExp(`(?<![\\w$.])(${calling.join('|')})\\s*\\(`, 'g');
  const out: WrittenStep[] = [];
  for (const match of visible.matchAll(asked)) {
    const call = match[1] as WrittenStep['call'];
    const open = match.index + match[0].length - 1;
    if (own.has(call) || !calls(visible, open, call)) continue;
    const given = listAt(visible, open)?.items;
    const first = given?.[0];
    if (given === undefined || first === undefined) continue;
    const object = given[OPTIONS_AT[call]!];
    const keys =
      object === undefined || visible[object.start] !== '{'
        ? []
        : (listAt(visible, object.start)?.items.map((item) => keyAt(read, item)) ?? []);
    const value = keys.find((one) => one?.key === 'label')?.value;
    const text = textAt(read, first, texts);
    const label = value && (textAt(read, value, texts) ?? read.bare.slice(value.start, value.end));
    out.push({
      call,
      code: read.bare.slice(first.start, first.end),
      ...(text === undefined ? {} : { text }),
      ...(label === undefined ? {} : { label }),
      review: keys.some((one) => one?.key === 'review'),
    });
  }
  return out;
}

/**
 * Each name in plain sight, for showing: also a `who` in a list or an object that a call is given
 * later, but never words in a text. A script that can't be told apart is searched as it is written.
 */
export function namesShown(source: string): string[] {
  const read = source.length > LARGEST ? undefined : scan(source);
  const places = /\bwho\s*:\s*(?=['"`])|(?<![\w$.])open\s*\(\s*(?=['"`])/g;
  if (read === undefined) {
    const written = /(?:\bwho:\s*|\bopen\(\s*)['"`]([^'"`$]+)['"`]/g;
    return [...new Set([...source.matchAll(written)].map((one) => one[1]!))];
  }
  const texts = textsOf(constantsOf(read));
  const names = [...read.visible.matchAll(places)].map((one) => {
    const start = one.index + one[0].length;
    return textAt(read, { start, end: read.ends.get(start) ?? start }, texts);
  });
  return [...new Set([...namedIn(source), ...names.filter((one) => one !== undefined)])].filter(
    (one) => one !== '',
  );
}

/** The one `fallback` every agent call with `name` is given, when it is the same text in all of them. */
export function fallbackShown(source: string, name: string): string | undefined {
  const said = new Set(
    writtenIn(source)
      ?.names.filter((one) => one.name === name)
      .map((one) => one.fallback),
  );
  return said.size === 1 ? [...said][0] : undefined;
}

/**
 * Each name the script gives as an agent's `who` or to `open`, once, in the order written. One made
 * while the script runs isn't among them, nor any of a script that can't be read.
 */
export function namedIn(source: string): string[] {
  return [...new Set(writtenIn(source)?.names.map((one) => one.name))];
}
