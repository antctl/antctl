// How much work cost, in tokens, for everything a person reads (P38 point 9): the new input, the
// output and the cache writes, never the cache reads, which repeat the same context and would make
// every number huge. Money stays in the ledger for limits.
import type { UsageRow } from '../ledger/ledger.js';

/** The tokens in a usage row's amounts: `input + output + cache_write`. */
export function tokenCount(amounts: Readonly<Record<string, number>>): number {
  const part = (name: string): number => {
    const value = amounts[name];
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  };
  return part('input') + part('output') + part('cache_write');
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

/** `41k tokens`; the count with its word. */
export function tokensPhrase(count: number): string {
  return `${tokensText(count)} tokens`;
}
