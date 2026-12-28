// How much work cost, in tokens, for everything a person reads (P38 point 9): the new input, the
// output and the cache writes, never the cache reads, which repeat the same context and would make
// every number huge. Money stays in the ledger for limits.
import type { UsageRow } from '../ledger/ledger.js';

/** The amounts counted, as the adapters name them. */
const COUNTED = ['input', 'output', 'cache_write'] as const;

/** True for an amount of tokens read again from a cache, whatever its tool calls it. */
export function isCacheRead(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.includes('cache') && /read|hit|cached/.test(lower) && !/creat|writ|cost/.test(lower);
}

/**
 * The tokens in a usage row's amounts: `input + output + cache_write`; for a tool that names none
 * of these, whatever tokens it did report, cache reads left out.
 */
export function tokenCount(amounts: Readonly<Record<string, number>>): number {
  const named = COUNTED.some((name) => amounts[name] !== undefined);
  let count = 0;
  for (const [name, value] of Object.entries(amounts)) {
    if (!Number.isFinite(value) || name.includes('cost') || isCacheRead(name)) continue;
    if (!named || (COUNTED as readonly string[]).includes(name)) count += value;
  }
  return count;
}

/** The tokens of usage rows; a row counted in runs only has none. */
export function usageTokens(rows: readonly Pick<UsageRow, 'unit' | 'amounts'>[]): number {
  return rows.reduce((sum, row) => sum + (row.unit === 'tokens' ? tokenCount(row.amounts) : 0), 0);
}

/** A count as people read it: `950`, `1.2k`, `41k`, `1.2M`, `38M`. */
export function tokensText(count: number): string {
  const n = Math.max(0, Math.round(count));
  const short = (value: number, unit: string): string => {
    const text = value < 10 ? value.toFixed(1).replace(/\.0$/, '') : String(Math.round(value));
    return `${text}${unit}`;
  };
  if (n < 1_000) return String(n);
  if (n < 999_500) return short(n / 1_000, 'k');
  if (n < 999_500_000) return short(n / 1_000_000, 'M');
  return short(n / 1_000_000_000, 'G');
}

/** `500k`, `2M` or a plain number, as tokens; undefined for anything else, and for none. */
export function tokensAmount(text: string): number | undefined {
  const match = /^\s*(\d+(?:\.\d+)?)\s*([km])?\s*$/i.exec(text);
  const factor = { k: 1_000, m: 1_000_000 }[match?.[2]?.toLowerCase() ?? ''] ?? 1;
  const value = match ? Math.round(Number(match[1]) * factor) : 0;
  return value > 0 ? value : undefined;
}

/** `41k tokens`; the count with its word. */
export function tokensPhrase(count: number): string {
  return `${tokensText(count)} tokens`;
}
