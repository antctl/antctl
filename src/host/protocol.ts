// The modification host's message interface, version 1 (ADR-0010): one JSON object per line over
// the host's stdin and stdout, each with the interface version `v` and a `type`. It carries the
// same version as the manifest schema (ADR-0005).
import { MANIFEST_SCHEMA } from '../mods/manifest.js';

export const HOST_INTERFACE = MANIFEST_SCHEMA;

/** harness → host: run `fn` of the part's module with `args`. */
export interface CallMessage {
  v: typeof HOST_INTERFACE;
  type: 'call';
  id: string;
  /** `<kind>/<name>`, as the loader resolved it. */
  part: string;
  /** The module's absolute path, from the part's manifest (may change). */
  entry: string;
  fn: string;
  args: unknown[];
  /**
   * The host's own call: list the names of the module's functions instead of running one. A flag
   * beside `fn`, so no function of a part can be taken for it.
   */
  list?: boolean;
}

/** host → harness: the call's plain-data value. */
export interface ResultMessage {
  v: typeof HOST_INTERFACE;
  type: 'result';
  id: string;
  value: unknown;
}

/**
 * `cut-off`: the host exited or was restarted while the call was in flight, through no fault the
 * harness could pin on the call's own part (ADR-0010); it never counts against that part.
 * `unavailable`: something outside the part is missing (a network, a login, quota): the part said
 * so, or threw a network error; it never counts against the part either.
 */
export type ErrorCode =
  'not-found' | 'threw' | 'bad-result' | 'timeout' | 'unavailable' | 'cut-off';

/** host → harness (or the harness itself, for a timeout or a host that exited). */
export interface ErrorMessage {
  v: typeof HOST_INTERFACE;
  type: 'error';
  id: string;
  code: ErrorCode;
  message: string;
  /** The part's module failed to load in the host (ADR-0010 point 8): it's switched off at once. */
  loading?: boolean;
  /** With `not-found`: the module loaded and has no such function. */
  missing?: boolean;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** host → harness: something a part logged, or that the host itself has to say. */
export interface LogMessage {
  v: typeof HOST_INTERFACE;
  type: 'log';
  level: LogLevel;
  text: string;
  /** The part it came from; absent for the host's own lines. */
  part?: string;
}

export type HostMessage = ResultMessage | ErrorMessage | LogMessage;

/**
 * Why a value isn't plain data (JSON's types: null, booleans, finite numbers, strings, arrays and
 * plain objects), or undefined when it is. Properties set to undefined are allowed and dropped.
 */
export function notPlainData(
  value: unknown,
  where = 'the value',
  seen = new Set<object>(),
): string | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return undefined;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? undefined : `${where} is ${String(value)}`;
  }
  if (typeof value !== 'object') return `${where} is a ${typeof value}`;
  if (seen.has(value)) return `${where} refers back to itself`;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const problem = notPlainData(value[i], `${where}[${i}]`, seen);
        if (problem) return problem;
      }
      return undefined;
    }
    const proto = Object.getPrototypeOf(value) as unknown;
    if (proto !== Object.prototype && proto !== null) {
      const name = (value as { constructor?: { name?: string } }).constructor?.name ?? 'object';
      return `${where} is a ${name}, not plain data`;
    }
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      const problem = notPlainData(item, `${where}.${key}`, seen);
      if (problem) return problem;
    }
    return undefined;
  } finally {
    seen.delete(value);
  }
}
