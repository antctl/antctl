// Shared by P06's tests: a folder with two lanes and persons on the first, a goal, a live run of an
// agent with its token, and the ledger as the harness.
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';
import type { AgentRef } from '../src/agents/names.js';
import { coreCaller, type RunIdentity, type RunKind } from '../src/cli/caller.js';
import { ledgerFile } from '../src/home/home.js';
import { openLedger, type Ledger } from '../src/ledger/ledger.js';
import { RUN_TOKEN_ENV } from '../src/name.js';
import { tokenForTurn } from '../src/runs/token.js';
import { cli, folder } from './work-helpers.js';

export const LANES = `
[lanes."claude-code/haiku"]
tool = "claude-code"
model = "haiku"
vendor = "anthropic"
pool = "claude-plan"
tier = "cheap"

[lanes."codex/luna"]
tool = "codex"
model = "luna"
vendor = "openai"
pool = "codex-plan"
tier = "cheap"
`;

/** `antctl <argv>`, which must exit 0; its stdout. */
export async function ok(
  home: string,
  argv: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<string> {
  const result = await cli(home, argv, env);
  expect(result.code, `${argv.join(' ')}: ${result.stderr}`).toBe(0);
  return result.stdout;
}

/** A folder with two lanes and persons `names` on the first. */
export async function fleet(names: string[] = ['ana', 'bo', 'cy']): Promise<string> {
  const home = await folder();
  appendFileSync(path.join(home, 'lanes.toml'), LANES);
  for (const name of names) {
    await ok(home, ['create', 'person', name, '--lane', 'claude-code/haiku', '--everywhere']);
  }
  return home;
}

/** The ledger as the harness. */
export function core(home: string): Promise<Ledger> {
  return openLedger(ledgerFile(home), { caller: coreCaller() });
}

/** Runs `fn` on the ledger as the harness, and closes it. */
export async function withCore<T>(home: string, fn: (ledger: Ledger) => Promise<T>): Promise<T> {
  const ledger = await core(home);
  try {
    return await fn(ledger);
  } finally {
    await ledger.close();
  }
}

export interface LiveRun {
  run: string;
  identity: RunIdentity;
  token: string;
  env: NodeJS.ProcessEnv;
}

/** A live run of `agent` (a wake run, or a run of `task`), and its token's environment. */
export async function liveRun(
  home: string,
  agent: AgentRef,
  options: { task?: string; kind?: RunKind; pipe?: string } = {},
): Promise<LiveRun> {
  return withCore(home, async (ledger) => {
    const kind = options.kind ?? (options.task === undefined ? 'wake' : 'task');
    const run = await ledger.startRun({
      kind,
      lane: 'claude-code/haiku',
      why: 'test',
      effort: 'low',
      agent,
      ...(options.task === undefined ? {} : { task: options.task }),
      ...(options.pipe === undefined ? {} : { pipe: options.pipe }),
    });
    const identity: RunIdentity = {
      run: run.id,
      task: options.task ?? null,
      runKind: kind,
      turn: 1,
      agent,
    };
    const { token } = await tokenForTurn(ledger, identity);
    return { run: run.id, identity, token, env: { [RUN_TOKEN_ENV]: token } };
  });
}

/** `goal add`'s goal id: its first line. */
export async function addGoal(
  home: string,
  argv: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<string> {
  return (await ok(home, ['goal', 'add', ...argv], env)).split('\n')[0]!;
}

/**
 * The long id of the task whose short id is in `assign`'s text output (`task <shortId>: …`, P30
 * point 3), looked up in the ledger.
 */
export async function longTaskId(home: string, assignOutput: string): Promise<string> {
  const short = /^task ([0-9a-f]{8}):/m.exec(assignOutput)?.[1];
  expect(short, assignOutput).toBeDefined();
  return withCore(home, async (ledger) => (await ledger.idsEndingWith('tasks', short!))[0]!);
}

/** `assign`'s task id: the long id, which only `--json` gives (P30 point 3). */
export async function assign(
  home: string,
  argv: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<string> {
  return (JSON.parse(await ok(home, ['assign', ...argv, '--json'], env)) as { id: string }).id;
}
