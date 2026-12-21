// Changing limits (FR-03.05–FR-03.07, FR-03.14, ADR-0009 §3; P05 point 0.8) and the limits a
// creation starts with (FR-03.06, FR-03.12, FR-14.08). A change is decided by `decide`, written
// as rows with its setter, cascaded to the creations below when it tightens a copied key, and
// shown in the readable copies. Each refusal exits 3 and is recorded.
import path from 'node:path';
import { parseAgentRef, type AgentKind, type CreatorRef } from '../agents/names.js';
import type { Caller } from '../cli/caller.js';
import type { ConfirmAbout } from '../cli/confirm.js';
import { AppError, RefusedError, UsageError } from '../errors.js';
import { readTextFile } from '../files/text.js';
import { writeTextFile } from '../files/write.js';
import { writeRecorded } from '../history/recorder.js';
import {
  LIMIT_EVENTS,
  type HistoryEvent,
  type HistoryRow,
  type Ledger,
  type RecordedFile,
} from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { copyPath, copyText } from './copies.js';
import {
  AGENT_LIMIT_KEYS,
  PROJECT_LIMIT_KEYS,
  atMost,
  declaredKeys,
  declaredName,
  inheritedValue,
  isKnownLimitKey,
  isLimitKey,
  keyFits,
  keyInherit,
  keyScope,
  limitText,
  parseLimit,
  type LimitValue,
} from './keys.js';
import { currentLimits, inheritedLimits, limitsOf, type LimitEntry } from './limits.js';
import { decide, setterText, type Actor, type LimitTarget, type Setter } from './rules.js';

/** Who a caller changes limits as: you, the agent its run acts for, or none. */
export function limitActor(caller: Caller): Actor {
  if (caller.kind === 'local' || caller.kind === 'owner') return 'you';
  if (caller.kind === 'run') {
    const agent = caller.agent === null ? undefined : parseAgentRef(caller.agent);
    return agent ? (`${agent.kind}:${agent.name}` as CreatorRef) : null;
  }
  throw new RefusedError(`the harness changes no limit on its own`);
}

/** `value` typed on the command line as `key`'s value; a usage error says what's wrong. */
export function limitFromText(key: string, raw: unknown): LimitValue {
  try {
    return parseLimit(key, raw);
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

/**
 * Refuses a key that isn't one, or isn't for this kind of target. Removing takes a declared key
 * whose ability isn't loaded now too, so such a limit can still go (ADR-0009 §2).
 */
export function checkKey(key: string, scope: 'agent' | 'project', removing = false): void {
  const known = removing ? isLimitKey(key) : isKnownLimitKey(key);
  if (!known || !keyFits(key, scope)) {
    // An agent's keys include those the loaded abilities declare (P08 point 0.2).
    const keys =
      scope === 'agent'
        ? [...AGENT_LIMIT_KEYS, ...declaredKeys().map((one) => declaredName(one.ability, one.key))]
        : PROJECT_LIMIT_KEYS;
    throw new UsageError(
      `"${key}" isn't a limit key of a ${scope === 'agent' ? 'person or process' : 'project'}`,
      { fix: `use one of ${keys.join(', ')}` },
    );
  }
}

/**
 * Rewrites the readable copies of `targets` and records them as the caller (a run's writes are
 * recorded by the next recording).
 */
export async function writeCopies(
  ledger: Ledger,
  home: string,
  targets: readonly string[],
): Promise<RecordedFile[]> {
  return writeRecorded(ledger, home, async () => {
    const wrote: string[] = [];
    for (const target of new Set(targets)) {
      const file = copyPath(target);
      if (!file) continue;
      const abs = path.join(home, ...file.split('/'));
      const text = await copyText(ledger, home, target);
      if (text === undefined || text === (await readTextFile(abs))) continue;
      await writeTextFile(abs, text);
      wrote.push(file);
    }
    return wrote;
  });
}

export interface LimitRequest {
  /** An agent's or a project's name. */
  name: string;
  key: string;
  /** The value as read from what was typed; undefined removes the key. */
  value?: unknown;
  /** What was typed, for the command shown when your confirmation is refused. */
  text?: string;
}

export interface LimitChanged {
  target: string;
  /** Nothing changed: the limit is that already. */
  same?: true;
  rows: HistoryRow[];
  /** The creations a tightening reached (P05 point 0.8). */
  cascaded: string[];
  recorded: RecordedFile[];
}

export interface ChangeDeps {
  ledger: Ledger;
  home: string;
  /**
   * Confirms the change as yours (ADR-0009 §8, P44 point 5): your typed code, or the session that
   * acts for you; returns the `owner` caller the change is recorded as, or throws when it's
   * refused. `about` names the limit, its target and who set it.
   */
  confirm: (change: string, command: string, about: ConfirmAbout) => Promise<Caller>;
}

/** The command that makes the same change, to type in your own terminal. */
function commandFor(request: LimitRequest): string {
  const quote = (text: string): string =>
    /^[A-Za-z0-9_./*:,=-]+$/.test(text) ? text : `'${text.replace(/'/g, "''")}'`;
  return request.value === undefined
    ? `${COMMAND} limit remove ${request.name} ${request.key}`
    : `${COMMAND} limit set ${request.name} ${request.key} ${quote(request.text ?? String(request.value))}`;
}

/** The target a request names: a project for a project key, else a current person or process. */
async function targetOf(
  ledger: Ledger,
  request: LimitRequest,
): Promise<LimitTarget & { name: string }> {
  if (isLimitKey(request.key) && keyScope(request.key) === 'project') {
    const project = await ledger.project(request.name);
    if (!project) throw new AppError(`there's no project named "${request.name}"`);
    return { ref: `project:${project.name}`, owner: project.creator, name: project.name };
  }
  const agent = await ledger.agent(request.name);
  if (!agent) {
    const project = await ledger.project(request.name);
    // A key a project has too (`budget`) goes on the project when no agent has the name.
    if (project && isLimitKey(request.key) && keyFits(request.key, 'project')) {
      return { ref: `project:${project.name}`, owner: project.creator, name: project.name };
    }
    if (project) {
      throw new UsageError(
        `project "${request.name}" takes project limits (${PROJECT_LIMIT_KEYS.join(', ')}), not "${request.key}"`,
        {
          fix: `use \`${COMMAND} limit set ${request.name} allowed_vendors <vendors>\`, or set "${request.key}" on a person or process`,
        },
      );
    }
    throw new AppError(`there's no person or process named "${request.name}"`);
  }
  if (agent.retiredAt !== null) {
    throw new RefusedError(`${agent.kind} ${agent.name} is retired: it gets no new limits`);
  }
  return { ref: agent.ref, owner: agent.creator, name: agent.name };
}

/**
 * The creations below `name` whose `key` is looser than what they get of their creator once the
 * creator's is `value`, each with the value it gets, nearest first (P05 point 0.8).
 */
async function cascade(
  ledger: Ledger,
  name: string,
  key: string,
  value: LimitValue,
): Promise<{ ref: string; value: LimitValue; from: string }[]> {
  const out: { ref: string; value: LimitValue; from: string }[] = [];
  const tree = (await ledger.creationTree(name)).filter((agent) => agent.retiredAt === null);
  const limits = await limitsOf(
    ledger,
    tree.map((agent) => agent.ref),
  );
  const holds = new Map<string, LimitValue>([[(await ledger.agent(name))!.ref, value]]);
  for (const agent of tree) {
    const parent = holds.get(agent.creator);
    if (parent === undefined) continue;
    const gets = inheritedValue(key, parent)!;
    const own = limits.get(agent.ref)?.get(key)?.value;
    if (atMost(key, own, gets)) {
      holds.set(agent.ref, own!);
    } else {
      holds.set(agent.ref, gets);
      out.push({ ref: agent.ref, value: gets, from: agent.creator });
    }
  }
  return out;
}

/** The least tight value `target` may hold under its creator's own limit, when there is one. */
async function boundOf(
  ledger: Ledger,
  target: LimitTarget,
  key: string,
): Promise<{ value: LimitValue; on: string } | undefined> {
  if (target.owner === 'you' || keyInherit(key) === 'tree') return undefined;
  const creator = (await currentLimits(ledger, target.owner)).get(key);
  if (!creator) return undefined;
  return { value: inheritedValue(key, creator.value)!, on: target.owner };
}

/**
 * Checks what a value names against the ledger: `proposals_to` names you or a current person other
 * than the one it limits (FR-03.03, P09 point 0.5).
 */
async function checkValue(
  ledger: Ledger,
  key: string,
  value: LimitValue,
  target: string,
): Promise<void> {
  if (key !== 'proposals_to' || value === 'you') return;
  const agent = await ledger.agent(String(value));
  if (!agent || agent.kind !== 'person' || agent.retiredAt !== null) {
    throw new UsageError(`proposals_to names you or a current person; there's no person ${value}`, {
      fix: `\`${COMMAND} status\` lists your persons`,
    });
  }
  if (agent.name === target) {
    throw new UsageError(`${target}'s proposals can't go to ${target} itself`, {
      fix: 'name another person, or you',
    });
  }
}

/** `antctl limit set|remove` (FR-03.14): decides, confirms when it must, writes, cascades. */
export async function changeLimit(deps: ChangeDeps, request: LimitRequest): Promise<LimitChanged> {
  let { ledger } = deps;
  if (!isLimitKey(request.key)) checkKey(request.key, 'agent');
  const target = await targetOf(ledger, request);
  checkKey(
    request.key,
    target.ref.startsWith('project:') ? 'project' : 'agent',
    request.value === undefined,
  );
  const next = request.value === undefined ? undefined : limitFromText(request.key, request.value);
  if (next !== undefined) await checkValue(ledger, request.key, next, target.name);
  const actor = limitActor(ledger.verifiedCaller);
  const current = (await currentLimits(ledger, target.ref)).get(request.key);
  const decision = decide({
    key: request.key,
    target,
    actor,
    ...(current ? { current: { value: current.value, setter: current.setter } } : {}),
    ...(next === undefined ? {} : { next }),
    ...(await boundOf(ledger, target, request.key).then((bound) => (bound ? { bound } : {}))),
  });
  if (decision.kind === 'same') {
    return { target: target.ref, same: true, rows: [], cascaded: [], recorded: [] };
  }
  const attempted = next === undefined ? 'remove' : 'set';
  if (decision.kind === 'refused') {
    await ledger.recordLimitRefusal({
      target: target.ref,
      key: request.key,
      attempted,
      ...(next === undefined ? {} : { value: next }),
      why: decision.why,
    });
    // A run that needs it loosened asks up the tree; the owner's yes in the main session is enough
    // (P44 points 3, 6).
    if (ledger.verifiedCaller.kind === 'run') {
      throw new RefusedError(decision.why, {
        fix: `ask the owner: \`${COMMAND} request\` takes the question up to the main session, which can change it once the owner says yes`,
      });
    }
    throw new RefusedError(decision.why);
  }
  if (decision.confirm) {
    const was = current ? `${limitText(request.key, current.value)}, set by you` : '';
    const change =
      next === undefined
        ? `remove ${request.key} = ${was} from ${target.ref}`
        : `loosen ${request.key} on ${target.ref} from ${was} to ${limitText(request.key, next)}`;
    ledger = ledger.as(
      await deps.confirm(change, commandFor(request), {
        key: request.key,
        target: target.ref,
        ...(current ? { setter: setterText(current.setter) } : {}),
      }),
    );
  }
  const setter: Setter = actor as Setter;
  const first: HistoryEvent =
    next === undefined
      ? {
          type: LIMIT_EVENTS.removed,
          body: {
            target: target.ref,
            key: request.key,
            by: setter,
            previous: current?.value ?? null,
          },
        }
      : {
          type: LIMIT_EVENTS.set,
          body: { target: target.ref, key: request.key, value: next, setter },
        };
  // Tightening a copied key reaches every creation below that's looser (never loosening).
  const below =
    !decision.loosening &&
    next !== undefined &&
    keyInherit(request.key) !== 'tree' &&
    !target.ref.startsWith('project:')
      ? await cascade(ledger, target.name, request.key, next)
      : [];
  const rows = await ledger.writeLimits(first, (via) =>
    below.map((one) => ({
      type: LIMIT_EVENTS.set,
      body: {
        target: one.ref,
        key: request.key,
        value: one.value,
        setter,
        via,
        inherited_from: one.from,
      },
    })),
  );
  // Tree-counted keys show on every creation's copy; the others on the ones that changed.
  const copies = target.ref.startsWith('project:')
    ? [target.ref]
    : keyInherit(request.key) === 'tree'
      ? [
          target.ref,
          ...(await ledger.creationTree(target.name))
            .filter((a) => a.retiredAt === null)
            .map((a) => a.ref),
        ]
      : [target.ref, ...below.map((one) => one.ref)];
  const recorded = await writeCopies(ledger, deps.home, copies);
  return { target: target.ref, rows, cascaded: below.map((one) => one.ref), recorded };
}

/** A limit asked for at creation, as `key=value`. */
export type CreationLimits = Readonly<Record<string, unknown>>;

/** The limits a new agent starts with, and who sets each. */
export interface StartingLimits {
  entries: { key: string; value: LimitValue; setter: Setter; inheritedFrom?: string }[];
}

/**
 * The limits a creation starts with (FR-03.06, FR-14.08): from a run, every copied key of its
 * agent (with the creator as setter, unless `--limit` asks for tighter), and the `--limit` ones;
 * anything looser than the creator's is refused, and so is a creator with
 * `can_create_persons = false` (FR-03.12). Each refusal is recorded.
 */
export async function startingLimits(
  ledger: Ledger,
  kind: AgentKind,
  name: string,
  asked: CreationLimits,
  /** False for a dry run: a refusal is thrown, not recorded. */
  record = true,
): Promise<StartingLimits> {
  const actor = limitActor(ledger.verifiedCaller);
  if (actor === null) return { entries: [] };
  const given = new Map<string, LimitValue>();
  for (const [key, raw] of Object.entries(asked)) {
    checkKey(key, 'agent');
    const value = limitFromText(key, raw);
    await checkValue(ledger, key, value, name);
    given.set(key, value);
  }
  const refuse = async (key: string, why: string): Promise<never> => {
    if (!record) throw new RefusedError(why);
    await ledger.recordLimitRefusal({
      target: actor,
      key,
      attempted: `create ${kind} ${name}`,
      why,
    });
    throw new RefusedError(why);
  };
  const entries: StartingLimits['entries'] = [];
  if (actor !== 'you') {
    const own = await currentLimits(ledger, actor);
    if (own.get('can_create_persons')?.value === false) {
      await refuse(
        'can_create_persons',
        `${actor} may not create persons or processes (can_create_persons = false, set by ${setterText(own.get('can_create_persons')!.setter)})`,
      );
    }
    for (const [key, value] of inheritedLimits(own)) {
      const asked = given.get(key);
      if (asked !== undefined && !atMost(key, asked, value)) {
        await refuse(
          key,
          `${key} = ${limitText(key, asked)} is looser than what ${actor} passes on (${limitText(key, value)})`,
        );
      }
      if (asked === undefined) entries.push({ key, value, setter: actor, inheritedFrom: actor });
    }
  }
  for (const [key, value] of given) entries.push({ key, value, setter: actor });
  return { entries };
}

/** Records a new agent's starting limits, as the caller, and returns them as entries. */
export async function recordStartingLimits(
  ledger: Ledger,
  ref: string,
  limits: StartingLimits,
): Promise<Map<string, LimitEntry>> {
  for (const entry of limits.entries) {
    await ledger.writeLimits({
      type: LIMIT_EVENTS.set,
      body: {
        target: ref,
        key: entry.key,
        value: entry.value,
        setter: entry.setter,
        ...(entry.inheritedFrom ? { inherited_from: entry.inheritedFrom } : {}),
      },
    });
  }
  return currentLimits(ledger, ref);
}
