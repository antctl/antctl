// Snapshots of the ledger in `ledger/backups/` (ADR-0028, ADR-0029; FR-12.15, FR-12.24, FR-12.26).
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { AppError } from '../errors.js';
import { renameWithRetry } from '../files/write.js';
import { COMMAND } from '../name.js';
import { DEFAULT_SETTINGS } from '../settings/settings.js';
import { schemaVersion, type Db } from './db.js';
import { loadSqlite } from './sqlite.js';

/** The folder next to the ledger file that holds its snapshots. */
export function backupsDir(ledgerFile: string): string {
  return path.join(path.dirname(ledgerFile), 'backups');
}

/** Every snapshot file in `ledger/backups/`, the kept replaced databases included, by name. */
export function snapshotFiles(ledgerFile: string): string[] {
  const dir = backupsDir(ledgerFile);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^[^.].*\.db$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

/** A statement that blanks a cache column a scrubbed row's text reached, run where `table` is. */
export interface CacheBlank {
  table: string;
  sql: string;
  params: string[];
}

/**
 * Rewrites a database file with only its live content, so the pages an earlier rebuild or restore
 * freed keep no old copies of a scrubbed row's text (FR-12.15). False when another connection
 * holds the file, so it couldn't be done now.
 */
export function vacuum(sql: DatabaseSync): boolean {
  try {
    sql.exec('VACUUM');
    return true;
  } catch (error) {
    const code = Number((error as { errcode?: unknown } | null)?.errcode) & 0xff;
    // SQLITE_BUSY or SQLITE_LOCKED, with any extended code.
    if (code === 5 || code === 6) return false;
    throw error;
  }
}

/** The snapshots a scrub changed, and those of them another connection kept from a vacuum. */
export interface ScrubbedSnapshots {
  changed: string[];
  notVacuumed: string[];
}

/**
 * Scrubs one row in every snapshot that has it: its body replaced by `body`, the listed blobs
 * blanked, the cache columns its text reached blanked (`caches`, each where its table is), with
 * freed space zeroed; then vacuums each snapshot it changed (FR-12.15).
 */
export async function scrubSnapshots(
  ledgerFile: string,
  scrub: { rowId: string; body: string; blobs: string[]; caches: CacheBlank[] },
): Promise<ScrubbedSnapshots> {
  const { DatabaseSync } = await loadSqlite();
  const changed: string[] = [];
  const notVacuumed: string[] = [];
  for (const name of snapshotFiles(ledgerFile)) {
    const db = new DatabaseSync(path.join(backupsDir(ledgerFile), name));
    try {
      db.exec('PRAGMA secure_delete = ON');
      db.exec('BEGIN IMMEDIATE');
      let changes = Number(
        db
          .prepare('UPDATE history SET body = ? WHERE id = ? AND body <> ?')
          .run(scrub.body, scrub.rowId, scrub.body).changes,
      );
      for (const hash of scrub.blobs) {
        changes += Number(
          db
            .prepare("UPDATE blobs SET content = '', size = 0 WHERE hash = ? AND content <> ''")
            .run(hash).changes,
        );
      }
      // A snapshot may have an older schema: a cache table it doesn't have holds nothing.
      for (const blank of scrub.caches) {
        const table = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get(blank.table);
        if (table) changes += Number(db.prepare(blank.sql).run(...blank.params).changes);
      }
      db.exec('COMMIT');
      if (changes > 0) {
        changed.push(name);
        if (!vacuum(db)) notVacuumed.push(name);
      }
      // A snapshot in WAL mode (none are, but a copied file could be) keeps old pages in its log.
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
      db.close();
    }
  }
  return { changed, notVacuumed };
}

/** Date-named snapshots kept when the caller gives no number: the settings file's default (FR-12.24). */
export const KEEP_SNAPSHOTS = DEFAULT_SETTINGS.ledger.snapshots;

const DATED = /^\d{4}-\d{2}-\d{2}\.db$/;
const pad = (n: number, width = 2): string => String(n).padStart(width, '0');

/** `2026-12-09`, in local time: a snapshot's name (may change). */
export function localDate(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** `2026-12-09-143005`, in local time: a replaced database's name (may change). */
export function localStamp(d: Date): string {
  return `${localDate(d)}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/**
 * Writes the snapshot `name` with `VACUUM INTO` (consistent while others write), into a temp file
 * renamed into place, then checkpoints the WAL without waiting on readers. Without `replace`, an
 * existing snapshot is kept and false returned.
 */
export async function takeSnapshot(
  sql: DatabaseSync,
  ledgerFile: string,
  name: string,
  replace: boolean,
): Promise<boolean> {
  const dir = backupsDir(ledgerFile);
  mkdirSync(dir, { recursive: true });
  const target = path.join(dir, name);
  if (!replace && existsSync(target)) return false;
  const temp = path.join(dir, `.${name}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    sql.prepare('VACUUM INTO ?').run(temp);
    await renameWithRetry(temp, target);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  sql.exec('PRAGMA wal_checkpoint(PASSIVE)');
  return true;
}

/** Removes all but the last `keep` date-named snapshots; replaced databases are left alone. */
export function pruneSnapshots(ledgerFile: string, keep: number): string[] {
  const dated = snapshotFiles(ledgerFile).filter((name) => DATED.test(name));
  const removed = dated.slice(0, Math.max(0, dated.length - keep));
  for (const name of removed) rmSync(path.join(backupsDir(ledgerFile), name), { force: true });
  return removed;
}

/** The snapshot file `name` names: `2026-12-09`, or any file listed in `ledger/backups/`. */
export function findSnapshot(ledgerFile: string, name: string): string {
  const wanted = name.trim().replace(/\.db$/, '');
  const found = snapshotFiles(ledgerFile).find((file) => file === `${wanted}.db`);
  if (!found) {
    const listed = snapshotFiles(ledgerFile).map((file) => file.replace(/\.db$/, ''));
    throw new AppError(`there's no snapshot "${name}" in ledger/backups`, {
      fix:
        listed.length === 0
          ? `take one with \`${COMMAND} ledger snapshot\``
          : `pick one of: ${listed.join(', ')}`,
    });
  }
  return path.join(backupsDir(ledgerFile), found);
}

/** The schema version of a snapshot file, read without changing it. */
export async function snapshotSchema(file: string): Promise<number> {
  const { DatabaseSync } = await loadSqlite();
  const sql = new DatabaseSync(file, { readOnly: true });
  try {
    const history = sql
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'history'")
      .get();
    if (!history) throw new AppError(`${path.basename(file)} isn't a ledger snapshot`);
    return schemaVersion(sql);
  } finally {
    sql.close();
  }
}

/**
 * What a restore copies back; `meta` and `leases` describe this machine now and stay, and the
 * caches are rebuilt from the restored history (may change).
 */
const RESTORED_TABLES = ['history', 'blobs', 'file_latest', 'cursors'] as const;

/**
 * Keeps the current database as `replacedName` in `ledger/backups/`, then runs `inside` in one
 * write transaction, where `copy` replaces the restored tables' rows with the snapshot's and
 * returns the history rows restored. If another process wrote between the copy and the
 * transaction, both are tried again, so the kept copy holds everything replaced. Returns what
 * `inside` returns; when it throws, nothing changes and no copy is kept.
 */
export async function restoreTables<T>(
  db: Db,
  ledgerFile: string,
  from: string,
  replacedName: string,
  inside: (copy: () => number) => T,
): Promise<T> {
  const dir = backupsDir(ledgerFile);
  mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.${replacedName}.${process.pid}.tmp`);
  const dataVersion = (): number =>
    Number(db.sql.prepare('PRAGMA data_version').get()?.data_version);
  const copy = (): number => {
    for (const table of RESTORED_TABLES) {
      const columns = db.sql
        .prepare(`PRAGMA main.table_info(${table})`)
        .all()
        .map((column) => `"${String(column.name)}"`)
        .join(', ');
      db.sql.exec(`DELETE FROM main.${table}`);
      db.sql.exec(`INSERT INTO main.${table} (${columns}) SELECT ${columns} FROM snap.${table}`);
    }
    return Number(db.sql.prepare('SELECT count(*) AS n FROM main.history').get()?.n);
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = dataVersion();
    rmSync(temp, { force: true });
    db.sql.prepare('VACUUM INTO ?').run(temp);
    db.sql.prepare('ATTACH DATABASE ? AS snap').run(from);
    let done: { value: T } | undefined;
    try {
      done = db.write('restore', () =>
        dataVersion() === before ? { value: inside(copy) } : undefined,
      );
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    } finally {
      db.sql.exec('DETACH DATABASE snap');
    }
    if (done !== undefined) {
      await renameWithRetry(temp, path.join(dir, replacedName));
      return done.value;
    }
  }
  rmSync(temp, { force: true });
  throw new AppError('the ledger kept changing while it was being restored', {
    fix: 'try again when fewer agents are writing',
  });
}
