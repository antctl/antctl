// The update line a command prints (P53 decisions 2 and 3; FR-15.35; ADR-0039 points 3 and 4).
// `bin.ts` calls it after a command ran: it reads only the file the daemon keeps in the nest (no
// network), and when a newer version is out and the line wasn't shown in the last day, prints one
// line on stderr and records when. Quiet with `--json`, when stderr isn't a terminal, in CI, inside
// an agent's run, with `NO_UPDATE_NOTIFIER`, and with `update_check = false`. Never throws.
import os from 'node:os';
import { appVersion } from '../app.js';
import { nestDir, resolveHome } from '../home/home.js';
import { RUN_TOKEN_ENV } from '../name.js';
import { envValue } from '../proc/env.js';
import {
  newerVersion,
  olderThan,
  readUpdateState,
  updateCheckOffByEnv,
  updateLine,
  UPDATE_DAY_MS,
  writeUpdateState,
} from './update.js';

/** `--colony <x>` or `--colony=<x>` from the arguments, if given. */
function colonyFlag(args: readonly string[]): string | undefined {
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]!;
    if (arg === '--') return undefined;
    if (arg === '--colony') return args[at + 1];
    if (arg.startsWith('--colony=')) return arg.slice('--colony='.length);
  }
  return undefined;
}

/** Prints the update line for a command run with `args` when it is due. Never throws. */
export async function printUpdateNotice(
  args: readonly string[],
  options: {
    env?: NodeJS.ProcessEnv;
    stderr?: { isTTY?: boolean; write: (text: string) => unknown };
    now?: number;
  } = {},
): Promise<void> {
  try {
    const env = options.env ?? process.env;
    const stderr = options.stderr ?? process.stderr;
    if (stderr.isTTY !== true) return;
    if (args.includes('--json')) return;
    if (envValue(env, RUN_TOKEN_ENV)) return;
    if (updateCheckOffByEnv(env)) return;
    const homedir = os.homedir();
    const nest = nestDir(env, homedir);
    const state = readUpdateState(nest);
    const installed = appVersion();
    const latest = newerVersion(installed, state.latest);
    const now = options.now ?? Date.now();
    if (latest === undefined || !olderThan(state.shownAt, UPDATE_DAY_MS, now)) return;
    // The setting is read only when a line is due, so the everyday path loads no settings code.
    const home = resolveHome({ flag: colonyFlag(args), env, cwd: process.cwd(), homedir });
    const { loadSettings } = await import('../settings/settings.js');
    if (!(await loadSettings(home.dir)).settings.updateCheck) return;
    stderr.write(`${updateLine(latest, installed)}\n`);
    writeUpdateState(nest, { shownAt: new Date(now).toISOString() });
  } catch {
    // An update line that can't be made never fails the command.
  }
}
