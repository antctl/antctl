// Each agent tool's history for a folder (ADR-0017 `historySource` and `parseSession`, ADR-0034
// point 2; FR-08.26): the adapter names where the tool keeps its sessions and how one is matched to
// the folder; the harness lists and reads the files (and a tool's own database, read only), and
// the adapter's parser, in the modification host, turns a session's text into its messages. No
// tool's paths are in the harness, and nothing in a tool's folders is ever written. What a session
// says leaves this module only through `readToolSession`, with every known credential value and
// secret pattern removed (ADR-0012's redactor).
import { open, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  HistorySourceSchema,
  ParsedSessionSchema,
  type HistorySource,
  type ParsedSession,
  type SessionDatabasePlace,
  type SessionFilesPlace,
  type SessionMessage,
} from '../adapters/contract.js';
import { HostCallError, callChecked, type ModHost } from '../host/client.js';
import { withToolDatabase } from '../ledger/tool-db.js';
import { layerLabel, type LoadedPart, type PartsLoader } from '../mods/loader.js';
import { SECRET_PATTERNS, credentialPatterns, type HiddenValue } from '../redact/patterns.js';
import { redactJson, type Redaction } from '../redact/redact.js';
import { firstFile, listFiles, placesOf, sameFolder, type PlaceFile } from './places.js';
import { estimateTokens } from './window.js';

/** How much of a session file is read to list it: its first lines (may change). */
export const HEAD_BYTES = 64 * 1024;
/** The most read to find the end of a session file's first line, e.g. a long session header. */
export const FIRST_LINE_MAX_BYTES = 4 * 1024 * 1024;
/** The most of one session read for its messages; the rest is left out and `cut` says so. */
export const SESSION_MAX_BYTES = 32 * 1024 * 1024;
/** How many session files' first lines a count reads at once. */
const COUNT_AT_ONCE = 8;

/** Where one session is: its file, or its row in the tool's own database. */
export type SessionRef =
  | { kind: 'file'; path: string }
  | { kind: 'sqlite'; file: string; id: string; read: SessionDatabasePlace['read'] };

/** One session of a tool in the folder, as listed, with no message text. */
export interface ToolSession {
  /** The adapter's name: a lane's `tool`. */
  tool: string;
  /** The tool's own session id. */
  id: string;
  ref: SessionRef;
  /** The folder the session says it ran in, when it says. */
  folder?: string;
  /** ISO-8601. */
  start: string;
  /** ISO-8601: the session file's last change, or the session's last message. */
  end: string;
  /** Its size: the file's bytes, or its rows' text. */
  bytes: number;
  /** Tokens, estimated from `bytes` (ADR-0034 point 3). */
  tokens: number;
  /** The model, and its vendor, when the session says (else the tool's own vendor applies). */
  model?: string;
  vendor?: string;
}

/** One of the tool's own instruction or memory files for the folder (e.g. its project memory). */
export interface ToolFile {
  tool: string;
  kind: 'instructions' | 'memory';
  path: string;
  bytes: number;
  /** ISO-8601: its last change. */
  changed: string;
}

/**
 * - `found`: the tool keeps history on this machine (sessions of this folder or not);
 * - `not-found`: its adapter says where, and nothing is there (e.g. the tool was never used here);
 * - `none`: the adapter has no history source, or says why it can't have one;
 * - `error`: the adapter failed, or its answer broke the contract.
 */
export type HistoryState = 'found' | 'not-found' | 'none' | 'error';

/** One tool's history for a folder. */
export interface ToolHistory {
  tool: string;
  /** The agent tool's name, from the adapter's manifest. */
  label: string;
  /** Where the adapter comes from. */
  source: string;
  state: HistoryState;
  /** Why it has none, or what failed. */
  note?: string;
  /** Where the tool keeps its history, the ones that exist. */
  roots: string[];
  /** The folder's sessions in the window, oldest first. */
  sessions: ToolSession[];
  files: ToolFile[];
  /** Session files that couldn't be read or parsed: named, not read. */
  unreadable: { ref: string; message: string }[];
}

export interface HistoryOptions {
  host: ModHost;
  /** Your environment, for the adapters' `${VAR}` paths (e.g. `${HOME}`). */
  env: NodeJS.ProcessEnv;
  /** The folder whose sessions are wanted (absolute). */
  folder: string;
  /**
   * Sessions that ended before this are left out without being read: the start of the window
   * (`windowStart`). None lists them all.
   */
  from?: Date;
  /**
   * Only count (the first-run offer): called for each session as it's found (a session in two
   * places twice). A `place` match's files aren't read, a `field` match's are read several at
   * once, and instruction and memory files aren't listed.
   */
  countOnly?: (label: string, id: string) => void;
  /** Ends a count early: no further file is read and no further call goes to the host. */
  signal?: AbortSignal;
  /** For tests: the OS whose path rules apply. */
  platform?: NodeJS.Platform;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** A time from a database column: ISO-8601 text, or epoch milliseconds (seconds when small). */
function timeOf(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e11 ? value * 1000 : value;
  }
  if (typeof value === 'bigint') return timeOf(Number(value));
  if (typeof value === 'string') {
    if (/^\d+$/.test(value)) return timeOf(Number(value));
    const at = Date.parse(value);
    return Number.isNaN(at) ? undefined : at;
  }
  return undefined;
}

/** The adapter's history source for `folder`, checked; `none` when it has no such function. */
export async function historySourceOf(
  host: ModHost,
  part: LoadedPart,
  folder: string,
): Promise<HistorySource> {
  try {
    return await callChecked(host, part, 'historySource', [folder], HistorySourceSchema);
  } catch (error) {
    if (error instanceof HostCallError && error.code === 'not-found') {
      return { none: 'its adapter has no history source' };
    }
    throw error;
  }
}

/** The adapter's reading of one session's text, checked. */
export async function parseSessionText(
  host: ModHost,
  part: LoadedPart,
  text: string,
): Promise<ParsedSession> {
  return callChecked(host, part, 'parseSession', [text], ParsedSessionSchema);
}

/** A file's first lines: `HEAD_BYTES`, or up to the end of its first line when that's longer. */
export async function readHead(file: string): Promise<string> {
  const handle = await open(file, 'r');
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const buffer = Buffer.alloc(HEAD_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, total);
      if (bytesRead === 0) break;
      chunks.push(buffer.subarray(0, bytesRead));
      total += bytesRead;
      if (buffer.subarray(0, bytesRead).includes(10) || total >= FIRST_LINE_MAX_BYTES) break;
    }
    const text = Buffer.concat(chunks).toString('utf8');
    // Whole lines only, unless the file is one line.
    const last = text.lastIndexOf('\n');
    return last > 0 ? text.slice(0, last + 1) : text;
  } finally {
    await handle.close();
  }
}

/** The sessions in one place of session files. */
async function filesPlaceSessions(
  tool: string,
  place: SessionFilesPlace,
  options: HistoryOptions,
  parse: (text: string) => Promise<ParsedSession>,
  unreadable: ToolHistory['unreadable'],
  counted: (id: string) => void,
): Promise<ToolSession[]> {
  const platform = options.platform ?? process.platform;
  const dirs = placesOf(place.dirs, options.env, platform);
  const files = listFiles(dirs, new RegExp(place.name), place.depth ?? 1);
  const sessionIn = async (file: PlaceFile): Promise<ToolSession | undefined> => {
    // A session file changes as long as the session goes on: one last changed before the window
    // ended before it.
    if (options.from && file.mtimeMs <= options.from.getTime()) return undefined;
    // A count needs nothing from inside a file whose folder already says where it ran.
    if (options.countOnly && place.match === 'place') return fileSession(tool, file, {});
    let head: ParsedSession;
    try {
      const text = await readHead(file.path);
      // A stopped host would be started again by one more call.
      if (options.signal?.aborted) return undefined;
      head = await parse(text);
    } catch (error) {
      if (error instanceof HostCallError || isFsError(error)) {
        unreadable.push({ ref: file.path, message: (error as Error).message });
        return undefined;
      }
      throw error;
    }
    // By place, the folder it's in decides, even when the session names an older path of a folder
    // that was moved or renamed (its tool's folder moved with it).
    if (
      place.match === 'field' &&
      (head.folder === undefined || !sameFolder(head.folder, options.folder, platform))
    ) {
      return undefined;
    }
    return fileSession(tool, file, head);
  };
  const out: (ToolSession | undefined)[] = [];
  let next = 0;
  const read = async (): Promise<void> => {
    while (next < files.length && !options.signal?.aborted) {
      const at = next++;
      const session = await sessionIn(files[at]!);
      out[at] = session;
      if (session) counted(session.id);
    }
  };
  await Promise.all(Array.from({ length: options.countOnly ? COUNT_AT_ONCE : 1 }, read));
  return out.filter((session) => session !== undefined);
}

const isFsError = (error: unknown): boolean =>
  error instanceof Error && typeof (error as NodeJS.ErrnoException).code === 'string';

function fileSession(tool: string, file: PlaceFile, head: Partial<ParsedSession>): ToolSession {
  const start = head.start ? Date.parse(head.start) : file.birthtimeMs;
  const end = Math.max(file.mtimeMs, head.end ? Date.parse(head.end) : 0);
  return {
    tool,
    id: head.id ?? path.basename(file.path).replace(/\.[^.]*$/, ''),
    ref: { kind: 'file', path: file.path },
    ...(head.folder !== undefined ? { folder: head.folder } : {}),
    start: iso(Math.min(start, end)),
    end: iso(end),
    bytes: file.bytes,
    tokens: estimateTokens(file.bytes),
    ...(head.model !== undefined ? { model: head.model } : {}),
    ...(head.vendor !== undefined ? { vendor: head.vendor } : {}),
  };
}

/** The sessions in a tool's own database whose folder is the folder. */
async function databaseSessions(
  tool: string,
  place: SessionDatabasePlace,
  options: HistoryOptions,
  unreadable: ToolHistory['unreadable'],
): Promise<ToolSession[]> {
  const platform = options.platform ?? process.platform;
  const file = firstFile(place.files, options.env, platform);
  if (file === undefined) return [];
  let rows: Record<string, unknown>[];
  try {
    rows = await withToolDatabase(file, (query) => query(place.sessions));
  } catch (error) {
    unreadable.push({ ref: file, message: (error as Error).message });
    return [];
  }
  const out: ToolSession[] = [];
  for (const row of rows) {
    const id = row.id;
    const folder = row.folder;
    if (typeof id !== 'string' || id === '' || typeof folder !== 'string') continue;
    if (!sameFolder(folder, options.folder, platform)) continue;
    const end = timeOf(row.end) ?? timeOf(row.start);
    if (end === undefined) continue;
    if (options.from && end <= options.from.getTime()) continue;
    const start = Math.min(timeOf(row.start) ?? end, end);
    const bytes = Math.max(0, Number(row.bytes ?? 0) || 0);
    out.push({
      tool,
      id,
      ref: { kind: 'sqlite', file, id, read: place.read },
      folder,
      start: iso(start),
      end: iso(end),
      bytes,
      tokens: estimateTokens(bytes),
    });
  }
  return out;
}

/** The tool's own instruction and memory files for the folder. */
function toolFiles(
  tool: string,
  source: Exclude<HistorySource, { none: string }>,
  options: HistoryOptions,
): ToolFile[] {
  const platform = options.platform ?? process.platform;
  const out: ToolFile[] = [];
  const seen = new Set<string>();
  for (const place of source.files) {
    const dirs = placesOf(place.dirs, options.env, platform);
    for (const file of listFiles(dirs, new RegExp(place.name), place.depth ?? 1)) {
      if (seen.has(file.path)) continue;
      seen.add(file.path);
      out.push({
        tool,
        kind: place.kind,
        path: file.path,
        bytes: file.bytes,
        changed: iso(file.mtimeMs),
      });
    }
  }
  return out;
}

/** The manifest's name for the agent tool. */
function labelOf(name: string, part: LoadedPart): string {
  return String((part.manifest.sections.adapter as { tool?: unknown } | undefined)?.tool ?? name);
}

/**
 * One tool's history for the folder: its sessions there in the window (listed from their first
 * lines, no message text kept) and its own instruction and memory files. Never throws for the
 * adapter's sake: a failure is its `error` state.
 */
export async function findToolHistory(
  name: string,
  part: LoadedPart,
  options: HistoryOptions,
): Promise<ToolHistory> {
  const history: ToolHistory = {
    tool: name,
    label: labelOf(name, part),
    source: layerLabel(part.layer),
    state: 'none',
    roots: [],
    sessions: [],
    files: [],
    unreadable: [],
  };
  const platform = options.platform ?? process.platform;
  try {
    const source = await historySourceOf(options.host, part, options.folder);
    if ('none' in source) {
      history.note = source.none;
      return history;
    }
    history.roots = placesOf(source.roots, options.env, platform);
    for (const root of source.roots) {
      const file = firstFile([root], options.env, platform);
      if (file !== undefined && !history.roots.includes(file)) history.roots.push(file);
    }
    history.state = history.roots.length > 0 ? 'found' : 'not-found';
    if (history.state === 'not-found' || options.signal?.aborted) return history;
    const parse = (text: string): Promise<ParsedSession> =>
      parseSessionText(options.host, part, text);
    const counted = (id: string): void => options.countOnly?.(history.label, id);
    const seen = new Set<string>();
    for (const place of source.sessions) {
      const found =
        place.kind === 'files'
          ? await filesPlaceSessions(name, place, options, parse, history.unreadable, counted)
          : await databaseSessions(name, place, options, history.unreadable);
      if (place.kind !== 'files') for (const session of found) counted(session.id);
      for (const session of found) {
        if (seen.has(session.id)) continue;
        seen.add(session.id);
        history.sessions.push(session);
      }
    }
    history.sessions.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    if (!options.countOnly) history.files = toolFiles(name, source, options);
  } catch (error) {
    if (!(error instanceof HostCallError)) throw error;
    history.state = 'error';
    history.note = error.message;
  }
  return history;
}

/** The adapters, by name in name order, as the loader resolves them. */
export async function adapterParts(loader: PartsLoader): Promise<[string, LoadedPart][]> {
  return [...(await loader.effective('adapter'))]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, resolution]) => [name, resolution.part]);
}

/**
 * Every tool's history for the folder, for each adapter, installed or not (ADR-0034 point 2), in
 * adapter-name order.
 */
export async function findHistories(
  loader: PartsLoader,
  options: HistoryOptions,
): Promise<ToolHistory[]> {
  const out: ToolHistory[] = [];
  for (const [name, part] of await adapterParts(loader)) {
    out.push(await findToolHistory(name, part, options));
  }
  return out;
}

/** A session's text as its adapter's parser takes it: the file, or its rows as JSON lines. */
async function sessionText(ref: SessionRef): Promise<{ text: string; cut: boolean }> {
  if (ref.kind === 'file') {
    const handle = await open(ref.path, 'r');
    try {
      const { size } = await handle.stat();
      if (size <= SESSION_MAX_BYTES) return { text: await readFile(handle, 'utf8'), cut: false };
      const buffer = Buffer.alloc(SESSION_MAX_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, SESSION_MAX_BYTES, 0);
      const text = buffer.subarray(0, bytesRead).toString('utf8');
      return { text: text.slice(0, text.lastIndexOf('\n') + 1), cut: true };
    } finally {
      await handle.close();
    }
  }
  return withToolDatabase(ref.file, (query) => {
    const lines: string[] = [];
    let total = 0;
    for (const one of ref.read) {
      for (const row of query(one.sql, { id: ref.id })) {
        const line = JSON.stringify({ query: one.name, row });
        total += line.length + 1;
        if (total > SESSION_MAX_BYTES) return { text: `${lines.join('\n')}\n`, cut: true };
        lines.push(line);
      }
    }
    return { text: `${lines.join('\n')}\n`, cut: false };
  });
}

/** One session's messages, secrets removed: what may leave the machine. */
export interface SessionText {
  session: ToolSession;
  /** The model and vendor, as the whole session says. */
  model?: string;
  vendor?: string;
  messages: SessionMessage[];
  /** What was removed, per pattern (`[redacted:<name>]` in the text). */
  redactions: Redaction[];
  /** The session was bigger than `SESSION_MAX_BYTES`; only its start was read. */
  cut: boolean;
}

/**
 * Reads one session through its adapter's parser and removes every known credential value
 * (`hidden`, e.g. `Ledger.hiddenValues()`) and secret pattern from all of it (ADR-0012 point 6,
 * ADR-0034 point 5). Reading changes nothing in the tool's files.
 */
export async function readToolSession(
  host: ModHost,
  part: LoadedPart,
  session: ToolSession,
  hidden: readonly HiddenValue[] = [],
): Promise<SessionText> {
  const { text, cut } = await sessionText(session.ref);
  const parsed = await parseSessionText(host, part, text);
  const patterns = [...credentialPatterns(hidden), ...SECRET_PATTERNS];
  const { value, redactions } = redactJson(
    {
      messages: parsed.messages,
      ...(parsed.model !== undefined ? { model: parsed.model } : {}),
      ...(parsed.vendor !== undefined ? { vendor: parsed.vendor } : {}),
    },
    patterns,
  );
  return {
    session,
    ...(value.model !== undefined ? { model: value.model } : {}),
    ...(value.vendor !== undefined ? { vendor: value.vendor } : {}),
    messages: value.messages,
    redactions,
    cut,
  };
}

/** Every session of these histories, oldest first. */
export function allSessions(histories: readonly ToolHistory[]): ToolSession[] {
  return histories
    .flatMap((history) => history.sessions)
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
}
