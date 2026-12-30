// What a `cmd` step has printed while it runs (the live file the UI reads), and how the tree's data
// says why a step or agent failed or was blocked. Commands are real small Node scripts run through
// `startCmd`, each held at a known point until the test makes its gate file.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { coreCaller } from '../src/cli/caller.js';
import { startCmd } from '../src/flows/cmd.js';
import { liveOutputFile } from '../src/flows/live-output.js';
import type { Ledger } from '../src/ledger/ledger.js';
import type { Report } from '../src/reports/report.js';
import { endTask, RunStop } from '../src/runs/end.js';
import { recordReport } from '../src/runs/runner.js';
import type { StartOutcome } from '../src/runs/start.js';
import { DEFAULT_SETTINGS } from '../src/settings/settings.js';
import { buildTree, type TreeNode } from '../src/tree/build.js';
import { assign, core, fleet, liveRun, ok } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { answerReport, endEntry, LANE, startFlow, type HowItEnds } from './p26-helpers.js';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/** The ledger as the harness, closed after the test. */
async function harness(home: string): Promise<Ledger> {
  const ledger = await core(home);
  closers.push(() => ledger.close());
  return ledger;
}

const forward = (file: string): string => file.replaceAll('\\', '/');

/** A script file of `body`, which can `await gate(file)`; the flow's `cmd` line that runs it. */
function nodeCommand(body: string): string {
  const file = path.join(tempDir(), 'step.mjs');
  writeFileSync(
    file,
    `import { existsSync } from 'node:fs';
const gate = async (file) => {
  const end = Date.now() + 20_000;
  while (!existsSync(file)) {
    if (Date.now() > end) process.exit(9);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
${body}
`,
  );
  return `node "${forward(file)}"`;
}

/** A command that writes each of `parts`, and waits for the gate after each but the last. */
function printing(parts: string[], gates: string[]): string {
  return nodeCommand(
    parts
      .map((part, i) => {
        const gate = gates[i];
        const wait = gate === undefined ? '' : `\nawait gate(${JSON.stringify(gate)});`;
        return `process.stdout.write(${JSON.stringify(part)});${wait}`;
      })
      .join('\n'),
  );
}

const gateFiles = (count: number): string[] => {
  const dir = tempDir();
  return Array.from({ length: count }, (_, i) => path.join(dir, `gate-${i}`));
};
const open = (gate: string): void => writeFileSync(gate, '');

const cmdFlow = (command: string): string => `
[[step]]
id = "run"
cmd = '${command}'
gives = ["log"]
`;

function deps(home: string, ledger: Ledger, signal?: AbortSignal) {
  return {
    home,
    homedir: tempDir(),
    env: process.env,
    settings: DEFAULT_SETTINGS,
    ledger: ledger.as(coreCaller()),
    host: {} as never,
    receiver: {} as never,
    loader: {} as never,
    ...(signal === undefined ? {} : { signal }),
  };
}

/** A flow run of one `cmd` step running `command`, started and left running. */
async function running(command: string, before?: (ledger: Ledger) => void) {
  const home = await fleet([]);
  const ledger = await harness(home);
  before?.(ledger);
  const { run, entry } = await startFlow(ledger, cmdFlow(command));
  const controller = new AbortController();
  const done: Promise<StartOutcome> = startCmd(deps(home, ledger, controller.signal), {
    task: (await ledger.task(entry.task))!,
  });
  // A test that fails half way leaves no command behind (closed before the ledger is).
  closers.push(async () => {
    controller.abort(new RunStop('stopped', 'the test ended', 'task'));
    await done.catch(() => undefined);
  });
  const live = liveOutputFile(home, run.id, entry.task);
  return { ledger, run, entry, controller, done, live };
}

const read = (file: string): string => (existsSync(file) ? readFileSync(file, 'utf8') : '');

async function expectLive(file: string, text: string): Promise<void> {
  await expect.poll(() => read(file), { timeout: 15_000, interval: 50 }).toBe(text);
}

function expectGone(live: string): void {
  expect(existsSync(live)).toBe(false);
  expect(existsSync(`${live}.tmp`)).toBe(false);
}

describe('what a command step prints while it runs', () => {
  it('is in the live file, grows with it, and is gone when the command has ended', async () => {
    const [first, second] = gateFiles(2) as [string, string];
    const step = await running(printing(['one\n', 'two\n', ''], [first, second]));
    await expectLive(step.live, 'one\n');
    open(first);
    await expectLive(step.live, 'one\ntwo\n');
    open(second);
    await step.done;
    expectGone(step.live);
    const given = await step.ledger.flowOutputs(step.run.id, { name: 'log' });
    expect(given.map((one) => one.value)).toEqual(['one\ntwo\n']);
  }, 60_000);

  it('holds whole lines only', async () => {
    const [first, second] = gateFiles(2) as [string, string];
    const step = await running(printing(['whole\nhalf', '-rest\n', ''], [first, second]));
    await expectLive(step.live, 'whole\n');
    open(first);
    await expectLive(step.live, 'whole\nhalf-rest\n');
    open(second);
    await step.done;
  }, 60_000);

  it('has a secret-shaped value redacted', async () => {
    const token = ['gh', 'p_', 'a1B2'.repeat(9)].join('');
    const [gate] = gateFiles(1) as [string];
    const step = await running(printing([`token ${token} end\n`, ''], [gate]));
    await expectLive(step.live, 'token [redacted:github-token] end\n');
    open(gate);
    await step.done;
  }, 60_000);

  it('holds back a private key block until its end line has come', async () => {
    const dashes = '-'.repeat(5);
    const line = (edge: string): string => `${dashes}${edge} ${'PRIVATE'} KEY${dashes}\n`;
    const [first, second] = gateFiles(2) as [string, string];
    const step = await running(
      printing(
        [`before\n${line('BEGIN')}bm90LWEta2V5\n`, `${line('END')}after\n`, ''],
        [first, second],
      ),
    );
    await expectLive(step.live, 'before\n');
    open(first);
    await expectLive(step.live, 'before\n[redacted:private-key]\nafter\n');
    open(second);
    await step.done;
  }, 60_000);

  it('holds back a credential value of several lines until all of it has come', async () => {
    const parts = ['first-part-1234', 'second-part-5678', 'third-part-9012'];
    const value = parts.join('\n');
    const [first, second] = gateFiles(2) as [string, string];
    const step = await running(
      printing([`before\n${parts[0]}\n${parts[1]}\n`, `${parts[2]}\nafter\n`, ''], [first, second]),
      (ledger) => ledger.hideValues([{ name: 'deploy-key', value }]),
    );
    await expectLive(step.live, 'before\n');
    open(first);
    await expectLive(step.live, 'before\n[redacted:deploy-key]\nafter\n');
    for (const part of parts) expect(read(step.live)).not.toContain(part);
    open(second);
    await step.done;
  }, 60_000);

  it('is cut to its last 64 KB, on a character boundary', async () => {
    const line = `${'é'.repeat(99)}\n`; // 199 bytes
    const last = 'the last line!\n'; // 15 bytes, so the cut falls inside an `é`
    const [gate] = gateFiles(1) as [string];
    const step = await running(printing([line.repeat(2000) + last, ''], [gate]));
    await expect
      .poll(() => read(step.live).endsWith(last), { timeout: 15_000, interval: 50 })
      .toBe(true);
    const bytes = readFileSync(step.live);
    expect(bytes.length).toBe(65_535);
    const text = bytes.toString('utf8');
    expect(text).not.toContain('\uFFFD');
    expect(text).toBe(`${'é'.repeat(24)}\n${line.repeat(329)}${last}`);
    open(gate);
    await step.done;
  }, 60_000);

  it('leaves no live file when the command is stopped', async () => {
    const [never] = gateFiles(1) as [string];
    const step = await running(printing(['going\n', ''], [never]));
    await expectLive(step.live, 'going\n');
    step.controller.abort(new RunStop('stopped', 'stopped by the test', 'task'));
    const outcome = await step.done;
    expect(outcome.run.endReason).toBe('stopped');
    expectGone(step.live);
  }, 60_000);
});

/** A folder that is a project, so its tasks and flow runs are in its tree. */
async function project(names: string[] = []) {
  const home = await fleet(names);
  const ledger = await harness(home);
  const folder = tempDir();
  await ok(home, ['project', 'add', 'shop', folder]);
  const node = async (id: string): Promise<TreeNode> => {
    const tree = await buildTree(ledger, { home, folder });
    const found = tree.nodes.find((one) => one.id === id);
    if (!found) throw new Error(`the tree has no node ${id}`);
    return found;
  };
  return { home, ledger, node };
}

/** One lane step that is not run again after an error. */
const ONE_STEP = `
[[step]]
id = "a"
who = "${LANE}"
answers = ["pass", "fail"]
next = { pass = "end", fail = "end" }
on_error = { retries = 0, then = "escalate" }
`;

/** The tree's node of a one-step flow run whose step's run ended as `how` says. */
async function endedStep(how: HowItEnds): Promise<TreeNode> {
  const { ledger, node } = await project();
  const { entry } = await startFlow(ledger, ONE_STEP, { project: 'shop' });
  await endEntry(ledger, entry, how);
  return node(entry.task);
}

/** The tree's node of a `cmd` step that exited with `code`. */
async function exitedStep(code: number): Promise<TreeNode> {
  const { home, ledger, node } = await project();
  const { entry } = await startFlow(ledger, cmdFlow(nodeCommand(`process.exit(${code});`)), {
    project: 'shop',
  });
  await startCmd(deps(home, ledger), { task: (await ledger.task(entry.task))! });
  return node(entry.task);
}

describe("why the tree says a flow's step failed", () => {
  it.each(['stuck', 'finished'] as const)(
    "a run ended %s with a why: that why's first line",
    async (reason) => {
      const node = await endedStep({ reason, why: 'the reason\nand more about it' });
      expect(node.flow?.answer).toBe('error');
      expect(node.failure).toBe('the reason');
    },
  );

  it('a run ended with no why: the reason it ended', async () => {
    const node = await endedStep({ reason: 'stuck' });
    expect(node.flow?.answer).toBe('error');
    expect(node.failure).toBe('the run ended stuck');
  });

  it("an error answer that keeps a text of its own: that text's first line", async () => {
    // A `done` report with no answer is an error of the step, whose `raw` is the report's summary.
    const node = await endedStep({
      reason: 'report',
      report: {
        status: 'done',
        summary: 'looked at it\nno verdict',
        outputs: [],
        unsure: 'none',
        next: 'none',
      },
    });
    expect(node.flow?.answer).toBe('error');
    expect(node.failure).toBe('looked at it');
  });

  it('a command that exits 3: its exit code', async () => {
    const node = await exitedStep(3);
    expect(node.flow?.answer).toBe('error');
    expect(node.failure).toBe('exit 3');
  }, 60_000);

  it('a command that passes: nothing', async () => {
    const node = await exitedStep(0);
    expect(node.flow?.answer).toBe('pass');
    expect(node.failure).toBeNull();
  }, 60_000);

  it('a report that passes: nothing', async () => {
    const node = await endedStep({ reason: 'report', report: answerReport('pass') });
    expect(node.flow?.answer).toBe('pass');
    expect(node.failure).toBeNull();
  });
});

describe('what the tree says of an agent by its last report', () => {
  /** A task whose one run ended with a report of `status`. */
  async function reported(status: 'blocked' | 'done' | 'failed', summary = 's') {
    const found = await project(['ana']);
    const id = await assign(found.home, ['ana', '--task', 'lead', '--project', 'shop']);
    const live = await liveRun(found.home, 'person:ana', { task: id });
    const report: Report = { status, summary, outputs: [], unsure: 'none', next: 'none' };
    await recordReport(found.ledger, live.identity, report, 'command');
    const run = (await found.ledger.run(live.run))!;
    const core = found.ledger.as(coreCaller());
    const state = await endTask(core, run, 'report', { report, interruptionsInARow: 2 });
    await core.endRun(run.id, { reason: 'report', task: state!, detail: {} });
    return { ...found, id };
  }

  it('blocked, naming nothing that would start it again, it is marked blocked, with why', async () => {
    const { ledger, node, id } = await reported('blocked', 'no key');
    expect((await ledger.task(id))!.state).toBe('blocked');
    const shown = await node(id);
    expect(shown.state).toBe('failed');
    expect(shown.blocked).toBe(true);
    expect(shown.failure).toBe('no key');
  });

  it('blocked and back with its assigner it has failed, and is marked blocked', async () => {
    const { ledger, node, id } = await reported('blocked');
    await ledger.as(coreCaller()).moveTask(id, 'awaiting-assigner', 'test');
    const shown = await node(id);
    expect(shown.state).toBe('failed');
    expect(shown.blocked).toBe(true);
  });

  it('blocked and then dropped it is stopped, with no failure and nothing left to unblock', async () => {
    const { ledger, node, id } = await reported('blocked');
    await ledger.as(coreCaller()).moveTask(id, 'dropped', 'test');
    const shown = await node(id);
    expect(shown.state).toBe('stopped');
    expect(shown.blocked).toBeUndefined();
    expect(shown.failure).toBeNull();
  });

  // As a flow's step does: the reason is what the agent said, not that its run ended with a report.
  it("a `failed` report: failed, with the first line of the report's summary as why", async () => {
    const { node, id } = await reported('failed', 'the build is broken\nsee the log');
    const shown = await node(id);
    expect(shown.state).toBe('failed');
    expect(shown.blocked).toBeUndefined();
    expect(shown.failure).toBe('the build is broken');
  });

  it('a `done` report is not marked blocked', async () => {
    const { node, id } = await reported('done');
    const shown = await node(id);
    expect(shown.state).toBe('done');
    expect(shown.blocked).toBeUndefined();
    expect(shown.failure).toBeNull();
  });
});
