// Reading an agent tool's own database (ADR-0017 `historySource`, FR-08.26), e.g. OpenCode's,
// which keeps its sessions there: opened read only and for queries only, so nothing in it is ever
// written. It lives here because only the ledger's folder uses node:sqlite (ADR-0028).
import { loadSqlite } from './sqlite.js';

/** Runs queries on a tool's database, opened read only for `use` and closed after. */
export async function withToolDatabase<T>(
  file: string,
  use: (query: (sql: string, params?: Record<string, string>) => Record<string, unknown>[]) => T,
): Promise<T> {
  const sqlite = await loadSqlite();
  const db = new sqlite.DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA query_only = ON');
    return use((sql, params) => {
      const rows = (params ? db.prepare(sql).all(params) : db.prepare(sql).all()) as Record<
        string,
        unknown
      >[];
      // Plain JSON values: a big integer as a number.
      return rows.map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([key, value]) => [
            key,
            typeof value === 'bigint' ? Number(value) : value,
          ]),
        ),
      );
    });
  } finally {
    db.close();
  }
}
