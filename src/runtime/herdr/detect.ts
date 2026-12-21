// Finding Herdr (ADR-0019; P07 points 0.2 and 0.3): `hc` on the PATH, resolved as the agent tools'
// programs are (never a shell), its version, and whether its core runs. antctl never starts,
// stops or restarts a terminal manager's core: an ordinary `hc` command (`hc connect` among them)
// may start a stopped one, so the core is asked with `hc server status`, which doesn't.
import { homedir } from 'node:os';
import * as v from 'valibot';
import { resolveProgram, type ResolvedProgram } from '../../proc/resolve.js';
import { runProgram } from '../../proc/run.js';
import { withoutControlVariables } from './client.js';

/** Herdr's command. */
export const HC = 'hc';

/** How long `hc --version` or `hc server status` may take. */
const PROBE_TIMEOUT_MS = 10_000;

const StatusSchema = v.looseObject({
  version: v.string(),
  pid: v.number(),
  core: v.looseObject({ id: v.string() }),
});

export type HerdrFound =
  | { installed: false }
  | {
      installed: true;
      program: ResolvedProgram;
      /** `hc`'s own version, when it said. */
      version?: string;
      /** The core: running with its version, or why not. */
      core:
        | { running: true; version: string; pid: number; id: string }
        | { running: false; why: string };
    };

/** `hc` on `env`'s PATH. */
export function findHc(env: NodeJS.ProcessEnv): ResolvedProgram | undefined {
  return resolveProgram({ command: HC }, env);
}

/** Herdr as it is now: installed or not, and whether its core runs, without starting one. */
export async function detectHerdr(
  env: NodeJS.ProcessEnv,
  program: ResolvedProgram | undefined = findHc(env),
): Promise<HerdrFound> {
  if (!program) return { installed: false };
  const run = (args: string[]) =>
    runProgram({
      program: program.program,
      args: [...program.prefix, ...args],
      env: withoutControlVariables(env),
      cwd: homedir(),
      timeoutMs: PROBE_TIMEOUT_MS,
    });
  const [version, status] = await Promise.all([
    run(['--version']),
    run(['server', 'status', '--json']),
  ]);
  const said = /(\d+\.\d+\.\d+\S*)/.exec(version.stdout)?.[1];
  const found = { installed: true as const, program, ...(said ? { version: said } : {}) };
  if (status.error !== undefined) return { ...found, core: { running: false, why: status.error } };
  if (status.timedOut) {
    return { ...found, core: { running: false, why: "hc server status didn't answer in time" } };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(status.stdout);
  } catch {
    parsed = undefined;
  }
  const checked = v.safeParse(StatusSchema, parsed);
  if (status.code === 0 && checked.success) {
    const { version: coreVersion, pid, core } = checked.output;
    return { ...found, core: { running: true, version: coreVersion, pid, id: core.id } };
  }
  // Errors come as `{"error": {kind, message, hint}}`, on stderr (or stdout).
  let why = `hc server status exited ${String(status.code)}`;
  for (const text of [status.stderr, status.stdout]) {
    try {
      const error = (JSON.parse(text.trim()) as { error?: { message?: unknown } }).error;
      if (typeof error?.message === 'string') {
        why = error.message;
        break;
      }
    } catch {
      // Not JSON.
    }
  }
  return { ...found, core: { running: false, why } };
}
