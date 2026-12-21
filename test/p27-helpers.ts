// Shared by the flow tests that run real entry tasks through `startTask` with a scripted fake tool
// (test/fixtures/p27-flow-tool.mjs): a folder, its adapter, an optional scratch git project, and a
// driver that runs a flow run's open entries one after another.
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { ModHost } from '../src/host/client.js';
import type { FlowEntryRow, Ledger } from '../src/ledger/ledger.js';
import { PartsLoader } from '../src/mods/loader.js';
import { PipeServer } from '../src/pipe/server.js';
import { allowedEnvironment } from '../src/proc/env.js';
import { startTask, type StartDeps, type StartOutcome } from '../src/runs/start.js';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings/settings.js';
import { noHooksDir, type GitEnv } from '../src/worktrees/git.js';
import { addFakeTool } from './fake-adapter.js';
import { core, ok } from './goal-helpers.js';
import { REPO_DIR } from './helpers.js';
import { scratchRepo } from './repo-helpers.js';
import { folder } from './work-helpers.js';

export const FLOW_TOOL = path.join(REPO_DIR, 'test', 'fixtures', 'p27-flow-tool.mjs');

/** The lane every step of these flows runs on (the fake adapter's cheap one). */
export const FAKE_LANE = 'fake/report';

const SETTINGS: Settings = {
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

export interface FlowFleet {
  home: string;
  sessions: string;
  deps: StartDeps;
  ledger: Ledger;
  git: GitEnv;
  /** The scratch repository of project `shop`, when the fleet has one. */
  repo?: string;
  /** What `deps.notice` was told. */
  notices: string[];
  /** Sets the tool's replies, one per turn it serves, in order. */
  script(replies: (string | { text: string; touch?: [string, string][] })[]): void;
}

/**
 * A folder whose fake adapter runs the scripted flow tool (each turn's usage costs $0.01), the ledger
 * as the harness, a pipe, and, with `git`, project `shop` on a scratch repository.
 */
export async function flowFleet(options: { git?: boolean } = {}): Promise<FlowFleet> {
  const home = await folder();
  const { sessions } = addFakeTool(home);
  // The adapter runs this repo's scripted tool instead of fake-tool.mjs, and its usage has a cost.
  const file = path.join(home, 'adapters', 'fake', 'index.js');
  const code = readFileSync(file, 'utf8');
  const patched = code
    .replace(/const TOOL = ".*";/, `const TOOL = ${JSON.stringify(FLOW_TOOL)};`)
    .replace(
      'amounts: { input: usage.input, output: usage.output }',
      'amounts: { input: usage.input, output: usage.output, cost_usd: 0.01 }',
    );
  if (patched === code || !patched.includes('cost_usd'))
    throw new Error('the adapter was not patched');
  writeFileSync(file, patched);
  let repo: string | undefined;
  if (options.git === true) {
    repo = scratchRepo().repo;
    await ok(home, ['project', 'add', 'shop', repo]);
  }
  const ledger = await core(home);
  const host = new ModHost({ env: { ...process.env } });
  const pipe = await PipeServer.start({ ledger });
  open.push({ ledger, host, pipe });
  const notices: string[] = [];
  const deps: StartDeps = {
    home,
    homedir: homedir(),
    env: process.env,
    settings: SETTINGS,
    ledger,
    host,
    receiver: pipe,
    loader: new PartsLoader({ home }),
    notice: (text: string) => void notices.push(text),
  } as StartDeps;
  const git: GitEnv = {
    env: allowedEnvironment(SETTINGS.runs.baseEnvironment, process.env),
    noHooks: noHooksDir(home),
  };
  return {
    home,
    sessions,
    deps,
    ledger,
    git,
    notices,
    ...(repo === undefined ? {} : { repo }),
    script(replies) {
      writeFileSync(path.join(path.dirname(sessions), 'flow-script.json'), JSON.stringify(replies));
    },
  };
}

/** Runs each open entry of the flow run, one after another, until none is left (or `limit` runs). */
export async function drive(f: FlowFleet, run: string, limit = 12): Promise<StartOutcome[]> {
  const outcomes: StartOutcome[] = [];
  for (let at = 0; at < limit; at += 1) {
    const entry = (await f.ledger.flowEntries(run)).find((one) => one.answer === null);
    if (entry === undefined) break;
    const task = (await f.ledger.task(entry.task))!;
    if (task.state !== 'queued') break;
    outcomes.push(await startTask(f.deps, { task }));
  }
  return outcomes;
}

export interface Prompt {
  resumed: boolean;
  input: string;
  cwd: string;
}

/** Every prompt the tool got in the runs of `entry`'s task, oldest first (follow-ups included). */
export async function promptsOf(f: FlowFleet, entry: FlowEntryRow): Promise<Prompt[]> {
  const out: Prompt[] = [];
  const seen = new Set<string>();
  for (const run of await f.ledger.runs(entry.task)) {
    if (!run.session || seen.has(`${run.session}`)) continue;
    seen.add(run.session);
    const file = path.join(path.dirname(f.sessions), 'fake-inputs', `${run.session}.jsonl`);
    const lines = readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line !== '');
    out.push(...lines.map((line) => JSON.parse(line) as Prompt));
  }
  return out;
}
