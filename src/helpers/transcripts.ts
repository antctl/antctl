// The helpers of a main session (R04 root cause 2): what the main session's agent tool started on its own
// (Claude Code's built-in Agent tool, a subagent), read from the tool's own transcripts. A main session's
// session `<id>.jsonl` has a folder `<id>/subagents/` beside it; each helper there is
// `agent-<id>.jsonl` (its transcript) with `agent-<id>.meta.json` (its description, and the model it
// was asked for). Only reads, and only the head and the tail of a file: its first line says when it
// started, its last lines say how it ended. What it says leaves this module with secrets removed.
import { closeSync, openSync, readSync, readdirSync, statSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { SECRET_PATTERNS } from '../redact/patterns.js';
import { redactText } from '../redact/redact.js';

/** One helper of a main session, as `antctl helpers --json` lists it. */
export interface Helper {
  /** The helper's own id in its tool's transcripts. */
  id: string;
  /** What it was asked to do: its description. */
  what: string;
  /** Its model, as its transcript names it (e.g. `claude-sonnet-5-5`), or as it was asked for. */
  model: string;
  state: 'running' | 'done' | 'failed';
  startedAt: string;
  endedAt: string | null;
  /** The first 300 characters of its final text. */
  result: string;
  /** Its final text in full (cut at `FULL_MAX`). */
  fullResult: string;
}

/** A helper that hasn't written for this long, and didn't finish, has stopped (ms). */
export const RUNNING_MS = 3 * 60 * 1000;
/** How much of a file's end and start is read. */
export const TAIL_BYTES = 256 * 1024;
export const HEAD_BYTES = 64 * 1024;
export const RESULT_CHARS = 300;
export const FULL_MAX = 20_000;

/** Up to `bytes` of a file's start (`end: false`) or end. */
function readPart(file: string, size: number, bytes: number, end: boolean): string {
  const length = Math.min(size, bytes);
  const buffer = Buffer.alloc(length);
  const fd = openSync(file, 'r');
  try {
    readSync(fd, buffer, 0, length, end ? size - length : 0);
  } finally {
    closeSync(fd);
  }
  return buffer.toString('utf8');
}

interface Entry {
  type?: string;
  timestamp?: string;
  message?: { model?: string; stop_reason?: string | null; content?: unknown };
}

function parse(line: string): Entry | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return value !== null && typeof value === 'object' ? (value as Entry) : undefined;
  } catch {
    return undefined;
  }
}

/** The text blocks of an assistant entry, joined. */
function textOf(entry: Entry): string {
  const content = entry.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((one) => one?.type === 'text' && typeof one.text === 'string')
    .map((one) => one.text as string)
    .join('\n')
    .trim();
}

const STOPPED = new Set(['end_turn', 'stop_sequence', 'max_tokens']);

/** A helper's transcript and meta file, read into what's known of it; none when it can't tell. */
export function readHelper(
  transcript: string,
  now: number,
  runningMs = RUNNING_MS,
  notices: ReadonlyMap<string, string> = new Map(),
): Helper | undefined {
  let size: number;
  let mtimeMs: number;
  try {
    const stat = statSync(transcript);
    size = stat.size;
    mtimeMs = stat.mtimeMs;
  } catch {
    return undefined;
  }
  const id = path.basename(transcript, '.jsonl').replace(/^agent-/, '');
  let meta: { description?: unknown; model?: unknown } = {};
  try {
    meta = JSON.parse(readFileSync(transcript.replace(/\.jsonl$/, '.meta.json'), 'utf8'));
  } catch {
    // No meta: the transcript's own first line is all there is.
  }
  const head = readPart(transcript, size, HEAD_BYTES, false).split('\n');
  const first = parse(head[0] ?? '');
  const tailText = readPart(transcript, size, TAIL_BYTES, true).split('\n');
  // A read from the middle of a line leaves a broken first line.
  const tail = (size > TAIL_BYTES ? tailText.slice(1) : tailText)
    .map(parse)
    .filter((entry): entry is Entry => entry !== undefined);
  const turns = tail.filter((entry) => entry.type === 'assistant' || entry.type === 'user');
  const last = turns[turns.length - 1];
  const finished =
    last?.type === 'assistant' && STOPPED.has(String(last.message?.stop_reason ?? ''));
  const lastAssistantText = [...tail]
    .reverse()
    .find((entry) => entry.type === 'assistant' && textOf(entry) !== '');
  const withModel = [...tail].reverse().find((entry) => entry.message?.model);
  const startedAt = first?.timestamp ?? new Date(statSync(transcript).birthtimeMs).toISOString();
  // The main session's own notice of how the helper ended (stopped, done, failed) is the truth; without
  // one, a transcript that stopped changing a while ago has stopped.
  const notice = notices.get(id);
  const state: Helper['state'] =
    notice === 'completed' || (notice === undefined && finished)
      ? 'done'
      : notice !== undefined
        ? 'failed'
        : now - mtimeMs <= runningMs
          ? 'running'
          : 'failed';
  const endedAt = state === 'running' ? null : (last?.timestamp ?? new Date(mtimeMs).toISOString());
  const said = state === 'running' || !lastAssistantText ? '' : textOf(lastAssistantText);
  const full = redactText(said.slice(0, FULL_MAX), SECRET_PATTERNS).value;
  const what =
    typeof meta.description === 'string' && meta.description !== ''
      ? meta.description
      : 'a helper task';
  return {
    id,
    what,
    model: withModel?.message?.model ?? (typeof meta.model === 'string' ? meta.model : ''),
    state,
    startedAt,
    endedAt,
    result: full.length > RESULT_CHARS ? `${full.slice(0, RESULT_CHARS - 1)}…` : full,
    fullResult: full,
  };
}

/**
 * The helpers in a main session's `subagents` folder that were running or finished since `since` (ms); the
 * oldest first. A folder that isn't there has none.
 */
export function readHelpers(
  folder: string,
  now: number,
  since: number,
  runningMs = RUNNING_MS,
): Helper[] {
  let names: string[];
  try {
    names = readdirSync(folder).filter((name) => /^agent-.+\.jsonl$/.test(name));
  } catch {
    return [];
  }
  const notices = endNotices(folder);
  const out: Helper[] = [];
  for (const name of names) {
    const file = path.join(folder, name);
    try {
      // Untouched since before `since`: not today's, and not running.
      if (statSync(file).mtimeMs < since) continue;
    } catch {
      continue;
    }
    const helper = readHelper(file, now, runningMs, notices);
    if (helper) out.push(helper);
  }
  return out.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

/** How much of the main session's own session is read for its helpers' end notices. */
const NOTICE_BYTES = 1024 * 1024;

/**
 * How each helper ended, by its id, from the main session's own session beside its `subagents` folder:
 * the tool tells the main session with a task notice (`<task-id>…</task-id>` … `<status>killed</status>`),
 * the last one of each helper winning. None when the session can't be read.
 */
export function endNotices(folder: string): Map<string, string> {
  const session = `${path.dirname(folder)}.jsonl`;
  const out = new Map<string, string>();
  let size: number;
  try {
    size = statSync(session).size;
  } catch {
    return out;
  }
  const text = readPart(session, size, NOTICE_BYTES, true);
  const notice = /<task-id>([\w-]+)<\/task-id>[\s\S]{0,800}?<status>(\w+)<\/status>/g;
  for (const match of text.matchAll(notice)) out.set(match[1]!, match[2]!);
  return out;
}

/** The model as a word: `claude-sonnet-5-5` and `sonnet` are Sonnet; an unknown one as it is. */
export function modelWord(model: string): string {
  const family = /(haiku|sonnet|opus|fable)/i.exec(model)?.[1];
  return family ? family[0]!.toUpperCase() + family.slice(1).toLowerCase() : model;
}
