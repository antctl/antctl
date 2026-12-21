// What a reading command hands its caller (ADR-0018 points 3 and 5, FR-08.21, FR-02.09; P11 point
// 0.3): a call from a run, a `desk` included (its token or its tree), sees only what its lane's
// vendor may see. A row or file of a project whose `allowed_vendors` leaves that vendor out is
// counted as hidden ("N items hidden for project X") instead of shown, and such a goal shows only
// as "a goal in a restricted project", without its title. A call from outside every run is yours
// and sees everything. Every reading command (`status`, `inbox`, `review`'s listing, the main
// session's context and "since you last looked") filters through this one module.
import type { Ledger } from './ledger.js';

/** How a hidden goal shows to a run its project leaves out. */
export const RESTRICTED_GOAL = 'a goal in a restricted project';

/** What one caller may see, and what was hidden from it so far. */
export class Visible {
  private readonly allowed = new Map<string, string[] | undefined>();
  private readonly hiddenCounts = new Map<string, number>();

  constructor(
    private readonly ledger: Ledger,
    /** The calling run's vendor, lowercase; none for you, who sees everything. */
    readonly vendor: string | undefined,
    /** The calling run, when it's a run's call. */
    readonly run?: string,
  ) {}

  /** True when the caller sees everything (a call from outside every run). */
  get all(): boolean {
    return this.vendor === undefined;
  }

  /** True when `project`'s rows and files are hidden from the caller. */
  async hides(project: string | null | undefined): Promise<boolean> {
    if (this.vendor === undefined || project === null || project === undefined) return false;
    if (!this.allowed.has(project)) {
      // Loaded only for a run's call: yours never reaches here (P20 phase 2).
      const { currentLimits } = await import('../limits/limits.js');
      const limit = (await currentLimits(this.ledger, `project:${project}`)).get('allowed_vendors');
      this.allowed.set(
        project,
        limit ? (limit.value as string[]).map((one) => one.toLowerCase()) : undefined,
      );
    }
    const allowed = this.allowed.get(project);
    return allowed !== undefined && !allowed.includes(this.vendor);
  }

  /** Counts one hidden item of `project`. */
  count(project: string): void {
    this.hiddenCounts.set(project, (this.hiddenCounts.get(project) ?? 0) + 1);
  }

  /** True when `project` is hidden, counting the item as hidden then. */
  async hide(project: string | null | undefined): Promise<boolean> {
    if (!(await this.hides(project))) return false;
    this.count(project!);
    return true;
  }

  /** The items of `items` the caller may see, the others counted as hidden. */
  async filter<T>(
    items: readonly T[],
    projectOf: (item: T) => string | null | undefined,
  ): Promise<T[]> {
    const out: T[] = [];
    for (const item of items) if (!(await this.hide(projectOf(item)))) out.push(item);
    return out;
  }

  /** How many items were hidden, by project. */
  get hidden(): ReadonlyMap<string, number> {
    return this.hiddenCounts;
  }

  /** One line per project with hidden items: "N items hidden for project X". */
  lines(): string[] {
    return [...this.hiddenCounts]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([project, n]) => `${n} item${n === 1 ? '' : 's'} hidden for project ${project}`);
  }
}

/**
 * The filter for the ledger's caller: a run's (a `desk`'s included) by its lane's vendor, read
 * from lanes.toml; a lane no longer there counts as its tool's name, so a restricted project
 * stays hidden. A call from outside every run sees everything.
 */
export async function visibleFor(ledger: Ledger, home: string): Promise<Visible> {
  const caller = ledger.verifiedCaller;
  const run =
    caller.kind === 'run' ? caller.run : caller.kind === 'local' ? caller.desk : undefined;
  if (run === undefined) return new Visible(ledger, undefined);
  const lane = (await ledger.run(run))?.lane;
  const { readLanes } = await import('../lanes/lanes-file.js');
  const lanes = (await readLanes(home)).file.lanes;
  const vendor = (lane === undefined ? undefined : lanes[lane]?.vendor) ?? lane?.split('/')[0];
  return new Visible(ledger, (vendor ?? 'unknown').toLowerCase(), run);
}
