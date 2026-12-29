// How times, lengths of time and sizes are read and written. Imports nothing: many commands load it.

const UNIT_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/**
 * A length of time such as `500ms`, `30s`, `20m`, `2h`, `1.5d` or `1w`, in ms; a bare number is
 * seconds. Undefined for anything else.
 */
export function readSpan(text: string): number | undefined {
  const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)?\s*$/i.exec(text);
  if (match === null) return undefined;
  return Number(match[1]) * UNIT_MS[(match[2] ?? 's').toLowerCase() as keyof typeof UNIT_MS];
}

/** A length of time with its two largest units: `8s`, `1m 40s`, `6m`, `1h 5m`, `2d 3h`. */
export function durationText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const [size, large, small] =
    seconds < 3600
      ? [60, 'm', 's']
      : seconds < 86_400
        ? [3600, 'h', 'm']
        : ([86_400, 'd', 'h'] as const);
  const step = size === 86_400 ? 3600 : size / 60;
  const rest = Math.floor((seconds % size) / step);
  return `${Math.floor(seconds / size)}${large}${rest > 0 ? ` ${rest}${small}` : ''}`;
}

/** A length of time with its largest unit only, for a narrow column: `16s`, `4m`, `5h`, `2d`. */
export function shortDuration(ms: number): string {
  return durationText(ms).split(' ')[0]!;
}

/** ` · 8s` after what took `ms`, at least a second; nothing when that isn't known. */
export function tookText(ms: unknown): string {
  return typeof ms === 'number' ? ` · ${durationText(Math.max(1000, ms))}` : '';
}

/** A size in bytes: `300 B`, `1.5 KB`, `20 MB`, `1.5 GB`. */
export function sizeText(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 ? value : value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}
