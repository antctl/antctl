// Modification triggers (ADR-0026; FR-11.16, FR-11.29; P06 point 0.19): each trigger part in
// `triggers/<name>/` (your colony's, a project's `mods/triggers/`, or a built-in one) exports
// `poll(state, settings) → { events[], requests[], state }`, run in the modification host every
// `poll_seconds` from its manifest's `[trigger]` section, the daemon's cycle by default. It gets
// its saved state (bookkeeping) and its manifest's settings and returns plain data; the daemon
// validates each event (type, goal or project hint, payload) and writes it itself, the payload
// `external`. Its requests (`git.fetch`, `git.refs`, `host.*`, P08 point 0.11) are answered by the
// harness with fixed calls and handed to its next poll as a third argument. A trigger that throws,
// stalls or returns what doesn't fit backs off, its interval doubling from the cycle up to an hour,
// and you're told once per failing stretch; it's never switched off here, and when it works again
// it goes back to its interval.
import * as v from 'valibot';
import { callChecked, HostCallError, partKey, type ModHost } from '../host/client.js';
import { notPlainData } from '../host/protocol.js';
import type { Ledger } from '../ledger/ledger.js';
import type { LoadedPart, PartsLoader } from '../mods/loader.js';
import type { Settings } from '../settings/settings.js';
import { MAX_REQUESTS, type RequestAnswer } from '../host-api/requests.js';

export interface TriggerDeps {
  ledger: Ledger;
  loader: PartsLoader;
  host: ModHost;
  settings: Settings;
  log: (line: string) => void;
  /** Answers a trigger's request (ADR-0026); without it every request is answered with why not. */
  answer?: (request: unknown) => Promise<RequestAnswer>;
}

/** The answers kept for a trigger's next poll, as JSON, at most. */
const MAX_ANSWERS = 256 * 1024;

/** The longest a failing trigger waits between polls. */
export const MAX_BACKOFF_MS = 60 * 60_000;

/** An event's type: lowercase words joined by dots, e.g. `repo.pushed`. */
const EVENT_TYPE = /^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)*$/;

/** An event's payload, as canonical JSON, at most. */
const MAX_PAYLOAD = 64 * 1024;

const PollSchema = v.object({
  events: v.optional(
    v.array(
      v.object({
        type: v.string(),
        goal: v.optional(v.string()),
        project: v.optional(v.string()),
        payload: v.optional(v.unknown()),
      }),
    ),
    [],
  ),
  requests: v.optional(v.array(v.unknown()), []),
  state: v.optional(v.unknown()),
});

/** A trigger's bookkeeping: its saved state, failures in a row, its next poll, whether you were told. */
export interface TriggerState {
  state: unknown;
  failures: number;
  nextAt: number;
  told: boolean;
  /** Why it fails now, while it does; `doctor` says it (FR-11.29). */
  why?: string;
  /** The answers to its last poll's requests, for its next poll. */
  answers?: RequestAnswer[];
}

/** The built-in triggers that read the projects' repositories (`host-triggers.ts`). */
export const REPOS_TRIGGER = 'repos';
export const PULLS_TRIGGER = 'pull-requests';

const cursorOf = (key: string): string => `trigger:${key}`;

/** A trigger's kept bookkeeping (a built-in one's too), or a fresh one. */
export async function keptTrigger(ledger: Ledger, key: string): Promise<TriggerState> {
  const saved = await ledger.cursor(cursorOf(key));
  try {
    const parsed = saved === undefined ? {} : (JSON.parse(saved) as Partial<TriggerState>);
    return {
      state: parsed.state ?? null,
      failures: typeof parsed.failures === 'number' ? parsed.failures : 0,
      nextAt: typeof parsed.nextAt === 'number' ? parsed.nextAt : 0,
      told: parsed.told === true,
      ...(typeof parsed.why === 'string' ? { why: parsed.why } : {}),
      ...(Array.isArray(parsed.answers) ? { answers: parsed.answers } : {}),
    };
  } catch {
    return { state: null, failures: 0, nextAt: 0, told: false };
  }
}

/** Keeps a trigger's bookkeeping. */
export async function keepTrigger(ledger: Ledger, key: string, state: TriggerState): Promise<void> {
  await ledger.setCursor(cursorOf(key), JSON.stringify(state));
}

/** Answers a poll's requests (ADR-0026): at most `MAX_REQUESTS`, kept within `MAX_ANSWERS`. */
async function answerAll(
  deps: TriggerDeps,
  requests: readonly unknown[],
): Promise<RequestAnswer[]> {
  const out: RequestAnswer[] = [];
  for (const [n, request] of requests.entries()) {
    if (n >= MAX_REQUESTS) {
      out.push({ request, ok: false, why: `a poll makes at most ${MAX_REQUESTS} requests` });
    } else if (!deps.answer) {
      out.push({ request, ok: false, why: 'no request is answered here' });
    } else {
      out.push(await deps.answer(request));
    }
  }
  let size = JSON.stringify(out).length;
  for (const [n, answer] of out.entries()) {
    if (size <= MAX_ANSWERS) break;
    if (!answer.ok) continue;
    const cut: RequestAnswer = {
      request: answer.request,
      ok: false,
      why: `its answer is over what a poll keeps (${MAX_ANSWERS / 1024} KB)`,
    };
    size -= JSON.stringify(answer).length - JSON.stringify(cut).length;
    out[n] = cut;
  }
  return out;
}

/** How often a trigger is polled when it works: `poll_seconds`, else the daemon's cycle. */
export function pollInterval(part: LoadedPart, settings: Settings): number {
  const seconds = (part.manifest.sections.trigger as { poll_seconds?: unknown } | undefined)
    ?.poll_seconds;
  return typeof seconds === 'number' && seconds > 0
    ? Math.round(seconds * 1000)
    : settings.daemon.cycleMs;
}

/** The wait after `failures` failures in a row: doubling from the cycle, at most an hour. */
export function backoff(failures: number, cycleMs: number): number {
  return Math.min(MAX_BACKOFF_MS, cycleMs * 2 ** Math.min(failures, 30));
}

/** What a pass over the triggers did. */
export interface PollResult {
  polled: string[];
  events: number;
  failed: string[];
  /** When the next trigger is due (ms). */
  nextAt?: number;
}

/** Every trigger part in force: your colony's and the built-in ones, then each project's own. */
async function triggerParts(deps: TriggerDeps): Promise<LoadedPart[]> {
  const found = new Map<string, LoadedPart>();
  for (const resolution of (await deps.loader.effective('trigger')).values()) {
    found.set(resolution.part.dir, resolution.part);
  }
  for (const project of await deps.ledger.projects()) {
    for (const resolution of (await deps.loader.effective('trigger', project.name)).values()) {
      if (resolution.part.layer.kind === 'project') {
        found.set(resolution.part.dir, resolution.part);
      }
    }
  }
  return [...found.values()];
}

/** Why an event a trigger returned can't be written, or undefined when it can. */
async function eventProblem(
  ledger: Ledger,
  event: {
    type: string;
    goal?: string | undefined;
    project?: string | undefined;
    payload?: unknown;
  },
): Promise<string | undefined> {
  if (!EVENT_TYPE.test(event.type) || event.type.length > 64) {
    return `"${event.type}" isn't an event type (lowercase words joined by dots)`;
  }
  if (event.goal !== undefined && !(await ledger.goal(event.goal))) {
    return `there's no goal ${event.goal}`;
  }
  if (event.project !== undefined && !(await ledger.project(event.project))) {
    return `there's no project ${event.project}`;
  }
  const plain = notPlainData(event.payload ?? null, 'the payload');
  if (plain) return plain;
  if (JSON.stringify(event.payload ?? null).length > MAX_PAYLOAD) {
    return `its payload is over ${MAX_PAYLOAD / 1024} KB`;
  }
  return undefined;
}

/** Polls each trigger that's due (FR-11.16): its events written, its failures backed off. */
export async function pollTriggers(deps: TriggerDeps, now: number): Promise<PollResult> {
  const { ledger, log, settings } = deps;
  const result: PollResult = { polled: [], events: 0, failed: [] };
  for (const part of await triggerParts(deps)) {
    const key =
      part.layer.kind === 'project' ? `${part.layer.project}/${partKey(part)}` : partKey(part);
    const kept = await keptTrigger(ledger, key);
    if (kept.nextAt > now) {
      result.nextAt = Math.min(result.nextAt ?? Infinity, kept.nextAt);
      continue;
    }
    result.polled.push(key);
    let next: TriggerState;
    try {
      const answer = await callChecked(
        deps.host,
        part,
        'poll',
        [kept.state, part.manifest.sections.trigger ?? {}, kept.answers ?? []],
        PollSchema,
      );
      for (const event of answer.events) {
        const problem = await eventProblem(ledger, event);
        if (problem) {
          log(`trigger ${key}: an event was left out: ${problem}`);
          continue;
        }
        await ledger.recordTriggerEvent({
          trigger: key,
          type: event.type,
          goal: event.goal,
          project: event.project,
          payload: event.payload ?? null,
          external: part.layer.kind !== 'built-in',
          // The part's own action (ADR-0010 point 5).
          actor: `mod:${partKey(part)}`,
        });
        result.events++;
      }
      const answers = await answerAll(deps, answer.requests);
      if (kept.failures > 0) log(`trigger ${key} works again after ${kept.failures} failure(s)`);
      next = {
        state: answer.state ?? kept.state,
        failures: 0,
        nextAt: now + pollInterval(part, settings),
        told: false,
        ...(answers.length > 0 ? { answers } : {}),
      };
    } catch (error) {
      if (!(error instanceof HostCallError)) throw error;
      const failures = kept.failures + 1;
      const wait = backoff(failures, settings.daemon.cycleMs);
      result.failed.push(key);
      log(
        `trigger ${key} failed (${failures} in a row), next poll in ${Math.round(wait / 1000)} s: ${error.message}`,
      );
      if (!kept.told) {
        await ledger.recordTriggerFailure({
          trigger: key,
          why: `trigger ${key} failed: ${error.message}; it's polled less often until it works again`,
          failures,
        });
      }
      next = { state: kept.state, failures, nextAt: now + wait, told: true };
    }
    await keepTrigger(ledger, key, next);
    result.nextAt = Math.min(result.nextAt ?? Infinity, next.nextAt);
  }
  return result;
}
