// P03 phase 2: the modification host (ADR-0010): part code runs in a child process over JSON lines,
// and a part that throws, hangs, exits the host or returns bad data gives the caller a clear error
// while the next call still works. P04 phase 10: the calls a lost host cut off are tried again, so
// only the part that took it down is blamed (FR-08.18).
import { afterEach, describe, expect, it } from 'vitest';
import * as v from 'valibot';
import { HostCallError, ModHost, callChecked } from '../src/host/client.js';
import { notPlainData } from '../src/host/protocol.js';
import { tempDir } from './helpers.js';
import { loadedPart } from './part-helpers.js';

const CODE = `
export function echo(...args) { return { args, pid: process.pid }; }
export function boom() { throw new Error('it broke'); }
export async function hang() { await new Promise(() => setInterval(() => undefined, 1000)); }
export function spin() { for (;;) {} }
export function quit() { process.exit(7); }
export function fn() { return () => 1; }
export function date() { return { when: new Date(0) }; }
export function nothing() {}
export function chatty() { console.log('hello', 42); process.stdout.write('raw\\n'); return 'ok'; }
export function marker() { globalThis.__partRan = true; return process.pid; }
export function env() { return Object.keys(process.env); }
export const notAFunction = 3;
`;

/** Another part, whose call answers after `ms`. */
const OTHER =
  'export const slow = (ms) => new Promise((r) => setTimeout(() => r("answered"), ms));\n';

const hosts: ModHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop();
});

function newHost(options: Partial<ConstructorParameters<typeof ModHost>[0]> = {}): ModHost {
  const host = new ModHost({ env: { ...process.env }, callTimeoutMs: 15_000, ...options });
  hosts.push(host);
  return host;
}

async function failure(promise: Promise<unknown>): Promise<HostCallError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HostCallError) return error;
    throw error;
  }
  throw new Error('expected the call to fail');
}

describe('the modification host (ADR-0010)', () => {
  it("answers calls in its own process, never the harness's", async () => {
    const part = await loadedPart(tempDir(), 'probe', CODE);
    const host = newHost();
    const value = (await host.call(part, 'echo', [1, 'two', { three: [3] }])) as {
      args: unknown[];
      pid: number;
    };
    expect(value.args).toEqual([1, 'two', { three: [3] }]);
    expect(value.pid).not.toBe(process.pid);
    expect(await host.call(part, 'marker')).toBe(host.pid);
    expect((globalThis as { __partRan?: boolean }).__partRan).toBeUndefined();
  });

  it('gives a clear error when a part throws, and the next call works', async () => {
    const part = await loadedPart(tempDir(), 'probe', CODE);
    const host = newHost();
    const error = await failure(host.call(part, 'boom'));
    expect([error.code, error.message]).toEqual(['threw', 'adapter/probe boom threw: it broke']);
    expect(await host.call(part, 'echo', [])).toMatchObject({ args: [] });
    expect(host.starts).toBe(1);
  });

  it('times out a part that hangs or spins, restarts the host, and the next call works', async () => {
    const part = await loadedPart(tempDir(), 'probe', CODE);
    // 1 s, not less: under a full test run a fresh host can take most of half a second to answer.
    const host = newHost({ callTimeoutMs: 1_000 });
    for (const fn of ['hang', 'spin']) {
      const error = await failure(host.call(part, fn));
      expect(error.code).toBe('timeout');
      expect(error.message).toMatch(new RegExp(`adapter/probe ${fn} took longer than 1 s`));
    }
    // The check that the next call works gets a part with a longer timeout of its own: under a
    // full test run the restarted host can take over 1 s to answer its first call.
    const patient = await loadedPart(tempDir(), 'patient', CODE, {
      extra: 'call_timeout_seconds = 30',
    });
    expect(await host.call(patient, 'echo', ['again'])).toMatchObject({ args: ['again'] });
    // A host that answered nothing meanwhile is restarted and the call tried again alone; only
    // that second timeout is the part's own (ADR-0010).
    expect(host.starts).toBe(5);
  });

  it("lets a part's manifest ask for a longer timeout", async () => {
    const part = await loadedPart(
      tempDir(),
      'slow',
      'export const wait = () => new Promise((r) => setTimeout(() => r(1), 700));\n',
      { extra: 'call_timeout_seconds = 5' },
    );
    expect(await newHost({ callTimeoutMs: 200 }).call(part, 'wait')).toBe(1);
  });

  it('reports a part that exits the host, and starts a new host for the next call', async () => {
    const part = await loadedPart(tempDir(), 'probe', CODE);
    const host = newHost();
    const error = await failure(host.call(part, 'quit'));
    // Tried again alone on a fresh host, it took that one down too: its own failure.
    expect([error.code, error.message]).toEqual([
      'threw',
      'adapter/probe: the modification host exited (exit code 7)',
    ]);
    expect(await host.call(part, 'echo', [])).toMatchObject({ args: [] });
    expect(host.starts).toBe(3);
  });

  it('tries again the calls a host lost through another part, and blames only that part (FR-08.18)', async () => {
    const part = await loadedPart(tempDir(), 'probe', CODE);
    const other = await loadedPart(tempDir(), 'other', OTHER);
    // Wide enough that a fresh host under a full test run still answers Y's retried call in time.
    const host = newHost({ callTimeoutMs: 5_000 });
    // Part X exits the host while part Y's call waits on it.
    const waiting = host.call(other, 'slow', [300]);
    const quit = failure(host.call(part, 'quit'));
    expect(await waiting).toBe('answered');
    expect((await quit).code).toBe('threw');
    // Part X spins, so the host answers nothing and Y's call times out first: it's cut off and
    // answered on a fresh host, and only X's own second try counts as a timeout.
    const slow = host.call(other, 'slow', [300]);
    const spin = failure(host.call(part, 'spin'));
    expect(await slow).toBe('answered');
    expect((await spin).code).toBe('timeout');
  }, 60_000);

  it('runs a second try alone: a new call waits for it, so the part that took the host down is blamed (ADR-0010 point 8; R02 E)', async () => {
    const part = await loadedPart(tempDir(), 'probe', CODE);
    const other = await loadedPart(tempDir(), 'other', OTHER);
    const host = newHost({ callTimeoutMs: 5_000 });
    const outcomes: string[] = [];
    host.observer = (one, outcome) =>
      outcomes.push(`${one.manifest.name} ${outcome.ok ? 'ok' : outcome.code}`);
    const quit = failure(host.call(part, 'quit'));
    // The host went, and X's second try has a fresh host: another part calls meanwhile.
    while (host.starts < 2) await new Promise((resolve) => setImmediate(resolve));
    const meanwhile = host.call(other, 'slow', [10]);
    const error = await quit;
    expect([error.code, error.part]).toEqual(['threw', 'adapter/probe']);
    expect(await meanwhile).toBe('answered');
    expect(outcomes).toEqual(['probe threw', 'other ok']);
  }, 60_000);

  it('cuts off the calls still waiting when it is stopped, and tries none again', async () => {
    const other = await loadedPart(tempDir(), 'other', OTHER);
    const host = newHost();
    const waiting = failure(host.call(other, 'slow', [5_000]));
    await new Promise((resolve) => setTimeout(resolve, 200));
    await host.stop();
    const error = await waiting;
    expect([error.code, error.message]).toEqual([
      'cut-off',
      'adapter/other: the modification host was stopped',
    ]);
    expect(host.starts).toBe(1);
  });

  it('refuses a missing function and results that are not plain data', async () => {
    const part = await loadedPart(tempDir(), 'probe', CODE);
    const host = newHost();
    expect((await failure(host.call(part, 'missing'))).code).toBe('not-found');
    expect((await failure(host.call(part, 'notAFunction'))).code).toBe('not-found');
    const cases: [string, RegExp][] = [
      ['fn', /the result is a function/],
      ['date', /the result\.when is a Date, not plain data/],
      ['nothing', /it returned nothing/],
    ];
    for (const [fn, why] of cases) {
      const error = await failure(host.call(part, fn));
      expect(error.code).toBe('bad-result');
      expect(error.message).toMatch(why);
    }
  });

  it("refuses a result that breaks the kind's schema", async () => {
    const part = await loadedPart(tempDir(), 'probe', CODE);
    const schema = v.object({ args: v.array(v.string()), pid: v.number() });
    const host = newHost();
    expect(await callChecked(host, part, 'echo', ['a'], schema)).toMatchObject({ args: ['a'] });
    const error = await failure(callChecked(host, part, 'echo', [1], schema));
    expect(error.code).toBe('bad-result');
    expect(error.message).toMatch(/adapter\/probe echo returned data that doesn't fit: args\.0: /);
  });

  it('turns what a part prints into log lines, keeping the answer intact', async () => {
    const part = await loadedPart(tempDir(), 'probe', CODE);
    const logs: string[] = [];
    const host = newHost({ onLog: (level, text, from) => logs.push(`${level} ${from} ${text}`) });
    expect(await host.call(part, 'chatty')).toBe('ok');
    expect(logs).toEqual(['info adapter/probe hello 42', 'info adapter/probe raw']);
  });

  it('gives part code only the environment it is handed', async () => {
    const part = await loadedPart(tempDir(), 'probe', CODE);
    const names = (await newHost({ env: { ONLY_THIS: '1' } }).call(part, 'env')) as string[];
    expect(names).toContain('ONLY_THIS');
    expect(names).not.toContain('PATHEXT');
    expect(names.some((name) => /secret|token|key/i.test(name))).toBe(false);
  });

  it('checks plain data the way the host does', () => {
    expect(notPlainData({ a: [1, 'x', null, { b: true }], skipped: undefined })).toBeUndefined();
    expect(notPlainData(Number.NaN)).toBe('the value is NaN');
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(notPlainData(cyclic)).toBe('the value.self refers back to itself');
    expect(notPlainData(Object.create(null) as object)).toBeUndefined();
    expect(notPlainData(10n)).toBe('the value is a bigint');
  });
});
