// Steps after events (ADR-0011, FR-04.18; P11 point 0.13): each `hooks/<name>/` part (your
// folder's, a project's `mods/hooks/`, or a built-in one) names the event types it handles in its
// manifest's `[hook] events` (`goal.done`, `task.*`) and exports `after(event, ctx) → { actions }`,
// run in the modification host. The daemon keeps a cursor per step in bookkeeping and, each cycle,
// feeds it the committed rows past its cursor whose event type matches, in order, at most
// `MAX_FED` a cycle; with the daemon off nothing is lost, and the step catches up from its cursor
// when the daemon starts. A new step's cursor starts where history is when it's first loaded. A
// project's step sees only rows labelled with its project. Steps run project first, then your
// folder's, then built-in, each by name.
// A step gets a copy of the row and returns plain data: `message` (to you or a person or process),
// `notice` (to you), `event` (a `hook.<name>.<what>` row) and `state` (kept for its next call in
// `mods-state/hooks/<name>/`). The daemon checks them and writes them itself, every row as
// `mod:hooks/<name>`, so no command is run for a step and nothing it returns can give a grant or
// loosen a limit (ADR-0009). Rows written by any step's actions are never fed to steps, so steps
// can't loop. A step that throws, hangs or returns what doesn't fit counts a strike (ADR-0010 point
// 8) and its event is passed over; one whose call was cut off, or that said something it needs is
// unavailable, gets the same event again next cycle. `--safe` runs no step.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import * as v from 'valibot';
import { AppError } from '../errors.js';
import { callChecked, HostCallError, partKey, type ModHost } from '../host/client.js';
import { notPlainData } from '../host/protocol.js';
import {
  HOOK_ACTOR_PREFIX,
  INBOX_EVENTS,
  TRIGGER_EVENTS,
  WORK_EVENTS,
  type HistoryRow,
  type HookAction,
  type Ledger,
} from '../ledger/ledger.js';
import type { LoadedPart, PartsLoader } from '../mods/loader.js';

export interface HookDeps {
  ledger: Ledger;
  home: string;
  loader: PartsLoader;
  host: ModHost;
  log: (line: string) => void;
}

/** The most rows fed to one step in a cycle. */
export const MAX_FED = 50;

/** The most rows looked at for one step in a cycle, fed or not. */
const MAX_SCANNED = 5000;

/** The most actions one call may return. */
const MAX_ACTIONS = 20;

/** A step's own event (`what`): lowercase words joined by dashes. */
const WHAT = /^[a-z][a-z0-9-]*$/;

/** An event's payload, as JSON, at most. */
const MAX_PAYLOAD = 64 * 1024;

/** A message's or notice's text, at most. */
const MAX_TEXT = 16 * 1024;

const text = v.pipe(v.string(), v.minLength(1, "can't be empty"), v.maxLength(MAX_TEXT));

const ActionSchema = v.variant('type', [
  v.strictObject({
    type: v.literal('message'),
    to: v.pipe(v.string(), v.minLength(1)),
    text,
    goal: v.optional(v.string()),
  }),
  v.strictObject({ type: v.literal('notice'), text }),
  v.strictObject({
    type: v.literal('event'),
    what: v.pipe(
      v.string(),
      v.regex(WHAT, 'must be lowercase words joined by dashes, e.g. posted'),
    ),
    payload: v.optional(v.unknown()),
    goal: v.optional(v.string()),
  }),
  v.strictObject({ type: v.literal('state'), value: v.unknown() }),
]);

const AfterSchema = v.object({
  actions: v.optional(v.pipe(v.array(ActionSchema), v.maxLength(MAX_ACTIONS)), []),
});

/** What one pass over the steps did. */
export interface HookResult {
  /** `<kind>/<name>` (with `<project>/` before a project's) of each step fed a row. */
  ran: string[];
  /** Rows fed, over all steps. */
  fed: number;
  /** Steps whose call failed this pass. */
  failed: string[];
}

/** A step and what its rows are labelled with. */
interface Step {
  part: LoadedPart;
  /** The project whose rows it sees; null for yours and built-in ones. */
  project: string | null;
  key: string;
}

/**
 * The event type a row is (P11 point 0.13): a state change is `<entity>.<state>` (`goal.done`,
 * `task.failed`), a trigger's event its own type, any other row its type.
 */
export function eventTypeOf(row: Pick<HistoryRow, 'type' | 'body'>): string {
  const body = (row.body ?? {}) as Record<string, unknown>;
  if (row.type === WORK_EVENTS.transition) {
    if (typeof body.entity === 'string' && typeof body.to === 'string') {
      return `${body.entity}.${body.to}`;
    }
  }
  if (row.type === TRIGGER_EVENTS.event && typeof body.type === 'string') return body.type;
  return row.type;
}

/** True when `type` matches `pattern`, whose `*` matches any run of characters. */
export function matchesPattern(pattern: string, type: string): boolean {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
  return new RegExp(`^${escaped}$`, 'u').test(type);
}

/**
 * The project a row is about: its label, else its goal's or task's (a state change names its goal or
 * task by id), else none.
 */
export async function projectOf(ledger: Ledger, row: HistoryRow): Promise<string | null> {
  if (row.project !== null) return row.project;
  const body = (row.body ?? {}) as Record<string, unknown>;
  const id = (key: string): string | undefined =>
    typeof body[key] === 'string' ? (body[key] as string) : undefined;
  const goal =
    row.type === WORK_EVENTS.transition && body.entity === 'goal' ? id('id') : id('goal');
  const task =
    row.type === WORK_EVENTS.transition && body.entity === 'task' ? id('id') : id('task');
  if (task !== undefined) {
    const found = await ledger.task(task);
    if (found) return found.project;
  }
  if (goal !== undefined) return (await ledger.goal(goal))?.project ?? null;
  return null;
}

/** True for a row written by a step's actions (or an item about one): never fed to a step. */
export function fromStep(row: HistoryRow): boolean {
  if (row.actor.startsWith(HOOK_ACTOR_PREFIX)) return true;
  const from = (row.body as { from?: unknown } | null)?.from;
  return (
    row.type === INBOX_EVENTS.item && typeof from === 'string' && from.startsWith(HOOK_ACTOR_PREFIX)
  );
}

/** The event types a step handles, from its manifest. */
function patternsOf(part: LoadedPart): string[] {
  const events = (part.manifest.sections.hook as { events?: unknown } | undefined)?.events;
  return Array.isArray(events)
    ? events.filter((one): one is string => typeof one === 'string')
    : [];
}

/** Every step in force, in the order they run: each project's, yours, then built-in; by name. */
async function steps(deps: HookDeps): Promise<Step[]> {
  const projectSteps: Step[] = [];
  for (const project of [...(await deps.ledger.projects())].sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    for (const resolution of (await deps.loader.effective('hook', project.name)).values()) {
      const part = resolution.part;
      if (part.layer.kind !== 'project') continue;
      projectSteps.push({ part, project: project.name, key: `${project.name}/${partKey(part)}` });
    }
  }
  const rank = { project: 0, folder: 1, 'built-in': 2 } as const;
  const own = [...(await deps.loader.effective('hook')).values()].map((resolution): Step => ({
    part: resolution.part,
    project: null,
    key: partKey(resolution.part),
  }));
  const byName = (a: Step, b: Step): number =>
    rank[a.part.layer.kind] - rank[b.part.layer.kind] ||
    a.part.manifest.name.localeCompare(b.part.manifest.name);
  return [...projectSteps.sort((a, b) => a.key.localeCompare(b.key)), ...own.sort(byName)];
}

const cursorOf = (key: string): string => `hook:${key}`;

/** A step's state file: `mods-state/hooks/<name>/state.json`, or `<project>.json` for a project's. */
export function hookStateFile(
  home: string,
  step: { name: string; project: string | null },
): string {
  return path.join(
    home,
    'mods-state',
    'hooks',
    step.name,
    step.project === null ? 'state.json' : `project-${step.project}.json`,
  );
}

function readState(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

/** Why the actions can't be written, or undefined when they can. */
function actionsProblem(
  actions: readonly v.InferOutput<typeof ActionSchema>[],
): string | undefined {
  for (const action of actions) {
    if (action.type !== 'event') continue;
    const plain = notPlainData(action.payload ?? null, 'an event payload');
    if (plain) return plain;
    if (JSON.stringify(action.payload ?? null).length > MAX_PAYLOAD) {
      return `an event payload is over ${MAX_PAYLOAD / 1024} KB`;
    }
  }
  return undefined;
}

/** The copy of a row a step gets. */
function eventOf(row: HistoryRow, type: string): Record<string, unknown> {
  return JSON.parse(
    JSON.stringify({
      id: row.id,
      type,
      row_type: row.type,
      at: row.at,
      actor: row.actor,
      origin: row.origin,
      project: row.project,
      body: row.body,
    }),
  ) as Record<string, unknown>;
}

/** Feeds each step the rows past its cursor that it handles (FR-04.18). */
export async function runHooks(deps: HookDeps): Promise<HookResult> {
  const result: HookResult = { ran: [], fed: 0, failed: [] };
  // `--safe` loads none of your parts and runs no step (FR-04.15).
  if (deps.loader.safe) return result;
  const { ledger, log } = deps;
  for (const step of await steps(deps)) {
    const saved = await ledger.cursor(cursorOf(step.key));
    if (saved === undefined) {
      // A new step starts where history is now.
      await ledger.setCursor(cursorOf(step.key), String(await ledger.historyEnd()));
      continue;
    }
    const patterns = patternsOf(step.part);
    const name = step.part.manifest.name;
    const stateFile = hookStateFile(deps.home, { name, project: step.project });
    let place = Number(saved) || 0;
    let fed = 0;
    let failed = false;
    rows: for (const { place: at, row } of await ledger.historyAfter(place, MAX_SCANNED)) {
      if (fed >= MAX_FED) break;
      const type = eventTypeOf(row);
      const wanted =
        !fromStep(row) &&
        patterns.some((pattern) => matchesPattern(pattern, type)) &&
        (step.project === null || (await projectOf(ledger, row)) === step.project);
      if (!wanted) {
        place = at;
        continue;
      }
      fed++;
      try {
        const answer = await callChecked(
          deps.host,
          step.part,
          'after',
          [
            { ...eventOf(row, type), project: await projectOf(ledger, row) },
            {
              hook: name,
              project: step.project,
              settings: step.part.manifest.sections.hook ?? {},
              state: readState(stateFile),
            },
          ],
          AfterSchema,
        );
        const problem = actionsProblem(answer.actions);
        if (problem) {
          log(`step ${step.key}: its actions for row ${row.id} were left out: ${problem}`);
        } else {
          const written = answer.actions.filter(
            (action): action is HookAction => action.type !== 'state',
          );
          try {
            if (written.length > 0) {
              await ledger.recordHookActions(
                {
                  name,
                  project: step.project ?? (await projectOf(ledger, row)),
                  about: row.id,
                  external: step.part.layer.kind !== 'built-in',
                },
                written,
              );
            }
            const state = answer.actions.findLast((action) => action.type === 'state');
            if (state) {
              mkdirSync(path.dirname(stateFile), { recursive: true });
              writeFileSync(stateFile, JSON.stringify(state.value ?? null));
            }
          } catch (error) {
            if (!(error instanceof AppError)) throw error;
            log(`step ${step.key}: its actions for row ${row.id} were left out: ${error.message}`);
          }
        }
      } catch (error) {
        if (!(error instanceof HostCallError)) throw error;
        failed = true;
        log(`step ${step.key} failed on row ${row.id}: ${error.message}`);
        // Its own failure passes the row over; a call cut off, or something it needs missing,
        // gets the same row again next cycle. Either way it rests until then.
        if (error.code !== 'cut-off' && error.code !== 'unavailable') place = at;
        break rows;
      }
      place = at;
    }
    if (String(place) !== saved) await ledger.setCursor(cursorOf(step.key), String(place));
    if (fed > 0) {
      result.ran.push(step.key);
      result.fed += fed;
    }
    if (failed) result.failed.push(step.key);
  }
  return result;
}
