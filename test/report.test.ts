// P04 phase 7: the report format, the local pipe and `antctl report` (ADR-0025, ADR-0012,
// ADR-0023; FR-10.07–FR-10.12, FR-09.13). The runs that call it through a fake tool are in
// runtime.test.ts. P04 phase 10: one report per run, checked inside the write that stores it.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { coreCaller, resolveCaller, runCaller } from '../src/cli/caller.js';
import { ledgerFile } from '../src/home/home.js';
import { WORK_EVENTS, openLedger, type Ledger } from '../src/ledger/ledger.js';
import { COMMAND, PIPE_ENV, RUN_TOKEN_ENV, TOKEN_PREFIX } from '../src/name.js';
import { sendToPipe } from '../src/pipe/client.js';
import { PIPE_INTERFACE } from '../src/pipe/protocol.js';
import { PipeServer } from '../src/pipe/server.js';
import { checkReport, fieldsFromText } from '../src/reports/report.js';
import { tokenForTurn } from '../src/runs/token.js';
import { REPO_DIR, tempDir } from './helpers.js';
import { cli, folder } from './work-helpers.js';

const open: { ledger: Ledger; pipe: PipeServer }[] = [];
afterEach(async () => {
  for (const { ledger, pipe } of open.splice(0)) {
    await pipe.stop();
    await ledger.close();
  }
});

const FIELDS = {
  status: 'done',
  summary: 'check passed',
  outputs: 'none',
  unsure: 'none',
  next: 'none',
};

/** A folder with a running check run, its turn's token, and a pipe serving it. */
async function served() {
  const home = await folder();
  const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
  const pipe = await PipeServer.start({ ledger });
  open.push({ ledger, pipe });
  const task = await ledger
    .as(resolveCaller({}))
    .createTask({ kind: 'check', title: 'check a/x', lane: 'a/x' });
  const run = await ledger.startRun({
    task: task.id,
    lane: 'a/x',
    kind: 'check',
    why: 'w',
    effort: 'low',
  });
  const identity = { run: run.id, task: task.id, runKind: 'check' as const, turn: 1 };
  const { token } = await tokenForTurn(ledger, identity);
  pipe.open(token, identity);
  const env = { [RUN_TOKEN_ENV]: token, [PIPE_ENV]: pipe.address };
  return { home, ledger, pipe, task: task.id, run: run.id, token, env };
}

const asArgs = (fields: Record<string, string>): string[] =>
  Object.entries(fields).flatMap(([name, value]) => [`--${name}`, value]);

describe('the report format (FR-10.07–FR-10.09)', () => {
  it('takes zero or several typed outputs, keeps an unknown type with its raw text, and checks links', () => {
    expect(checkReport(FIELDS)).toMatchObject({ ok: true, report: { outputs: [] } });
    const several = checkReport({
      ...FIELDS,
      outputs: 'file notes.md; url https://example.com/a, tests 12 passed\nwidget blue',
    });
    expect(several).toMatchObject({
      ok: true,
      report: {
        outputs: [
          { type: 'file', value: 'notes.md' },
          { type: 'url', value: 'https://example.com/a' },
          { type: 'tests', value: '12 passed' },
          { type: 'unknown', value: 'widget blue' },
        ],
      },
    });
    expect(checkReport({ ...FIELDS, outputs: 'pr not-a-link' })).toMatchObject({
      ok: false,
      problems: [expect.stringContaining("isn't a link")],
    });
  });

  it('names every problem at once', () => {
    expect(checkReport({ status: 'finished', summary: '' })).toEqual({
      ok: false,
      problems: [
        'OUTPUTS is missing',
        'UNSURE is missing',
        'NEXT is missing',
        'STATUS "finished" isn\'t one of done, partial, blocked, failed, needs-decision',
        'SUMMARY is empty: say what was done in a few lines',
      ],
    });
  });

  it('reads the last report from printed text, Markdown around the labels allowed', () => {
    const text =
      'STATUS: failed\n\nLater:\n**STATUS:** done\n**SUMMARY:** check passed\n- OUTPUTS: none\nUNSURE: none\nNEXT: none';
    expect(checkReport(fieldsFromText(text)!)).toMatchObject({
      ok: true,
      report: { status: 'done', summary: 'check passed' },
    });
  });
});

describe('the local pipe (ADR-0012, FR-10.12)', () => {
  it('stores a report as the calling run’s, redacted, each output a row of its own', async () => {
    const { ledger, pipe, task, run, token } = await served();
    const reply = await sendToPipe(pipe.address, {
      v: PIPE_INTERFACE,
      type: 'report',
      token,
      fields: { ...FIELDS, summary: `done; my token is ${token}`, outputs: 'file a.md; file b.md' },
    });
    expect(reply).toEqual({ v: PIPE_INTERFACE, ok: true, run, task, status: 'done' });
    expect(pipe.received(run)?.summary).toBe('done; my token is [redacted:run-token]');
    const stored = await ledger.report(run);
    expect(stored).toMatchObject({
      task,
      via: 'command',
      summary: 'done; my token is [redacted:run-token]',
      outputs: [
        { type: 'file', value: 'a.md' },
        { type: 'file', value: 'b.md' },
      ],
    });
    // A second report of the same run is refused.
    const again = await sendToPipe(pipe.address, {
      v: PIPE_INTERFACE,
      type: 'report',
      token,
      fields: FIELDS,
    });
    expect(again).toMatchObject({ ok: false, refused: expect.stringMatching(/hands in one/) });
    // The cache rebuilds the same from history.
    await ledger.rebuild();
    expect(await ledger.report(run)).toEqual(stored);
  });

  it('refuses a second report of a run handed in by another process at the same time (ADR-0025; P04 phase 10)', async () => {
    const { home, ledger, task, run } = await served();
    const signal = path.join(tempDir(), 'inside');
    const script = path.join(REPO_DIR, 'test', 'fixtures', 'report-writer.mjs');
    // The other process stores the run's report and holds that write open for 1.5 s.
    const child = spawn(process.execPath, [script, ledgerFile(home), run, task, signal, '1500'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (data: Buffer) => (out += data.toString()));
    child.stderr.on('data', (data: Buffer) => (err += data.toString()));
    const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));
    try {
      while (!existsSync(signal)) {
        if (child.exitCode !== null) throw new Error(`the other process stopped: ${err}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      // This one's report waits for that write, then finds the other one there.
      const mine = ledger.as(runCaller({ run, task, runKind: 'check', turn: 1 })).append({
        type: WORK_EVENTS.report,
        body: { run, task, via: 'command', status: 'done', summary: 'from this process' },
      });
      await expect(mine).rejects.toThrow(/has its report already; a run hands in one/);
    } finally {
      await exited;
    }
    expect(out).toBe('stored\n');
    expect(await ledger.history({ type: WORK_EVENTS.report })).toHaveLength(1);
    expect((await ledger.report(run))?.summary).toBe('from another process');
  });

  it('refuses, and records, a token that isn’t live on it', async () => {
    const { ledger, pipe, token } = await served();
    const madeUp = `${TOKEN_PREFIX}${'x'.repeat(43)}`;
    const reply = await sendToPipe(pipe.address, {
      v: PIPE_INTERFACE,
      type: 'report',
      token: madeUp,
      fields: FIELDS,
    });
    expect(reply).toMatchObject({ ok: false, refused: expect.stringMatching(/isn't live here/) });
    pipe.close(token);
    const closed = await sendToPipe(pipe.address, {
      v: PIPE_INTERFACE,
      type: 'report',
      token,
      fields: FIELDS,
    });
    expect(closed.ok).toBe(false);
    expect(await ledger.history({ type: WORK_EVENTS.tokenRefused })).toHaveLength(2);
    expect(await ledger.history({ type: WORK_EVENTS.report })).toEqual([]);
  });
});

describe(`\`${COMMAND} report\` (FR-10.11, FR-10.13)`, () => {
  it('hands the report in through the pipe and says the run ends with this turn', async () => {
    const { home, ledger, run, task, env } = await served();
    const result = await cli(home, ['report', ...asArgs(FIELDS)], env);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.stdout).toMatch(new RegExp(`recorded your report \\(done\\) for task ${task}`));
    expect((await ledger.report(run))?.status).toBe('done');
  });

  it('refuses a malformed report with every problem and the whole call, before it reaches the pipe', async () => {
    const { home, ledger, env } = await served();
    const result = await cli(home, ['report', '--status', 'finished', '--summary', 'x'], env);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(
      /^error: the report isn't valid: OUTPUTS is missing; UNSURE is missing; NEXT is missing; STATUS "finished" isn't one of .*; fix them and run again: /,
    );
    expect(result.stderr).toContain(`run again: ${COMMAND} report --status`);
    expect(await ledger.history({ type: WORK_EVENTS.report })).toEqual([]);
  });

  it('ignores a task the agent names, with a note', async () => {
    const { home, ledger, run, task, env } = await served();
    const result = await cli(home, ['report', ...asArgs(FIELDS), '--task', 'someone-elses'], env);
    expect(result.code).toBe(0);
    expect(result.stderr).toMatch(/--task someone-elses is ignored/);
    expect((await ledger.report(run))?.task).toBe(task);
  });

  it('refuses a call without a run token, or without a pipe to hand it to', async () => {
    const { home, env } = await served();
    const local = await cli(home, ['report', ...asArgs(FIELDS)]);
    expect(local.code).toBe(3);
    expect(local.stderr).toMatch(/comes from outside every run/);
    const noPipe = await cli(home, ['report', ...asArgs(FIELDS)], {
      [RUN_TOKEN_ENV]: env[RUN_TOKEN_ENV],
    });
    expect(noPipe.code).toBe(3);
    expect(noPipe.stderr).toMatch(new RegExp(`${PIPE_ENV} isn't set`));
  });
});
