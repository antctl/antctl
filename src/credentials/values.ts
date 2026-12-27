// The names the harness knows and their values (ADR-0012 §1, P08 point 0.6): every name a
// `credential.set` row, a credential grant, a bare lane's assignment or `credentials.toml` names.
// The serving process (the daemon, or a CLI serving its own runs) reads all their values in one
// store call when it starts, and again after a `credential.set` or a grant row, and holds them in
// memory only.
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { credentialEnv, readCredentials as readEntries } from '../grants/credentials.js';
import {
  CREDENTIAL_EVENTS,
  GRANT_EVENTS,
  WORK_EVENTS,
  type HistoryRow,
  type Ledger,
} from '../ledger/ledger.js';
import type { HiddenValue } from '../redact/patterns.js';
import {
  readCredentials,
  type CredentialRequest,
  type CredentialStore,
  type CredentialValue,
  type Encoding,
} from './store.js';

/** The rows after which the known values are read again. */
export const CREDENTIAL_CHANGES: readonly string[] = [CREDENTIAL_EVENTS.set, GRANT_EVENTS.given];

/** A row's credential name, when it names one. */
function nameOf(row: HistoryRow): string | undefined {
  const body = row.body as { name?: unknown; kind?: unknown };
  if (typeof body.name !== 'string') return undefined;
  if (row.type === CREDENTIAL_EVENTS.set) return body.name;
  return body.kind === 'credential' ? body.name : undefined;
}

/**
 * Every credential name the harness knows, by name, with how to read it: `credentials.toml`'s
 * encoding and variable, else what its last `credential.set` row says, else the default.
 */
export async function knownCredentials(
  ledger: Ledger,
  home: string,
  defaultEncoding: Encoding = process.platform === 'win32' ? 'utf16le' : 'utf8',
): Promise<CredentialRequest[]> {
  const entries = await readEntries(home);
  const known = new Map<string, CredentialRequest>();
  for (const type of [CREDENTIAL_EVENTS.set, GRANT_EVENTS.given]) {
    for (const row of await ledger.history({ type })) {
      const name = nameOf(row);
      if (name === undefined) continue;
      const body = row.body as { encoding?: unknown; env?: unknown };
      const previous = known.get(name);
      known.set(name, {
        name,
        encoding:
          body.encoding === 'utf8' || body.encoding === 'utf16le'
            ? body.encoding
            : (previous?.encoding ?? defaultEncoding),
        env: typeof body.env === 'string' ? body.env : (previous?.env ?? name),
      });
    }
  }
  // The names a bare lane's assignment lists (FR-07.08).
  for (const row of await ledger.history({ type: WORK_EVENTS.taskCreated })) {
    const named = (row.body as { credentials?: unknown }).credentials;
    if (!Array.isArray(named)) continue;
    for (const name of named) {
      if (typeof name === 'string' && !known.has(name)) {
        known.set(name, { name, encoding: defaultEncoding, env: name });
      }
    }
  }
  for (const name of entries.keys()) {
    if (!known.has(name)) known.set(name, { name, encoding: defaultEncoding, env: name });
  }
  // credentials.toml has the last word on how a name is read.
  for (const [name, request] of known) {
    const entry = entries.get(name);
    if (!entry) continue;
    known.set(name, {
      ...request,
      env: credentialEnv(name, entry),
      ...(entry.encoding ? { encoding: entry.encoding } : {}),
    });
  }
  return [...known.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The values in a copied local file (ADR-0012 §5): each `NAME=value` or `NAME: value` line's value,
 * quotes taken off, comments and empty values left out.
 */
export function fileValues(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const found = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*[=:]\s*(.*?)\s*$/.exec(line);
    if (!found || found[1]!.startsWith('#')) continue;
    const value = found[1]!.replace(/^(['"])(.*)\1$/, '$2');
    if (value !== '') out.push(value);
  }
  return out;
}

/** How long before a store that couldn't be read is tried again. */
const RETRY_MS = 5 * 60_000;

/** The store itself, or how to open it: opened only once there's a name to read. */
export type StoreSource = CredentialStore | (() => Promise<CredentialStore>);

/**
 * The values of every known name, held in memory only by the serving process (ADR-0012 §1). One
 * store call reads them all; with no name known the store isn't even opened. Each load hides the
 * values in everything the ledger connection writes (ADR-0012 §6).
 */
export class CredentialValues {
  private values = new Map<string, CredentialValue>();
  /** The values in the copied local files (`kind = "file"` credentials), by credential name. */
  private files: HiddenValue[] = [];
  private store: CredentialStore | undefined;
  /** What the last load read: the names and how, and the last `credential.set` row. */
  private loadedKey: string | undefined;
  /** The load that failed last, and when: tried again, but not on every cycle. */
  private failed: { key: string; at: number; why: string } | undefined;

  constructor(
    private readonly source: StoreSource,
    private readonly ledger: Ledger,
    private readonly home: string,
    private readonly env: NodeJS.ProcessEnv,
  ) {}

  /** Reads every known name's value again, in one store call; `strict` as the store's `read`. */
  async load(strict = true): Promise<void> {
    const requests = await knownCredentials(this.ledger, this.home);
    const key = await this.keyOf(requests);
    try {
      await this.read(requests, strict);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      this.failed = { key, at: Date.now(), why };
      throw error;
    }
    // Only now: a store that was locked is read again.
    this.loadedKey = key;
    this.failed = undefined;
  }

  private async read(requests: readonly CredentialRequest[], strict: boolean): Promise<void> {
    if (requests.length === 0) {
      this.values = new Map();
    } else {
      this.store ??= typeof this.source === 'function' ? await this.source() : this.source;
      this.values = await readCredentials(this.store, requests, this.env, strict);
    }
    this.files = await this.readFiles();
    this.ledger.hideValues(this.hidden());
  }

  /**
   * Loads again when a name was set or granted since the last load, or `credentials.toml` changed
   * how one is read (ADR-0012 §1): at a run's start and on the daemon's cycle.
   */
  async refresh(): Promise<void> {
    const requests = await knownCredentials(this.ledger, this.home);
    const key = await this.keyOf(requests);
    if (this.loadedKey === key) {
      this.failed = undefined;
      return;
    }
    const again = this.failed?.key === key;
    if (again && Date.now() - this.failed!.at < RETRY_MS) return;
    try {
      await this.load();
    } catch (error) {
      // Said the first time; a later try that fails leaves things as they are.
      if (!again) throw error;
    }
  }

  /** Why the known values can't be read now, after a `refresh`; none when they are all read. */
  async problem(): Promise<string | undefined> {
    try {
      await this.refresh();
    } catch (error) {
      return this.failed?.why ?? (error instanceof Error ? error.message : String(error));
    }
    return this.failed?.why;
  }

  /** The stored values alone, without those in copied files: what is hidden from a model. */
  stored(): HiddenValue[] {
    return [...this.values].map(([name, { value }]) => ({ name, value }));
  }

  /** What a load depends on: the names, how each is read, the last value set, the files' times. */
  private async keyOf(requests: readonly CredentialRequest[]): Promise<string> {
    const last = (await this.ledger.history({ type: CREDENTIAL_EVENTS.set, limit: 1 })).at(-1);
    const times = (await this.filePaths()).map(({ file }) => {
      try {
        return `${file}:${statSync(file).mtimeMs}`;
      } catch {
        return `${file}:none`;
      }
    });
    return JSON.stringify([requests, last?.id ?? null, times]);
  }

  /**
   * Each file credential's file: its `source`, or, when that's relative, the file of that name in
   * each project's own folder (where a recipe copies it from).
   */
  private async filePaths(): Promise<{ name: string; file: string }[]> {
    let entries;
    try {
      entries = await readEntries(this.home);
    } catch {
      return [];
    }
    const projects = (await this.ledger.projects()).flatMap((one) => (one.path ? [one.path] : []));
    const out: { name: string; file: string }[] = [];
    for (const [name, entry] of entries) {
      if (entry.kind !== 'file' || entry.source === undefined) continue;
      if (path.isAbsolute(entry.source)) out.push({ name, file: entry.source });
      else
        for (const project of projects) out.push({ name, file: path.join(project, entry.source) });
    }
    return out;
  }

  /** The values in every file credential's file that's there. */
  private async readFiles(): Promise<HiddenValue[]> {
    const out: HiddenValue[] = [];
    for (const { name, file } of await this.filePaths()) {
      if (!existsSync(file)) continue;
      try {
        for (const value of fileValues(readFileSync(file, 'utf8'))) out.push({ name, value });
      } catch {
        // A file that can't be read has nothing to hide here.
      }
    }
    return out;
  }

  /** Every known value as redaction hides it. */
  hidden(): HiddenValue[] {
    return [...[...this.values].map(([name, { value }]) => ({ name, value })), ...this.files];
  }

  /** A name's value, if it has one. */
  get(name: string): CredentialValue | undefined {
    return this.values.get(name);
  }

  /** Every known value, by name: what redaction hides (ADR-0012 §6). */
  all(): ReadonlyMap<string, CredentialValue> {
    return this.values;
  }
}
