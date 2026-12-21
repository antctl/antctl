// Who may give or take back a grant (FR-03.19, FR-03.20, FR-01.09, FR-05.12, FR-07.05, ADR-0012
// §3; P05 point 0.11), as pure functions over what the ledger says. A credential or a site's login
// is given by you or by an agent that holds it; running as a person by you, that person or its
// creator, and only to a process. Nobody grants itself anything. A grant is taken back by whoever
// gave it, or you.
import type { CreatorRef } from '../agents/names.js';
import type { Actor } from '../limits/rules.js';
import { giverText, grantText, type GrantEntry, type GrantKind } from './grants.js';

export interface GrantRequest {
  kind: GrantKind;
  name: string;
  /** The agent receiving it: `person:<name>` or `process:<name>`. */
  target: string;
  actor: Actor;
  /** The actor holds this credential or site itself (ignored for `as`). */
  actorHolds: boolean;
  /** The target holds this grant already. */
  current?: GrantEntry;
  /** For `as`: the person, and who created it; undefined when there's no current person. */
  person?: { ref: string; creator: CreatorRef };
  /** For `as`: the process's current `as` grant, if any. */
  currentAs?: GrantEntry;
  /** Why `credentials.toml` doesn't let the target have it, if it doesn't. */
  scope?: string;
}

export type GrantDecision =
  { kind: 'same' } | { kind: 'refused'; why: string } | { kind: 'allowed' };

/** Decides whether `request.actor` may give the grant. */
export function decideGive(request: GrantRequest): GrantDecision {
  const { kind, name, target, actor } = request;
  const what = grantText(kind, name);
  if (actor === null) {
    return { kind: 'refused', why: 'a run acting for no person or process gives no grants' };
  }
  if (actor === target) {
    return { kind: 'refused', why: `${actor} can't grant itself anything (FR-03.19)` };
  }
  if (request.current) return { kind: 'same' };
  if (request.scope) return { kind: 'refused', why: request.scope };
  if (kind === 'as') {
    if (!target.startsWith('process:')) {
      return { kind: 'refused', why: 'running as a person is given only to a process (FR-01.09)' };
    }
    const person = request.person;
    if (!person) return { kind: 'refused', why: `there's no current person named "${name}"` };
    if (actor !== 'you' && actor !== person.ref && actor !== person.creator) {
      return {
        kind: 'refused',
        why: `only you, ${person.ref} or its creator (${giverText(person.creator)}) may let a process run as ${name} (FR-01.09)`,
      };
    }
    if (request.currentAs) {
      return {
        kind: 'refused',
        why: `${target} runs as ${request.currentAs.name} already (given by ${giverText(request.currentAs.giver)})`,
      };
    }
    return { kind: 'allowed' };
  }
  if (actor !== 'you' && !request.actorHolds) {
    return {
      kind: 'refused',
      why: `${actor} doesn't hold ${what}, so it can't give it (FR-03.19)`,
    };
  }
  return { kind: 'allowed' };
}

/** Decides whether `actor` may take back `current` (FR-03.20): its giver, or you. */
export function decideRevoke(actor: Actor, current: GrantEntry | undefined): GrantDecision {
  if (current === undefined) return { kind: 'same' };
  if (actor === null) {
    return { kind: 'refused', why: 'a run acting for no person or process takes back no grants' };
  }
  if (actor !== 'you' && actor !== current.giver) {
    return {
      kind: 'refused',
      why: `only the one who gave ${grantText(current.kind, current.name)} (${giverText(current.giver)}) or you may take it back`,
    };
  }
  return { kind: 'allowed' };
}
