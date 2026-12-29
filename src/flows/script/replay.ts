// Runs one replay of a flow script in its own process (P74): a script that never comes back, or
// takes the process down, only costs that replay. The process gets no variables of yours, and node's
// own permission switch keeps it from files, programs and add-ons.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ReplayInput, ReplayOutput } from './worker.js';

const WORKER = fileURLToPath(new URL('./worker.js', import.meta.url));
/** Generous: a busy computer starts a process slowly, and a script itself needs a millisecond. */
const REPLAY_MS = 20_000;

/** The nearest `package.json` above the worker, which node reads to load it. */
function packageOf(file: string): string {
  for (let at = path.dirname(file); ; at = path.dirname(at)) {
    if (existsSync(path.join(at, 'package.json')) || path.dirname(at) === at) return at;
  }
}

/** One that was cut off, by the computer or by a script that never ends: which one isn't known. */
type CutOff = { cutOff: string };

/**
 * One replay; a process that breaks or takes too long is a failed one, with why. One that was cut off
 * is run once more first: the computer may have slept, or been too busy to start it.
 */
export async function replayScript(input: ReplayInput): Promise<ReplayOutput> {
  const first = await replayOnce(input);
  const out = 'cutOff' in first ? await replayOnce(input) : first;
  return 'cutOff' in out ? failed(out.cutOff) : out;
}

const failed = (why: string): ReplayOutput => ({
  state: 'failed',
  why,
  calls: [],
  dropped: [],
  logs: [],
  unused: [],
});

function replayOnce(input: ReplayInput): Promise<ReplayOutput | CutOff> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ['--permission', `--allow-fs-read=${path.join(packageOf(WORKER), '*')}`, WORKER, 'replay'],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: process.env.SYSTEMROOT === undefined ? {} : { SYSTEMROOT: process.env.SYSTEMROOT },
      },
    );
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      child.kill('SIGKILL');
    }, REPLAY_MS);
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ cutOff: `the script couldn't be run: ${error.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (late) {
        resolve({
          cutOff: `the script ran longer than ${REPLAY_MS / 1000} seconds without a call`,
        });
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(out).toString('utf8')) as ReplayOutput);
      } catch {
        const said = Buffer.concat(err)
          .toString('utf8')
          .trim()
          .split(/\r?\n/)
          .slice(0, 3)
          .join(' ');
        resolve(failed(`the script's process ended with ${code ?? 'no code'}: ${said}`));
      }
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(JSON.stringify(input));
  });
}
