// Modification upkeep (FR-04.13, FR-04.14, FR-04.16, FR-04.22; ADR-0010 points 3, 5, 8 and 9;
// P11 point 0.12). Every call to a part is counted in bookkeeping: calls, failures, strikes and the
// last error. A part from your colony or a project gets a strike for each call that ends `threw`,
// `bad-result` or `timeout` (never `unavailable`, `cut-off` or `not-found`); a success clears its
// strikes. At `[modifications] rollback_after` strikes in a row, or at once when its module fails
// to load in the host, it's switched off: a `mod.rolled-back` row with its errors, its maker told
// (the agent whose run last changed its files, woken, or you), the loader's guard keeping it out
// until a change to its files, and the next part in the lookup order used. Tasks of persons whose
// ability was switched off wait in `awaiting-assigner` with the reason. Built-in parts are only
// counted: they're never switched off, and the daemon backs off the ones it calls on a schedule.
import path from 'node:path';
import { loadAgents } from '../agents/load.js';
import { parseAgentRef } from '../agents/names.js';
import type { ErrorCode } from '../host/protocol.js';
import { partKey, type ModHost, type PartOutcome } from '../host/client.js';
import { readLanes } from '../lanes/lanes-file.js';
import type { HistoryRow, Ledger, Recipient } from '../ledger/ledger.js';
import { partFiles } from './guard.js';
import { layerLabel, type LoadedPart, type PartsLoader } from './loader.js';

/** The error codes that are a part's own failure (ADR-0010 point 8). */
export const STRIKE_CODES: readonly ErrorCode[] = ['threw', 'bad-result', 'timeout'];

/** The most errors a `mod.rolled-back` row keeps. */
const KEPT_ERRORS = 5;

/** One part's counters, kept in bookkeeping (ADR-0010 point 8). */
export interface PartBook {
  /** `<kind>/<name>`, where it comes from, and its folder from yours (or the app's). */
  key: string;
  layer: string;
  where: string;
  calls: number;
  failures: number;
  /** Failures of its own in a row; a success clears them. */
  strikes: number;
  /** The errors of the strikes in a row, the latest last. */
  errors: string[];
  lastError: string | null;
  lastAt: string | null;
}

/** The bookkeeping cursors holding the parts' counters. */
export const BOOK_PREFIX = 'mod:';

/** A part's folder as your colony names it, or `built-in/<kind>/<name>` for the app's own. */
export function partWhere(home: string, part: LoadedPart): string {
  if (part.layer.kind === 'built-in') return `built-in/${partKey(part)}`;
  return path.relative(home, part.dir).split(path.sep).join('/');
}

/** A part's counters from bookkeeping, or fresh ones. */
export async function readBook(ledger: Ledger, home: string, part: LoadedPart): Promise<PartBook> {
  const where = partWhere(home, part);
  const fresh: PartBook = {
    key: partKey(part),
    layer: layerLabel(part.layer),
    where,
    calls: 0,
    failures: 0,
    strikes: 0,
    errors: [],
    lastError: null,
    lastAt: null,
  };
  const saved = await ledger.cursor(`${BOOK_PREFIX}${where}`);
  if (saved === undefined) return fresh;
  try {
    return { ...fresh, ...(JSON.parse(saved) as Partial<PartBook>), where };
  } catch {
    return fresh;
  }
}

/** Every part's counters in bookkeeping, by its folder. */
export async function readBooks(ledger: Ledger): Promise<Map<string, PartBook>> {
  const out = new Map<string, PartBook>();
  for (const [name, text] of await ledger.cursorsWithPrefix(BOOK_PREFIX)) {
    try {
      out.set(name.slice(BOOK_PREFIX.length), JSON.parse(text) as PartBook);
    } catch {
      // A book that doesn't read starts again at its part's next call.
    }
  }
  return out;
}

export interface UpkeepDeps {
  /** The ledger as the harness. */
  ledger: Ledger;
  home: string;
  loader: PartsLoader;
  /** `[modifications] rollback_after`. */
  rollbackAfter: () => number;
  log?: (line: string) => void;
}

/** Who made a part: the agent whose run last changed one of its files, or you (ADR-0010 point 8). */
async function makerOf(ledger: Ledger, home: string, dir: string): Promise<Recipient> {
  let latest: { at: string; runs: string[] } | undefined;
  for (const file of partFiles(home, dir)) {
    const author = await ledger.fileAuthor(file);
    if (author && (latest === undefined || author.at > latest.at)) latest = author;
  }
  for (const run of latest?.runs ?? []) {
    const agent = (await ledger.run(run))?.agent;
    const ref = agent ? parseAgentRef(agent) : undefined;
    if (ref) return `${ref.kind}:${ref.name}`;
  }
  return 'you';
}

/** The version of a part's files: the latest file-history row of each, as the guard reads it. */
async function versionOf(ledger: Ledger, home: string, dir: string): Promise<string> {
  const rows: string[] = [];
  for (const file of partFiles(home, dir)) {
    const author = await ledger.fileAuthor(file);
    if (author) rows.push(author.row);
  }
  return rows.join(',');
}

/**
 * Switches `part` off (FR-04.16): a `mod.rolled-back` row and its maker told, once per version of
 * its files; the guard forgets it, so the next load passes over it to the next part in the lookup
 * order. A switched-off ability's persons' waiting tasks go to `awaiting-assigner` with the reason.
 * Never a built-in part (FR-04.22). Returns the row, or undefined when it was off already.
 */
export async function switchOff(
  deps: Pick<UpkeepDeps, 'ledger' | 'home' | 'loader' | 'log'>,
  part: LoadedPart,
  input: { why: string; errors: readonly string[]; strikes?: number },
): Promise<HistoryRow | undefined> {
  if (part.layer.kind === 'built-in') return undefined;
  const { ledger, home } = deps;
  const where = partWhere(home, part);
  const maker = await makerOf(ledger, home, part.dir);
  const row = await ledger.recordRollback(
    {
      part: where,
      kind: part.kind,
      name: part.manifest.name,
      layer: layerLabel(part.layer),
      version: await versionOf(ledger, home, part.dir),
      why: input.why,
      errors: input.errors.slice(-KEPT_ERRORS),
      ...(input.strikes === undefined ? {} : { strikes: input.strikes }),
      maker,
      text: `${partKey(part)} (${layerLabel(part.layer)}) was switched off: ${input.why}; the next part in the lookup order is used, and a change to its files loads it again`,
    },
    maker,
  );
  deps.loader.guard?.forget?.(part.dir);
  if (!row) return undefined;
  deps.log?.(`${partKey(part)} (${layerLabel(part.layer)}) switched off: ${input.why}`);
  if (part.kind === 'ability') await holdAbilityTasks(deps, part, input.why);
  return row;
}

/** The states a task waits in before a run; these go to `awaiting-assigner` (FR-04.16). */
const WAITING = ['queued', 'waiting-quota', 'blocked'] as const;

/** The waiting tasks of persons with a switched-off ability, to `awaiting-assigner` with why. */
async function holdAbilityTasks(
  deps: Pick<UpkeepDeps, 'ledger' | 'home' | 'loader' | 'log'>,
  part: LoadedPart,
  why: string,
): Promise<void> {
  const { ledger, home } = deps;
  const ability = part.manifest.overrides ?? part.manifest.name;
  const agents = await loadAgents({
    home,
    lanes: (await readLanes(home)).file,
    registry: await ledger.agents(),
    projects: new Set((await ledger.projects()).map((project) => project.name)),
    loader: deps.loader,
  });
  const holders = new Set<string>(
    agents
      .filter((agent) =>
        (agent.person?.abilities ?? agent.process?.abilities ?? []).includes(ability),
      )
      .map((agent) => agent.ref),
  );
  if (holders.size === 0) return;
  const cause = `its ability ${ability} was switched off: ${why}`;
  for (const task of await ledger.tasksIn(WAITING)) {
    if (task.owner === null || !holders.has(task.owner)) continue;
    try {
      await ledger.moveTask(task.id, 'awaiting-assigner', cause);
    } catch (error) {
      deps.log?.(
        `task ${task.id.slice(-8)} stays ${task.state}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

/**
 * Keeps every part's counters from the calls a host makes, and switches off the parts that fail
 * (ADR-0010 point 8). Writes in order, one at a time; `settled` waits for them.
 */
export class ModUpkeep {
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly deps: UpkeepDeps) {}

  /** Counts every call `host` makes from now on. */
  attach(host: ModHost): void {
    host.observer = (part, outcome) => {
      this.chain = this.chain
        .then(() => this.record(part, outcome))
        .catch((error: unknown) => {
          this.deps.log?.(
            `counting a call to ${partKey(part)} failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
    };
  }

  /** Resolves once every outcome told so far is written. */
  settled(): Promise<void> {
    return this.chain;
  }

  /** Counts one call to `part`, and switches it off when it has failed enough. */
  async record(part: LoadedPart, outcome: PartOutcome): Promise<void> {
    const { ledger, home } = this.deps;
    const book = await readBook(ledger, home, part);
    book.calls++;
    book.lastAt = new Date().toISOString();
    let off: { why: string } | undefined;
    if (outcome.ok) {
      book.strikes = 0;
      book.errors = [];
    } else if (outcome.code !== 'not-found') {
      book.failures++;
      book.lastError = `${outcome.code}: ${outcome.message}`;
      // Only the part's own failures, and only yours and your projects' parts (FR-04.22).
      if (part.layer.kind !== 'built-in') {
        if (outcome.loading) {
          book.errors = [...book.errors, outcome.message].slice(-KEPT_ERRORS);
          off = { why: `its module failed to load in the modification host: ${outcome.message}` };
        } else if (STRIKE_CODES.includes(outcome.code)) {
          book.strikes++;
          book.errors = [...book.errors, outcome.message].slice(-KEPT_ERRORS);
          const after = this.deps.rollbackAfter();
          if (book.strikes >= after) {
            off = { why: `it failed or hung on ${book.strikes} calls in a row` };
          }
        }
      }
    }
    const errors = book.errors;
    if (off) {
      book.strikes = 0;
      book.errors = [];
    }
    await ledger.setCursor(`${BOOK_PREFIX}${book.where}`, JSON.stringify(book));
    if (off) {
      await switchOff(this.deps, part, {
        why: off.why,
        errors,
        strikes: errors.length,
      });
    }
  }
}
