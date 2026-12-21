// Shared by P04's tests: a set-up folder, and `antctl` run in-process against it.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { resolveCaller } from '../src/cli/caller.js';
import { main } from '../src/cli/main.js';
import { setUpFolder } from '../src/home/setup.js';
import { noStore } from './fake-store.js';
import { tempDir } from './helpers.js';

/** A fresh folder as `init` step 2 leaves it, with no agent tools found. */
export async function folder(): Promise<string> {
  const home = path.join(tempDir(), 'fleet');
  await setUpFolder(home, resolveCaller({}));
  return home;
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs `antctl <argv> --colony <home>` in this process with `env` as its environment. */
export async function cli(
  home: string,
  argv: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<CliResult> {
  let stdout = '';
  let stderr = '';
  const code = await main([...argv, '--colony', home], {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    env,
    cwd: home,
    homedir: tempDir(),
    credentialStore: noStore,
  });
  return { code, stdout, stderr };
}

/** A real folder beside the colony (inside its temp parent) to use as a project's folder. */
export function projectFolder(home: string, name: string): string {
  const dir = path.join(path.dirname(home), `project-${name}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}
