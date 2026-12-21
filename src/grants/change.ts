// Giving and taking back grants (FR-03.18–FR-03.20, FR-05.12, FR-07.05, FR-07.12, FR-01.09,
// ADR-0012 §3, §7; P05 point 0.11), and the grants a creation starts with (FR-14.07, FR-14.08). A
// change is decided by `decideGive` or `decideRevoke`, written as a row with its giver, and shown
// in the readable copies. Taking a grant back ends the runs that hold it, `revoked`, with their
// tokens. Each refusal exits 3 and is recorded.
import { parseAgentRef, type AgentKind } from '../agents/names.js';
import { coreCaller } from '../cli/caller.js';
import { AppError, RefusedError, UsageError } from '../errors.js';
import {
  GRANT_EVENTS,
  type HistoryEvent,
  type HistoryRow,
  type Ledger,
  type RecordedFile,
  type RunRow,
} from '../ledger/ledger.js';
import { limitActor, writeCopies } from '../limits/change.js';
import type { Actor, Setter } from '../limits/rules.js';
import { killTree } from '../proc/kill.js';
import { isAlive, type ProcessId } from '../proc/start-time.js';
import { endTask } from '../runs/end.js';
import { badCredentialName, readCredentials, scopeProblem } from './credentials.js';
import {
  GRANT_KINDS,
  grantKey,
  grantText,
  grantsOf,
  holds,
  holdsGrant,
  isGrantKind,
  type GrantKind,
} from './grants.js';
import { decideGive, decideRevoke, type GrantDecision } from './rules.js';

const HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

/** Checks a grant's kind and name as typed; a usage error says what's wrong. */
export function checkGrant(kind: string, name: string): GrantKind {
  if (!isGrantKind(kind)) {
    throw new UsageError(`"${kind}" isn't a kind of grant`, {
      fix: `use one of ${GRANT_KINDS.join(', ')}`,
    });
  }
  const bad =
    kind === 'credential'
      ? badCredentialName(name)
      : kind === 'site'
        ? HOST.test(name)
          ? undefined
          : 'a site is its host name in lowercase, e.g. example.com'
        : /^[a-z][a-z0-9-]*$/.test(name)
          ? undefined
          : 'a person\'s name is lowercase letters, digits and "-"';
  if (bad) throw new UsageError(`can't grant ${kind} "${name}": ${bad}`);
  return kind;
}

export interface GrantRequestIn {
  /** The agent's name. */
  agent: string;
  kind: string;
  name: string;
}

export interface GrantChanged {
  agent: string;
  /** Nothing changed: it holds that already, or doesn't hold it. */
  same?: true;
  rows: HistoryRow[];
  /** The runs a revoke ended (FR-03.20). */
  ended: string[];
  recorded: RecordedFile[];
}

export interface GrantDeps {
  ledger: Ledger;
  home: string;
  /** How a process's liveness is judged: pid and start time (ADR-0028); for tests. */
  isAlive?: (process: ProcessId) => Promise<boolean>;
}

/** A refusal: recorded as `core`, then thrown. */
async function refuse(ledger: Ledger, body: Record<string, unknown>, why: string): Promise<never> {
  await ledger.recordGrantRefusal({ ...body, why });
  throw new RefusedError(why);
}

/** The person `name` and its creator, when it's a current person. */
async function currentPerson(
  ledger: Ledger,
  name: string,
): Promise<{ ref: string; creator: Setter } | undefined> {
  const person = await ledger.agent(name);
  return person && person.kind === 'person' && person.retiredAt === null
    ? { ref: person.ref, creator: person.creator }
    : undefined;
}

/** What `actor` holds of `kind` `name`, for giving it on. */
async function actorHolds(
  ledger: Ledger,
  actor: Actor,
  kind: GrantKind,
  name: string,
): Promise<boolean> {
  if (actor === null || actor === 'you' || kind === 'as') return false;
  return holdsGrant(await holds(ledger, actor), kind, name);
}

/** The processes whose current `as` grant names `person` (FR-01.09). */
export async function runningAs(ledger: Ledger, person: string): Promise<string[]> {
  const processes = (await ledger.agents())
    .filter((agent) => agent.kind === 'process' && agent.retiredAt === null)
    .map((agent) => agent.ref);
  const grants = await grantsOf(ledger, processes);
  return processes.filter((ref) => grants.get(ref)!.grants.has(grantKey('as', person)));
}

/** Decides a give for `target`, with everything the rules need read from the ledger. */
async function decideFor(
  ledger: Ledger,
  home: string,
  actor: Actor,
  target: string,
  kind: GrantKind,
  name: string,
): Promise<GrantDecision> {
  const own = (await grantsOf(ledger, [target])).get(target)!;
  const scope =
    kind === 'credential'
      ? scopeProblem(name, (await readCredentials(home)).get(name), parseAgentRef(target)!.name)
      : undefined;
  const person = kind === 'as' ? await currentPerson(ledger, name) : undefined;
  const currentAs = [...own.grants.values()].find((grant) => grant.kind === 'as');
  const current = own.grants.get(grantKey(kind, name));
  return decideGive({
    kind,
    name,
    target,
    actor,
    actorHolds: await actorHolds(ledger, actor, kind, name),
    ...(current ? { current } : {}),
    ...(person ? { person } : {}),
    ...(currentAs ? { currentAs } : {}),
    ...(scope ? { scope } : {}),
  });
}

/** The current agent a request names; a retired one gets nothing new. */
async function targetOf(ledger: Ledger, name: string, giving: boolean): Promise<string> {
  const agent = await ledger.agent(name);
  if (!agent) throw new AppError(`there's no person or process named "${name}"`);
  if (giving && agent.retiredAt !== null) {
    throw new RefusedError(`${agent.kind} ${agent.name} is retired: it gets no new grants`);
  }
  return agent.ref;
}

/** The copies a grant change shows on: the agent's, and a person's processes running as it. */
async function copiesOf(ledger: Ledger, target: string, kind: GrantKind): Promise<string[]> {
  const person = target.startsWith('person:') && kind !== 'as' ? target.slice(7) : undefined;
  return [target, ...(person ? await runningAs(ledger, person) : [])];
}

/** `antctl grant <agent> credential|site|as <name>` (FR-03.18, FR-03.19, FR-05.12, FR-07.05). */
export async function giveGrant(deps: GrantDeps, request: GrantRequestIn): Promise<GrantChanged> {
  const { ledger } = deps;
  const kind = checkGrant(request.kind, request.name);
  const target = await targetOf(ledger, request.agent, true);
  const actor = limitActor(ledger.verifiedCaller);
  const decision = await decideFor(ledger, deps.home, actor, target, kind, request.name);
  if (decision.kind === 'same')
    return { agent: target, same: true, rows: [], ended: [], recorded: [] };
  if (decision.kind === 'refused') {
    await refuse(
      ledger,
      { agent: target, kind, name: request.name, attempted: 'grant' },
      decision.why,
    );
  }
  const rows = await ledger.writeGrants([
    {
      type: GRANT_EVENTS.given,
      body: { agent: target, kind, name: request.name, giver: actor as Setter },
    },
  ]);
  const recorded = await writeCopies(ledger, deps.home, await copiesOf(ledger, target, kind));
  return { agent: target, rows, ended: [], recorded };
}

/**
 * `antctl revoke <agent> credential|site|as <name>` (FR-03.20, FR-07.12): by its giver, or you;
 * the runs holding it end `revoked`.
 */
export async function revokeGrant(deps: GrantDeps, request: GrantRequestIn): Promise<GrantChanged> {
  const { ledger } = deps;
  const kind = checkGrant(request.kind, request.name);
  const target = await targetOf(ledger, request.agent, false);
  const actor = limitActor(ledger.verifiedCaller);
  const current = (await grantsOf(ledger, [target]))
    .get(target)!
    .grants.get(grantKey(kind, request.name));
  const decision = decideRevoke(actor, current);
  if (decision.kind === 'same')
    return { agent: target, same: true, rows: [], ended: [], recorded: [] };
  if (decision.kind === 'refused') {
    await refuse(
      ledger,
      { agent: target, kind, name: request.name, attempted: 'revoke' },
      decision.why,
    );
  }
  // Whose runs hold it: the agent's, and for a person's credential or site, its processes' that
  // hold it only through the person. Worked out before the row, while they still hold it.
  const holders = [target];
  if (target.startsWith('person:') && kind !== 'as') {
    for (const process of await runningAs(ledger, target.slice(7))) {
      const holding = await holds(ledger, process);
      if (!holding.own.some((grant) => grant.kind === kind && grant.name === request.name)) {
        holders.push(process);
      }
    }
  }
  const rows = await ledger.writeGrants([
    {
      type: GRANT_EVENTS.revoked,
      body: { agent: target, kind, name: request.name, by: actor as Setter, giver: current!.giver },
    },
  ]);
  const ended = await endHoldingRuns(
    deps,
    holders,
    `${grantText(kind, request.name)} was taken back from ${target}`,
  );
  const recorded = await writeCopies(ledger, deps.home, await copiesOf(ledger, target, kind));
  return { agent: target, rows, ended, recorded };
}

/**
 * Ends every running run of `agents` (FR-03.20, FR-07.12): its agent process is stopped with
 * everything it started, its tokens end, and it ends `revoked`; a task it has moves as the runner
 * would move it after that end. The caller's own run isn't stopped from inside itself: its tokens
 * end and it's ended, so its next call is refused. Returns the runs ended.
 */
export async function endHoldingRuns(
  deps: GrantDeps,
  agents: readonly string[],
  why: string,
): Promise<string[]> {
  const core = deps.ledger.as(coreCaller());
  const alive = deps.isAlive ?? isAlive;
  const caller = deps.ledger.verifiedCaller;
  const own = caller.kind === 'run' ? caller.run : undefined;
  const ended: string[] = [];
  const runs: RunRow[] = (await core.runningRuns()).filter(
    (run) => run.agent !== null && agents.includes(run.agent),
  );
  for (const run of runs) {
    if (run.id !== own && run.process && (await alive(run.process))) {
      await killTree(run.process.pid, { group: process.platform !== 'win32' });
    }
    await core.revokeTokens(run.id, `run ended: revoked (${why})`);
    try {
      await core.endRun(run.id, {
        reason: 'revoked',
        task: await endTask(core, run, 'revoked', { interruptionsInARow: 0 }),
        detail: { why },
      });
    } catch (error) {
      // Another command ended it meanwhile.
      if (error instanceof RefusedError) continue;
      throw error;
    }
    ended.push(run.id);
  }
  return ended;
}

/** Grants asked for at creation, as typed. */
export interface CreationGrants {
  credentials?: readonly string[];
  sites?: readonly string[];
  /** For a process: the person it runs as. */
  as?: string;
}

/** The grants a new agent starts with, each a `grant.given` event. */
export interface StartingGrants {
  events: (target: string) => HistoryEvent[];
}

/**
 * Checks the grants a creation asks for (FR-03.19, FR-14.07, FR-14.08): a creation gets only
 * grants its creator holds (you can give any), running as a person only from you, that person or
 * its creator, and nothing outside `credentials.toml`'s scope. Each refusal is recorded.
 */
export async function startingGrants(
  ledger: Ledger,
  home: string,
  kind: AgentKind,
  name: string,
  asked: CreationGrants,
  /** Persons being added with it, which it may run as. */
  adding: ReadonlySet<string> = new Set(),
): Promise<StartingGrants> {
  const wanted: [GrantKind, string][] = [
    ...(asked.credentials ?? []).map((one) => ['credential', one] as [GrantKind, string]),
    ...(asked.sites ?? []).map((one) => ['site', one] as [GrantKind, string]),
    ...(asked.as === undefined ? [] : [['as', asked.as] as [GrantKind, string]]),
  ];
  if (wanted.length === 0) return { events: () => [] };
  if (asked.as !== undefined && kind !== 'process') {
    throw new UsageError('--as is for a process: a person runs as itself');
  }
  const actor = limitActor(ledger.verifiedCaller);
  const target = `${kind}:${name}`;
  const credentials = await readCredentials(home);
  const holding = actor !== null && actor !== 'you' ? await holds(ledger, actor) : undefined;
  const seen = new Set<string>();
  for (const [grant, value] of wanted) {
    checkGrant(grant, value);
    if (seen.has(grantKey(grant, value))) continue;
    seen.add(grantKey(grant, value));
    const person =
      grant !== 'as'
        ? undefined
        : adding.has(value)
          ? { ref: `person:${value}`, creator: actor ?? 'you' }
          : await currentPerson(ledger, value);
    const scope =
      grant === 'credential' ? scopeProblem(value, credentials.get(value), name) : undefined;
    const decision = decideGive({
      kind: grant,
      name: value,
      target,
      actor,
      actorHolds: holding !== undefined && holdsGrant(holding, grant, value),
      ...(person ? { person } : {}),
      ...(scope ? { scope } : {}),
    });
    if (decision.kind === 'refused') {
      await refuse(
        ledger,
        { agent: target, kind: grant, name: value, attempted: `create ${kind} ${name}` },
        decision.why,
      );
    }
  }
  return {
    events: (ref) =>
      [...seen].map((key) => {
        const at = key.indexOf(':');
        return {
          type: GRANT_EVENTS.given,
          body: {
            agent: ref,
            kind: key.slice(0, at),
            name: key.slice(at + 1),
            giver: actor as Setter,
          },
        };
      }),
  };
}
