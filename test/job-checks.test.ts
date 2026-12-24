// A job's own check (`assign --check`, FR-10.33), a named file that isn't there (FR-10.09) and a report
// antctl had to write (FR-10.26): what is sent back to the agent, what ends the task, and the words shown
// beside "done". The runs are the fake tool's, started as the dispatcher starts them; what it answers to
// which prompt is in its `script.json`.
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { coreCaller } from '../src/cli/caller.js';
import { ledgerFile } from '../src/home/home.js';
import { openLedger, type Ledger } from '../src/ledger/ledger.js';
import { sendToPipe } from '../src/pipe/client.js';
import { PIPE_INTERFACE } from '../src/pipe/protocol.js';
import { PipeServer } from '../src/pipe/server.js';
import { runCheckCommand } from '../src/runs/command.js';
import { tokenForTurn } from '../src/runs/token.js';
import { assign, ok } from './goal-helpers.js';
import { TIMEOUT_SCALE, tempDir } from './helpers.js';
import { give, prompts, runFleet, runTask, type RunFleet } from './p19-r07-helpers.js';
import { cli, folder } from './work-helpers.js';

const report = (outputs = 'none'): string[] => [
  'report',
  ...['--status', 'done', '--summary', 'all set', '--outputs', outputs],
  ...['--unsure', 'none', '--next', 'none'],
];

/** What the fake tool runs for a prompt that holds `when`. */
function script(
  f: RunFleet,
  rules: { when: string[]; unless?: string[]; run: string[][] }[],
): void {
  writeFileSync(path.join(f.sessions, 'script.json'), JSON.stringify(rules));
}

/** A fleet on the plain folder `notes` whose agent hands its report in, and again after a failure. */
async function reporting(outputs?: string): Promise<RunFleet> {
  const f = await runFleet({ plain: true });
  script(f, [
    { when: ['job-go'], run: [report(outputs)] },
    { when: ["this job's check failed"], run: [report()] },
  ]);
  writeFileSync(path.join(f.notes!, 'ok.mjs'), 'console.log("fine")\n');
  writeFileSync(path.join(f.notes!, 'never.mjs'), 'console.log("the moon"); process.exit(3)\n');
  writeFileSync(
    path.join(f.notes!, 'once.mjs'),
    'import { existsSync, writeFileSync } from "node:fs";\n' +
      'if (!existsSync("seen.txt")) { writeFileSync("seen.txt", "x"); process.exit(1); }\n',
  );
  return f;
}

const shown = async (f: RunFleet, id: string): Promise<string> =>
  (await cli(f.home, ['task', id.slice(-8)])).stdout;
const lastRun = async (f: RunFleet, id: string) => (await f.ledger.runs(id)).at(-1)!;

describe("a job's own check (FR-10.33)", () => {
  it('that passes ends the task done and is named, and stats counts it', async () => {
    const f = await reporting();
    const id = await give(f, 'job-go', 'notes', ['--check', 'node ok.mjs']);
    expect((await runTask(f, id)).outcome?.reason).toBe('report');
    expect(await f.ledger.runTurns((await lastRun(f, id)).id)).toMatchObject({ turns: 1 });
    expect(await shown(f, id)).toContain('state: done, check passed: `node ok.mjs`');
    const wait = await cli(f.home, ['wait', id.slice(-8)]);
    expect(wait.code).toBe(0);
    expect(wait.stdout).toContain('is done, check passed: `node ok.mjs`');
    expect(wait.stdout).not.toContain('verified');
    expect(await ok(f.home, ['stats'])).toContain('checked: 1 passed');
  });

  it('that fails goes back to the agent once, in the same conversation', async () => {
    const f = await reporting();
    const id = await give(f, 'job-go', 'notes', ['--check', 'node once.mjs']);
    const result = await runTask(f, id);
    expect(result.outcome?.reason).toBe('report');
    expect(await f.ledger.runs(id)).toHaveLength(1);
    expect(await f.ledger.runTurns((await lastRun(f, id)).id)).toMatchObject({ turns: 2 });
    expect(prompts(f, result)).toContain('ended with exit code 1');
    expect(await shown(f, id)).toContain('state: done, check passed: `node once.mjs`');
  });

  it('that fails twice sends the task to its assigner with the end of its output', async () => {
    const f = await reporting();
    const id = await give(f, 'job-go', 'notes', ['--check', 'node never.mjs']);
    await runTask(f, id);
    expect((await f.ledger.task(id))?.state).toBe('awaiting-assigner');
    const wait = await cli(f.home, ['wait', id.slice(-8)]);
    expect(wait.code).toBe(1);
    expect(wait.stdout).toContain('its check failed: `node never.mjs` (exit code 3)');
    expect(wait.stdout).toContain('the moon');
    await ok(f.home, ['task', id.slice(-8), 'accept']);
    expect(await shown(f, id)).toContain('done, check failed');
  });

  it('is run for a process given a job too', async () => {
    const f = await reporting();
    await ok(f.home, [
      ...['create', 'process', 'looker', '--about', 'Look.', '--report-to', 'you'],
      ...['--mode', 'once', '--messages', '--lane', 'fake/silent'],
    ]);
    const id = await assign(f.home, [
      ...['looker', '--task', 'job-go', '--project', 'notes', '--check', 'node ok.mjs'],
    ]);
    await runTask(f, id);
    expect(await shown(f, id)).toContain('check passed: `node ok.mjs`');
  });

  it('a job without one says so', async () => {
    const f = await reporting();
    const id = await give(f, 'job-go', 'notes');
    await runTask(f, id);
    expect(await shown(f, id)).toContain('state: done, not checked');
  });

  it('is one command on one line, and stands beside a Done when given as a part', async () => {
    const f = await reporting();
    for (const bad of ['', 'one\ntwo']) {
      const refused = await cli(f.home, ['assign', 'ana', '--task', 'x', '--check', bad]);
      expect(refused.code).toBe(2);
      expect(refused.stderr).toContain('--check is one command, on one line');
    }
    const id = await give(f, 'job-go', 'notes', [
      ...['--part', 'Done when=The word banana is in it.', '--check', 'node ok.mjs'],
    ]);
    const text = prompts(f, await runTask(f, id));
    expect(text).toContain('The word banana is in it.');
    expect(text).toContain('itself runs `node ok.mjs`');
  });

  it('is named by the guide', async () => {
    expect((await cli(await folder(), ['guide'])).stdout).toContain('--check "npm test"');
  });
});

describe('a file a done report names that is not there (FR-10.09)', () => {
  it('is refused once; the corrected report is taken in the same turn', async () => {
    const f = await reporting();
    script(f, [{ when: ['job-go'], run: [report('file ghost.md'), report()] }]);
    const id = await give(f, 'job-go', 'notes');
    await runTask(f, id);
    expect(await f.ledger.runTurns((await lastRun(f, id)).id)).toMatchObject({ turns: 1 });
    expect(await shown(f, id)).not.toContain('file missing');
    expect((await f.ledger.task(id))?.state).toBe('done');
  });

  it('is named when it is still missing; one called removed is not', async () => {
    const f = await reporting();
    const outputs = 'file ghost.md; file old.md (removed); file ok.mjs (only read)';
    script(f, [{ when: ['job-go'], run: [report(outputs), report(outputs)] }]);
    const id = await give(f, 'job-go', 'notes');
    await runTask(f, id);
    expect((await f.ledger.task(id))?.state).toBe('done');
    expect(await shown(f, id)).toContain('state: done, file missing: ghost.md, not checked');
  });

  it('is forgotten once a later report no longer names it', async () => {
    const f = await reporting();
    script(f, [
      {
        when: ['job-go'],
        unless: ["this job's check failed"],
        run: [report('file ghost.md'), report('file ghost.md')],
      },
      { when: ["this job's check failed"], run: [report()] },
    ]);
    const id = await give(f, 'job-go', 'notes', ['--check', 'node once.mjs']);
    await runTask(f, id);
    const text = await shown(f, id);
    expect(text).toContain('check passed: `node once.mjs`');
    expect(text).not.toContain('file missing');
  });
});

describe('a job whose agent gave no report (FR-10.26)', () => {
  it('ends done and says so; what it changed after a failed check is listed too', async () => {
    const f = await reporting();
    script(f, []);
    const id = await give(f, 'fake:touch=first.txt fake:late=second.txt', 'notes', [
      ...['--check', 'node once.mjs'],
    ]);
    const result = await runTask(f, id);
    expect(result.outcome?.reason).toBe('report');
    expect(await shown(f, id)).toMatch(/state: done, .*no report from the agent/);
    const body = await f.ledger.runEndBody((await lastRun(f, id)).id);
    const files = (body?.['files'] as { path: string }[]).map((one) => one.path);
    expect(files).toEqual(expect.arrayContaining(['first.txt', 'second.txt']));
  });
});

describe('running a check', () => {
  const run = (command: string, options: { signal?: AbortSignal; timeoutMs?: number } = {}) =>
    runCheckCommand(command, {
      cwd: tempDir(),
      env: process.env as Record<string, string>,
      signal: options.signal ?? new AbortController().signal,
      timeoutMs: options.timeoutMs ?? 60_000,
    });
  const wait = (ms: number): string => `node -e "setTimeout(() => {}, ${ms})"`;

  it('gives its exit code and output, and takes in both halves of a chain', async () => {
    expect(await run('node -e "console.log(12)" && node -e "process.exit(7)"')).toMatchObject({
      code: 7,
      output: expect.stringContaining('12') as string,
      timedOut: false,
    });
  });

  it('ends when its command does, whatever that left running', async () => {
    const left = 15_000 * TIMEOUT_SCALE;
    const command =
      process.platform === 'win32' ? `start "" /b ${wait(left)}` : `${wait(left)} &\necho started`;
    const before = Date.now();
    expect(await run(command)).toMatchObject({ code: 0, timedOut: false });
    expect(Date.now() - before).toBeLessThan(left - 2_000);
  });

  it('ends at its time limit and when it is stopped', async () => {
    const long = wait(60_000);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 500);
    const [late, stopped] = await Promise.all([
      run(long, { timeoutMs: 500 }),
      run(long, { signal: stop.signal }),
    ]);
    expect(late.timedOut).toBe(true);
    expect(stopped.timedOut).toBe(false);
  });

  it('says why it did not start, with no exit code', async () => {
    const gone = path.join(tempDir(), 'gone');
    expect(existsSync(gone)).toBe(false);
    const ran = await runCheckCommand('echo hi', {
      cwd: gone,
      env: process.env as Record<string, string>,
      signal: new AbortController().signal,
      timeoutMs: 60_000,
    });
    expect(ran.code).toBeUndefined();
    expect(ran.error).toContain('ENOENT');
  });
});

describe('a report still being looked at as its turn ends', () => {
  const open: { ledger: Ledger; pipe: PipeServer }[] = [];
  afterEach(async () => {
    for (const { ledger, pipe } of open.splice(0)) {
      await pipe.stop();
      await ledger.close();
    }
  });

  it('is held for its check, not stored, and a second one meanwhile is refused', async () => {
    const ledger = await openLedger(ledgerFile(await folder()), { caller: coreCaller() });
    const pipe = await PipeServer.start({ ledger });
    open.push({ ledger, pipe });
    const task = await ledger.createTask({ kind: 'check', title: 'check a/x', lane: 'a/x' });
    const run = await ledger.startRun({
      ...{ task: task.id, lane: 'a/x', kind: 'check' as const, why: 'w', effort: 'low' as const },
    });
    const identity = { run: run.id, task: task.id, runKind: 'check' as const, turn: 1 };
    const { token } = await tokenForTurn(ledger, identity);
    let looked!: () => void;
    const looking = new Promise<void>((resolve) => (looked = resolve));
    let go!: () => void;
    const gate = new Promise<undefined>((resolve) => (go = () => resolve(undefined)));
    pipe.open(token, identity, {
      hold: true,
      sendBack: () => {
        looked();
        return gate;
      },
    });
    const send = () =>
      sendToPipe(pipe.address, {
        v: PIPE_INTERFACE,
        type: 'report',
        token,
        fields: { status: 'done', summary: 's', outputs: 'none', unsure: 'none', next: 'none' },
      });
    const first = send();
    await looking;
    expect(await send()).toMatchObject({ ok: false });
    pipe.close(token);
    const settled = pipe.settled(run.id);
    go();
    await settled;
    expect(await first).toMatchObject({ ok: true, status: 'done' });
    expect(pipe.held(run.id)).toBe(true);
    expect(await ledger.report(run.id)).toBeUndefined();
  });
});
