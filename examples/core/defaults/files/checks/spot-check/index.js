// The spot-check: `skip_if = { check = "spot-check", path = "<file or folder>", after = 7 }` holds
// while the path is the same as at the last run, until `after` firings in a row were skipped; then
// one runs anyway. It reads each file's size and time under the path (relative to the process's
// folder), with no model.
import { createHash } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

function fingerprint(root) {
  const hash = createHash('sha256');
  const visit = (file, rel) => {
    let stat;
    try {
      stat = statSync(file);
    } catch {
      hash.update(`${rel}\0gone\n`);
      return;
    }
    if (stat.isDirectory()) {
      for (const name of readdirSync(file).sort()) visit(path.join(file, name), `${rel}/${name}`);
      return;
    }
    hash.update(`${rel}\0${stat.size}\0${stat.mtimeMs}\n`);
  };
  visit(root, '');
  return hash.digest('hex');
}

export function check(input) {
  const given = input.args?.path;
  if (typeof given !== 'string' || given === '') {
    throw new Error('spot-check needs `path`: the file or folder to watch');
  }
  const after = Number.isInteger(input.args?.after) && input.args.after > 0 ? input.args.after : 7;
  const now = fingerprint(path.resolve(input.folder, given));
  const state = input.state ?? {};
  const streak = typeof state.streak === 'number' ? state.streak : 0;
  if (state.fingerprint !== now) {
    return {
      skip: false,
      why: `${given} changed since the last run`,
      state: { fingerprint: now, streak: 0 },
    };
  }
  if (streak + 1 > after) {
    return {
      skip: false,
      why: `${given} is unchanged, but ${streak} firings in a row were skipped: a spot-check`,
      state: { fingerprint: now, streak: 0 },
    };
  }
  return {
    skip: true,
    why: `${given} is unchanged since the last run`,
    state: { fingerprint: now, streak: streak + 1 },
  };
}
