import type { AgentRef } from '../agents/names.js';
import { RUN_TOKEN_ENV } from '../name.js';

/**
 * The kinds of run (ADR-0023 point 6, FR-09.24): a task's run, a person's wake run, a process's
 * run, a `desk` session acting as you, a lane's test task, and a flow's `cmd` step (`command`, on
 * the lane `cmd/local`, P26 point 7). Only the harness starts runs.
 */
export const RUN_KINDS = ['task', 'wake', 'process', 'desk', 'check', 'command'] as const;
export type RunKind = (typeof RUN_KINDS)[number];

/** A run's identity, from its verified token (ADR-0023). */
export interface RunIdentity {
  run: string;
  /** Its task; none for a `wake` or `desk` run. */
  task: string | null;
  runKind: RunKind;
  turn: number;
  /**
   * Its agent: `person:<name>`, `process:<name>` or `bare`; none (absent or null) for a `check` or
   * `desk` run.
   */
  agent?: AgentRef | null;
  /** Its writing counts as outside content (ADR-0018, P08 point 0.5): `origin: external`. */
  external?: boolean;
}

/**
 * Who is calling (ADR-0023, ADR-0006). Without a run token the caller is `local`: you, in your
 * terminal or the main session; a `desk` run's calls are yours too, with the desk run beside them
 * for its usage. A call without a token is `unchecked` until the ledger opens: from inside a run's
 * process tree it's that run's call (P05 point 0.2). `owner` is you after the typed confirmation
 * in your own terminal (ADR-0009 §8), or on your word through the agent tool's session that acts
 * for you (P44 point 1; `through` names it). `core` is the harness itself (the file-history recorder,
 * bookkeeping); `outside` is a change to your colony that no run accounts for (ADR-0029). With a
 * run token the caller is `token` until the ledger checks the token and makes it a `run`; an
 * unknown or revoked token is refused there, never taken as you.
 */
export type Caller = Readonly<
  | { kind: 'local'; desk?: string; unchecked?: true }
  | { kind: 'owner'; name: string; through?: ThroughSession }
  | { kind: 'core' }
  | { kind: 'outside' }
  | { kind: 'token'; token: string }
  | ({ kind: 'run' } & RunIdentity & { agent: AgentRef | null })
>;

/** The agent tool's session an owner's change was given through (P44 point 1). */
export interface ThroughSession {
  session: string;
  tool: string;
}

/**
 * Every identity handed out by this module. The ledger accepts only these, so a write can't carry
 * an identity someone typed in, or none at all.
 */
const issued = new WeakSet<object>();

function issue(caller: Caller): Caller {
  const frozen = Object.freeze({ ...caller });
  issued.add(frozen);
  return frozen;
}

/** True for an identity this module handed out. */
export function isIssuedCaller(value: unknown): value is Caller {
  return typeof value === 'object' && value !== null && issued.has(value);
}

/**
 * The caller from the environment: a run token makes it a run's, to be checked by the ledger; no
 * token makes it you, unless the ledger finds a run's agent process among this one's parents.
 */
export function resolveCaller(env: NodeJS.ProcessEnv): Caller {
  const token = env[RUN_TOKEN_ENV];
  if (!token) return issue({ kind: 'local', unchecked: true });
  return issue({ kind: 'token', token });
}

/** You, once you typed the confirmation's code in your own terminal (ADR-0009 §8, ADR-0006). */
export function ownerCaller(name: string, through?: ThroughSession): Caller {
  return issue(through === undefined ? { kind: 'owner', name } : { kind: 'owner', name, through });
}

/** You; with `desk`, through that `desk` run (ADR-0006, ADR-0023 point 4). */
export function localCaller(desk?: string): Caller {
  return issue(desk === undefined ? { kind: 'local' } : { kind: 'local', desk });
}

/** The harness itself, for what it records on its own (ADR-0006). */
export function coreCaller(): Caller {
  return issue({ kind: 'core' });
}

/** A change to your colony that no run accounts for (ADR-0029). */
export function outsideCaller(): Caller {
  return issue({ kind: 'outside' });
}

/** A run, once its token is verified (by the ledger) or when the harness writes for it. */
export function runCaller(identity: RunIdentity): Caller {
  return issue({
    kind: 'run',
    run: identity.run,
    task: identity.task,
    runKind: identity.runKind,
    turn: identity.turn,
    agent: identity.agent ?? null,
    ...(identity.external === true ? { external: true } : {}),
  });
}

/** The actor recorded on rows a caller writes (ADR-0006). */
export function actorOf(caller: Caller): string {
  switch (caller.kind) {
    case 'run':
      return `run:${caller.run}`;
    case 'owner':
      return `owner:${caller.name}`;
    case 'token':
      return 'unverified';
    default:
      return caller.kind;
  }
}
