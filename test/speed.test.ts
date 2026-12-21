// Advisory timings (P28 point 5, P20 phase 5), in the second pass of `pnpm test` with the machine to
// itself. The gate is the module count in import-graph.test.ts; this only watches the wall clock:
// bare Node, three reads and the console's first full view, one at a time, one warm-up and then the
// median of 10, through the real entry (`node dist/bin.js`, which is what the package's bin runs).
// Results are stored per machine (host name, Node version, commit) in test/.speed/results.json
// (git-ignored). A result more than 30% slower than the usual one for this machine and Node (the
// median of its last 5 stored) fails only when it is also more than 100 ms slower; otherwise it
// warns. The usual result, not the best, so one lucky run doesn't make every later one look slow.
// The first run only stores.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ENV_PREFIX, NEST_ENV } from '../src/name.js';
import { BIN, REPO_DIR, envWith, tempDir } from './helpers.js';

const RUNS = 10;
const RELATIVE = 0.3;
const ABSOLUTE_MS = 100;
const STORE = path.join(REPO_DIR, 'test', '.speed', 'results.json');

interface Stored {
  host: string;
  node: string;
  commit: string;
  date: string;
  ms: Record<string, number>;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function commit(): string {
  const result = spawnSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: REPO_DIR,
    encoding: 'utf8',
  });
  return result.status === 0 ? result.stdout.trim() : 'unknown';
}

function load(): Stored[] {
  try {
    return JSON.parse(readFileSync(STORE, 'utf8')) as Stored[];
  } catch {
    return [];
  }
}

describe('speed (advisory; one machine, one at a time)', () => {
  it(
    'reads and the console stay close to the usual result stored for this machine',
    { timeout: 900_000 },
    () => {
      const nest = tempDir();
      const env = envWith({
        [NEST_ENV]: nest,
        [`${ENV_PREFIX}COLONY`]: path.join(nest, 'colonies', 'speed'),
      });
      for (const key of Object.keys(env)) {
        if (/RUN_TOKEN$|_PIPE$/.test(key)) delete env[key];
      }
      const time = (args: string[] | undefined): number => {
        const argv = args === undefined ? ['-e', '0'] : [BIN, ...args];
        const started = process.hrtime.bigint();
        spawnSync(process.execPath, argv, { env, stdio: 'ignore', windowsHide: true });
        return Number(process.hrtime.bigint() - started) / 1e6;
      };
      const init = spawnSync(process.execPath, [BIN, 'init', '--no-check'], {
        env,
        encoding: 'utf8',
      });
      expect(init.status, init.stderr).toBe(0);

      const ms: Record<string, number> = {};
      const measure = (name: string, args: string[] | undefined): void => {
        time(args); // the warm-up
        const runs: number[] = [];
        for (let i = 0; i < RUNS; i += 1) runs.push(time(args));
        ms[name] = Math.round(median(runs));
      };
      measure('bare node', undefined);
      measure('--help', ['--help']);
      measure('status', ['status']);
      measure('inbox', ['inbox']);

      // The console's first full view: scripts/measure-speed.mjs's pseudo-terminal run, the first of
      // its runs being the warm-up and the median of the other 10 "warm".
      const consoleRun = spawnSync(
        process.execPath,
        [
          path.join(REPO_DIR, 'scripts', 'measure-speed.mjs'),
          '--console-only',
          '--runs',
          String(RUNS + 1),
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 600_000 },
      );
      expect(consoleRun.status, consoleRun.stderr).toBe(0);
      const warm = /^settled: cold \S+, warm (\d+)/m.exec(consoleRun.stdout);
      expect(warm, consoleRun.stdout).not.toBeNull();
      ms['console first full view'] = Number(warm![1]);

      const host = hostname();
      const node = process.version;
      const earlier = load();
      const mine = earlier.filter((one) => one.host === host && one.node === node);
      const lines: string[] = [];
      const failures: string[] = [];
      for (const [name, value] of Object.entries(ms)) {
        const stored = mine
          .map((one) => one.ms[name])
          .filter((one): one is number => typeof one === 'number')
          .slice(-5)
          .sort((a, b) => a - b);
        const mid = Math.floor(stored.length / 2);
        const usual =
          stored.length === 0
            ? Infinity
            : stored.length % 2 === 1
              ? stored[mid]!
              : Math.round((stored[mid - 1]! + stored[mid]!) / 2);
        if (!Number.isFinite(usual)) {
          lines.push(`${name}: ${value} ms (first result on this machine)`);
          continue;
        }
        const slower = value - usual;
        const note = `${name}: ${value} ms, usual ${usual} ms (${slower >= 0 ? '+' : ''}${slower})`;
        lines.push(note);
        if (value > usual * (1 + RELATIVE)) {
          if (slower > ABSOLUTE_MS) failures.push(note);
          else console.warn(`speed warning (under ${ABSOLUTE_MS} ms slower): ${note}`);
        }
      }
      console.log(`speed on ${host}, Node ${node}:\n${lines.join('\n')}`);

      mkdirSync(path.dirname(STORE), { recursive: true });
      writeFileSync(
        STORE,
        `${JSON.stringify(
          [...earlier, { host, node, commit: commit(), date: new Date().toISOString(), ms }],
          null,
          2,
        )}\n`,
      );
      expect(failures, `more than 30% and ${ABSOLUTE_MS} ms slower than the usual result`).toEqual(
        [],
      );
      expect(existsSync(STORE)).toBe(true);
    },
  );
});
