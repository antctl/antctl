// The real-Herdr harness (P07 point 0.10): only with ANTCTL_REAL_HERDR=1 on Windows, against a
// scratch core with its own HC_SESSION and scratch config paths, never your core. Your core's
// terminals are listed before and after, and a test that left one of its own there fails; a scratch
// core that turns out to be yours stops the test before anything runs. Nothing ever stops or
// restarts your core.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { expect } from 'vitest';
import { HerdrClient, withoutControlVariables } from '../src/runtime/herdr/client.js';
import type { ResolvedProgram } from '../src/proc/resolve.js';
import { tempDir } from './helpers.js';

export const REAL_HERDR =
  process.env.ANTCTL_REAL_HERDR === '1' &&
  process.platform === 'win32' &&
  process.env.ANTCTL_TEST_REAL_HC !== undefined;

interface Listed {
  address: string;
  name?: string | null;
  labels?: Record<string, string>;
}

function hcJson(hc: string, args: string[], env: NodeJS.ProcessEnv): Record<string, unknown> {
  try {
    return JSON.parse(
      execFileSync(hc, [...args, '--json'], {
        env,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30_000,
      }),
    ) as Record<string, unknown>;
  } catch (error) {
    return { error: String((error as Error).message) };
  }
}

export interface ScratchHerdr {
  env: NodeJS.ProcessEnv;
  program: ResolvedProgram;
  client: HerdrClient;
  /** Stops the scratch core and checks your core has none of this test's terminals. */
  stop(): Promise<void>;
}

/** A scratch Herdr core of its own, for one test. */
export async function scratchHerdr(): Promise<ScratchHerdr> {
  const hc = process.env.ANTCTL_TEST_REAL_HC!;
  const plain = withoutControlVariables(process.env);
  // `hc` back on the PATH the test's processes get.
  plain.PATH = [path.dirname(hc), plain.PATH ?? ''].join(path.delimiter);
  const yours = hcJson(hc, ['server', 'status'], plain) as { core?: { id?: string } };
  const before = new Set(
    ((hcJson(hc, ['ls', '--all'], plain).terminals as Listed[] | undefined) ?? []).map(
      (t) => t.address,
    ),
  );
  const dir = tempDir();
  const env: NodeJS.ProcessEnv = {
    ...plain,
    HC_SESSION: `antctl-test-${randomBytes(4).toString('hex')}`,
    XDG_CONFIG_HOME: path.join(dir, 'config'),
    XDG_STATE_HOME: path.join(dir, 'state'),
    XDG_DATA_HOME: path.join(dir, 'data'),
    XDG_RUNTIME_DIR: path.join(dir, 'run'),
  };
  hcJson(hc, ['server', 'start'], env);
  const scratch = hcJson(hc, ['server', 'status'], env) as { core?: { id?: string } };
  if (!scratch.core?.id || scratch.core.id === yours.core?.id) {
    throw new Error('the scratch Herdr core is missing or is yours: stopping before anything runs');
  }
  const program: ResolvedProgram = { program: hc, prefix: [], via: hc };
  const client = new HerdrClient({ program, env });
  return {
    env,
    program,
    client,
    stop: async () => {
      await client.close();
      const check = hcJson(hc, ['server', 'status'], env) as { core?: { id?: string } };
      if (check.core?.id === scratch.core?.id) hcJson(hc, ['server', 'stop'], env);
      const after = (hcJson(hc, ['ls', '--all'], plain).terminals as Listed[] | undefined) ?? [];
      const added = after.filter(
        (t) =>
          !before.has(t.address) && (t.labels?.antctl !== undefined || /^ac-/.test(t.name ?? '')),
      );
      expect(added, "your Herdr core gained a test's terminals").toEqual([]);
    },
  };
}
