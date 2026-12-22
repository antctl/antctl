// Agent names and references (DESIGN A2, A9; FR-14.06, FR-14.12; P05 point 0.1). Persons and
// processes share one namespace, since `limit`, `grant`, `retire` and `status` name an agent without
// saying which kind. A name used once, a retired one included, is never used again.

/** The kinds of agent you create (DESIGN A2). */
export const AGENT_KINDS = ['person', 'process'] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

/**
 * A run's agent as rows record it: `person:<name>`, `process:<name>`, or `bare` for a bare lane
 * (ADR-0023). A check or a desk run has none.
 */
export type AgentRef = `${AgentKind}:${string}` | 'bare';

/** Who created an agent or added a project: an agent, or you. */
export type CreatorRef = `${AgentKind}:${string}` | 'you';

/** The longest agent or project name. */
export const MAX_NAME_LENGTH = 40;

/** Names that mean something else in the ledger or on the command line. */
const RESERVED = new Set(['you', 'local', 'core', 'outside', 'bare', 'everyone']);

const NAME = /^[a-z][a-z0-9-]*$/;

/** Why `name` can't be an agent's name, or undefined when it can (point 0.1). */
export function badName(name: string): string | undefined {
  if (typeof name !== 'string' || name === '') return 'a name is needed';
  if (name.startsWith('_')) return 'a name starting with "_" is kept for the harness';
  if (!NAME.test(name)) {
    return 'a name is lowercase letters, digits and "-", starting with a letter';
  }
  if (name.length > MAX_NAME_LENGTH) return `a name is at most ${MAX_NAME_LENGTH} characters`;
  if (name === 'everyone') return '"everyone" means every agent, so it can\'t be a name';
  if (RESERVED.has(name)) return `"${name}" is a name the ledger uses itself`;
  return undefined;
}

/** `person:<name>` or `process:<name>`. */
export function agentRef(kind: AgentKind, name: string): `${AgentKind}:${string}` {
  return `${kind}:${name}`;
}

/** The kind and name in `ref`; undefined for `bare`, `you` or anything else. */
export function parseAgentRef(ref: string): { kind: AgentKind; name: string } | undefined {
  const match = /^(person|process):(.+)$/.exec(ref);
  return match ? { kind: match[1] as AgentKind, name: match[2]! } : undefined;
}

/** True for `person:<name>`, `process:<name>` or `bare`. */
export function isAgentRef(value: unknown): value is AgentRef {
  return typeof value === 'string' && (value === 'bare' || parseAgentRef(value) !== undefined);
}
