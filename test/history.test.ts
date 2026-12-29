// Phase 7: file history, snapshots and restore (FR-12.09–FR-12.13, FR-12.15, FR-12.24, FR-12.26;
// ADR-0028, ADR-0029).
import { spawn, type ChildProcess } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { coreCaller, resolveCaller } from '../src/cli/caller.js';
import { main } from '../src/cli/main.js';
import { EXIT } from '../src/errors.js';
import { unifiedDiff } from '../src/history/diff.js';
import { LEFT_OUT, findChanges, recordFolder } from '../src/history/recorder.js';
import { ledgerFile } from '../src/home/home.js';
import { localDate } from '../src/ledger/backups.js';
import { MIGRATIONS_DIR } from '../src/ledger/db.js';
import {
  FILE_CHANGED,
  LEASES,
  WORK_EVENTS,
  openLedger,
  type Ledger,
} from '../src/ledger/ledger.js';
import { SETTINGS_FILE, NO_DISK_WAIT_ENV } from '../src/name.js';
import { tokenForTurn } from '../src/runs/token.js';
import { REPO_DIR, tempDir } from './helpers.js';

// Keeps the full disk wait: this file is about what survives (crashes, locks, snapshots).
delete process.env[NO_DISK_WAIT_ENV];

const children: ChildProcess[] = [];
afterEach(async () => {
  const stopping = children.splice(0);
  for (const child of stopping) child.kill();
  await Promise.all(
    stopping.map((child) =>
      child.exitCode !== null || child.signalCode !== null
        ? undefined
        : new Promise((resolve) => child.once('exit', resolve)),
    ),
  );
});

const secret = `ghp_${'a1B2'.repeat(9)}`;

function put(home: string, file: string, text: string): void {
  const abs = path.join(home, ...file.split('/'));
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

/** A folder with a few of antctl's files and its ledger. */
async function newFolder(): Promise<{ home: string; ledger: Ledger }> {
  const home = tempDir();
  put(home, SETTINGS_FILE, '# settings\n');
  put(home, 'brief.md', '# Brief\n');
  put(home, 'persons/ana/person.toml', 'name = "Ana"\nrole = "writer"\n');
  const ledger = await openLedger(ledgerFile(home), { caller: resolveCaller({}), create: true });
  return { home, ledger };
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

describe('the recorder (ADR-0029, FR-12.10–FR-12.12)', () => {
  it('records every file as made outside, skipping the left-out folders', async () => {
    const { home, ledger } = await newFolder();
    for (const dir of LEFT_OUT) put(home, `${dir}/inside.md`, 'never recorded\n');
    put(home, 'knowledge/.notes.md.123.0a1b2c3d.tmp', 'a write in progress\n');
    const { recorded, busy } = await recordFolder(ledger, home);
    expect(busy).toBe(false);
    expect(recorded.map((r) => [r.path, r.change, r.row.actor, r.row.origin])).toEqual([
      [SETTINGS_FILE, 'created', 'outside', 'outside'],
      ['brief.md', 'created', 'outside', 'outside'],
      ['persons/ana/person.toml', 'created', 'outside', 'outside'],
    ]);
    const brief = recorded.find((r) => r.path === 'brief.md');
    expect(brief?.row.body).toMatchObject({ path: 'brief.md', previous: null });
    expect(await ledger.getBlob(String((brief?.row.body as { content: string }).content))).toBe(
      '# Brief\n',
    );
    // Nothing changed: nothing recorded, and no file read (size and time match the cache).
    expect((await recordFolder(ledger, home)).recorded).toEqual([]);
    await ledger.close();
  });

  it('records a change with the content before it, and a deletion', async () => {
    const { home, ledger } = await newFolder();
    const first = await recordFolder(ledger, home);
    const before = (
      first.recorded.find((r) => r.path === 'brief.md')?.row.body as { content: string }
    ).content;
    put(home, 'brief.md', '# Brief\n\nShip it.\n');
    rmSync(path.join(home, 'persons/ana/person.toml'));
    const { recorded } = await recordFolder(ledger, home);
    expect(recorded.map((r) => [r.path, r.change])).toEqual([
      ['brief.md', 'changed'],
      ['persons/ana/person.toml', 'deleted'],
    ]);
    expect(recorded[0]?.row.body).toMatchObject({ previous: before });
    expect(recorded[1]?.row.body).toMatchObject({ hash: null, content: null });
    const latest = await ledger.fileLatest();
    expect(latest.get('persons/ana/person.toml')?.hash).toBeNull();
    await ledger.close();
  });

  it('only notes the new time of a file touched without changing it', async () => {
    const { home, ledger } = await newFolder();
    await recordFolder(ledger, home);
    const abs = path.join(home, 'brief.md');
    utimesSync(abs, new Date(), new Date(Date.now() + 60_000));
    const { changes, stats } = await findChanges(home, await ledger.fileLatest());
    expect(changes).toEqual([]);
    expect(stats.map((s) => s.path)).toEqual(['brief.md']);
    expect((await recordFolder(ledger, home)).recorded).toEqual([]);
    expect((await findChanges(home, await ledger.fileLatest())).stats).toEqual([]);
    await ledger.close();
  });

  it('keeps no content for a file that is not text', async () => {
    const { home, ledger } = await newFolder();
    writeFileSync(path.join(home, 'knowledge.bin'), Buffer.from([1, 0, 2, 255]));
    const { recorded } = await recordFolder(ledger, home);
    expect(recorded.find((r) => r.path === 'knowledge.bin')?.row.body).toMatchObject({
      content: null,
      kept: false,
    });
    await ledger.close();
  });

  it('skips while another live process records (holds the file-history lease)', async () => {
    const { home, ledger } = await newFolder();
    const child = spawn(
      process.execPath,
      [
        path.join(REPO_DIR, 'test', 'fixtures', 'lease-holder.mjs'),
        ledger.file,
        LEASES.fileHistory,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    children.push(child);
    await new Promise((resolve) => child.stdout!.once('data', resolve));
    expect(await recordFolder(ledger, home)).toEqual({ recorded: [], busy: true });
    await ledger.close();
  });
});

describe('secrets in files (FR-12.13)', () => {
  it('stores each version redacted and tells you the file and the pattern', async () => {
    const { home, ledger } = await newFolder();
    await ledger.close();
    put(home, 'persons/ana/notes.md', `deploy with ${secret}\n`);
    const result = await run(['--colony', home, 'history', 'persons/ana/notes.md']);
    expect(result.code).toBe(EXIT.ok);
    expect(result.stderr).toBe(
      'note: hid a secret in persons/ana/notes.md before storing its history (github-token); the file itself still has it\n',
    );
    const again = await openLedger(ledgerFile(home), { caller: resolveCaller({}) });
    const [row] = await again.fileChanges('persons/ana/notes.md');
    const content = await again.getBlob((row?.body as { content: string }).content);
    expect(content).toBe('deploy with [redacted:github-token]\n');
    await again.close();
    const bytes =
      readFileSync(ledgerFile(home)).toString('latin1') +
      (existsSync(`${ledgerFile(home)}-wal`)
        ? readFileSync(`${ledgerFile(home)}-wal`).toString('latin1')
        : '');
    expect(bytes).not.toContain(secret);
  });
});

describe('`antctl history <file>` (FR-12.09, FR-12.11; ADR-0029 point 2)', () => {
  it('shows a hand edit as outside; undo restores it and is itself a change', async () => {
    const { home, ledger } = await newFolder();
    await ledger.close();
    const file = 'persons/ana/person.toml';
    const first = (await run(['--colony', home, 'history', file])).stdout;
    expect(first).toMatch(/^#\d+ {2}\S+ \S+ {2}outside {2}created {2}\+2 −0\n$/);
    const created = /^#(\d+)/.exec(first)![1]!;

    // You edit the file by hand.
    put(home, file, 'name = "Ana"\nrole = "editor"\n');
    const listed = await run(['--colony', home, 'history', file]);
    const lines = listed.stdout.trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/^#(\d+) {2}\S+ \S+ {2}outside {2}changed {2}\+1 −1$/);
    const edit = /^#(\d+)/.exec(lines[1]!)![1]!;

    const compared = await run(['--colony', home, 'history', file, '--compare', edit]);
    expect(compared.stdout).toBe(
      [
        `--- ${file} before #${edit}`,
        `+++ ${file} after #${edit}`,
        '@@ -1,2 +1,2 @@',
        ' name = "Ana"',
        '-role = "writer"',
        '+role = "editor"',
        '',
      ].join('\n'),
    );

    const undone = await run(['--colony', home, 'history', file, '--undo', `#${edit}`]);
    expect(undone.code).toBe(EXIT.ok);
    expect(undone.stdout).toMatch(
      new RegExp(
        `^undid #${edit}: ${file} is back to its content from before #${edit}; recorded as #\\d+\\n$`,
      ),
    );
    expect(readFileSync(path.join(home, file), 'utf8')).toBe('name = "Ana"\nrole = "writer"\n');
    const after = (await run(['--colony', home, 'history', file])).stdout.trimEnd().split('\n');
    expect(after).toHaveLength(3);
    expect(after[2]).toMatch(
      new RegExp(`^#\\d+ {2}\\S+ \\S+ {2}local {2}changed {2}\\+1 −1 {2}undo of #${edit}$`),
    );
    // The undo's own write isn't recorded a second time as an outside change.
    expect(
      (await run(['--colony', home, 'history', file])).stdout.trimEnd().split('\n'),
    ).toHaveLength(3);

    // Undo the creation: the file goes away, and that's a change too.
    const removed = await run(['--colony', home, 'history', file, '--undo', created]);
    expect(removed.stdout).toMatch(
      new RegExp(
        `^undid #${created}: removed persons/ana/person\\.toml, which #${created} created`,
      ),
    );
    expect(existsSync(path.join(home, file))).toBe(false);
  });

  it('compares the file after two changes, and refuses a change of another file', async () => {
    const { home, ledger } = await newFolder();
    await ledger.close();
    await run(['--colony', home, 'history', 'brief.md']);
    put(home, 'brief.md', '# Brief\n\nShip it.\n');
    const [first, second] = (await run(['--colony', home, 'history', 'brief.md'])).stdout
      .trimEnd()
      .split('\n')
      .map((line) => /^#(\d+)/.exec(line)![1]!);
    const compared = await run([
      '--colony',
      home,
      'history',
      'brief.md',
      '--compare',
      first!,
      second!,
    ]);
    expect(compared.stdout).toContain('@@ -1,1 +1,3 @@\n # Brief\n+\n+Ship it.\n');
    // #1 is the app's version (P11 point 0.18), #2 the settings file's first change.
    const wrong = await run(['--colony', home, 'history', 'brief.md', '--undo', '#2']);
    expect(wrong.code).toBe(EXIT.failed);
    expect(wrong.stderr).toMatch(/^error: #2 isn't a change of brief\.md/);
  });

  it('refuses a path outside your colony or in a left-out folder', async () => {
    const { home, ledger } = await newFolder();
    await ledger.close();
    const outside = await run(['--colony', home, 'history', '../elsewhere.md']);
    expect(outside.code).toBe(EXIT.usage);
    const leftOut = await run(['--colony', home, 'history', 'work/repo/file.ts']);
    expect(leftOut.stderr).toMatch(/^error: work\/ is left out of file history/);
  });

  it('diffs lines with context', () => {
    expect(unifiedDiff('a\nb\nc\n', 'a\nB\nc\nd\n')).toEqual([
      '@@ -1,3 +1,4 @@',
      ' a',
      '-b',
      '+B',
      ' c',
      '+d',
    ]);
    expect(unifiedDiff('', 'x\n')).toEqual(['@@ -0,0 +1,1 @@', '+x']);
    expect(unifiedDiff('same\n', 'same\n')).toEqual([]);
    const many = Array.from({ length: 20 }, (_, i) => `line ${i}`);
    const changed = many.map((line, i) => (i === 2 || i === 17 ? `${line}!` : line));
    expect(
      unifiedDiff(many.join('\n'), changed.join('\n')).filter((l) => l.startsWith('@@')),
    ).toEqual(['@@ -1,6 +1,6 @@', '@@ -15,6 +15,6 @@']);
  });
});

describe('snapshots (FR-12.24)', () => {
  const backups = (home: string): string[] =>
    readdirSync(path.join(home, 'ledger', 'backups')).sort();

  it("are taken by any command that changes things (a read leaves them to the daemon) when today's is missing, and by `ledger snapshot`", async () => {
    const { home, ledger } = await newFolder();
    await ledger.close();
    const today = `${localDate(new Date())}.db`;
    expect(existsSync(path.join(home, 'ledger', 'backups'))).toBe(false);
    expect((await run(['--colony', home, 'ledger', 'verify'])).code).toBe(EXIT.ok);
    expect(backups(home)).toEqual([today]);
    const taken = await run(['--colony', home, 'ledger', 'snapshot']);
    expect(taken.stdout).toBe(`took the snapshot ledger/backups/${today}\n`);
    expect(backups(home)).toEqual([today]);
  });

  it('keeps the last 14', async () => {
    const { home, ledger } = await newFolder();
    await ledger.close();
    mkdirSync(path.join(home, 'ledger', 'backups'), { recursive: true });
    for (let day = 1; day <= 14; day++) {
      writeFileSync(
        path.join(home, 'ledger', 'backups', `2026-01-${String(day).padStart(2, '0')}.db`),
        '',
      );
    }
    writeFileSync(path.join(home, 'ledger', 'backups', 'replaced-2026-01-01-120000.db'), '');
    const taken = await run(['--colony', home, 'ledger', 'snapshot']);
    expect(taken.stdout).toContain('removed older snapshots: 2026-01-01.db\n');
    const left = backups(home);
    expect(left.filter((name) => /^\d{4}-\d{2}-\d{2}\.db$/.test(name))).toHaveLength(14);
    expect(left).toContain('replaced-2026-01-01-120000.db');
    expect(left).not.toContain('2026-01-01.db');
  });

  it('are scrubbed with the ledger (FR-12.15)', async () => {
    const { home, ledger } = await newFolder();
    const leaked = 'hunter2-correct-horse-battery';
    await ledger.append({ type: 'report.recorded', body: { text: leaked } });
    await ledger.close();
    await run(['--colony', home, 'ledger', 'snapshot']);
    const scrubbed = await run(['--colony', home, 'ledger', 'scrub', '#1']);
    expect(scrubbed.stdout).toContain(`scrubbed it in 1 snapshot(s): ${localDate(new Date())}.db`);
    const snap = path.join(home, 'ledger', 'backups', `${localDate(new Date())}.db`);
    expect(readFileSync(snap).toString('latin1')).not.toContain(leaked);
  });
});

describe('`antctl ledger restore <date>` (FR-12.26)', () => {
  it('round-trips: keeps the replaced ledger, re-anchors, verifies, and lists changed files', async () => {
    const { home, ledger } = await newFolder();
    await ledger.close();
    await run(['--colony', home, 'history', 'brief.md']);
    await run(['--colony', home, 'ledger', 'snapshot']);
    const snapshot = await openLedger(ledgerFile(home), { caller: resolveCaller({}) });
    const atSnapshot = await snapshot.history();
    await snapshot.close();

    // Afterwards: a file changes and more rows are written.
    put(home, 'brief.md', '# Brief\n\nChanged after the snapshot.\n');
    put(home, 'rules/new.md', 'a new rule\n');
    await run(['--colony', home, 'history', 'brief.md']);
    const date = localDate(new Date());
    const restored = await run(['--colony', home, 'ledger', 'restore', date]);
    expect(restored.stderr).toBe('');
    expect(restored.code).toBe(EXIT.ok);
    const out = restored.stdout.split('\n');
    expect(out[0]).toBe(`restored the snapshot ${date}.db: ${atSnapshot.length} history rows`);
    expect(out[1]).toMatch(
      /^kept the ledger it replaced as ledger\/backups\/replaced-\d{4}-\d{2}-\d{2}-\d{6}\.db$/,
    );
    expect(out).toContain('  changed  brief.md');
    expect(out).toContain('  created  rules/new.md');
    const replaced = /replaced-[\d-]+\.db/.exec(out[1]!)![0];
    expect(existsSync(path.join(home, 'ledger', 'backups', replaced))).toBe(true);

    const after = await openLedger(ledgerFile(home), { caller: resolveCaller({}) });
    const rows = await after.history();
    expect(rows.slice(0, atSnapshot.length)).toEqual(atSnapshot);
    expect(rows.slice(atSnapshot.length).map((row) => [row.type, row.actor])).toEqual([
      ['ledger.restored', 'local'],
      ['ledger.reanchored', 'local'],
    ]);
    expect(rows.at(-1)?.body).toMatchObject({
      reason: `restored the snapshot ${date}.db`,
      accepted: [],
    });
    expect((await after.verify({ full: true })).ok).toBe(true);
    await after.close();
    expect((await run(['--colony', home, 'ledger', 'verify'])).code).toBe(EXIT.ok);

    // The next command that reads the folder records the files changed since then, as outside.
    const history = await run(['--colony', home, 'history', 'brief.md']);
    expect(history.stdout.trimEnd().split('\n').at(-1)).toMatch(
      / {2}outside {2}changed {2}\+\d+ −\d+$/,
    );

    // The replaced ledger can be restored in turn.
    const back = await run(['--colony', home, 'ledger', 'restore', replaced.replace(/\.db$/, '')]);
    expect(back.code).toBe(EXIT.ok);
  });

  it('rebuilds every cache from the restored history and ends every run token; refused while a run runs (P04 phase 10)', async () => {
    const { ledger } = await newFolder();
    try {
      const core = ledger.as(coreCaller());
      // At the snapshot: a run on its first turn, its lane paused after an adapter failure, its
      // pool out of quota.
      const task = await ledger.createTask({ kind: 'check', title: 'check a/x', lane: 'a/x' });
      const run = await core.startRun({
        task: task.id,
        lane: 'a/x',
        kind: 'check',
        why: 'w',
        effort: 'low',
      });
      const identity = { run: run.id, task: task.id, runKind: 'check' as const, turn: 1 };
      const first = await tokenForTurn(core, identity);
      await core.setLaneStates([
        { lane: 'a/x', state: 'paused', run: run.id, reason: 'unknown flag' },
      ]);
      await core.setPool({
        pool: 'p',
        event: 'quota.threshold',
        state: 'out',
        lanes: ['b/y'],
        until: '2099-01-01T00:00:00Z',
      });
      await ledger.snapshot({ replace: true });
      const atSnapshot = {
        task: await ledger.task(task.id),
        run: await ledger.run(run.id),
        lanes: await ledger.laneStates(),
        pools: await ledger.poolStates(),
      };
      // Afterwards: a second turn with a new token, the pool back, another task.
      const second = await tokenForTurn(core, { ...identity, turn: 2 });
      await core.setPool({ pool: 'p', event: 'quota.reset', state: 'ready', lanes: ['b/y'] });
      const later = await ledger.createTask({ kind: 'check', title: 'check b/y', lane: 'b/y' });
      const date = localDate(new Date());
      const before = (await ledger.history()).length;
      await expect(ledger.restore(date)).rejects.toThrow(
        new RegExp(`run ${run.id} on a/x is running, so restoring now isn't safe`),
      );
      expect((await ledger.history()).length).toBe(before);
      await core.endRun(run.id, { reason: 'stuck', task: 'awaiting-assigner' });

      await ledger.restore(date);
      // The state is the snapshot's again, task, run, lane and pool alike.
      expect(await ledger.task(later.id)).toBeUndefined();
      expect(await ledger.task(task.id)).toEqual(atSnapshot.task);
      expect(await ledger.run(run.id)).toEqual(atSnapshot.run);
      expect(await ledger.laneStates()).toEqual(atSnapshot.lanes);
      expect(await ledger.poolStates()).toEqual(atSnapshot.pools);
      // No token works: the one issued after the snapshot is gone, the other one ended.
      expect(await ledger.verifyToken(second.token)).toBeUndefined();
      expect(await ledger.verifyToken(first.token)).toBeUndefined();
      const types = (await ledger.history()).slice(-3).map((row) => row.type);
      expect(types).toEqual(['ledger.restored', WORK_EVENTS.tokenRevoked, 'ledger.reanchored']);
      // Every cache equals a rebuild from the restored history.
      const caches = async () => ({
        task: await ledger.task(task.id),
        run: await ledger.run(run.id),
        lanes: await ledger.laneStates(),
        pools: await ledger.poolStates(),
        windows: await ledger.poolWindows(),
      });
      const restored = await caches();
      await ledger.rebuild();
      expect(await caches()).toEqual(restored);
      expect((await ledger.verify({ full: true })).ok).toBe(true);
    } finally {
      await ledger.close();
    }
  });

  it('refuses while another process holds the restore lease, and an unknown snapshot', async () => {
    const { home, ledger } = await newFolder();
    await ledger.close();
    await run(['--colony', home, 'ledger', 'snapshot']);
    const missing = await run(['--colony', home, 'ledger', 'restore', '1999-01-01']);
    expect(missing.code).toBe(EXIT.failed);
    expect(missing.stderr).toMatch(
      /^error: there's no snapshot "1999-01-01" in ledger\/backups; pick one of: \d{4}/,
    );

    const child = spawn(
      process.execPath,
      [
        path.join(REPO_DIR, 'test', 'fixtures', 'lease-holder.mjs'),
        ledgerFile(home),
        LEASES.restore,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    children.push(child);
    await new Promise((resolve) => child.stdout!.once('data', resolve));
    const refused = await run(['--colony', home, 'ledger', 'restore', localDate(new Date())]);
    expect(refused.code).toBe(EXIT.refused);
    expect(refused.stderr).toMatch(/holds the ledger-restore lease, so restoring now isn't safe/);
  });
});

it('records file changes as file.changed rows', () => {
  expect(FILE_CHANGED).toBe('file.changed');
});

describe('restoring an older snapshot', () => {
  it('migrates a copy of it first, leaving the snapshot as it was', async () => {
    const old = tempDir();
    copyFileSync(path.join(MIGRATIONS_DIR, '0001-initial.sql'), path.join(old, '0001-initial.sql'));
    const home = tempDir();
    put(home, SETTINGS_FILE, '');
    const file = ledgerFile(home);
    const first = await openLedger(file, {
      caller: resolveCaller({}),
      create: true,
      migrationsDir: old,
    });
    await first.append({ type: 'goal.created', body: { n: 1 } });
    await first.snapshot();
    await first.close();
    const ledger = await openLedger(file, { caller: resolveCaller({}) });
    await ledger.append({ type: 'goal.created', body: { n: 2 } });
    const snapshotFile = path.join(home, 'ledger', 'backups', `${localDate(new Date())}.db`);
    const before = readFileSync(snapshotFile);
    const result = await ledger.restore(localDate(new Date()));
    expect(result.rows).toBe(1);
    expect((await ledger.history()).map((row) => row.type)).toEqual([
      'goal.created',
      'ledger.restored',
      'ledger.reanchored',
    ]);
    expect((await ledger.verify({ full: true })).ok).toBe(true);
    await ledger.close();
    expect(readFileSync(snapshotFile).equals(before)).toBe(true);
    expect(readdirSync(path.dirname(snapshotFile)).filter((name) => name.startsWith('.'))).toEqual(
      [],
    );
  });
});
