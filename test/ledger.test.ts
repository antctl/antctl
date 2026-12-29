// Phase 4: the ledger module (FR-12.01, FR-12.04–FR-12.07, NFR-16, NFR-18; ADR-0006, ADR-0011,
// ADR-0012, ADR-0018, ADR-0028).
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { coreCaller, outsideCaller, resolveCaller, type Caller } from '../src/cli/caller.js';
import { formatRow } from '../src/cli/ledger.js';
import { sinceTime } from '../src/cli/since.js';
import { main } from '../src/cli/main.js';
import { AppError, EXIT, RefusedError } from '../src/errors.js';
import { LEDGER_DIR, ledgerFile } from '../src/home/home.js';
import {
  GENESIS_HASH,
  canonicalJson,
  chainHash,
  rowDigest,
  sha256,
} from '../src/ledger/canonical.js';
import { MIGRATIONS_DIR, loadMigrations } from '../src/ledger/db.js';
import { uuidv7 } from '../src/ledger/ids.js';
import {
  openLedger,
  type HistoryEvent,
  type HistoryRow,
  type LedgerOptions,
} from '../src/ledger/ledger.js';
import { LEDGER_FILE, SETTINGS_FILE, TOKEN_PREFIX, NO_DISK_WAIT_ENV } from '../src/name.js';
import { REPO_DIR, runNode, tempDir } from './helpers.js';

// Keeps the full disk wait: this file is about what survives (crashes, locks, snapshots).
delete process.env[NO_DISK_WAIT_ENV];

const local = (): Caller => resolveCaller({});

function newFile(): string {
  return path.join(tempDir(), LEDGER_DIR, LEDGER_FILE);
}

async function newLedger(options: Partial<LedgerOptions> = {}, file = newFile()) {
  return openLedger(file, { caller: local(), create: true, ...options });
}

/** Recomputes every row's digest and the per-machine chain. */
function chainProblems(rows: HistoryRow[]): string[] {
  const problems: string[] = [];
  const byMachine = new Map<string, HistoryRow[]>();
  for (const row of rows) byMachine.set(row.machine, [...(byMachine.get(row.machine) ?? []), row]);
  for (const chain of byMachine.values()) {
    chain.sort((a, b) => a.seq - b.seq);
    let previous = GENESIS_HASH;
    chain.forEach((row, index) => {
      if (row.seq !== index + 1) problems.push(`seq ${row.seq} at position ${index + 1}`);
      const { digest, hash, ...fields } = row;
      if (rowDigest(fields) !== digest) problems.push(`digest of seq ${row.seq}`);
      if (chainHash(previous, digest) !== hash) problems.push(`hash of seq ${row.seq}`);
      previous = hash;
    });
  }
  return problems;
}

describe('opening (ADR-0028)', () => {
  it('creates a ledger with its schema and meta, and keeps the machine ID', async () => {
    const file = newFile();
    const ledger = await newLedger({ owner: 'sam' }, file);
    const meta = await ledger.meta();
    expect(meta).toMatchObject({ schema_version: String(loadMigrations().length), owner: 'sam' });
    expect(meta.machine_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(meta.hostname).toBeTruthy();
    expect(ledger.machine).toBe(meta.machine_id);
    await ledger.close();

    const again = await openLedger(file, { caller: local() });
    expect(again.machine).toBe(meta.machine_id);
    await again.close();
    // WAL mode leaves its side files while a connection is open, and the mode is persistent.
    expect(existsSync(file)).toBe(true);
  });

  it('refuses to open a missing ledger unless asked to create it', async () => {
    const file = newFile();
    const error: unknown = await openLedger(file, { caller: local() }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).message).toMatch(/^no ledger at /);
    expect((error as AppError).fix).toMatch(/ init`$/);
    expect(existsSync(file)).toBe(false);
  });

  it('loads node:sqlite with only its own warning filtered', () => {
    // In its own process, so the warnings it emits don't end up in this one's output.
    const code = [
      'const { loadSqlite } = await import(process.argv[1]);',
      'await loadSqlite();',
      "process.emitWarning('SQLite is an experimental feature and might change', 'ExperimentalWarning');",
      "process.emitWarning('some other feature', 'ExperimentalWarning');",
      "process.emitWarning('a plain warning');",
    ].join('\n');
    const result = runNode([], {
      nodeArgs: ['--input-type=module', '-e', code],
      script: pathToFileURL(path.join(REPO_DIR, 'dist', 'ledger', 'sqlite.js')).href,
    });
    expect(result.code).toBe(0);
    expect(result.stderr).not.toContain('SQLite');
    expect(result.stderr).toContain('ExperimentalWarning: some other feature');
    expect(result.stderr).toContain('Warning: a plain warning');
  });
});

describe('who, where and origin (FR-12.06, NFR-15; ADR-0006, ADR-0018, ADR-0023)', () => {
  it('refuses to open without a caller identity', async () => {
    const options = { create: true } as unknown as LedgerOptions;
    await expect(openLedger(newFile(), options)).rejects.toBeInstanceOf(RefusedError);
  });

  it('refuses an identity that did not come from the caller resolver', async () => {
    const forged = { kind: 'local' } as Caller;
    await expect(openLedger(newFile(), { caller: forged, create: true })).rejects.toThrow(
      /won't write without the caller's identity/,
    );
    const ledger = await newLedger();
    expect(() => ledger.as({ kind: 'core' } as Caller)).toThrow(RefusedError);
    await ledger.close();
  });

  it('never takes the actor, origin or machine from the event', async () => {
    const ledger = await newLedger();
    for (const field of ['actor', 'origin', 'machine']) {
      const event = { type: 'goal.created', body: {}, [field]: 'owner:me' };
      await expect(ledger.append(event)).rejects.toThrow(`can't set "${field}"`);
    }
    expect(await ledger.history()).toEqual([]);
    await ledger.close();
  });

  it('fills actor, origin and machine from the identity', async () => {
    const ledger = await newLedger();
    await ledger.append({ type: 'goal.created', body: { title: 'a' } });
    await ledger.as(coreCaller()).append({ type: 'folder.checked', body: {} });
    await ledger.as(outsideCaller()).append({ type: 'file.changed', body: { path: 'brief.md' } });
    const rows = await ledger.history();
    expect(rows.map((row) => [row.actor, row.origin, row.machine])).toEqual([
      ['local', 'local', ledger.machine],
      ['core', 'core', ledger.machine],
      ['outside', 'outside', ledger.machine],
    ]);
    await ledger.close();
  });
});

describe('history rows (FR-12.07, ADR-0011, ADR-0028)', () => {
  it('stores each event with a UUIDv7, a per-machine seq, UTC time, digest and hash', async () => {
    const ledger = await newLedger();
    const before = Date.now();
    const first = await ledger.append({ type: 'goal.created', body: { title: 'x', n: 1 } });
    const second = await ledger.append({ type: 'task.assigned', body: {}, project: 'site' });
    expect(first.row).toMatchObject({ seq: 1, type: 'goal.created', project: null });
    expect(second.row).toMatchObject({ seq: 2, project: 'site' });
    expect(first.row.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(first.row.id < second.row.id).toBe(true);
    expect(first.row.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Date.parse(first.row.at)).toBeGreaterThanOrEqual(before);
    // genesis, then chained
    expect(first.row.hash).toBe(chainHash(GENESIS_HASH, first.row.digest));
    expect(second.row.hash).toBe(chainHash(first.row.hash, second.row.digest));
    const rows = await ledger.history();
    expect(rows).toEqual([first.row, second.row]);
    expect(chainProblems(rows)).toEqual([]);
    await ledger.close();
  });

  it('digests the canonical form: sorted keys, UTF-8, every field but digest and hash', () => {
    expect(canonicalJson({ b: 1, a: [true, null, 'é'], c: { z: 1, y: undefined } })).toBe(
      '{"a":[true,null,"é"],"b":1,"c":{"z":1}}',
    );
    const fields = {
      id: 'i',
      machine: 'm',
      seq: 1,
      type: 't',
      at: 'a',
      actor: 'local',
      origin: 'local',
      project: null,
      body: { b: 2, a: 1 },
    };
    expect(rowDigest(fields)).toBe(
      sha256(
        '{"actor":"local","at":"a","body":{"a":1,"b":2},"id":"i","machine":"m","origin":"local","project":null,"seq":1,"type":"t"}',
      ),
    );
    for (const bad of [Number.NaN, () => 1, new Date(), [undefined]]) {
      expect(() => canonicalJson(bad)).toThrow(TypeError);
    }
  });

  it('refuses a bad event type, a body that is not an object, and unknown fields', async () => {
    const ledger = await newLedger();
    await expect(ledger.append({ type: 'Goal Created', body: {} })).rejects.toThrow(
      /bad event type/,
    );
    const list = { type: 'goal.created', body: [] as unknown as Record<string, unknown> };
    await expect(ledger.append(list)).rejects.toThrow(/must be a JSON object/);
    const extra = { type: 'goal.created', body: {}, note: 1 } as unknown as HistoryEvent;
    await expect(ledger.append(extra)).rejects.toThrow(/unknown history event field "note"/);
    await expect(ledger.append({ type: 'goal.created', body: { n: Number.NaN } })).rejects.toThrow(
      TypeError,
    );
    expect(await ledger.history()).toEqual([]);
    await ledger.close();
  });

  it('filters by type, actor and time, and keeps the latest rows with a limit', async () => {
    const ledger = await newLedger();
    await ledger.append({ type: 'goal.created', body: { n: 1 } });
    await ledger.as(coreCaller()).append({ type: 'goal.created', body: { n: 2 } });
    await ledger.append({ type: 'task.assigned', body: { n: 3 } });
    const bodies = (rows: HistoryRow[]) => rows.map((row) => (row.body as { n: number }).n);
    expect(bodies(await ledger.history({ type: 'goal.created' }))).toEqual([1, 2]);
    expect(bodies(await ledger.history({ actor: 'local' }))).toEqual([1, 3]);
    expect(bodies(await ledger.history({ limit: 2 }))).toEqual([2, 3]);
    expect(bodies(await ledger.history({ since: '2999-01-01' }))).toEqual([]);
    expect(bodies(await ledger.history({ since: '2000-01-01T00:00:00+02:00' }))).toEqual([1, 2, 3]);
    await ledger.close();
  });

  it('makes UUIDv7s that sort by time, even within one millisecond', () => {
    const ids = Array.from({ length: 5000 }, () => uuidv7(1_700_000_000_000));
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
    const decode = (id: string): number => Number.parseInt(id.replace('-', '').slice(0, 12), 16);
    expect(ids.every((id) => decode(id) >= 1_700_000_000_000)).toBe(true);
    const now = Date.now() + 10;
    expect(decode(uuidv7(now))).toBe(now);
  });
});

describe('redaction before storing (FR-07.10, FR-12.13; ADR-0012)', () => {
  const secret = `ghp_${'a1B2'.repeat(9)}`;
  const token = `${TOKEN_PREFIX}${'x'.repeat(24)}`;

  it('stores a planted secret in a body redacted, and says so', async () => {
    const file = newFile();
    const ledger = await newLedger({}, file);
    const { row, redactions } = await ledger.append({
      type: 'report.recorded',
      body: { text: `pushed with ${secret}`, nested: [{ [token]: 'key holds a token' }] },
    });
    expect(row.body).toEqual({
      text: 'pushed with [redacted:github-token]',
      nested: [{ '[redacted:run-token]': 'key holds a token' }],
    });
    expect(redactions).toEqual([
      { pattern: 'github-token', count: 1 },
      { pattern: 'run-token', count: 1 },
    ]);
    expect((await ledger.history())[0]?.body).toEqual(row.body);
    await ledger.close();
    // Not anywhere in the file either.
    const wal = `${file}-wal`;
    const bytes =
      readFileSync(file).toString('latin1') +
      (existsSync(wal) ? readFileSync(wal).toString('latin1') : '');
    expect(bytes).not.toContain(secret);
    expect(bytes).not.toContain(token);
  });

  it('stores blobs redacted, once per hash', async () => {
    const ledger = await newLedger();
    const content = `KEY=${secret}\n`;
    const first = await ledger.putBlob(content);
    const second = await ledger.putBlob(content);
    expect(first).toEqual(second);
    expect(first.redactions).toEqual([{ pattern: 'github-token', count: 1 }]);
    expect(await ledger.getBlob(first.hash)).toBe('KEY=[redacted:github-token]\n');
    expect(first.hash).toBe(sha256('KEY=[redacted:github-token]\n'));
    expect(await ledger.getBlob(sha256('nothing'))).toBeUndefined();
    await ledger.close();
  });
});

describe('migrations (ADR-0028)', () => {
  const APP = loadMigrations().length;
  const nth = (n: number, name: string): string => `${String(n).padStart(4, '0')}-${name}.sql`;

  function migrationsWith(extra: Record<string, string>): string {
    const dir = tempDir();
    for (const { file } of loadMigrations())
      copyFileSync(path.join(MIGRATIONS_DIR, file), path.join(dir, file));
    for (const [file, sql] of Object.entries(extra)) writeFileSync(path.join(dir, file), sql);
    return dir;
  }

  it('refuses a ledger newer than the app', async () => {
    const file = newFile();
    const newer = migrationsWith({ [nth(APP + 1, 'more')]: 'CREATE TABLE later (x TEXT) STRICT;' });
    const ledger = await newLedger({ migrationsDir: newer }, file);
    expect((await ledger.meta()).schema_version).toBe(String(APP + 1));
    await ledger.close();
    const refused = openLedger(file, { caller: local() });
    await expect(refused).rejects.toBeInstanceOf(RefusedError);
    await expect(openLedger(file, { caller: local() })).rejects.toThrow(
      `schema version ${APP + 1}, newer than this app's ${APP}`,
    );
  });

  it('upgrades an older ledger, and runs all pending migrations in one transaction', async () => {
    const file = newFile();
    const first = await newLedger({}, file);
    await first.append({ type: 'goal.created', body: {} });
    await first.close();
    const broken = migrationsWith({
      [nth(APP + 1, 'good')]: 'CREATE TABLE good (x TEXT) STRICT;',
      [nth(APP + 2, 'bad')]: 'CREATE TABLE bad (x TEXT) STRICT; SELECT nonsense FROM nowhere;',
    });
    await expect(newLedger({ migrationsDir: broken }, file)).rejects.toThrow(/nowhere/);
    const after = await openLedger(file, { caller: local() });
    expect((await after.meta()).schema_version).toBe(String(APP));
    await after.close();

    const fixed = migrationsWith({ [nth(APP + 1, 'good')]: 'CREATE TABLE good (x TEXT) STRICT;' });
    const upgraded = await openLedger(file, { caller: local(), migrationsDir: fixed });
    expect((await upgraded.meta()).schema_version).toBe(String(APP + 1));
    expect(await upgraded.history()).toHaveLength(1);
    await upgraded.close();
  });

  it('refuses migration files numbered with a gap', () => {
    const dir = migrationsWith({ [nth(APP + 2, 'skipped')]: 'SELECT 1;' });
    expect(() => loadMigrations(dir)).toThrow(/numbered 1, 2, 3/);
  });
});

describe('busy retries and slow transactions (FR-12.04, ADR-0028)', () => {
  it('logs a transaction over 1 s', async () => {
    const lines: string[] = [];
    const ledger = await newLedger({
      log: (line) => void lines.push(line),
      insideWrite: (label) => {
        if (!label.startsWith('append slow')) return;
        const until = Date.now() + 1_050;
        while (Date.now() < until) {
          // hold the transaction
        }
      },
    });
    await ledger.append({ type: 'quick.one', body: {} });
    await ledger.append({ type: 'slow.one', body: {} });
    expect(lines).toEqual([
      expect.stringMatching(/^slow transaction: append slow\.one took 1\.\d s$/),
    ]);
    await ledger.close();
  });

  it('counts busy retries, gives up with one clear error, and saves the count for doctor', async () => {
    const file = newFile();
    const lines: string[] = [];
    const other = await newLedger(
      { busyTimeoutMs: 30, log: (line) => void lines.push(line) },
      file,
    );
    let blocked: Promise<unknown> | undefined;
    const holder = await openLedger(file, {
      caller: local(),
      insideWrite: () => {
        // While this connection holds the write lock, the other one tries to write.
        blocked ??= other.append({ type: 'blocked.write', body: {} });
      },
    });
    await holder.append({ type: 'holding.lock', body: {} });
    const error: unknown = await blocked?.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).message).toMatch(
      /ledger stayed busy .* 3 times \(append blocked\.write\)/,
    );
    // Under load the migrations may also be logged as a slow transaction.
    expect(lines.filter((line) => !line.startsWith('slow transaction'))).toEqual([
      'busy retry 1: append blocked.write',
      'busy retry 2: append blocked.write',
    ]);

    await other.append({ type: 'later.write', body: {} });
    expect((await other.meta()).busy_retries).toBe('2');
    expect((await other.history()).map((row) => row.type)).toEqual(['holding.lock', 'later.write']);
    await holder.close();
    await other.close();
  });
});

describe('30 processes × 20 writes at once (FR-12.04, FR-12.03, NFR-18; P01 check 0.1)', () => {
  const PROCESSES = 30;
  const WRITES = 20;
  const writer = path.join(REPO_DIR, 'test', 'fixtures', 'ledger-writer.mjs');

  interface WriterResult {
    waits: number[];
    errors: string[];
    busyRetries: number;
  }

  it(
    'loses nothing, raises no error, and keeps one unbroken chain',
    { timeout: 120_000 },
    async () => {
      const file = newFile();
      await (await newLedger({}, file)).close();

      const children = Array.from({ length: PROCESSES }, (_, index) =>
        spawn(process.execPath, [writer, file, String(index), String(WRITES)], {
          stdio: ['pipe', 'pipe', 'pipe'],
        }),
      );
      const outputs = children.map(
        (child) =>
          new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
            let stdout = '';
            let stderr = '';
            child.stdout.on('data', (data: Buffer) => (stdout += data.toString()));
            child.stderr.on('data', (data: Buffer) => (stderr += data.toString()));
            child.on('close', (code) => resolve({ code, stdout, stderr }));
          }),
      );
      // Every writer opens the ledger first; then all of them start writing at the same instant.
      await Promise.all(
        children.map(
          (child) =>
            new Promise<void>((resolve, reject) => {
              child.stdout.on('data', (data: Buffer) => {
                if (data.toString().includes('ready')) resolve();
              });
              child.on('close', () => reject(new Error('a writer stopped before it was ready')));
            }),
        ),
      );
      const started = Date.now();
      for (const child of children) child.stdin.end('go\n');
      const results = await Promise.all(outputs);
      const wall = Date.now() - started;

      for (const result of results) {
        expect(result.stderr).toBe('');
        expect(result.code).toBe(0);
      }
      const parsed = results.map(
        (result) => JSON.parse(result.stdout.split('\n').filter(Boolean).at(-1)!) as WriterResult,
      );
      expect(parsed.flatMap((result) => result.errors)).toEqual([]);

      const ledger = await openLedger(file, { caller: local() });
      const rows = await ledger.history();
      await ledger.close();
      expect(rows).toHaveLength(PROCESSES * WRITES);
      expect(new Set(rows.map((row) => row.id)).size).toBe(PROCESSES * WRITES);
      expect(chainProblems(rows)).toEqual([]);
      const perWriter = new Map<number, number>();
      for (const row of rows) {
        const { writer: index } = row.body as { writer: number };
        perWriter.set(index, (perWriter.get(index) ?? 0) + 1);
      }
      expect([...perWriter.values()]).toEqual(Array.from({ length: PROCESSES }, () => WRITES));

      const waits = parsed.flatMap((result) => result.waits);
      const retries = parsed.reduce((sum, result) => sum + result.busyRetries, 0);
      console.log(
        `ledger concurrency: ${PROCESSES}×${WRITES} writes, ${rows.length} rows, 0 errors, ` +
          `${retries} busy retries, worst write ${Math.round(Math.max(...waits))} ms, wall ${wall} ms`,
      );
    },
  );
});

describe('`antctl ledger` (FR-12.06, ADR-0028)', () => {
  async function homeWithLedger(): Promise<string> {
    const home = tempDir();
    writeFileSync(path.join(home, SETTINGS_FILE), '');
    const ledger = await openLedger(ledgerFile(home), { caller: local(), create: true });
    await ledger.append({ type: 'goal.created', body: { title: 'ship' }, project: 'site' });
    await ledger.as(coreCaller()).append({ type: 'file.changed', body: { path: 'brief.md' } });
    await ledger.close();
    return home;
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

  it('lists history rows as text, in local time', async () => {
    const home = await homeWithLedger();
    const result = await run(['--colony', home, 'ledger']);
    expect(result.code).toBe(EXIT.ok);
    const lines = result.stdout.trimEnd().split('\n');
    // Reading the history writes nothing, not even the app's version (P20 phase 2).
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(
      /^#1 {2}\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} {2}local {2}goal\.created {2}\[site\] {2}title=ship$/,
    );
    expect(lines[1]).toContain('core  file.changed  path=brief.md');
  });

  it('filters by type, actor and time, and prints JSON with --json', async () => {
    const home = await homeWithLedger();
    const byType = await run(['--colony', home, 'ledger', '--type', 'file.changed', '--json']);
    const rows = JSON.parse(byType.stdout) as HistoryRow[];
    expect(rows.map((row) => [row.type, row.actor, row.origin])).toEqual([
      ['file.changed', 'core', 'core'],
    ]);
    expect(
      (await run(['--colony', home, 'ledger', '--actor', 'local', '--json'])).stdout,
    ).toContain('goal.created');
    expect(
      (await run(['--colony', home, 'ledger', '--since', '1h', '--limit', '2'])).stdout,
    ).toContain('file.changed');
    expect((await run(['--colony', home, 'ledger', '--since', '2999-01-01'])).stdout).toBe(
      'no history rows\n',
    );
  });

  it('rejects a bad --since or --limit as wrong usage', async () => {
    const home = await homeWithLedger();
    for (const args of [
      ['--since', 'yesterday'],
      ['--limit', 'many'],
    ]) {
      const result = await run(['--colony', home, 'ledger', ...args]);
      expect(result.code).toBe(EXIT.usage);
      expect(result.stderr).toMatch(/^error: bad --(since|limit) value/);
    }
  });

  it('reads --since the same way for every command', () => {
    const now = Date.parse('2026-12-15T12:00:00Z');
    expect(sinceTime('2h', now)).toBe('2026-12-15T10:00:00.000Z');
    expect(sinceTime('1.5h', now)).toBe('2026-12-15T10:30:00.000Z');
    expect(sinceTime('2w', now)).toBe('2026-12-01T12:00:00.000Z');
    expect(sinceTime('2026-12-09T14:00Z', now)).toBe('2026-12-09T14:00:00.000Z');
    expect(new Date(sinceTime('today', now)).getHours()).toBe(0);
    expect(sinceTime('2026', now)).toBe('2026-01-01T00:00:00.000Z');
    for (const bad of ['5', '90', '1234', '5000', '20261215', '999999999999d', 'soon']) {
      expect(() => sinceTime(bad, now), bad).toThrow(/bad --since value/);
    }
  });

  it('says to run init when the folder has no ledger', async () => {
    const home = tempDir();
    writeFileSync(path.join(home, SETTINGS_FILE), '');
    const result = await run(['--colony', home, 'ledger']);
    expect(result.code).toBe(EXIT.failed);
    expect(result.stderr).toMatch(/^error: no ledger at .*; run `\w+ init`/);
  });

  it('works from the built entry, migrations included', async () => {
    const home = await homeWithLedger();
    const result = runNode(['--colony', home, 'ledger', '--json']);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toHaveLength(2);
  });

  // The portable Node 24.0 from the Phase 0 trials prints node:sqlite's warning unless it's filtered.
  const node24 = path.join(REPO_DIR, 'trials/foundation/tmp/nodes/node-v24.0.0-win-x64/node.exe');
  it.skipIf(!existsSync(node24))('prints no SQLite warning on Node 24.0', async () => {
    const home = await homeWithLedger();
    const result = runNode(['--colony', home, 'ledger'], { node: node24 });
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
  });

  it('formats one row', () => {
    const row = {
      seq: 3,
      at: new Date(2026, 11, 9, 8, 5, 3).toISOString(),
      actor: 'local',
      type: 'goal.created',
      project: null,
      body: { a: 1 },
    } as HistoryRow;
    expect(formatRow(row)).toBe('#3  2026-12-09 08:05:03  local  goal.created  a=1');
  });
});
