// The fake Herdr for the terminal-manager tests (P07 point 0.10): a fake core holding real child
// processes as terminals, and a fake `hc` on a PATH of its own (an npm-style `.cmd` shim on
// Windows, a link elsewhere), so `hc` is found the way the real one is. Every core is stopped after
// its test, and ends by itself when the test process is gone.
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach } from 'vitest';
import { HerdrClient } from '../src/runtime/herdr/client.js';
import { findHc } from '../src/runtime/herdr/detect.js';
import type { ResolvedProgram } from '../src/proc/resolve.js';
import { killTree } from '../src/proc/kill.js';
import { REPO_DIR, tempDir } from './helpers.js';

export const FAKE_HC = path.join(REPO_DIR, 'test', 'fixtures', 'fake-hc.mjs');

export interface FakeHerdr {
  /** The core's state folder (FAKE_HC_STATE). */
  state: string;
  /** This process's environment with the fake `hc` first on PATH and its state folder set. */
  env: NodeJS.ProcessEnv;
  /** `hc` as `findHc` resolves it on `env`'s PATH. */
  program: ResolvedProgram;
  /** A client of its own, for looking at the core (closed after the test). */
  client: HerdrClient;
  /** Every API call the core took (the cues and `hello` left out). */
  calls(): Promise<{ method: string; params: Record<string, unknown> }[]>;
  /** Stops the core and every terminal in it. */
  stop(): Promise<void>;
}

const running: { stop: () => Promise<void> }[] = [];
afterEach(async () => {
  for (const one of running.splice(0)) await one.stop();
});

/** A folder holding a fake `hc` that `resolveProgram` finds on a PATH. */
export function fakeHcBin(): string {
  const dir = path.join(tempDir(), 'hc-bin');
  mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') {
    copyFileSync(FAKE_HC, path.join(dir, 'fake-hc.mjs'));
    writeFileSync(path.join(dir, 'hc.cmd'), '@ECHO off\r\n"%dp0%\\fake-hc.mjs" %*\r\n');
  } else {
    symlinkSync(FAKE_HC, path.join(dir, 'hc'));
  }
  return dir;
}

/** `env` with `dir` first on its PATH. */
export function withPathFirst(env: NodeJS.ProcessEnv, dir: string): NodeJS.ProcessEnv {
  const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
  const rest = Object.fromEntries(Object.entries(env).filter(([name]) => name !== key));
  return { ...rest, PATH: [dir, env[key] ?? ''].filter(Boolean).join(path.delimiter) };
}

/** A fake `hc` on PATH with no core running yet (`startCore` starts one). */
export function fakeHcWithoutCore(): {
  state: string;
  env: NodeJS.ProcessEnv;
  program: ResolvedProgram;
} {
  const state = path.join(tempDir(), 'hc-state');
  mkdirSync(state, { recursive: true });
  const env = { ...withPathFirst(process.env, fakeHcBin()), FAKE_HC_STATE: state };
  const program = findHc(env);
  if (!program) throw new Error("the fake hc isn't found on its PATH");
  return { state, env, program };
}

/** Starts a fake core in `state`; resolves once it listens. */
export async function startCore(
  state: string,
  options: { generation?: number } = {},
): Promise<() => Promise<void>> {
  const core = spawn(
    process.execPath,
    [
      FAKE_HC,
      'core',
      state,
      '--parent',
      String(process.pid),
      ...(options.generation ? ['--generation', String(options.generation)] : []),
    ],
    { stdio: 'ignore', windowsHide: true, env: { ...process.env, FAKE_HC_STATE: state } },
  );
  const until = Date.now() + 15_000;
  while (!existsSync(path.join(state, 'core.json'))) {
    if (Date.now() > until || core.exitCode !== null) throw new Error("the fake core didn't start");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const stop = async (): Promise<void> => {
    if (core.exitCode !== null || core.pid === undefined) return;
    const gone = new Promise((resolve) => core.once('exit', resolve));
    core.kill('SIGTERM');
    const late = setTimeout(() => void killTree(core.pid!), 5_000);
    await gone;
    clearTimeout(late);
  };
  running.push({ stop });
  return stop;
}

/** A running fake Herdr, stopped after the test. */
export async function fakeHerdr(options: { generation?: number } = {}): Promise<FakeHerdr> {
  const { state, env, program } = fakeHcWithoutCore();
  const stopCore = await startCore(state, options);
  const client = new HerdrClient({ program, env });
  const stop = async (): Promise<void> => {
    await client.close();
    await stopCore();
  };
  running.unshift({ stop: () => client.close() });
  return {
    state,
    env,
    program,
    client,
    calls: async () => {
      const looker = new HerdrClient({ program, env });
      try {
        return (
          (await looker.call('fake.calls')) as {
            calls: FakeHerdr['calls'] extends () => Promise<infer C> ? C : never;
          }
        ).calls;
      } finally {
        await looker.close();
      }
    },
    stop,
  };
}
