// P04 phase 2: run tokens (FR-09.13, FR-07.10; ADR-0023, ADR-0012): a valid token makes the caller
// its run, a revoked or made-up one is refused, a run writes only about its own task, and a token
// never reaches a stored row.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { coreCaller, resolveCaller } from '../src/cli/caller.js';
import { EXIT, RefusedError } from '../src/errors.js';
import { ledgerFile } from '../src/home/home.js';
import { CALL_EVENTS, WORK_EVENTS, openLedger } from '../src/ledger/ledger.js';
import { RUN_TOKEN_ENV, SETTINGS_FILE, TOKEN_PREFIX } from '../src/name.js';
import { valuePatterns } from '../src/redact/patterns.js';
import { redactText } from '../src/redact/redact.js';
import { mintToken, tokenForTurn } from '../src/runs/token.js';
import { cli, folder } from './work-helpers.js';

/** A folder with a running check run and a live token for its first turn. */
async function runningRun() {
  const home = await folder();
  const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
  try {
    const task = await ledger
      .as(resolveCaller({}))
      .createTask({ kind: 'check', title: 'check a/x', lane: 'a/x' });
    const other = await ledger
      .as(resolveCaller({}))
      .createTask({ kind: 'check', title: 'check b/y', lane: 'b/y' });
    const run = await ledger.startRun({
      task: task.id,
      lane: 'a/x',
      kind: 'check',
      why: 'w',
      effort: 'low',
    });
    const identity = { run: run.id, task: task.id, runKind: 'check' as const, turn: 1 };
    const { token } = await tokenForTurn(ledger, identity);
    return { home, task: task.id, other: other.id, run: run.id, token, identity };
  } finally {
    await ledger.close();
  }
}

const report = (run: string, task: string) => ({
  type: WORK_EVENTS.report,
  body: { run, task, status: 'done', summary: 'check passed' },
});

describe('run tokens (FR-09.13)', () => {
  it('are random, carry the prefix, and are stored only as a hash', async () => {
    const a = mintToken();
    const b = mintToken();
    expect(a.token).toMatch(new RegExp(`^${TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`));
    expect(a.token).not.toBe(b.token);
    const { home, token } = await runningRun();
    const db = readFileSync(ledgerFile(home)).toString('latin1');
    // The write-ahead log is emptied when the last connection closes; read it if it's there.
    const walFile = `${ledgerFile(home)}-wal`;
    const wal = existsSync(walFile) ? readFileSync(walFile).toString('latin1') : '';
    expect(db.includes(token) || wal.includes(token)).toBe(false);
  });

  it('make a call with a valid token the run, recorded as it', async () => {
    const { home, run, task, token } = await runningRun();
    const ledger = await openLedger(ledgerFile(home), {
      caller: resolveCaller({ [RUN_TOKEN_ENV]: token }),
    });
    try {
      const { row } = await ledger.append(report(run, task));
      expect(row).toMatchObject({ actor: `run:${run}`, origin: 'agent' });
    } finally {
      await ledger.close();
    }
  });

  it('refuse a made-up or revoked token, and record the refusal', async () => {
    const { home, identity, token } = await runningRun();
    const madeUp = `${TOKEN_PREFIX}${'x'.repeat(43)}`;
    await expect(
      openLedger(ledgerFile(home), { caller: resolveCaller({ [RUN_TOKEN_ENV]: madeUp }) }),
    ).rejects.toThrow(RefusedError);
    // The next turn revokes the first token.
    const core = await openLedger(ledgerFile(home), { caller: coreCaller() });
    const next = await tokenForTurn(core, { ...identity, turn: 2 });
    await core.close();
    await expect(
      openLedger(ledgerFile(home), { caller: resolveCaller({ [RUN_TOKEN_ENV]: token }) }),
    ).rejects.toThrow(/isn't valid/);
    const fresh = await openLedger(ledgerFile(home), {
      caller: resolveCaller({ [RUN_TOKEN_ENV]: next.token }),
    });
    await fresh.close();
    const check = await openLedger(ledgerFile(home), { caller: coreCaller() });
    try {
      const refused = await check.history({ type: WORK_EVENTS.tokenRefused });
      expect(refused).toHaveLength(2);
      expect(refused[0]).toMatchObject({ actor: 'core', body: { why: 'unknown or revoked' } });
      expect((await check.history({ type: WORK_EVENTS.tokenRevoked })).length).toBe(1);
    } finally {
      await check.close();
    }
  });

  it("refuse, and record, a run's write about another task or outside its kind", async () => {
    const { home, run, other, token } = await runningRun();
    const ledger = await openLedger(ledgerFile(home), {
      caller: resolveCaller({ [RUN_TOKEN_ENV]: token }),
    });
    try {
      await expect(ledger.append(report(run, other))).rejects.toThrow(
        /only about its own run and task/,
      );
      await expect(ledger.setLaneStates([{ lane: 'a/x', state: 'paused' }])).rejects.toThrow(
        /can't change a lane/,
      );
    } finally {
      await ledger.close();
    }
    const refusals = await openLedger(ledgerFile(home), { caller: coreCaller() });
    try {
      const rows = await refusals.history({ type: WORK_EVENTS.runRefused });
      expect(rows.map((row) => row.body)).toEqual([
        expect.objectContaining({
          run,
          attempted: WORK_EVENTS.report,
          about: { run, task: other },
        }),
        expect.objectContaining({ run, attempted: 'change a lane' }),
      ]);
      expect(await refusals.history({ type: WORK_EVENTS.report })).toEqual([]);
    } finally {
      await refusals.close();
    }
    // Through the command too: a run's `lane pause` is refused, and reading works.
    const env = { [RUN_TOKEN_ENV]: token };
    expect((await cli(home, ['lane', 'pause', 'a/x'], env)).code).not.toBe(0);
    expect((await cli(home, ['status'], env)).code).toBe(0);
  });

  it('refuse `history --undo` before the file is touched, and record it (FR-12.28, P04 phase 10)', async () => {
    const { home, run, token } = await runningRun();
    const file = path.join(home, SETTINGS_FILE);
    appendFileSync(file, '\n# changed by hand\n');
    expect((await cli(home, ['history', SETTINGS_FILE])).code).toBe(0);
    const changes = JSON.parse((await cli(home, ['history', SETTINGS_FILE, '--json'])).stdout) as {
      seq: number;
    }[];
    const before = readFileSync(file, 'utf8');
    const undo = await cli(home, ['history', SETTINGS_FILE, '--undo', `#${changes.at(-1)!.seq}`], {
      [RUN_TOKEN_ENV]: token,
    });
    expect(undo.code).toBe(EXIT.refused);
    expect(undo.stderr).toMatch(/only you can run `antctl history --undo`, not a check run/);
    expect(readFileSync(file, 'utf8')).toBe(before);
    const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
    try {
      const refused = await ledger.history({ type: CALL_EVENTS.refused });
      expect(refused.map((row) => row.body)).toEqual([
        expect.objectContaining({ run, command: 'history --undo' }),
      ]);
      expect((await ledger.fileChanges(SETTINGS_FILE)).length).toBe(changes.length);
    } finally {
      await ledger.close();
    }
  });

  it('never reach a stored row or a log: the pattern and the live values are hidden', async () => {
    const { home, run, task, token } = await runningRun();
    const ledger = await openLedger(ledgerFile(home), {
      caller: resolveCaller({ [RUN_TOKEN_ENV]: token }),
    });
    try {
      const { row } = await ledger.append({
        ...report(run, task),
        body: { run, task, status: 'done', summary: `my token is ${token}` },
      });
      expect(JSON.stringify(row.body)).not.toContain(token);
      expect((row.body as { summary: string }).summary).toBe('my token is [redacted:run-token]');
    } finally {
      await ledger.close();
    }
    const odd = 'not-a-token-shape-but-live';
    expect(redactText(`x ${odd} y`, valuePatterns([{ name: 'run-token', value: odd }])).value).toBe(
      'x [redacted:run-token] y',
    );
  });
});
