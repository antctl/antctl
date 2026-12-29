// Changes one key of a TOML file for the check-up. A string or a list is changed between its
// quotes, so comments and layout stay, also inside a list written over several lines; anything
// else goes through `setTomlValue`. Undo is the same call with the value from before.
import { removeTomlValue, setTomlValue, type TomlEditValue } from '../files/toml-edit.js';
import { parseToml } from '../files/toml.js';
import { pathKey, scanTomlLines, type KeyPath } from '../files/toml-lines.js';

/** The value at `path` in TOML text; undefined when the key isn't there. */
export function valueAt(text: string, path: KeyPath, file: string): unknown {
  let node: unknown = parseToml(text, file);
  for (const key of path) node = (node as Record<string | number, unknown> | undefined)?.[key];
  return node;
}

export const sameValue = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

interface Literal {
  from: number;
  to: number;
}

/** The strings of the value written between `from` and `to` of `text`, comments skipped. */
function literals(text: string, from: number, to: number): Literal[] {
  const out: Literal[] = [];
  for (let at = from; at < to; at++) {
    const char = text[at];
    if (char === '#') {
      const end = text.indexOf('\n', at);
      at = end < 0 ? to : end;
    } else if (char === '"' || char === "'") {
      let end = at + 1;
      while (end < to && text[end] !== char) end += char === '"' && text[end] === '\\' ? 2 : 1;
      out.push({ from: at, to: end + 1 });
      at = end;
    }
  }
  return out;
}

const quoted = (value: string, like: string): string =>
  like.startsWith("'") && !value.includes("'") ? `'${value}'` : JSON.stringify(value);

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((one) => typeof one === 'string');

/** The text with the change made between the quotes, or undefined when this isn't such a change. */
function inPlace(text: string, path: KeyPath, before: unknown, after: unknown): string | undefined {
  const entry = scanTomlLines(text).entries.get(pathKey(path));
  if (entry?.kind !== 'value') return undefined;
  const lines = text.split('\n');
  const start = lines.slice(0, entry.line - 1).reduce((sum, line) => sum + line.length + 1, 0);
  const end = lines.slice(0, entry.endLine).reduce((sum, line) => sum + line.length + 1, 0);
  const equals = text.indexOf('=', start);
  const found = literals(text, equals + 1, Math.min(end, text.length));
  const put = (at: Literal, value: string): string =>
    text.slice(0, at.from) + value + text.slice(at.to);
  if (typeof before === 'string' && typeof after === 'string' && found.length === 1) {
    return put(found[0]!, quoted(after, text.slice(found[0]!.from)));
  }
  if (!strings(before) || !strings(after) || found.length !== before.length) return undefined;
  if (before.length === after.length) {
    let out = text;
    // From the last one, so the places before it stay right.
    for (let i = found.length - 1; i >= 0; i--) {
      if (before[i] === after[i]) continue;
      const at = found[i]!;
      out = out.slice(0, at.from) + quoted(after[i]!, out.slice(at.from)) + out.slice(at.to);
    }
    return out;
  }
  const last = found.at(-1);
  // One name added at the end, or the last one taken out again.
  if (last && after.length === before.length + 1 && sameValue(after.slice(0, -1), before)) {
    return `${text.slice(0, last.to)}, ${quoted(after.at(-1)!, text.slice(last.from))}${text.slice(last.to)}`;
  }
  if (last && before.length === after.length + 1 && sameValue(before.slice(0, -1), after)) {
    const previous = found.at(-2);
    if (!previous) return undefined;
    // A comment between the two stays, and the comma before it, which a list may end with.
    if (text.slice(previous.to, last.from).includes('#')) {
      return text.slice(0, last.from).trimEnd() + text.slice(last.to).replace(/^\s*,/, '');
    }
    return text.slice(0, previous.to) + text.slice(last.to);
  }
  return undefined;
}

/** Sets `path` to `after`; `undefined` removes the key. */
export function setKey(text: string, path: KeyPath, after: unknown, file: string): string {
  if (after === undefined) return removeTomlValue(text, path, file);
  const changed = inPlace(text, path, valueAt(text, path, file), after);
  if (changed !== undefined && sameValue(valueAt(changed, path, file), after)) return changed;
  return setTomlValue(text, path, after as TomlEditValue, file);
}
