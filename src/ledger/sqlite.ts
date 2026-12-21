// Loads node:sqlite with only its ExperimentalWarning silenced (ADR-0003, P01 check 0.2). Node 24.0–24.14
// print it; 24.15+ and 26 don't. The filter must be in place before the module loads, so the module
// comes in through a dynamic import (a static one is hoisted above the filter).
import type * as Sqlite from 'node:sqlite';

let filtered = false;

function filterSqliteWarning(): void {
  if (filtered) return;
  filtered = true;
  const original = process.emitWarning.bind(process);
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const message = typeof warning === 'string' ? warning : warning.message;
    const first = rest[0];
    const type =
      typeof first === 'string'
        ? first
        : ((first as { type?: string } | undefined)?.type ??
          (typeof warning === 'string' ? undefined : warning.name));
    if (type === 'ExperimentalWarning' && message.startsWith('SQLite is an experimental feature')) {
      return;
    }
    (original as (...args: unknown[]) => void)(warning, ...rest);
  }) as typeof process.emitWarning;
}

let loaded: Promise<typeof Sqlite> | undefined;

/** The node:sqlite module, loaded once. */
export function loadSqlite(): Promise<typeof Sqlite> {
  filterSqliteWarning();
  loaded ??= import('node:sqlite');
  return loaded;
}
