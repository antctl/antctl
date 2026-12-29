// Phase 6: the checksum chain (FR-12.14–FR-12.16; ADR-0028 "The checksum chain"). P04 phase 10: a
// scrub keeps what state is rebuilt from, verify checks what it kept, and its text leaves the
// caches and the pages freed before too.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { coreCaller, resolveCaller, runCaller } from '../src/cli/caller.js';
import { main } from '../src/cli/main.js';
import { EXIT, RefusedError } from '../src/errors.js';
import { ledgerFile } from '../src/home/home.js';
import { vacuum } from '../src/ledger/backups.js';
import { rowDigest, storedRowDigest } from '../src/ledger/canonical.js';
import { uuidv7 } from '../src/ledger/ids.js';
import { CHAIN_EVENTS, WORK_EVENTS, openLedger, type Ledger } from '../src/ledger/ledger.js';
import { loadSqlite } from '../src/ledger/sqlite.js';
import { SETTINGS_FILE, NO_DISK_WAIT_ENV } from '../src/name.js';
import { tempDir } from './helpers.js';

// Keeps the full disk wait: this file is about what survives (crashes, locks, snapshots).
delete process.env[NO_DISK_WAIT_ENV];

type Sql = InstanceType<Awaited<ReturnType<typeof loadSqlite>>['DatabaseSync']>;

/** Opens the ledger file directly, the way an agent or a person with a SQLite tool could. */
async function raw<T>(file: string, fn: (db: Sql) => T): Promise<T> {
  const { DatabaseSync } = await loadSqlite();
  const db = new DatabaseSync(file);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function newHome(): string {
  const home = tempDir();
  writeFileSync(path.join(home, SETTINGS_FILE), '');
  return home;
}

async function ledgerWith(rows: number, home = newHome()): Promise<Ledger> {
  const ledger = await openLedger(ledgerFile(home), { caller: resolveCaller({}), create: true });
  for (let n = 1; n <= rows; n++) await ledger.append({ type: 'goal.created', body: { n } });
  return ledger;
}

async function run(argv: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await main(argv, {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    env: {},
    cwd: tempDir(),
    homedir: tempDir(),
  });
  return { code, stdout, stderr };
}

const homeOf = (ledger: Ledger): string => path.dirname(path.dirname(ledger.file));

describe('checking the chain (FR-12.14)', () => {
  it('digests a stored row the same way as a new one', () => {
    const fields = {
      id: uuidv7(),
      machine: 'm',
      seq: 3,
      type: 'goal.created',
      at: new Date().toISOString(),
      actor: 'local',
      origin: 'local',
      project: 'site "x"',
    };
    const body = { b: [1, 'é'], a: { z: null } };
    expect(storedRowDigest(fields, '{"a":{"z":null},"b":[1,"é"]}')).toBe(
      rowDigest({ ...fields, body }),
    );
    expect(storedRowDigest({ ...fields, project: null }, '{}')).toBe(
      rowDigest({ ...fields, project: null, body: {} }),
    );
  });

  it('passes a clean chain, writes a checkpoint, and then checks only the rows after it', async () => {
    const ledger = await ledgerWith(5);
    const first = await ledger.verify();
    expect(first.ok).toBe(true);
    expect(first.chains[0]).toMatchObject({ from: 'start', checked: 5, rows: 5 });
    expect(first.checkpoint).toMatchObject({
      seq: 6,
      type: CHAIN_EVENTS.checkpoint,
      actor: 'core',
      body: { rows: 5, last: { seq: 5 } },
    });
    // Nothing new since the checkpoint: no second one.
    const again = await ledger.verify();
    expect(again.ok).toBe(true);
    expect(again.checkpoint).toBeUndefined();
    expect(again.chains[0]).toMatchObject({ from: 'checkpoint', anchor: 6, checked: 1, rows: 6 });

    await ledger.append({ type: 'goal.created', body: { n: 6 } });
    const next = await ledger.verify();
    expect(next.chains[0]).toMatchObject({ from: 'checkpoint', anchor: 6, checked: 2, rows: 7 });
    expect(next.checkpoint?.body).toMatchObject({ rows: 7, last: { seq: 7 } });
    const full = await ledger.verify({ full: true });
    expect(full.chains[0]).toMatchObject({ from: 'start', checked: 8 });
    await ledger.close();
  });

  it('reports a changed row by its number', async () => {
    const ledger = await ledgerWith(4);
    await raw(ledger.file, (db) =>
      db.prepare(`UPDATE history SET body = '{"n":99}' WHERE seq = 3`).run(),
    );
    const result = await ledger.verify();
    expect(result.ok).toBe(false);
    expect(result.firstBad).toMatchObject({ kind: 'changed', seq: 3, type: 'goal.created' });
    expect(result.checkpoint).toBeUndefined();
    await ledger.close();
  });

  it('reports a changed checksum as a broken link', async () => {
    const ledger = await ledgerWith(4);
    await raw(ledger.file, (db) =>
      db.prepare(`UPDATE history SET hash = ? WHERE seq = 2`).run('f'.repeat(64)),
    );
    const result = await ledger.verify({ full: true });
    expect(result.firstBad).toMatchObject({ kind: 'link', seq: 2 });
    await ledger.close();
  });

  it('reports a deleted row', async () => {
    const ledger = await ledgerWith(3);
    await ledger.verify();
    for (let n = 0; n < 3; n++) await ledger.append({ type: 'task.done', body: { n } });
    await raw(ledger.file, (db) => db.prepare('DELETE FROM history WHERE seq IN (5, 6)').run());
    const result = await ledger.verify();
    expect(result.chains[0]?.from).toBe('checkpoint');
    expect(result.firstBad).toMatchObject({ kind: 'missing', seq: 5, through: 6 });
    await ledger.close();
  });

  it('catches a deleted old row by the row count, and names it', async () => {
    const ledger = await ledgerWith(10);
    await ledger.verify();
    await ledger.append({ type: 'task.done', body: {} });
    // Checking from the checkpoint never reads row 4 again; only the count shows it's gone.
    await raw(ledger.file, (db) => db.prepare('DELETE FROM history WHERE seq = 4').run());
    const result = await ledger.verify();
    expect(result.ok).toBe(false);
    expect(result.chains[0]?.fellBack).toBe(
      'checkpoint #11 recorded 10 rows up to #10, and 9 are there now: an old row was deleted',
    );
    expect(result.firstBad).toMatchObject({ kind: 'missing', seq: 4 });
    await ledger.close();
  });

  it('refuses ledger rows from callers: only the ledger writes checkpoints', async () => {
    const ledger = await ledgerWith(0);
    for (const type of Object.values(CHAIN_EVENTS)) {
      await expect(ledger.append({ type, body: { rows: 0 } })).rejects.toBeInstanceOf(RefusedError);
    }
    await ledger.close();
  });
});

describe('re-anchoring (FR-12.16)', () => {
  it('makes a broken chain pass from the new start, and keeps the break visible', async () => {
    const ledger = await ledgerWith(5);
    await raw(ledger.file, (db) =>
      db.prepare(`UPDATE history SET body = '{"n":0}' WHERE seq = 2`).run(),
    );
    expect((await ledger.verify()).ok).toBe(false);

    const { row, accepted } = await ledger.reanchor('restored brief.md by hand');
    expect(row).toMatchObject({ seq: 6, type: CHAIN_EVENTS.reanchored, actor: 'local' });
    expect(row.body).toMatchObject({
      reason: 'restored brief.md by hand',
      rows: 5,
      last: { seq: 5 },
      accepted: [{ kind: 'changed', seq: 2 }],
    });
    expect(accepted).toHaveLength(1);

    const after = await ledger.verify();
    expect(after.ok).toBe(true);
    const full = await ledger.verify({ full: true });
    expect(full.ok).toBe(true);
    expect(full.chains[0]?.accepted).toEqual([expect.objectContaining({ seq: 2, by: 6 })]);
    // The changed row itself is still there, as it was.
    expect((await ledger.row('#2'))?.body).toEqual({ n: 0 });

    // A new break after the re-anchor is reported again.
    await ledger.append({ type: 'goal.created', body: { n: 7 } });
    await raw(ledger.file, (db) =>
      db.prepare(`UPDATE history SET body = '{"n":1}' WHERE seq = 8`).run(),
    );
    expect((await ledger.verify()).firstBad).toMatchObject({ kind: 'changed', seq: 8 });
    expect((await ledger.verify({ full: true })).firstBad).toMatchObject({ seq: 8 });
    await ledger.close();
  });

  it('accepts a deleted old row too', async () => {
    const ledger = await ledgerWith(6);
    await ledger.verify();
    await raw(ledger.file, (db) => db.prepare('DELETE FROM history WHERE seq = 2').run());
    expect((await ledger.verify()).ok).toBe(false);
    await ledger.reanchor('lost a row');
    expect((await ledger.verify()).ok).toBe(true);
    expect((await ledger.verify({ full: true })).ok).toBe(true);
    await ledger.close();
  });
});

describe('scrubbing (FR-12.15)', () => {
  // Not one of the known patterns, so it gets stored as it is: the case scrub is for.
  const secret = 'hunter2-correct-horse-battery'; // gitleaks:allow (a fake secret)

  it('blanks the row here and in every snapshot, keeps the digest, and verify still passes', async () => {
    const ledger = await ledgerWith(2);
    const leaked = await ledger.append({
      type: 'report.recorded',
      body: { text: `the password is ${secret}` },
    });
    await ledger.append({ type: 'goal.created', body: { n: 3 } });
    await ledger.verify();
    const backups = path.join(path.dirname(ledger.file), 'backups');
    mkdirSync(backups);
    await raw(ledger.file, (db) =>
      db.prepare('VACUUM INTO ?').run(path.join(backups, '2026-12-01.db')),
    );

    const result = await ledger.scrub(`#${leaked.row.seq}`);
    expect(result.target.seq).toBe(3);
    expect(result.row).toMatchObject({ type: CHAIN_EVENTS.scrubbed, actor: 'local' });
    expect(result.row.body).toMatchObject({ row: leaked.row.id, seq: 3 });
    expect(result.snapshots).toEqual(['2026-12-01.db']);
    expect(result.walCleared).toBe(true);
    const after = await ledger.row('#3');
    expect(after?.body).toEqual({ scrubbed: result.row.id });
    expect(after?.digest).toBe(leaked.row.digest);

    expect((await ledger.verify()).ok).toBe(true);
    expect((await ledger.verify({ full: true })).ok).toBe(true);
    await ledger.close();

    for (const file of [ledgerFile(homeOf(ledger)), path.join(backups, '2026-12-01.db')]) {
      const bytes = [file, `${file}-wal`]
        .filter(existsSync)
        .map((f) => readFileSync(f).toString('latin1'))
        .join('');
      expect(bytes, file).not.toContain(secret);
    }
    // The snapshot's own copy of the row is blank too, digest kept.
    const snapRow = await raw(path.join(backups, '2026-12-01.db'), (db) =>
      db.prepare('SELECT body, digest FROM history WHERE seq = 3').get(),
    );
    expect(snapRow).toMatchObject({ digest: leaked.row.digest });
    expect(String(snapRow?.body)).toContain(result.row.id);
  });

  it('blanks the file version a row holds', async () => {
    const ledger = await ledgerWith(0);
    const blob = await ledger.putBlob(`token = ${secret}\n`);
    await ledger.as(resolveCaller({})).append({
      type: 'file.changed',
      body: { path: 'brief.md', content: blob.hash },
    });
    const result = await ledger.scrub('#1');
    expect(result.blobs).toEqual([blob.hash]);
    expect(await ledger.getBlob(blob.hash)).toBeNull();
    expect(await ledger.getBlob('0'.repeat(64))).toBeUndefined();
    await ledger.close();
  });

  it('blanks only the text, so `ledger rebuild` gives the same state; a row with no text is refused (P04 phase 10)', async () => {
    const ledger = await ledgerWith(0);
    const core = ledger.as(coreCaller());
    const task = await ledger.createTask({ kind: 'check', title: `check ${secret}`, lane: 'a/x' });
    const [paused] = await core.setLaneStates([
      { lane: 'a/x', state: 'paused', run: 'run-1', reason: `adapter failure: ${secret}` },
    ]);
    const before = { task: await ledger.task(task.id), lanes: await ledger.laneStates() };

    // A transition is all bookkeeping, its cause included: nothing to scrub.
    const [move] = await ledger.history({ type: WORK_EVENTS.transition });
    await expect(ledger.scrub(`#${move!.seq}`)).rejects.toThrow(
      /holds no text: it keeps only what state is rebuilt from/,
    );
    const scrubbed = await ledger.scrub(`#${paused!.seq}`);
    expect(scrubbed.blanked).toEqual(['reason']);
    expect(scrubbed.row.body).toMatchObject({ row: paused!.id, blanked: ['reason'] });
    expect((await ledger.row(`#${paused!.seq}`))?.body).toEqual({
      scrubbed: scrubbed.row.id,
      lane: 'a/x',
      state: 'paused',
      previous: null,
      installed: null,
      quota: 'fine',
      pauses: ['adapter'],
      cause: 'adapter-failure',
      run: 'run-1',
    });
    const [created] = await ledger.history({ type: WORK_EVENTS.taskCreated });
    expect((await ledger.scrub(`#${created!.seq}`)).blanked).toEqual(['title']);
    expect(JSON.stringify(await ledger.history())).not.toContain(secret);

    await ledger.rebuild();
    // The pause after an adapter failure is still that, and the task keeps its state; only its
    // title, the text, is gone.
    expect(await ledger.laneStates()).toEqual(before.lanes);
    expect(await ledger.task(task.id)).toEqual({ ...before.task, title: '' });
    expect((await ledger.verify({ full: true })).ok).toBe(true);
    await ledger.close();
  });

  it("takes a task's title and a report's text out of the caches too, here and in every snapshot (P04 phase 10)", async () => {
    const ledger = await ledgerWith(0);
    const core = ledger.as(coreCaller());
    // Long enough to take pages of its own, which a change to the task frees and a rebuild too.
    const title = `check ${secret} ${'with a long description '.repeat(400)}`;
    const task = await ledger.createTask({ kind: 'check', title, lane: 'a/x' });
    const run = await core.startRun({
      task: task.id,
      lane: 'a/x',
      kind: 'check',
      why: 'w',
      effort: 'low',
    });
    const report = await ledger
      .as(runCaller({ run: run.id, task: task.id, runKind: 'check', turn: 1 }))
      .append({
        type: WORK_EVENTS.report,
        body: {
          run: run.id,
          task: task.id,
          via: 'command',
          status: 'done',
          summary: `the password is ${secret}`,
          outputs: [{ type: 'file', value: `${secret}.md` }],
          unsure: 'none',
          next: 'none',
        },
      });
    await core.endRun(run.id, { reason: 'report', task: 'done' });
    // A rebuild in between frees the cache pages that hold the text, without zeroing them.
    await ledger.rebuild();
    const snapshot = await ledger.snapshot({ replace: true });
    const [created] = await ledger.history({ type: WORK_EVENTS.taskCreated });

    await ledger.scrub(`#${created!.seq}`);
    const scrubbed = await ledger.scrub(`#${report.row.seq}`);
    expect(scrubbed).toMatchObject({
      snapshots: [snapshot.name],
      vacuumed: true,
      snapshotsNotVacuumed: [],
    });
    const caches = async () => ({
      task: await ledger.task(task.id),
      runs: await ledger.runs(task.id),
      report: await ledger.report(run.id),
    });
    const after = await caches();
    expect(after.task).toMatchObject({ title: '', state: 'done' });
    expect(after.report).toMatchObject({
      status: 'done',
      summary: null,
      outputs: [],
      unsure: null,
      next: null,
    });
    await ledger.rebuild();
    expect(await caches()).toEqual(after);
    await ledger.close();

    // Not in the database's bytes, nor in the snapshot's, where its caches were blanked too.
    for (const file of [ledger.file, snapshot.file]) {
      const bytes = [file, `${file}-wal`]
        .filter(existsSync)
        .map((f) => readFileSync(f).toString('latin1'))
        .join('');
      expect(bytes, file).not.toContain(secret);
    }
    const snapCaches = await raw(snapshot.file, (db) => ({
      title: db.prepare('SELECT title FROM tasks WHERE id = ?').get(task.id)?.title,
      summary: db.prepare('SELECT summary FROM reports WHERE run = ?').get(run.id)?.summary,
      outputs: db.prepare('SELECT count(*) AS n FROM report_outputs').get()?.n,
    }));
    expect(snapCaches).toEqual({ title: '', summary: null, outputs: 0 });
  });

  it('leaves the vacuum out, and says so, while another connection holds the database (P04 phase 10)', async () => {
    const ledger = await ledgerWith(1);
    await ledger.close();
    const { DatabaseSync } = await loadSqlite();
    const holder = new DatabaseSync(ledger.file);
    const scrubber = new DatabaseSync(ledger.file, { timeout: 50 });
    try {
      holder.exec('BEGIN IMMEDIATE');
      expect(vacuum(scrubber)).toBe(false);
      holder.exec('COMMIT');
      expect(vacuum(scrubber)).toBe(true);
    } finally {
      holder.close();
      scrubber.close();
    }
  });

  it("finds a scrubbed row's kept fields changed, and a row made to look scrubbed (P04 phase 10)", async () => {
    const ledger = await ledgerWith(1);
    const [paused] = await ledger
      .as(coreCaller())
      .setLaneStates([{ lane: 'a/x', state: 'paused', run: 'run-1', reason: secret }]);
    const scrubbed = await ledger.scrub(`#${paused!.seq}`);
    expect((await ledger.verify({ full: true })).ok).toBe(true);
    const edit = (seq: number, from: string, to: string) =>
      raw(ledger.file, (db) =>
        db
          .prepare('UPDATE history SET body = replace(body, ?, ?) WHERE seq = ?')
          .run(from, to, seq),
      );

    // A pause turned into a ready lane behind the scrub.
    await edit(paused!.seq, '"state":"paused"', '"state":"ready"');
    expect((await ledger.verify({ full: true })).firstBad).toMatchObject({
      kind: 'changed',
      seq: paused!.seq,
    });
    await edit(paused!.seq, '"state":"ready"', '"state":"paused"');
    expect((await ledger.verify({ full: true })).ok).toBe(true);

    // A row no scrub blanked, given a scrubbed row's look and other fields.
    await edit(1, '{"n":1}', `{"scrubbed":"${scrubbed.row.id}","n":2}`);
    expect((await ledger.verify({ full: true })).firstBad).toMatchObject({
      kind: 'changed',
      seq: 1,
    });
    await ledger.close();
  });

  it("refuses a ledger row, a row that's already scrubbed, and a row that isn't there", async () => {
    const ledger = await ledgerWith(1);
    await ledger.verify();
    await expect(ledger.scrub('#2')).rejects.toThrow(/is a ledger\.checkpoint row/);
    await ledger.scrub('1');
    await expect(ledger.scrub('#1')).rejects.toThrow(/already scrubbed/);
    await expect(ledger.scrub('#99')).rejects.toThrow(/there's no row #99/);
    await expect(ledger.scrub('row five')).rejects.toThrow(/bad row/);
    await ledger.close();
  });
});

describe('`antctl ledger verify | reanchor | scrub`', () => {
  it('verifies, names the first bad row and how to re-anchor, re-anchors and scrubs', async () => {
    const ledger = await ledgerWith(3);
    const home = homeOf(ledger);
    await ledger.close();

    const ok = await run(['--colony', home, 'ledger', 'verify']);
    expect(ok).toMatchObject({ code: EXIT.ok, stderr: '' });
    // The first command on the ledger records the app's version (#4, P11 point 0.18).
    expect(ok.stdout).toBe('checked all 4 rows\nwrote checkpoint #5\nchain ok\n');

    await raw(ledgerFile(home), (db) =>
      db.prepare(`UPDATE history SET body = '{"n":7}' WHERE seq = 2`).run(),
    );
    const broken = await run(['--colony', home, 'ledger', 'verify', '--full']);
    expect(broken.code).toBe(EXIT.failed);
    expect(broken.stderr).toMatch(
      /^error: the checksum chain is broken: row #2 \(goal\.created, .*\) was changed: its content doesn't match its checksum; .*`\w+ ledger reanchor --reason "<why>"`\n$/,
    );

    const reanchored = await run(['--colony', home, 'ledger', 'reanchor', '--reason', 'checked']);
    expect(reanchored.code).toBe(EXIT.ok);
    expect(reanchored.stdout).toMatch(
      /^re-anchored the checksum chain at row #6\naccepted: row #2/,
    );
    const again = await run(['--colony', home, 'ledger', 'verify', '--full']);
    expect(again.code).toBe(EXIT.ok);
    expect(again.stdout).toContain('accepted by re-anchor #6: row #2');

    const scrubbed = await run(['--colony', home, 'ledger', 'scrub', '#1']);
    expect(scrubbed.code).toBe(EXIT.ok);
    expect(scrubbed.stdout).toMatch(/^scrubbed row #1 \(goal\.created\)/);
    expect((await run(['--colony', home, 'ledger', 'verify'])).code).toBe(EXIT.ok);
    const listed = await run(['--colony', home, 'ledger', '--type', 'ledger.reanchored']);
    expect(listed.stdout).toMatch(/^#6 .* local {2}ledger\.reanchored {2}.*reason=checked/);
  });
});
