// What the check-up keeps in the ledger: its list (one bookkeeping cursor) and your answers. Light
// on imports, since `status`, `here` and the daemon's reads only count.
import { coreCaller } from '../cli/caller.js';
import { CHECKUP_EVENTS, type Ledger } from '../ledger/ledger.js';
import type { Settings } from '../settings/settings.js';
import type { KnownLane, Suggestion, ToolFacts } from './find.js';

const CURSOR = 'checkup';

export interface CheckupState {
  /** When everything was last looked over. */
  at?: string;
  /** When the tools were last asked for their models. */
  asked?: string;
  /** The checked files as they were then: a change only takes suggestions away. */
  files: string;
  /** The models of lanes.toml then. */
  names: string[];
  known: Record<string, KnownLane>;
  offered: Record<string, string[]>;
  tools: Record<string, ToolFacts>;
  list: Suggestion[];
}

const emptyState = (): CheckupState => ({
  files: '',
  names: [],
  known: {},
  offered: {},
  tools: {},
  list: [],
});

export async function readState(ledger: Ledger): Promise<CheckupState> {
  try {
    const raw = await ledger.cursor(CURSOR);
    return raw === undefined ? emptyState() : { ...emptyState(), ...(JSON.parse(raw) as object) };
  } catch {
    return emptyState();
  }
}

export async function writeState(ledger: Ledger, state: CheckupState): Promise<void> {
  await ledger.as(coreCaller()).setCursor(CURSOR, JSON.stringify(state));
}

/** One key a yes changed. */
export interface Change {
  file: string;
  path: (string | number)[];
  before: unknown;
  after: unknown;
  /** For a key of a flow's step: which step (`stepKey`), wherever it stands later. */
  step?: string;
}

/** Your yes, no or undo to one suggestion, as history holds it. */
export interface Answered {
  id: string;
  answer: 'yes' | 'no' | 'undone';
  kind: string;
  sig: string;
  title: string;
  at: string;
  /** Per file, each key with its value before and after; null for a key that wasn't there. */
  changes?: Change[];
  /** For added models: their names, and the blocks written for them and their plans. */
  added?: { label: string; lanes: Record<string, string>; pools: Record<string, string> };
}

/** The last answer to each suggestion. */
export async function answers(ledger: Ledger): Promise<Map<string, Answered>> {
  const out = new Map<string, Answered>();
  for (const row of await ledger.history({ type: CHECKUP_EVENTS.answered })) {
    const body = row.body as unknown as Omit<Answered, 'at'>;
    out.set(body.id, { ...body, at: row.at });
  }
  return out;
}

/** The list without what you said no to and what you took back, while that rests on the same. */
export function visible(
  list: readonly Suggestion[],
  answered: ReadonlyMap<string, Answered>,
  jobs: number,
): Suggestion[] {
  return list.filter((one) => {
    const said = answered.get(one.id);
    if (!said || said.answer === 'yes') return true;
    // A measured one is asked again after as many more jobs as it took at first.
    if (one.kind === 'fails' || one.kind === 'cheaper') {
      return Number(one.sig) >= Number(said.sig) + jobs;
    }
    return one.sig !== said.sig;
  });
}

/** How many suggestions the kept list holds for you. */
export async function waitingCount(ledger: Ledger, settings: Settings): Promise<number> {
  if (settings.checkup.everyDays === 0) return 0;
  const { list } = await readState(ledger);
  if (list.length === 0) return 0;
  return visible(list, await answers(ledger), settings.checkup.jobs).length;
}
