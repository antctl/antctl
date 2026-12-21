// P07 phase 1: the terminal-manager client (ADR-0019; P07 points 0.1, 0.2 and 0.10; NFR-11):
// Herdr's API over one `hc connect` child, its typed errors, the protocol generation, a child that
// dies mid-call, and finding Herdr and its core without starting one. Everything runs against the
// fake `hc`; the tests never see your real Herdr (test/hide-herdr.ts).
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HerdrClient, HerdrError, withoutControlVariables } from '../src/runtime/herdr/client.js';
import { detectHerdr, findHc } from '../src/runtime/herdr/detect.js';
import { fakeHcWithoutCore, fakeHerdr, startCore } from './herdr-helpers.js';
import { tempDir } from './helpers.js';

/** A program that prints its variable, then waits for its stdin to close. */
const ECHO_AND_WAIT = [
  process.execPath,
  '-e',
  'console.log("pane says " + process.env.FL_TEST_VALUE); process.stdin.resume();',
];

describe('the tests and your Herdr (P07 point 0.10)', () => {
  it("can't reach a real hc: it's off the PATH and the pane variables are gone", () => {
    expect(findHc(process.env)).toBeUndefined();
    expect(Object.keys(process.env).filter((name) => /^HC_/i.test(name))).toEqual([]);
  });
});

describe('the Herdr client (ADR-0019, P07 point 0.1)', () => {
  it('runs a terminal with labels and env, lists it by label, reads, labels, interrupts, kills and removes it', async () => {
    const herdr = await fakeHerdr();
    const { client } = herdr;
    const started = await client.run({
      argv: ECHO_AND_WAIT,
      cwd: tempDir(),
      env: { FL_TEST_VALUE: 'hello' },
      name: 'ac-test-one',
      labels: { antctl: 'abcd1234', kind: 'check' },
      noParent: true,
      noNotify: true,
    });
    expect(started).toMatchObject({
      name: 'ac-test-one',
      state: 'live',
      labels: { kind: 'check' },
    });
    const listed = await client.list({ antctl: 'abcd1234' });
    expect(listed.map((one) => one.address)).toEqual([started.address]);
    expect(await client.list({ antctl: 'other' })).toEqual([]);
    await expect
      .poll(() => client.read(started.address), { timeout: 10_000 })
      .toContain('pane says hello');
    expect((await client.label(started.address, { taken: 'yes' })).labels).toMatchObject({
      taken: 'yes',
    });
    expect((await client.get('ac-test-one')).address).toBe(started.address);
    expect((await client.interrupt(started.address)).outcome).toBeTypeOf('string');
    // A live terminal isn't removed.
    await expect(client.rm(started.address)).rejects.toMatchObject({ kind: 'live' });
    expect(await client.kill(started.address)).toMatchObject({
      state: 'finished',
      reason: 'killed',
    });
    expect(await client.list({ antctl: 'abcd1234' })).toEqual([]);
    expect((await client.list({ antctl: 'abcd1234' }, true)).length).toBe(1);
    expect(await client.rm(started.address)).toBe(started.address);
    await expect(client.get(started.address)).rejects.toMatchObject({ kind: 'not_found' });
    const calls = (await herdr.calls()).map((call) => call.method);
    expect(calls).toContain('terminal.run');
    const run = (await herdr.calls()).find((call) => call.method === 'terminal.run');
    expect(run?.params).toMatchObject({
      no_parent: true,
      no_notify: true,
      env: { FL_TEST_VALUE: 'hello' },
    });
  });

  it('gives a typed error for a name taken', async () => {
    const { client } = await fakeHerdr();
    const terminal = {
      argv: ECHO_AND_WAIT,
      cwd: tempDir(),
      env: {},
      name: 'ac-same',
      labels: {},
      noParent: true,
      noNotify: true,
    };
    const first = await client.run(terminal);
    const second = await client.run(terminal).catch((error: unknown) => error);
    expect(second).toBeInstanceOf(HerdrError);
    expect(second).toMatchObject({ kind: 'name_taken' });
    await client.kill(first.address);
  });

  it('refuses a core of another protocol generation, with the fix', async () => {
    const { client } = await fakeHerdr({ generation: 2 });
    const error = await client.list().catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ kind: 'unsupported_generation' });
    expect((error as HerdrError).fix).toContain('runtime to "native"');
  });

  it('fails a call cut off by the child dying as cut-off, and the next call reopens', async () => {
    const herdr = await fakeHerdr();
    const client = new HerdrClient({ program: herdr.program, env: herdr.env, backoffMs: 50 });
    try {
      expect(await client.list()).toEqual([]);
      expect(client.starts).toBe(1);
      await expect(client.call('fake.die')).rejects.toMatchObject({ kind: 'cut-off' });
      expect(await client.list()).toEqual([]);
      expect(client.starts).toBe(2);
    } finally {
      await client.close();
    }
  });

  it("says unavailable when no core runs, and doesn't start one", async () => {
    const { program, env, state } = fakeHcWithoutCore();
    const client = new HerdrClient({ program, env });
    try {
      await expect(client.list()).rejects.toMatchObject({ kind: 'unavailable' });
    } finally {
      await client.close();
    }
    expect(path.basename(state)).toBe('hc-state');
  });

  it('starts hc connect without the pane control variables', () => {
    const env = withoutControlVariables({
      PATH: 'x',
      HC_TERMINAL_SOCKET: 's',
      hc_terminal_id: 't1',
      HC_SCOPE: 'x',
      HC_SESSION: 'keep',
    });
    expect(env).toEqual({ PATH: 'x', HC_SESSION: 'keep' });
  });
});

describe('finding Herdr (P07 points 0.2 and 0.3)', () => {
  it('is not installed without hc on the PATH', async () => {
    expect(await detectHerdr({ PATH: tempDir() })).toEqual({ installed: false });
  });

  it('finds hc with no core running, then with its core, never starting one', async () => {
    const { env, state } = fakeHcWithoutCore();
    const without = await detectHerdr(env);
    expect(without).toMatchObject({ installed: true, version: '0.1.23', core: { running: false } });
    expect((without as { core: { why: string } }).core.why).toContain('not reachable');
    await startCore(state);
    expect(await detectHerdr(env)).toMatchObject({
      installed: true,
      core: { running: true, version: '0.1.23' },
    });
  });
});
