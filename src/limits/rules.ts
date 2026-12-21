// Who may change a limit (FR-03.01, FR-03.05–FR-03.07, ADR-0009 §3; P05 point 0.8), as one pure
// function over what the ledger says. Whoever may set limits on an agent (its creator, or you;
// for a project, whoever added it, or you) may set a key or tighten it, and the agent itself may
// tighten its own. Loosening or removing needs the key's current setter, or you, and never the
// limited agent itself; when the setter is you, it needs your typed confirmation. A run can't
// leave a creation looser than its creator (FR-03.06).
import type { CreatorRef } from '../agents/names.js';
import { atMost, keyInherit, keyNotSelf, sameLimit, type LimitValue } from './keys.js';

/** Who set a limit: you, or a person or process. */
export type Setter = CreatorRef;

/** Who is changing it: you, an agent's run, or a run acting for no person or process. */
export type Actor = Setter | null;

export interface LimitTarget {
  /** `person:<name>`, `process:<name>` or `project:<name>`. */
  ref: string;
  /** Its creator, or whoever added the project. */
  owner: CreatorRef;
}

export interface ChangeRequest {
  key: string;
  target: LimitTarget;
  actor: Actor;
  /** The limit now, and who set it. */
  current?: { value: LimitValue; setter: Setter };
  /** The value asked for; undefined removes the key. */
  next?: LimitValue;
  /**
   * The least tight value the target may have under its creator's own limit (what a creation
   * gets of it), when the creator is an agent with that key set.
   */
  bound?: { value: LimitValue; on: string };
}

export type Decision =
  | { kind: 'same' }
  | { kind: 'refused'; why: string }
  | { kind: 'allowed'; loosening: boolean; confirm: boolean };

/** How a setter reads in messages. */
export function setterText(setter: Setter): string {
  return setter === 'you' ? 'you' : setter;
}

/** Decides whether `request.actor` may make the change, and whether it needs your confirmation. */
export function decide(request: ChangeRequest): Decision {
  const { key, target, actor, current, next } = request;
  // The creator's choice (`proposals_to`): never the limited agent's own to set or remove.
  if (actor !== null && actor === target.ref && keyNotSelf(key)) {
    return {
      kind: 'refused',
      why: `${actor} can't ${next === undefined ? 'remove' : 'set'} its own ${key}: it's its creator's choice (FR-03.03)`,
    };
  }
  if (next === undefined ? current === undefined : sameLimit(key, next, current?.value)) {
    return { kind: 'same' };
  }
  if (actor === null) {
    return { kind: 'refused', why: 'a run acting for no person or process sets no limits' };
  }
  const loosening =
    current !== undefined && (next === undefined || !atMost(key, next, current.value));
  const self = actor === target.ref;
  const you = actor === 'you';
  if (loosening) {
    if (self) {
      return {
        kind: 'refused',
        why: `${actor} can't ${next === undefined ? 'remove' : 'loosen'} its own limit (FR-03.05)`,
      };
    }
    if (!you && actor !== current.setter) {
      return {
        kind: 'refused',
        why: `only the one who set ${key} (${setterText(current.setter)}) or you may ${next === undefined ? 'remove' : 'loosen'} it`,
      };
    }
  } else if (!you && !self && actor !== target.owner && actor !== current?.setter) {
    return {
      kind: 'refused',
      why: `only ${target.ref}'s ${target.ref.startsWith('project:') ? 'adder' : 'creator'} (${setterText(target.owner)}), ${target.ref.startsWith('project:') ? '' : 'itself, '}or you may set its limits`,
    };
  }
  // A run can't leave a creation looser than its creator (FR-03.06, ADR-0009 §3).
  const bound = request.bound;
  if (!you && bound && keyInherit(key) !== 'tree' && !atMost(key, next, bound.value)) {
    return {
      kind: 'refused',
      why: `that leaves ${target.ref} looser than ${bound.on}, which created it (FR-03.06)`,
    };
  }
  return { kind: 'allowed', loosening, confirm: loosening && current.setter === 'you' };
}
