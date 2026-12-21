// P07 phase 4: `antctl watch <person|task>` (FR-12.19, FR-11.02, FR-11.04; P07 point 0.11). A
// task's actions show as its run writes them, the watch goes on into the task's next run and ends
// when the task is final; a person's live runs are followed together, each line with its task's
// short id, and a person with no live run waits for its next. The runs here are rows and logs
// written by the test, as a run would write them; `herdr-runtime.test.ts` watches a real run in a
// terminal.
import { afterEach, describe, expect, it } from 'vitest';
import type { Io } from '../src/cli/context.js';
import { main } from '../src/cli/main.js';
import type { Ledger, RunRow } from '../src/ledger/ledger.js';
import { RunLog } from '../src/runs/logs.js';
import { addGoal, assign, core, fleet } from './goal-helpers.js';
import { noStore } from './fake-store.js';
import { tempDir } from './helpers.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Watching {
  /** What it printed so far, line by line. */
  lines: () => string[];
  stderr: () => string;
  /** Ctrl+C. */
  interrupt: () => void;
  done: Promise<number>;
}

/** `antctl watch <argv>` in this process, with a Ctrl+C the test can press. */
function watch(home: string, argv: string[]): Watching {
  let stdout = '';
  let stderr = '';
  let handler: ((signal: NodeJS.Signals) => void) | undefined;
  const io: Io = {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    env: {},
    cwd: home,
    homedir: tempDir(),
    credentialStore: noStore,
    signals: (listener) => {
      handler = listener;
      return () => (handler = undefined);
    },
  };
  const done = main(['watch', ...argv, '--colony', home], io);
  return {
    lines: () => stdout.split('\n').filter((line) => line !== ''),
    stderr: () => stderr,
    interrupt: () => handler?.('SIGINT'),
    done,
  };
}

interface Fleet {
  home: string;
  goal: string;
  ledger: Ledger;
}

async function setup(): Promise<Fleet> {
  const home = await fleet(['ana', 'bo']);
  const goal = await addGoal(home, ['watch the fleet']);
  const ledger = await core(home);
  cleanups.push(() => ledger.close());
  return { home, goal, ledger };
}

function task(f: Fleet, title: string): Promise<string> {
  return assign(f.home, ['ana', '--goal', f.goal, '--task', title, '--done-when', 'done']);
}

/** A run of `task` for ana, as the runner starts it, and its log. */
async function startRun(f: Fleet, taskId: string): Promise<{ run: RunRow; log: RunLog }> {
  const run = await f.ledger.startRun({
    task: taskId,
    kind: 'task',
    lane: 'claude-code/haiku',
    agent: 'person:ana',
    why: 'a test',
    effort: 'low',
    runtime: 'native',
  });
  return { run, log: new RunLog({ home: f.home, goal: f.goal, run: run.id }) };
}

describe('antctl watch <task> (FR-12.19, P07 point 0.11)', () => {
  it('shows actions as they are written, follows into the next run, and ends when the task is final', async () => {
    const f = await setup();
    const id = await task(f, 'build it');
    const first = await startRun(f, id);
    first.log.action(1, { kind: 'command', text: 'npm test' });
    const w = watch(f.home, [id.slice(-8)]);
    await expect.poll(w.lines, { timeout: 10_000 }).toContain('$ npm test');
    expect(w.lines()[0]).toBe(
      `── run ${first.run.id.slice(-8)} (person:ana) of task ${id.slice(-8)} on claude-code/haiku, runtime native`,
    );
    first.log.action(1, { kind: 'tool', text: 'Read: notes.md\nand more' });
    await expect.poll(w.lines, { timeout: 10_000 }).toContain('• Read: notes.md …');
    await f.ledger.endRun(first.run.id, { reason: 'interrupted', task: 'queued' });
    await expect
      .poll(w.lines, { timeout: 10_000 })
      .toContain(`── run ${first.run.id.slice(-8)} ended: interrupted`);
    // The task's next run, followed the same way.
    const second = await startRun(f, id);
    second.log.action(1, { kind: 'command', text: 'npm run build', ok: false });
    await expect.poll(w.lines, { timeout: 10_000 }).toContain('$ npm run build (failed)');
    await f.ledger.endRun(second.run.id, { reason: 'report', task: 'done' });
    expect(await w.done).toBe(0);
    expect(w.lines().slice(-3)).toEqual([
      '$ npm run build (failed)',
      `── run ${second.run.id.slice(-8)} ended: report`,
      `task ${id.slice(-8)} is done`,
    ]);
  }, 60_000);

  it('--json prints each action as stored with its run; --full shows every line', async () => {
    const f = await setup();
    const id = await task(f, 'build it');
    const { run, log } = await startRun(f, id);
    log.action(1, { kind: 'command', text: 'npm test' });
    log.line(1, 'out', 'all 12 tests passed');
    log.line(1, 'err', 'a warning');
    await f.ledger.endRun(run.id, { reason: 'report', task: 'done' });
    const json = watch(f.home, [id, '--json']);
    expect(await json.done).toBe(0);
    expect(json.lines().map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual([
      { run: run.id, task: id, at: expect.any(String), turn: 1, kind: 'command', text: 'npm test' },
    ]);
    const full = watch(f.home, [id, '--full']);
    expect(await full.done).toBe(0);
    expect(full.lines()).toEqual(expect.arrayContaining(['all 12 tests passed', '! a warning']));
  }, 60_000);

  it('names what it can’t find', async () => {
    const f = await setup();
    const w = watch(f.home, ['nobody-here']);
    expect(await w.done).toBe(1);
    expect(w.stderr()).toMatch(/there's no person, process or task "nobody-here"/);
  });
});

describe('antctl watch <person> (FR-12.19, P07 point 0.11)', () => {
  it('waits for a run, then interleaves its live runs with their task ids until Ctrl+C', async () => {
    const f = await setup();
    const w = watch(f.home, ['ana']);
    await expect
      .poll(w.lines, { timeout: 10_000 })
      .toContain('ana has no live run; waiting for its next');
    const one = await task(f, 'first');
    const two = await task(f, 'second');
    const a = await startRun(f, one);
    const b = await startRun(f, two);
    a.log.action(1, { kind: 'command', text: 'step one' });
    await expect.poll(w.lines, { timeout: 10_000 }).toContain(`[${one.slice(-8)}] $ step one`);
    b.log.action(1, { kind: 'command', text: 'step two' });
    await expect.poll(w.lines, { timeout: 10_000 }).toContain(`[${two.slice(-8)}] $ step two`);
    a.log.action(2, { kind: 'message', text: 'step three' });
    await expect.poll(w.lines, { timeout: 10_000 }).toContain(`[${one.slice(-8)}] » step three`);
    const shown = w.lines().filter((line) => line.startsWith('['));
    expect(shown).toEqual([
      `[${one.slice(-8)}] $ step one`,
      `[${two.slice(-8)}] $ step two`,
      `[${one.slice(-8)}] » step three`,
    ]);
    w.interrupt();
    expect(await w.done).toBe(0);
  }, 60_000);
});
