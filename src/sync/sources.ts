// What a sync reads for a folder (FR-14.13, FR-14.14, FR-14.15; ADR-0034 points 2, 3, 5, 7 and 8),
// with no model call: each agent tool's sessions there through its adapter, the tool's own memory
// for the folder, the folder's instruction files by name, and its commits when it's inside a git
// working tree. A source's window starts at the folder's cursor for it (a bookkeeping cursor,
// `sync|<folder>|<source>`), else `--since`, else `[sync] first_days` back; a hint adds the older
// sessions whose text, secrets removed, has one of its words. The sessions and memory are put into
// batches, one summary task each. The estimate comes from the sizes and the batches, on the cheapest
// ready lane of each session's vendor (the session's, else the tool's own). A cursor
// moves only once the analyzer task a sync fired has ended `done`: that's settled the next time a
// sync or the first-run question looks.
import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { factsOf, sessionNameOf } from '../adapters/facts.js';
import type { ModHost } from '../host/client.js';
import { readLanes, TIERS, type LanesFile } from '../lanes/lanes-file.js';
import type { HistoryRow, Ledger } from '../ledger/ledger.js';
import { isFinalTask } from '../ledger/states.js';
import type { LoadedPart, PartsLoader } from '../mods/loader.js';
import { COMMAND } from '../name.js';
import {
  SECRET_PATTERNS,
  storedPatterns,
  type HiddenValue,
  type SecretPattern,
} from '../redact/patterns.js';
import { resolveProgram } from '../proc/resolve.js';
import { redactText } from '../redact/redact.js';
import type { Settings } from '../settings/settings.js';
import {
  adapterParts,
  findToolHistory,
  readToolSession,
  type ToolFile,
  type ToolSession,
} from '../tool-history/history.js';
import { estimateTokens, windowStart } from '../tool-history/window.js';
import type { SessionMessage } from '../adapters/contract.js';
import { inScope } from '../sessions/outside.js';
import { allowedCompanies, outsiders } from '../limits/companies.js';
import { projectOfFolder } from './proposals.js';

/** The rows a sync writes (ADR-0034 points 4 and 8). */
export const SYNC_EVENTS = {
  requested: 'sync.requested',
  setupAsked: 'folder.setup_asked',
} as const;

/** The version-control source's name, beside the tools' names. */
export const GIT_SOURCE = 'git';
/** The folder's own instruction files, read by name (ADR-0034 point 2). */
export const FOLDER_FILES = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'] as const;
/** The most commits one sync lists, the newest. */
const MAX_COMMITS = 100;
/** A batch's most items and tokens (a bigger item is alone), and what its task uses on top. */
const BATCH_ITEMS = 5;
const BATCH_TOKENS = 100_000;
const BATCH_OWN_TOKENS = 30_000;
/** The proposals step's allowance (ADR-0034 point 3): a base, and per summary and commit. */
const PROPOSALS_BASE_TOKENS = 70_000;
const SUMMARY_TOKENS = 1_000;
const COMMIT_TOKENS = 400;
const DAY_MS = 24 * 60 * 60_000;

/** A bookkeeping cursor's name for a folder and source. */
export const cursorName = (folder: string, source: string): string => `sync|${folder}|${source}`;
const settledName = (row: string): string => `sync-settled|${row}`;

export interface SyncSession {
  tool: string;
  id: string;
  start: string;
  end: string;
  bytes: number;
  tokens: number;
  model?: string;
  /** The session's vendor, else the tool's own; undefined when neither is known. */
  vendor?: string;
  /** Older than the window, added by the hint. */
  hinted?: boolean;
}

export interface Commit {
  id: string;
  at: string;
  subject: string;
  files: string[];
}

export interface SyncSource {
  /** A tool's adapter name, or `git`. */
  source: string;
  label: string;
  /** The tool's own vendor, for its memory files. */
  vendor?: string;
  /** Where its window starts (ISO-8601). */
  from: string;
  state: string;
  note?: string;
  sessions: SyncSession[];
  /** The tool's own memory and instruction files for the folder, changed in the window. */
  files: ToolFile[];
  commits: Commit[];
  /** Session files that couldn't be read. */
  unreadable: number;
  /** Where its cursor moves once the sync's tasks end `done`: the newest item read. */
  newest?: string;
}

export interface FolderFile {
  path: string;
  bytes: number;
  changed: string;
}

export interface SyncPlan {
  folder: string;
  hint?: string;
  since?: string;
  sources: SyncSource[];
  /** The folder's instruction files (always listed, for context). */
  files: FolderFile[];
  /** True when there's something new to read: a session, a commit or a changed file. */
  anything: boolean;
}

export interface SyncDeps {
  /** As the harness: cursors are bookkeeping. */
  ledger: Ledger;
  loader: PartsLoader;
  host: ModHost;
  env: NodeJS.ProcessEnv;
  home: string;
  firstDays: number;
  /** The most sessions and tokens one sync reads (ADR-0034 point 2). */
  maxSessions: number;
  budgetTokens: number;
  /** The one lane a sync reads on (`[sync] lane`), and whether it reads per vendor instead. */
  lane?: string;
  perVendor: boolean;
  hidden: readonly HiddenValue[];
  now?: number;
}

/** The vendor most of a tool's lanes have: the tool's own (FR-08.09). */
export function toolVendors(lanes: LanesFile): Map<string, string> {
  const counts = new Map<string, Map<string, number>>();
  for (const lane of Object.values(lanes.lanes)) {
    const byVendor = counts.get(lane.tool) ?? new Map<string, number>();
    byVendor.set(lane.vendor, (byVendor.get(lane.vendor) ?? 0) + 1);
    counts.set(lane.tool, byVendor);
  }
  const out = new Map<string, string>();
  for (const [tool, byVendor] of counts) {
    out.set(tool, [...byVendor].sort((a, b) => b[1] - a[1])[0]![0]);
  }
  return out;
}

/**
 * The lane each vendor's sessions are read on (ADR-0034 point 5): by default one lane for all, the
 * `[sync] lane` when it's ready, else the cheapest ready lane of the vendor the project's most
 * recently active session runs on (an earlier one's when that has none), else of the vendor whose
 * sessions are read; never a vendor picked by list order, and nothing ready means no lane at all.
 * With `per_vendor`, each vendor's own cheapest.
 */
export async function syncLanes(
  deps: SyncDeps,
  folder: string,
  plan?: SyncPlan,
): Promise<Map<string, string>> {
  // The folder's project's companies hold for who reads its sessions (`allowed_vendors`).
  const projects = await deps.ledger.projects();
  const project = projectOfFolder(projects, folder);
  const allowed = project === undefined ? undefined : await allowedCompanies(deps.ledger, project);
  const cheap = await cheapLanes(deps.ledger, deps.home, allowed);
  const { file } = await readLanes(deps.home);
  if (deps.perVendor) {
    // Sessions of a company that may not see the project are read by one that may.
    const [other] = cheap.values();
    if (allowed !== undefined && other !== undefined) {
      for (const lane of Object.values(file.lanes)) {
        if (!cheap.has(lane.vendor)) cheap.set(lane.vendor, other);
      }
    }
    return cheap;
  }
  const states = await deps.ledger.laneStates();
  const named = deps.lane === undefined ? undefined : file.lanes[deps.lane];
  let one =
    deps.lane !== undefined &&
    states.get(deps.lane)?.state === 'ready' &&
    (named === undefined || outsiders(allowed, named).length === 0)
      ? deps.lane
      : undefined;
  const pick = (vendor: string | undefined): string | undefined =>
    vendor !== undefined ? cheap.get(vendor) : undefined;
  if (one === undefined) {
    // A tool that runs several companies' models doesn't say whose one of its sessions ran on.
    const several = (tool: string): boolean =>
      factsOf(tool)?.runsModels === '{provider}' &&
      new Set(
        Object.values(file.lanes).flatMap((lane) => (lane.tool === tool ? [lane.vendor] : [])),
      ).size > 1;
    const vendorOf = new Map(
      [...toolVendors(file)]
        .filter(([tool]) => !several(tool))
        .map(([tool, vendor]) => [sessionNameOf(tool), vendor]),
    );
    // Of the innermost project only: one that holds others isn't theirs.
    const ofProject = (where: string): boolean =>
      project === undefined
        ? inScope([path.resolve(folder)], where)
        : projectOfFolder(projects, where) === project;
    const recent = (await deps.ledger.sessions())
      .filter((row) => ofProject(row.folder))
      .sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt));
    for (const row of recent) {
      one = pick(vendorOf.get(row.tool));
      if (one !== undefined) break;
    }
    if (one === undefined && plan) {
      // The vendor whose tool's sessions are being read, most sessions first.
      const counts = new Map<string, number>();
      for (const source of plan.sources) {
        for (const session of source.sessions) {
          if (session.vendor === undefined) continue;
          counts.set(session.vendor, (counts.get(session.vendor) ?? 0) + 1);
        }
      }
      for (const [vendor] of [...counts].sort((x, y) => y[1] - x[1])) {
        one = pick(vendor);
        if (one !== undefined) break;
      }
    }
  }
  if (one === undefined) return new Map();
  const vendors = new Set(Object.values(file.lanes).map((lane) => lane.vendor));
  return new Map([...vendors].map((vendor) => [vendor, one]));
}

/** The cheapest ready lane of each vendor (ADR-0034 point 5). */
export async function cheapLanes(
  ledger: Ledger,
  home: string,
  /** The companies the folder's project allows; no limit when absent. */
  allowed?: readonly string[],
): Promise<Map<string, string>> {
  const { file } = await readLanes(home);
  const states = await ledger.laneStates();
  const rank = (tier: string): number => {
    const order = ['cheap', 'mid', 'strong', 'unconfirmed'];
    return order.indexOf(tier) < 0 ? TIERS.length : order.indexOf(tier);
  };
  const out = new Map<string, { lane: string; rank: number; weight: number }>();
  for (const [name, lane] of Object.entries(file.lanes)) {
    if (states.get(name)?.state !== 'ready' || outsiders(allowed, lane).length > 0) continue;
    const mine = { lane: name, rank: rank(lane.tier), weight: lane.weight };
    const best = out.get(lane.vendor);
    if (!best || mine.rank < best.rank || (mine.rank === best.rank && mine.weight < best.weight)) {
      out.set(lane.vendor, mine);
    }
  }
  return new Map([...out].map(([vendor, one]) => [vendor, one.lane]));
}

/** The hint's words worth searching for: three letters or more. */
function hintWords(hint: string | undefined): string[] {
  return [
    ...new Set(
      (hint ?? '')
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((word) => word.length >= 3),
    ),
  ];
}

const later = (a: string | undefined, b: string): string =>
  a === undefined || Date.parse(b) > Date.parse(a) ? b : a;

function sessionOf(session: ToolSession, vendor: string | undefined): SyncSession {
  return {
    tool: session.tool,
    id: session.id,
    start: session.start,
    end: session.end,
    bytes: session.bytes,
    tokens: session.tokens,
    ...(session.model !== undefined ? { model: session.model } : {}),
    ...(vendor !== undefined ? { vendor } : {}),
  };
}

function git(folder: string, args: string[]): Promise<string | undefined> {
  const program = resolveProgram({ command: 'git' }, process.env);
  if (!program) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile(
      program.program,
      [...program.prefix, '-C', folder, ...args],
      { timeout: 30_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      (error, stdout) => resolve(error ? undefined : stdout),
    );
  });
}

/** The folder's commits since `from`, newest first, with the files each changed (no diffs). */
async function commitsSince(folder: string, from: Date): Promise<Commit[] | undefined> {
  if ((await git(folder, ['rev-parse', '--is-inside-work-tree']))?.trim() !== 'true') {
    return undefined;
  }
  const out = await git(folder, [
    'log',
    `--since=${from.toISOString()}`,
    `--max-count=${MAX_COMMITS}`,
    '--name-only',
    '--format=%x1e%H%x1f%cI%x1f%s',
  ]);
  if (out === undefined) return [];
  return out
    .split('\x1e')
    .filter((part) => part.trim() !== '')
    .map((part) => {
      const [head = '', ...files] = part.split('\n');
      const [id = '', at = '', subject = ''] = head.split('\x1f');
      return { id, at, subject, files: files.filter((file) => file.trim() !== '') };
    })
    .filter((commit) => commit.id !== '' && Date.parse(commit.at) > from.getTime());
}

function folderFiles(folder: string, extra: readonly string[]): FolderFile[] {
  const names = new Set<string>([...FOLDER_FILES.map((name) => path.join(folder, name)), ...extra]);
  const out: FolderFile[] = [];
  for (const file of names) {
    try {
      const stat = statSync(file);
      if (stat.isFile()) {
        out.push({ path: file, bytes: stat.size, changed: stat.mtime.toISOString() });
      }
    } catch {
      // Not there.
    }
  }
  return out;
}

/** What a sync of `folder` would read now. */
export async function syncPlan(
  deps: SyncDeps,
  input: { folder: string; since?: Date | undefined; hint?: string | undefined },
): Promise<SyncPlan> {
  const now = deps.now ?? Date.now();
  const { folder } = input;
  const { file: lanes } = await readLanes(deps.home);
  const vendors = toolVendors(lanes);
  const words = hintWords(input.hint);
  const hintFrom = input.since ?? new Date(now - deps.firstDays * DAY_MS);
  const sources: SyncSource[] = [];
  const toolInstructions: string[] = [];
  const candidates: Candidate[] = [];
  let earliest = now;
  for (const [name, part] of await adapterParts(deps.loader)) {
    const cursor = await deps.ledger.cursor(cursorName(folder, name));
    const from = windowStart({ cursor, since: input.since, firstDays: deps.firstDays, now });
    earliest = Math.min(earliest, from.getTime());
    const listFrom = words.length > 0 && hintFrom < from ? hintFrom : from;
    const history = await findToolHistory(name, part, {
      host: deps.host,
      env: deps.env,
      folder,
      from: listFrom,
    });
    const sessions: SyncSession[] = [];
    let newest: string | undefined;
    for (const session of history.sessions) {
      const vendor = session.vendor ?? vendors.get(name);
      const inWindow = Date.parse(session.end) > from.getTime();
      if (!inWindow && words.length === 0) continue;
      candidates.push({
        source: sources.length,
        part,
        session,
        sync: { ...sessionOf(session, vendor), ...(inWindow ? {} : { hinted: true }) },
      });
    }
    for (const one of history.files) {
      if (one.kind === 'instructions') toolInstructions.push(one.path);
    }
    const files = history.files.filter(
      (one) => one.kind === 'memory' && Date.parse(one.changed) > from.getTime(),
    );
    for (const one of files) newest = later(newest, one.changed);
    sources.push({
      source: name,
      label: history.label,
      ...(vendors.has(name) ? { vendor: vendors.get(name)! } : {}),
      from: from.toISOString(),
      state: history.state,
      ...(history.note !== undefined ? { note: history.note } : {}),
      sessions,
      files,
      commits: [],
      unreadable: history.unreadable.length,
      ...(newest !== undefined ? { newest } : {}),
    });
  }
  await chooseSessions(deps, sources, candidates, words);
  const gitCursor = await deps.ledger.cursor(cursorName(folder, GIT_SOURCE));
  const gitFrom = windowStart({
    cursor: gitCursor,
    since: input.since,
    firstDays: deps.firstDays,
    now,
  });
  const commits = existsSync(folder) ? await commitsSince(folder, gitFrom) : undefined;
  if (commits !== undefined) {
    earliest = Math.min(earliest, gitFrom.getTime());
    sources.push({
      source: GIT_SOURCE,
      label: 'version control',
      from: gitFrom.toISOString(),
      state: 'found',
      sessions: [],
      files: [],
      commits,
      unreadable: 0,
      ...(commits[0] ? { newest: commits[0].at } : {}),
    });
  }
  const files = folderFiles(folder, toolInstructions);
  // Don't offer to spend 20k tokens on a fresh 1-commit repo with zero sessions and no instruction files (R06 m4).
  const anything =
    sources.some(
      (source) =>
        source.sessions.length > 0 || source.commits.length > 1 || source.files.length > 0,
    ) || files.some((one) => Date.parse(one.changed) > earliest);
  return {
    folder,
    ...(input.hint ? { hint: input.hint } : {}),
    ...(input.since ? { since: input.since.toISOString() } : {}),
    sources,
    files,
    anything,
  };
}

function patternsFor(hidden: readonly HiddenValue[]): SecretPattern[] {
  return [...storedPatterns(hidden), ...SECRET_PATTERNS];
}

/** A session found for a sync, before the sync chooses which to read. */
interface Candidate {
  /** Its source's index in the plan. */
  source: number;
  part: LoadedPart;
  session: ToolSession;
  sync: SyncSession;
  matches?: boolean;
}

/**
 * What a sync reads of a session (ADR-0034 point 2): your messages, and the agent's final reply to
 * each, the last one before your next message. Tool calls, their output and the agent's steps on
 * the way are left out, which is most of a session's size.
 */
export function conversationOf(messages: readonly SessionMessage[]): SessionMessage[] {
  const out: SessionMessage[] = [];
  let reply: SessionMessage | undefined;
  for (const message of messages) {
    if (message.role === 'user') {
      if (reply) out.push(reply);
      reply = undefined;
      out.push(message);
    } else if (message.role === 'agent' && message.text.trim() !== '') {
      reply = message;
    }
  }
  if (reply) out.push(reply);
  return out;
}

/** A session's conversation as one text, as `sync --show` prints it. */
function conversationText(messages: readonly SessionMessage[]): string {
  return conversationOf(messages)
    .map((message) => `[${message.role}${message.at ? ` ${message.at}` : ''}] ${message.text}`)
    .join('\n');
}

/**
 * Chooses what one sync reads (ADR-0034 point 2): each candidate's conversation is read here, with
 * no model, for its real size and whether it matches the hint; older sessions stay only when they
 * match. The hint's matches come first, then the newest, up to `maxSessions` and the token budget
 * left after the tools' memory files. Each source's `newest` follows what was chosen.
 */
async function chooseSessions(
  deps: SyncDeps,
  sources: SyncSource[],
  candidates: Candidate[],
  words: readonly string[],
): Promise<void> {
  const kept: Candidate[] = [];
  for (const one of candidates) {
    let text: string;
    try {
      const read = await readToolSession(deps.host, one.part, one.session, deps.hidden);
      text = conversationText(read.messages);
    } catch {
      continue;
    }
    if (text.trim() === '') continue;
    one.sync.tokens = estimateTokens(Buffer.byteLength(text, 'utf8'));
    const lower = text.toLowerCase();
    one.matches = words.length > 0 && words.some((word) => lower.includes(word));
    if (one.sync.hinted && !one.matches) continue;
    kept.push(one);
  }
  kept.sort(
    (a, b) =>
      Number(b.matches ?? false) - Number(a.matches ?? false) ||
      Date.parse(b.sync.end) - Date.parse(a.sync.end),
  );
  let left =
    deps.budgetTokens -
    sources.reduce(
      (sum, source) =>
        sum + source.files.reduce((all, file) => all + estimateTokens(file.bytes), 0),
      0,
    );
  let count = 0;
  for (const one of kept) {
    if (count >= deps.maxSessions) break;
    if (one.sync.tokens > left) continue;
    left -= one.sync.tokens;
    count += 1;
    const source = sources[one.source]!;
    source.sessions.push(one.sync);
    if (!one.sync.hinted) source.newest = later(source.newest, one.sync.end);
  }
}

/** Tokens as people read them: 900, 12k, 1.2M. */
export function tokensText(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(tokens);
}

export interface Estimate {
  sessions: number;
  commits: number;
  tokens: number;
  proposalsTokens: number;
  /** Per vendor: its sessions, tokens and the lane that would summarise them. */
  vendors: { vendor: string; sessions: number; tokens: number; lane?: string }[];
  /** The short form: "14 sessions, about 350k tokens". */
  short: string;
  /** The full line `sync` prints before it asks. */
  text: string;
}

/** One thing a summary task reads: a session, or a tool's memory for the folder. */
export interface BatchItem {
  source: SyncSource;
  /** None for the tool's memory. */
  session?: SyncSession;
  vendor?: string;
  tokens: number;
}

/** What one summary task reads, on one lane. */
export interface Batch {
  lane: string;
  /** The memory first, then the sessions by start time. */
  items: BatchItem[];
  tokens: number;
  /** The vendor of its biggest item, which the task's own use is counted to. */
  vendor: string;
}

/** Every session, and each tool's memory as one item. */
function itemsOf(plan: SyncPlan): BatchItem[] {
  return plan.sources.flatMap((source) => {
    const memory: BatchItem[] =
      source.files.length === 0
        ? []
        : [
            {
              source,
              ...(source.vendor !== undefined ? { vendor: source.vendor } : {}),
              tokens: source.files.reduce((sum, file) => sum + estimateTokens(file.bytes), 0),
            },
          ];
    return [
      ...memory,
      ...source.sessions.map((session) => ({
        source,
        session,
        ...(session.vendor !== undefined ? { vendor: session.vendor } : {}),
        tokens: session.tokens,
      })),
    ];
  });
}

const laneOf = (item: BatchItem, lanes: ReadonlyMap<string, string>): string | undefined =>
  item.vendor === undefined ? undefined : lanes.get(item.vendor);

const startOf = (item: BatchItem): number =>
  item.session ? Date.parse(item.session.start) : -Infinity;

/** The batches, biggest item first, each into the first with room; none for an item with no lane. */
export function batchesOf(plan: SyncPlan, lanes: ReadonlyMap<string, string>): Batch[] {
  const batches: Batch[] = [];
  for (const item of itemsOf(plan).sort((a, b) => b.tokens - a.tokens)) {
    const lane = laneOf(item, lanes);
    if (lane === undefined) continue;
    const room = batches.find(
      (one) =>
        one.lane === lane &&
        one.items.length < BATCH_ITEMS &&
        one.tokens + item.tokens <= BATCH_TOKENS,
    );
    if (room) {
      room.items.push(item);
      room.tokens += item.tokens;
    } else {
      batches.push({ lane, items: [item], tokens: item.tokens, vendor: item.vendor! });
    }
  }
  for (const batch of batches) {
    batch.items.sort((a, b) => (startOf(a) === startOf(b) ? 0 : startOf(a) < startOf(b) ? -1 : 1));
  }
  return batches;
}

/** The most tokens a first sync reads and spends, before anything is read (FR-15.24). */
export function mostTokens(settings: Settings): number {
  const { budgetTokens, maxSessions, perVendor } = settings.sync;
  // With first fit, two batches that aren't full by count never fit together in one.
  const unfilled = Math.max(1, Math.ceil((2 * budgetTokens) / BATCH_TOKENS) - 1);
  const full = Math.max(0, Math.floor((maxSessions - unfilled) / BATCH_ITEMS));
  // Per vendor, each lane has its own batches.
  const batches = unfilled + full + (perVendor ? 3 : 0);
  return (
    budgetTokens +
    batches * BATCH_OWN_TOKENS +
    PROPOSALS_BASE_TOKENS +
    maxSessions * SUMMARY_TOKENS +
    MAX_COMMITS * COMMIT_TOKENS
  );
}

/** The estimated cost of a sync (ADR-0034 point 3), from sizes, with no model call. */
export function estimate(plan: SyncPlan, lanes: ReadonlyMap<string, string>): Estimate {
  const byVendor = new Map<string, { sessions: number; tokens: number }>();
  let sessions = 0;
  let commits = 0;
  let tokens = 0;
  for (const source of plan.sources) {
    commits += source.commits.length;
    for (const session of source.sessions) {
      const vendor = session.vendor ?? '?';
      const one = byVendor.get(vendor) ?? { sessions: 0, tokens: 0 };
      one.sessions += 1;
      one.tokens += session.tokens;
      byVendor.set(vendor, one);
      sessions += 1;
      tokens += session.tokens;
    }
    for (const file of source.files) {
      const vendor = source.vendor ?? '?';
      const one = byVendor.get(vendor) ?? { sessions: 0, tokens: 0 };
      one.tokens += estimateTokens(file.bytes);
      byVendor.set(vendor, one);
      tokens += estimateTokens(file.bytes);
    }
  }
  const batches = batchesOf(plan, lanes);
  for (const batch of batches) {
    byVendor.get(batch.vendor)!.tokens += BATCH_OWN_TOKENS;
    tokens += BATCH_OWN_TOKENS;
  }
  const filesTokens = plan.files.reduce((sum, one) => sum + estimateTokens(one.bytes), 0);
  const proposalsTokens =
    PROPOSALS_BASE_TOKENS + sessions * SUMMARY_TOKENS + commits * COMMIT_TOKENS + filesTokens;
  const vendors = [...byVendor]
    .sort((a, b) => b[1].tokens - a[1].tokens)
    .map(([vendor, one]) => {
      const lane = lanes.get(vendor);
      return { vendor, ...one, ...(lane !== undefined ? { lane } : {}) };
    });
  const split = vendors
    .filter((one) => one.sessions > 0)
    .map((one) => `${one.vendor} ${one.sessions}`)
    .join(', ');
  const short = [
    `${sessions} session(s)`,
    ...(commits > 0 ? [`${commits} commit(s)`] : []),
    `about ${tokensText(tokens + proposalsTokens)} tokens`,
  ].join(', ');
  // What the summary tasks use: a vendor with no ready lane has none.
  const onTasks = vendors.reduce((sum, one) => sum + (one.lane ? one.tokens : 0), 0);
  const onLanes = [...new Set(batches.map((one) => one.lane))];
  const inTasks =
    batches.length > 0
      ? ` in ${batches.length} task${batches.length === 1 ? '' : 's'} on ${onLanes.join(' and ')}`
      : '';
  const waiting = vendors.filter((one) => !one.lane && one.sessions > 0);
  const text = [
    `${sessions} session(s)${split && vendors.length > 1 ? ` (${split})` : ''}${commits > 0 ? ` and ${commits} commit(s)` : ''}`,
    `about ${tokensText(onTasks)} tokens to summarise${inTasks}`,
    `and about ${tokensText(proposalsTokens)} for the proposals on the analyzer's lane`,
  ].join(', ');
  const wait = waiting.map(
    (one) =>
      `${one.vendor === '?' ? 'an unknown vendor' : one.vendor}: no ready lane, so its ${one.sessions} session(s) wait for the next sync`,
  );
  return {
    sessions,
    commits,
    tokens,
    proposalsTokens,
    vendors,
    short,
    text: [text, ...wait].join('\n'),
  };
}

/** The plan as lines: each source with what's new in it, then the folder's files. */
export function planLines(plan: SyncPlan): string[] {
  const lines = [`folder ${plan.folder}`];
  for (const source of plan.sources) {
    const since = source.from.slice(0, 10);
    if (source.source === GIT_SOURCE) {
      lines.push(`  ${source.label}: ${source.commits.length} commit(s) since ${since}`);
      continue;
    }
    if (source.state === 'none' || source.state === 'error') {
      lines.push(`  ${source.label}: none${source.note ? ` (${source.note})` : ''}`);
      continue;
    }
    const hinted = source.sessions.filter((one) => one.hinted).length;
    const tokens = source.sessions.reduce((sum, one) => sum + one.tokens, 0);
    lines.push(
      `  ${source.label}: ${source.sessions.length - hinted} new session(s) since ${since}${hinted > 0 ? `, ${hinted} older for the hint` : ''}${source.files.length > 0 ? `, ${source.files.length} memory file(s)` : ''}${tokens > 0 ? `, about ${tokensText(tokens)} tokens` : ''}${source.unreadable > 0 ? `; ${source.unreadable} unreadable` : ''}`,
    );
  }
  if (plan.files.length > 0) {
    lines.push(
      `  instruction files: ${plan.files.map((one) => path.basename(one.path)).join(', ')}`,
    );
  }
  return lines;
}

/** The plan as the `sync.requested` row keeps it: ids, sizes, vendors and windows, never text. */
export function planBody(plan: SyncPlan): Record<string, unknown> {
  return {
    folder: plan.folder,
    ...(plan.hint !== undefined ? { hint: plan.hint } : {}),
    ...(plan.since !== undefined ? { since: plan.since } : {}),
    sources: plan.sources.map((source) => ({
      source: source.source,
      from: source.from,
      ...(source.newest !== undefined ? { newest: source.newest } : {}),
      sessions: source.sessions.map((one) => ({
        id: one.id,
        end: one.end,
        bytes: one.bytes,
        ...(one.vendor !== undefined ? { vendor: one.vendor } : {}),
        ...(one.hinted ? { hinted: true } : {}),
      })),
      files: source.files.map((one) => one.path),
      commits: source.commits.map((one) => one.id),
    })),
    files: plan.files.map((one) => one.path),
  };
}

/**
 * Moves the cursors of the syncs of `folder` whose analyzer task has ended (ADR-0034 point 7):
 * `done` moves each source's cursor to the newest item it read (never back); any other end moves
 * nothing, so the next sync reads those again. Each sync is settled once.
 */
export async function settleCursors(core: Ledger, folder: string): Promise<void> {
  const rows: HistoryRow[] = await core.history({ type: SYNC_EVENTS.requested });
  for (const row of rows) {
    const body = row.body as {
      folder?: unknown;
      task?: unknown;
      sources?: { source?: unknown; newest?: unknown }[];
    };
    if (body.folder !== folder || typeof body.task !== 'string') continue;
    if ((await core.cursor(settledName(row.id))) !== undefined) continue;
    const task = await core.task(body.task);
    if (!task || !isFinalTask(task.state)) continue;
    if (task.state === 'done') {
      for (const source of body.sources ?? []) {
        if (typeof source.source !== 'string' || typeof source.newest !== 'string') continue;
        const name = cursorName(folder, source.source);
        const now = await core.cursor(name);
        if (now === undefined || Date.parse(source.newest) > Date.parse(now)) {
          await core.setCursor(name, source.newest);
        }
      }
    }
    await core.setCursor(settledName(row.id), task.state);
  }
}

/** The answer recorded for `folder`'s first-run question, if it was asked. */
export async function setupAnswer(ledger: Ledger, folder: string): Promise<string | undefined> {
  const rows = await ledger.history({ type: SYNC_EVENTS.setupAsked });
  const row = rows.reverse().find((one) => (one.body as { folder?: unknown }).folder === folder);
  const answer = (row?.body as { answer?: unknown } | undefined)?.answer;
  return row ? (typeof answer === 'string' ? answer : '?') : undefined;
}

/** What `sync --show` prints for a source: a session, a tool's memory, the folder's files, commits. */
export async function showText(
  deps: SyncDeps,
  input: { folder: string; source: string; session?: string | undefined },
): Promise<{ text: string; vendor?: string }> {
  const patterns = patternsFor(deps.hidden);
  if (input.source === 'files') {
    const files = folderFiles(input.folder, []);
    const { readFile } = await import('node:fs/promises');
    const parts = await Promise.all(
      files.map(async (one) => `## ${one.path}\n\n${await readFile(one.path, 'utf8')}`),
    );
    return { text: redactText(parts.join('\n\n'), patterns).value };
  }
  if (input.source === GIT_SOURCE) {
    const cursor = await deps.ledger.cursor(cursorName(input.folder, GIT_SOURCE));
    const from = windowStart({ cursor, firstDays: deps.firstDays, now: deps.now ?? Date.now() });
    const commits = (await commitsSince(input.folder, from)) ?? [];
    const text = commits
      .map((one) => `${one.id.slice(0, 12)} ${one.at} ${one.subject}\n  ${one.files.join('\n  ')}`)
      .join('\n');
    return { text: redactText(text, patterns).value };
  }
  const parts = new Map(await adapterParts(deps.loader));
  const part = parts.get(input.source);
  if (!part) {
    throw new Error(
      `there's no source "${input.source}": give a tool's adapter name, ${GIT_SOURCE} or files`,
    );
  }
  const { file: lanes } = await readLanes(deps.home);
  const toolVendor = toolVendors(lanes).get(input.source);
  const history = await findToolHistory(input.source, part, {
    host: deps.host,
    env: deps.env,
    folder: input.folder,
  });
  if (input.session === undefined || input.session === 'memory') {
    const { readFile } = await import('node:fs/promises');
    const texts = await Promise.all(
      history.files
        .filter((one) => one.kind === 'memory')
        .map(async (one) => `## ${one.path}\n\n${await readFile(one.path, 'utf8')}`),
    );
    return {
      text: redactText(texts.join('\n\n'), patterns).value,
      ...(toolVendor !== undefined ? { vendor: toolVendor } : {}),
    };
  }
  const session = history.sessions.find((one) => one.id === input.session);
  if (!session) {
    throw new Error(
      `${history.label} has no session ${input.session} for this folder; \`${COMMAND} sync --list\` lists them`,
    );
  }
  const read = await readToolSession(deps.host, part, session, deps.hidden);
  const vendor = read.vendor ?? session.vendor ?? toolVendor;
  const lines = [conversationText(read.messages)];
  if (read.cut) lines.push('[the rest of this session is too long and was left out]');
  return { text: lines.join('\n'), ...(vendor !== undefined ? { vendor } : {}) };
}

/** The sources as the analyzer's brief lists them: the batches to hand out, then the rest. */
export function briefLines(plan: SyncPlan, lanes: ReadonlyMap<string, string>): string[] {
  const show = (what: string): string =>
    `\`${COMMAND} sync --show ${what} --folder ${JSON.stringify(plan.folder)}\``;
  const what = ({ source, session }: BatchItem): string =>
    `${source.source} ${session ? session.id : 'memory'}`;
  const batches = batchesOf(plan, lanes);
  const lines: string[] = [];
  batches.forEach((batch, index) => {
    lines.push(
      `Batch ${index + 1} of ${batches.length}, lane ${batch.lane}, about ${tokensText(batch.tokens)} tokens:`,
    );
    for (const item of batch.items) {
      const { session } = item;
      const about = `about ${tokensText(item.tokens)} tokens`;
      lines.push(
        session
          ? `  ${show(what(item))}: ${session.start} to ${session.end}, ${about}, vendor ${session.vendor}${session.hinted ? ' (older, matches the hint)' : ''}`
          : `  ${show(what(item))}: its memory for the folder, ${about}`,
      );
    }
  });
  const waiting = itemsOf(plan).filter((item) => laneOf(item, lanes) === undefined);
  if (waiting.length > 0) {
    lines.push(`- no ready lane, so left for the next sync: ${waiting.map(what).join(', ')}`);
  }
  const history = plan.sources.find((source) => source.source === GIT_SOURCE);
  if (history && history.commits.length > 0) {
    lines.push(
      `- ${GIT_SOURCE}: ${history.commits.length} commit(s) since ${history.from}; read them with ${show(GIT_SOURCE)}`,
    );
  }
  if (plan.files.length > 0) {
    lines.push(
      `- the folder's instruction files (${plan.files.map((one) => path.basename(one.path)).join(', ')}): ${show('files')}`,
    );
  }
  return lines;
}
