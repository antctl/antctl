// The built-in `unchanged` check (FR-01.08, ADR-0026; P06 point 0.18): `skip_if = { check =
// "unchanged", path = "<file or folder>" }` holds while that path is the same as at the process's
// last run. It runs in the modification host like any check, with no model: it reads each file's
// size and time under the path (a relative one is from the process's project folder, else your
// colony) and compares their fingerprint with the one saved at the last run.
import { createHash } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

/** What a check gets from the daemon. */
interface CheckInput {
  args: Record<string, unknown>;
  /** What this check returned as `state` last time, or null. */
  state: unknown;
  /** The folder relative paths are from. */
  folder: string;
}

/** Files looked at, at most, so a huge folder can't stall the host. */
const MAX_FILES = 100_000;

function fingerprint(root: string): string {
  const hash = createHash('sha256');
  let files = 0;
  const visit = (file: string, rel: string): void => {
    let stat;
    try {
      stat = statSync(file);
    } catch {
      hash.update(`${rel}\0gone\n`);
      return;
    }
    if (stat.isDirectory()) {
      hash.update(`${rel}/\n`);
      let names: string[];
      try {
        names = readdirSync(file).sort();
      } catch {
        return;
      }
      for (const name of names) {
        if (files >= MAX_FILES) return;
        visit(path.join(file, name), rel === '' ? name : `${rel}/${name}`);
      }
      return;
    }
    files++;
    hash.update(`${rel}\0${stat.size}\0${stat.mtimeMs}\n`);
  };
  visit(root, '');
  return hash.digest('hex');
}

export function check(input: CheckInput): { skip: boolean; why: string; state: unknown } {
  const given = input.args.path;
  if (typeof given !== 'string' || given === '') {
    throw new Error('unchanged needs `path`: the file or folder to watch');
  }
  const where = path.resolve(input.folder, given);
  const now = fingerprint(where);
  const before = (input.state as { fingerprint?: unknown } | null)?.fingerprint;
  const skip = before === now;
  return {
    skip,
    why: skip
      ? `${given} is unchanged since the last run`
      : before === undefined
        ? `${given} wasn't looked at before`
        : `${given} changed since the last run`,
    state: { fingerprint: now },
  };
}
