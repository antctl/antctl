import { SECRET_PATTERNS, type SecretPattern } from './patterns.js';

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
  for (const { name, regex } of patterns) {
    result = result.replace(regex, () => {
      counts.set(name, (counts.get(name) ?? 0) + 1);
      return `[redacted:${name}]`;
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

/** Redacts every string in a JSON value, keys included. Other values are copied as they are. */
export function redactJson<T>(
  value: T,
  patterns: readonly SecretPattern[] = SECRET_PATTERNS,
): Redacted<T> {
  const counts = new Map<string, number>();
  const walk = (item: unknown): unknown => {
    if (typeof item === 'string') return redactInto(item, patterns, counts);
    if (Array.isArray(item)) return item.map(walk);
    if (typeof item === 'object' && item !== null) {
      return Object.fromEntries(
        Object.entries(item).map(([key, inner]) => [
          redactInto(key, patterns, counts),
          walk(inner),
        ]),
      );
    }
    return item;
  };
  return { value: walk(value) as T, redactions: tally(counts) };
}
