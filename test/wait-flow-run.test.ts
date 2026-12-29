// FR-18.50: `antctl wait <run>` takes a flow run: it returns when a `you` step waits, the run is held
// or has ended, or the time is up, changes nothing, and `antctl guide` points to it. The wait is
// started before what it waits for happens, so one that only looks once is noticed.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Ledger } from '../src/ledger/ledger.js';
import { COMMAND } from '../src/name.js';
import { core, fleet } from './goal-helpers.js';
import { answerReport, endEntry, LANE, openEntry, startFlow, TWO_STEPS } from './p26-helpers.js';
import { cli, folder, type CliResult } from './work-helpers.js';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closers.splice(0).reverse()) await close();
});

async function harness(home: string): Promise<Ledger> {
  const ledger = await core(home);
  closers.push(() => ledger.close());
  return ledger;
}

/** An agent's step, then one for you, then an agent's again. */
const YOU_FLOW = `
[[step]]
id = "draft"
who = "${LANE}"

[[step]]
id = "ok"
who = "you"
does = "Pick one."
answers = ["yes", "no"]
next = { yes = "after", no = "end" }

[[step]]
id = "after"
who = "${LANE}"
`;

/** Starts the wait on `run` and comes back while it waits, after it has looked a few times. */
async function startWait(
  home: string,
  run: string,
  more: string[] = [],
): Promise<{ ended: Promise<CliResult> }> {
  const looks = vi.spyOn(Ledger.prototype, 'flowRun');
  let over = false;
  // The limit is only for a wait that hangs.
  const argv = ['wait', run, '--every', '50ms', '--timeout', '60s', ...more];
  const ended = cli(home, argv).finally(() => (over = true));
  await vi.waitFor(() => expect(looks.mock.calls.length).toBeGreaterThan(5), 30_000);
  looks.mockRestore();
  expect(over).toBe(false);
  return { ended };
}

describe(`${COMMAND} wait <run> (FR-18.50)`, () => {
  it('returns the question of a you step as soon as it waits, with the answers it takes', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { run, entry } = await startFlow(ledger, YOU_FLOW);
    const waiting = await startWait(home, run.id);
    await endEntry(ledger, entry, { reason: 'report', report: answerReport('done') });
    const text = await waiting.ended;
    expect(text.code).toBe(1);
    expect(text.stdout).toContain('outcome: you');
    expect(text.stdout).toContain('Pick one.');
    expect(text.stdout).toContain('(answers: yes, no)');
    expect(text.stdout).toContain(`${COMMAND} answer`);

    // One that waits already is given at once, by the run's short id too, and nothing is written.
    const before = await ledger.historyEnd();
    const json = await cli(home, ['wait', run.id.slice(-8), '--timeout', '60s', '--json']);
    expect(json.code).toBe(1);
    const parsed = JSON.parse(json.stdout) as {
      outcome: string;
      timed_out: boolean;
      asks: string[];
    };
    expect(parsed).toMatchObject({ outcome: 'you', timed_out: false });
    expect(parsed.asks.join('\n')).toContain('Pick one.');
    expect(parsed.asks.join('\n')).toContain('(answers: yes, no)');
    expect(await ledger.historyEnd()).toBe(before);
    // The step still waits for its answer, and the run goes on with it.
    const answered = await cli(home, ['flow', 'answer', run.id, 'yes']);
    expect(answered.code, answered.stderr).toBe(0);
    expect((await openEntry(ledger, run.id)).step).toBe('after');
  });

  it('returns when the run has ended, with its state: done exits 0, stopped 1', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { run, entry } = await startFlow(ledger, TWO_STEPS);
    const waiting = await startWait(home, run.id);
    await endEntry(ledger, entry, { reason: 'report', report: answerReport('fail') });
    const done = await waiting.ended;
    expect(done.code, done.stderr).toBe(0);
    expect(done.stdout).toContain('ended');
    expect(done.stdout).toContain('outcome: done');

    const { run: other } = await startFlow(ledger, TWO_STEPS);
    const waitsToo = await startWait(home, other.id);
    const stop = await cli(home, ['flow', 'stop', other.id]);
    expect(stop.code, stop.stderr).toBe(0);
    const stopped = await waitsToo.ended;
    expect(stopped.code).toBe(1);
    expect(stopped.stdout).toContain('ended (stopped)');
    expect(stopped.stdout).toContain('outcome: stopped');
  });

  it('returns when the run is held, with the reason and what to run', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { run, entry } = await startFlow(ledger, TWO_STEPS);
    const waiting = await startWait(home, run.id);
    await endEntry(ledger, entry, {
      reason: 'report',
      report: answerReport('blocked', { summary: 'missing file' }),
    });
    const held = await waiting.ended;
    expect(held.code).toBe(1);
    expect(held.stdout).toContain('held (blocked)');
    expect(held.stdout).toContain('outcome: held');
    expect(held.stdout).toContain('holds at a: blocked');
    const id = (await ledger.requests({ state: 'open' })).find((one) => one.goal === run.goal)!.id;
    expect(held.stdout).toContain(`${COMMAND} answer ${id.slice(-8)} "<step>"`);
    expect(held.stdout).toContain(`${COMMAND} flow stop ${run.id.slice(-8)}`);
  });

  it('with --timeout returns the current state, says that the time was up and changes nothing', async () => {
    const home = await fleet([]);
    const ledger = await harness(home);
    const { run } = await startFlow(ledger, TWO_STEPS);
    const before = await ledger.historyEnd();
    const limits = ['--timeout', '100ms', '--every', '50ms'];
    const text = await cli(home, ['wait', run.id.slice(-8), ...limits]);
    expect(text.code).toBe(1);
    expect(text.stdout).toContain('running');
    expect(text.stdout).toContain('outcome: timeout');
    const json = await cli(home, ['wait', run.id, ...limits, '--json']);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({
      outcome: 'timeout',
      timed_out: true,
      state: 'running',
    });
    expect(await ledger.historyEnd()).toBe(before);
  });

  it('the guide tells a session to follow started work with it in the background', async () => {
    const guide = await cli(await folder(), ['guide']);
    expect(guide.code, guide.stderr).toBe(0);
    const line = guide.stdout.split('\n').find((one) => /wait <id>.*background/i.test(one));
    expect(line).toContain('flow run');
  });
});
