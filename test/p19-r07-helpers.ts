// Shared by P19's R07 tests: a colony with the fake tool and runs started the way the dispatcher
// starts them (`startTask`), on a git project, a plain-folder project, or no project at all.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { ModHost } from '../src/host/client.js';
import type { Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { PipeServer } from '../src/pipe/server.js';
import { startTask, type StartDeps, type StartOutcome } from '../src/runs/start.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { addFakeTool } from './fake-adapter.js';
import { assign, core, ok } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { scratchRepo } from './repo-helpers.js';
import { folder } from './work-helpers.js';

export const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  runs: { ...DEFAULT_SETTINGS.runs, turnTimeoutMs: 20_000, startTimeoutMs: 10_000 },
};

const open: { ledger: Ledger; host: ModHost; pipe: PipeServer }[] = [];
afterEach(async () => {
  for (const { ledger, host, pipe } of open.splice(0)) {
    await pipe.stop();
    await host.stop();
    await ledger.close();
  }
});

export interface RunFleet {
  home: string;
  sessions: string;
  /** Project `shop` (a git repository), when asked for. */
  repo?: string;
  /** Project `notes` (a plain folder, no version control), when asked for. */
  notes?: string;
  deps: StartDeps;
  ledger: Ledger;
}

/**
 * A colony with the fake tool and persons `ana` (lane `fake/<lane>`, with `worktrees`); `git`
 * makes project `shop` and `plain` project `notes`.
 */
export async function runFleet(
  options: { lane?: string; git?: boolean; plain?: boolean; settings?: Settings } = {},
): Promise<RunFleet> {
  const home = await folder();
  const { sessions } = addFakeTool(home);
  const out: Pick<RunFleet, 'repo' | 'notes'> = {};
  if (options.git) {
    out.repo = scratchRepo({ 'a.txt': 'a\n' }).repo;
    await ok(home, ['project', 'add', 'shop', out.repo]);
  }
  if (options.plain) {
    out.notes = tempDir();
    writeFileSync(path.join(out.notes, 'a.txt'), 'first a\n');
    await ok(home, ['project', 'add', 'notes', out.notes]);
  }
  await ok(home, [
    'create',
    'person',
    'ana',
    '--lane',
    `fake/${options.lane ?? 'silent'}`,
    '--ability',
    'worktrees',
  ]);
  const ledger = await core(home);
  const host = new ModHost({ env: { ...process.env } });
  const pipe = await PipeServer.start({ ledger });
  open.push({ ledger, host, pipe });
  const deps: StartDeps = {
    home,
    homedir: homedir(),
    env: process.env,
    settings: options.settings ?? SETTINGS,
    ledger,
    host,
    receiver: pipe,
    loader: new PartsLoader({ home }),
  };
  return { home, sessions, ...out, deps, ledger };
}

/** Gives ana a one-off task of `text` in `project` (none: no project); its id. */
export function give(
  f: RunFleet,
  text: string,
  project?: string,
  extra: string[] = [],
): Promise<string> {
  return assign(f.home, [
    'ana',
    '--task',
    text,
    ...(project === undefined ? [] : ['--project', project]),
    ...extra,
  ]);
}

export async function runTask(f: RunFleet, id: string): Promise<StartOutcome> {
  return startTask(f.deps, { task: (await f.ledger.task(id))! });
}

/** Every prompt the fake tool got in `outcome`'s run, joined. */
export function prompts(f: RunFleet, outcome: StartOutcome): string {
  const file = path.join(
    path.dirname(f.sessions),
    'fake-inputs',
    `${outcome.outcome!.session}.jsonl`,
  );
  return readFileSync(file, 'utf8');
}

/** A folder that exists, for a scratch use. */
export function made(...parts: string[]): string {
  const dir = path.join(tempDir(), ...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
}
