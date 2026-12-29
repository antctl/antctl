// A replay of a flow script that was cut off is run once more before the script counts as broken. No
// process is started: each one is played by hand.
import type { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { replayScript } from '../src/flows/script/replay.js';

/** What each process started prints; one with nothing to print goes on until it is ended. */
const printed = vi.hoisted((): (string | undefined)[] => []);
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: (() => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => child.emit('close', null),
    });
    const text = printed.shift();
    if (text !== undefined) {
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from(text));
        child.emit('close', 0);
      });
    }
    return child;
  }) as unknown as typeof spawn,
}));

afterEach(() => void vi.useRealTimers());

const INPUT = { file: 's.js', source: 'return 1;', input: '', finished: [], before: [], parts: [] };
const DONE = { state: 'done', value: 1, calls: [], dropped: [], logs: [], unused: [] };

it('runs a replay that was cut off once more, and takes one cut off twice for broken', async () => {
  vi.useFakeTimers();
  printed.push(undefined, JSON.stringify(DONE));
  const again = replayScript(INPUT);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await again).toEqual(DONE);

  printed.push(undefined, undefined);
  const never = replayScript(INPUT);
  await vi.advanceTimersByTimeAsync(40_000);
  expect(await never).toMatchObject({
    state: 'failed',
    why: expect.stringContaining('20 seconds'),
  });
});
