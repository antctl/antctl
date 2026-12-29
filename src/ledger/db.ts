import { readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { AppError } from '../errors.js';
import { NEST_ENV, NO_DISK_WAIT_ENV } from '../name.js';
import { DEFAULT_SETTINGS } from '../settings/settings.js';

/** The busy timeout when the caller gives none: the settings file's default (ADR-0028, P01 check 0.1). */
export const DEFAULT_BUSY_TIMEOUT_MS = DEFAULT_SETTINGS.ledger.busyTimeoutMs;
/** A write transaction longer than this is logged (ADR-0028). */
export const SLOW_TRANSACTION_MS = 1_000;
/** How many times a write is retried after the busy timeout ran out (may change). */
export const BUSY_RETRIES = 2;

/**
 * Whether a commit to the ledger at `file` waits until it is on the disk: always, except in tests.
 * Leaving the wait out takes the tests' variable and also a nest and a ledger both inside the
 * system's temp folder, so a colony anyone keeps has the wait whatever its environment says.
 */
export function synchronousMode(
  file: string,
  env: NodeJS.ProcessEnv = process.env,
): 'FULL' | 'OFF' {
  const nest = env[NEST_ENV];
  if (env[NO_DISK_WAIT_ENV] !== '1' || !nest) return 'FULL';
  const temp = path.resolve(tmpdir()) + path.sep;
  return [nest, file].every((one) => path.resolve(one).startsWith(temp)) ? 'OFF' : 'FULL';
}

export interface DbOptions {
  busyTimeoutMs: number;
  /** Where slow transactions and busy retries are reported. */
  log: (line: string) => void;
  /** A monotonic clock in ms, for timing transactions. */
  clock: () => number;
  /** Runs inside every write transaction, just before it commits. For tests. */
  insideWrite?: ((label: string) => void) | undefined;
}

/** SQLite's busy error, as node:sqlite reports it on every supported Node (P01 check 0.1). */
function isBusy(error: unknown): boolean {
  return (error as { errcode?: unknown } | null)?.errcode === 5;
}

/**
 * One connection and how it writes: every write in `BEGIN IMMEDIATE`, busy retries counted (and
 * saved in `meta` with the next write, for `doctor`), transactions over 1 s logged (ADR-0028).
 */
export class Db {
  /** Busy retries and slow transactions on this connection. */
  busyRetries = 0;
  slowTransactions = 0;
  /** Busy retries not yet added to `meta`. */
  private unsavedBusy = 0;
  /** True once the schema is in place, so `meta` can be written. */
  ready = false;
  /** Prepared once and reused, so a write transaction holds the lock as briefly as it can. */
  private readonly statements = new Map<string, StatementSync>();

  constructor(
    readonly sql: DatabaseSync,
    private readonly options: DbOptions,
  ) {}

  /** The prepared statement for `text`, cached on this connection. */
  prepare(text: string): StatementSync {
    let statement = this.statements.get(text);
    if (!statement) {
      statement = this.sql.prepare(text);
      this.statements.set(text, statement);
    }
    return statement;
  }

  /** This connection for one that only reads: each write calls `tried`, which throws, instead. */
  readingOnly(tried: (label: string) => never): Db {
    return Object.create(this, { write: { value: tried } }) as Db;
  }

  /** Runs `fn` in one write transaction and returns its result. `fn` must only use this connection. */
  write<T>(label: string, fn: () => T): T {
    for (let attempt = 0; ; attempt++) {
      let began = false;
      try {
        this.sql.exec('BEGIN IMMEDIATE');
        began = true;
        const started = this.options.clock();
        const result = fn();
        this.options.insideWrite?.(label);
        if (this.ready && this.unsavedBusy > 0) {
          this.prepare(
            `INSERT INTO meta (key, value) VALUES ('busy_retries', ?)
               ON CONFLICT (key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + excluded.value AS TEXT)`,
          ).run(String(this.unsavedBusy));
        }
        this.sql.exec('COMMIT');
        if (this.ready) this.unsavedBusy = 0;
        const took = this.options.clock() - started;
        if (took > SLOW_TRANSACTION_MS) {
          this.slowTransactions++;
          this.options.log(`slow transaction: ${label} took ${(took / 1000).toFixed(1)} s`);
        }
        return result;
      } catch (error) {
        if (began && this.sql.isTransaction) this.sql.exec('ROLLBACK');
        if (!isBusy(error)) throw error;
        if (attempt >= BUSY_RETRIES) {
          throw new AppError(
            `the ledger stayed busy for ${Math.round(this.options.busyTimeoutMs / 1000)} s, ${attempt + 1} times (${label})`,
            {
              fix: 'another process is holding it; try again, and run doctor if it keeps happening',
              cause: error,
            },
          );
        }
        this.busyRetries++;
        this.unsavedBusy++;
        this.options.log(`busy retry ${attempt + 1}: ${label}`);
      }
    }
  }
}

/** One numbered SQL file from `migrations/`. */
export interface Migration {
  version: number;
  file: string;
  sql: string;
}

/**
 * The newest schema version this build knows: the number of files in `migrations/`. A static
 * constant, so an open compares the stored version with it and reads the migration files only when
 * they differ (P20 phase 2). Raise it with every new migration file.
 */
export const LATEST_SCHEMA = 31;

/** The app's own migrations, next to this module (copied into dist/ by the build). */
export const MIGRATIONS_DIR = fileURLToPath(new URL('./migrations/', import.meta.url));

/** Reads `NNNN-name.sql` files in order; their numbers must run 1, 2, 3... with no gaps. */
export function loadMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  const migrations = readdirSync(dir)
    .filter((file) => file.endsWith('.sql'))
    .map((file) => {
      const match = /^(\d{4})-[a-z0-9-]+\.sql$/.exec(file);
      if (!match) throw new AppError(`bad migration file name: ${file} (expected NNNN-name.sql)`);
      return {
        version: Number(match[1]),
        file,
        sql: readFileSync(`${dir}/${file}`, 'utf8'),
      };
    })
    .sort((a, b) => a.version - b.version);
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new AppError(`migrations must be numbered 1, 2, 3...: found ${migration.file}`);
    }
  });
  return migrations;
}

/** The schema version recorded in `meta`, or 0 for an empty ledger. */
export function schemaVersion(sql: DatabaseSync): number {
  const table = sql
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
    .get();
  if (!table) return 0;
  const row = sql.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
  return row ? Number(row.value) : 0;
}
