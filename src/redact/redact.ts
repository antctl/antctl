import {
  MIN_HIDDEN_LENGTH,
  SECRET_PATTERNS,
  type HiddenValue,
  type SecretPattern,
} from './patterns.js';

/** One pattern's hits in a redacted text, to tell you what was hidden (FR-12.13). */
export interface Redaction {
  pattern: string;
  count: number;
}

export interface Redacted<T> {
  value: T;
  redactions: Redaction[];
}

function tally(counts: Map<string, number>): Redaction[] {
  return [...counts].map(([pattern, count]) => ({ pattern, count }));
}

function redactInto(
  text: string,
  patterns: readonly SecretPattern[],
  counts: Map<string, number>,
): string {
  let result = text;
  for (const { name, regex, mark } of patterns) {
    result = result.replace(regex, () => {
      counts.set(name, (counts.get(name) ?? 0) + 1);
      return mark ?? `[redacted:${name}]`;
    });
  }
  return result;
}

/** Replaces every known secret in `text` with `[redacted:<pattern name>]` (ADR-0012). */
export function redactText(
  text: string,
  patterns: readonly SecretPattern[] = SECRET_PATTERNS,
): Redacted<string> {
  const counts = new Map<string, number>();
  return { value: redactInto(text, patterns, counts), redactions: tally(counts) };
}

/** A copy of a JSON value with every string changed, keys included. Other values are kept. */
export function mapStrings<T>(value: T, change: (text: string) => string): T {
  const walk = (item: unknown): unknown => {
    if (typeof item === 'string') return change(item);
    if (Array.isArray(item)) return item.map(walk);
    if (typeof item === 'object' && item !== null) {
      return Object.fromEntries(
        Object.entries(item).map(([key, inner]) => [change(key), walk(inner)]),
      );
    }
    return item;
  };
  return walk(value) as T;
}

/** Redacts every string in a JSON value, keys included. Other values are copied as they are. */
export function redactJson<T>(
  value: T,
  patterns: readonly SecretPattern[] = SECRET_PATTERNS,
): Redacted<T> {
  const counts = new Map<string, number>();
  const redacted = mapStrings(value, (text) => redactInto(text, patterns, counts));
  return { value: redacted, redactions: tally(counts) };
}

/**
 * A text cut short (it ends in `…`) with the start of a known value hidden where it ends in one,
 * `MIN_HIDDEN_LENGTH` characters or more of it: the whole value is no longer there to be found.
 */
export function hideCutEnd(text: string, values: readonly HiddenValue[]): string {
  if (!text.endsWith('…')) return text;
  const body = text.slice(0, -1);
  let start = body.length;
  let found: string | undefined;
  for (const { name, value } of values) {
    const head = value.slice(0, MIN_HIDDEN_LENGTH);
    if (head.length < MIN_HIDDEN_LENGTH) continue;
    let at = body.indexOf(head, Math.max(0, body.length - value.length));
    for (; at >= 0 && at < start; at = body.indexOf(head, at + 1)) {
      if (!value.startsWith(body.slice(at))) continue;
      start = at;
      found = name;
    }
  }
  return found === undefined ? text : `${body.slice(0, start)}[redacted:${found}]…`;
}
