// The rows a person hid in the UI (P40): a view choice kept per folder across restarts, in the colony's
// `ui/` folder next to the open markers (`hidden-<key>.json`), never in the project or the ledger.
// Hiding stops and changes no work. Reads never throw; a write that fails is dropped.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { keyOf } from './presence.js';

/** What the frame loads the hidden ids from and saves them to. */
export interface HiddenStore {
  load(): string[];
  save(ids: readonly string[]): void;
}

/** The hidden ids of `folder`, kept in the colony `home`. */
export function hiddenStore(home: string, folder: string): HiddenStore {
  const dir = path.join(home, 'ui');
  const file = path.join(dir, `hidden-${keyOf(folder)}.json`);
  return {
    load() {
      try {
        const body = JSON.parse(readFileSync(file, 'utf8')) as { hidden?: unknown };
        return Array.isArray(body.hidden)
          ? body.hidden.filter((id): id is string => typeof id === 'string')
          : [];
      } catch {
        return [];
      }
    },
    save(ids) {
      const temp = `${file}.${process.pid}.tmp`;
      try {
        if (ids.length === 0) {
          rmSync(file, { force: true });
          return;
        }
        mkdirSync(dir, { recursive: true });
        // Written whole, then moved into place, so a reader never sees half a file.
        writeFileSync(temp, JSON.stringify({ folder: path.resolve(folder), hidden: ids }));
        renameSync(temp, file);
      } catch {
        // Hiding still works for this session; it just won't be remembered.
        try {
          rmSync(temp, { force: true });
        } catch {
          // Nothing to do.
        }
      }
    },
  };
}
