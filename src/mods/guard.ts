// What keeps a part from loading besides its manifest (P05 point 0.15): the core commands can't be
// overridden (FR-04.20, ADR-0010 point 2), and `can_create_mods` holds at load time (FR-04.21,
// FR-03.12, ADR-0010 point 4). Each part that isn't loaded for one of these reasons is recorded
// once per version as a `mod.refused` row, addressed to whoever set the limit, or to you.
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { parseAgentRef } from '../agents/names.js';
import { grantsOf } from '../grants/grants.js';
import { isLeftOut, recordFolder } from '../history/recorder.js';
import type { FileAuthor, Ledger } from '../ledger/ledger.js';
import { limitsOf, type LimitEntry } from '../limits/limits.js';
import { setterText, type Setter } from '../limits/rules.js';
import { COMMAND } from '../name.js';
import type { Kind } from './kinds.js';

/**
 * The commands that handle identity, limits, grants, credentials, the ledger, file history and
 * reports (ADR-0010 point 2, P05 point 0.15): always the app's own. `COMMANDS` stays static, so a
 * command part never replaces them; one with their name isn't loaded at all.
 */
export const CORE_COMMANDS: ReadonlySet<string> = new Set([
  'limit',
  'grant',
  'revoke',
  'credential',
  'create',
  'retire',
  'ledger',
  'history',
  'report',
]);

/** What the guard looks at in a part with a valid manifest. */
export interface GuardedPart {
  kind: Kind;
  name: string;
  dir: string;
  overrides?: string;
}

/** Why a command part can't load because it takes a core command's place, if it does. */
export function coreRefusal(part: GuardedPart): string | undefined {
  if (part.kind !== 'command') return undefined;
  const core = [part.name, part.overrides].find((name) => name && CORE_COMMANDS.has(name));
  if (core === undefined) return undefined;
  const how = core === part.name ? 'is named like' : 'overrides';
  return `it ${how} \`${COMMAND} ${core}\`, a core command that is always the built-in one (FR-04.20)`;
}

/** Decides, for a part in your colony or a project, whether it loads; undefined when it does. */
export interface PartGuard {
  notLoaded(part: GuardedPart): Promise<string | undefined>;
  /**
   * Forgets what it decided, for one part's folder or all, so the next load decides again: after a
   * modification changed, or a part was switched off (ADR-0010 points 3 and 8).
   */
  forget?(dir?: string): void;
}

/** Every file in `dir`, relative to `home` with forward slashes; dot-folders included. */
export function partFiles(home: string, dir: string): string[] {
  const out: string[] = [];
  const walk = (folder: string): void => {
    let entries;
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) out.push(path.relative(home, abs).split(path.sep).join('/'));
    }
  };
  walk(dir);
  return out.filter((file) => !file.startsWith('..') && !isLeftOut(file)).sort();
}

/** A run's change made while its agent's `can_create_mods` was false. */
interface Barred {
  file: string;
  author: FileAuthor;
  run: string;
  agent: string;
  /** The agent the limit is set on: the run's agent, or the person a process ran as. */
  target: string;
  limit: LimitEntry;
}

/**
 * The `can_create_mods = false` that held for `agent` at `at`, its own or, for a process running
 * as a person then, that person's (ADR-0009 §4).
 */
async function barredAt(
  ledger: Ledger,
  agent: string,
  at: string,
): Promise<{ target: string; limit: LimitEntry } | undefined> {
  const targets = [agent];
  if (parseAgentRef(agent)?.kind === 'process') {
    const held = (await grantsOf(ledger, [agent], at)).get(agent)!;
    const as = [...held.grants.values()].find((grant) => grant.kind === 'as');
    if (as) targets.push(`person:${as.name}`);
  }
  const limits = await limitsOf(ledger, targets, at);
  for (const target of targets) {
    const limit = limits.get(target)!.get('can_create_mods');
    if (limit && limit.value === false) return { target, limit };
  }
  return undefined;
}

/**
 * The guard over your colony's file history (ADR-0010 point 4): it records your colony first, once,
 * then reads who last changed each file of a part. A change a run made while its agent's
 * `can_create_mods` was false keeps the part from loading, unless a change of yours to the part
 * came after it. Decisions are kept for the guard's life, one command. A `readOnly` guard decides
 * the same from what is recorded already, and records nothing.
 */
export class LedgerGuard implements PartGuard {
  private recorded: Promise<unknown> | undefined;
  private readonly decided = new Map<string, Promise<string | undefined>>();

  constructor(
    private readonly ledger: Ledger,
    private readonly home: string,
    private readonly options: { readOnly?: boolean } = {},
  ) {}

  forget(dir?: string): void {
    if (dir === undefined) {
      this.decided.clear();
      this.recorded = undefined;
    } else {
      this.decided.delete(dir);
    }
  }

  notLoaded(part: GuardedPart): Promise<string | undefined> {
    let decision = this.decided.get(part.dir);
    if (!decision) {
      decision = this.decide(part);
      this.decided.set(part.dir, decision);
    }
    return decision;
  }

  private async decide(part: GuardedPart): Promise<string | undefined> {
    if (!this.options.readOnly) {
      this.recorded ??= recordFolder(this.ledger, this.home);
      await this.recorded;
    }
    const files = partFiles(this.home, part.dir);
    const authors: { file: string; author: FileAuthor }[] = [];
    for (const file of files) {
      const author = await this.ledger.fileAuthor(file);
      if (author) authors.push({ file, author });
    }
    const where = path.relative(this.home, part.dir).split(path.sep).join('/');
    // The part's version: the latest change of each of its files.
    const version = authors.map(({ author }) => author.row).join(',');
    const core = coreRefusal(part);
    if (core !== undefined) {
      await this.refused({
        part: where,
        kind: part.kind,
        name: part.name,
        why: 'core',
        version,
        to: 'you',
        text: core,
      });
      return core;
    }
    const yours = authors
      .filter(({ author }) => author.text === 'yours')
      .map(({ author }) => author.at)
      .sort()
      .at(-1);
    const barred = await this.barred(authors, yours);
    if (!barred) return this.switchedOff(where, version);
    const to: Setter = barred.limit.setter;
    const text =
      `${barred.file} was last changed by run:${barred.run} of ${barred.agent}, whose ` +
      `can_create_mods was false then` +
      (barred.target === barred.agent ? '' : ` (on ${barred.target}, which it ran as)`) +
      ` (set by ${setterText(to)}) (FR-04.21); a change of yours to the part makes it load`;
    await this.refused({
      part: where,
      kind: part.kind,
      name: part.name,
      why: 'can_create_mods',
      version,
      file: barred.file,
      change: barred.author.row,
      run: barred.run,
      agent: barred.agent,
      target: barred.target,
      limit: barred.limit.row,
      to,
      text,
    });
    return text;
  }

  /** Records a part that isn't loaded, unless this guard only reads. */
  private async refused(row: Parameters<Ledger['recordModRefusal']>[0]): Promise<void> {
    if (!this.options.readOnly) await this.ledger.recordModRefusal(row);
  }

  /**
   * Why a part switched off for failing stays off (FR-04.16, ADR-0010 point 8): until a change to
   * its files gives it a new version.
   */
  private async switchedOff(where: string, version: string): Promise<string | undefined> {
    const off = await this.ledger.rolledBack(where);
    const body = (off?.body ?? {}) as { version?: unknown; why?: unknown };
    if (!off || body.version !== version) return undefined;
    return `switched off: ${String(body.why ?? 'it failed')} (FR-04.16); a change to its files loads it again`;
  }

  /** The newest run's change made under `can_create_mods = false` after your last one, if any. */
  private async barred(
    authors: readonly { file: string; author: FileAuthor }[],
    yours: string | undefined,
  ): Promise<Barred | undefined> {
    const byRuns = authors
      .filter(({ author }) => author.runs.length > 0 && (yours === undefined || author.at > yours))
      .sort((a, b) => (a.author.at < b.author.at ? 1 : -1));
    for (const { file, author } of byRuns) {
      for (const run of author.runs) {
        const agent = (await this.ledger.run(run))?.agent;
        if (!agent || parseAgentRef(agent) === undefined) continue;
        const found = await barredAt(this.ledger, agent, author.at);
        if (found) return { file, author, run, agent, ...found };
      }
    }
    return undefined;
  }
}
