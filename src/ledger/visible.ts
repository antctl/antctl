// What a reading command hands its caller (ADR-0018 points 3 and 5, FR-08.21, FR-02.09; P11 point
// 0.3): a call from a run, a `desk` included (its token or its tree), sees only what its lane's
// vendor may see. A row or file of a project whose `allowed_vendors` leaves that vendor out is
// counted as hidden ("N items hidden for project X") instead of shown, and such a goal shows only
// as "a goal in a restricted project", without its title. A call from outside every run is yours
// and sees everything. Every reading command (`status`, `inbox`, `review`'s listing, the main
// session's context and "since you last looked") filters through this one module.
import { RefusedError } from '../errors.js';
import type { InboxItem, Ledger, RequestRow, RunRow } from './ledger.js';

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
    /** Who runs the calling run's model, when that is known; it must be allowed too. */
    readonly runBy?: string,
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
      const { allowedCompanies } = await import('../limits/companies.js');
      this.allowed.set(project, await allowedCompanies(this.ledger, project));
    }
    const allowed = this.allowed.get(project);
    return (
      allowed !== undefined &&
      (!allowed.includes(this.vendor) ||
        (this.runBy !== undefined && !allowed.includes(this.runBy.toLowerCase())))
    );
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
 * Refuses when the caller may not see `project`, saying so: what a command that shows one thing
 * does where a list counts it as hidden.
 */
export async function mustSee(visible: Visible, project: string | null | undefined): Promise<void> {
  if (!(await visible.hide(project))) return;
  throw new RefusedError(
    `hidden for project ${project}: the company of your model, or the one that runs it, may not see it`,
  );
}

/** The project an item is about: its task's, its goal's, or the one the run that wrote it works in. */
export async function projectOfItem(
  ledger: Ledger,
  item: Pick<InboxItem, 'task' | 'goal' | 'byRun'>,
): Promise<string | undefined> {
  const task = item.task === null ? undefined : await ledger.task(item.task);
  if (task?.project) return task.project;
  const goal = item.goal === null ? undefined : await ledger.goal(item.goal);
  if (goal?.project) return goal.project;
  const run = item.byRun === null ? undefined : await ledger.run(item.byRun);
  return run ? projectOfRun(ledger, run) : undefined;
}

/**
 * The project a request is about: its task's, its goal's, the one the run that asked works in, or
 * that of the lesson it proposes.
 */
export async function projectOfRequest(
  ledger: Ledger,
  request: Pick<RequestRow, 'id' | 'task' | 'goal' | 'run'>,
): Promise<string | undefined> {
  const project = await projectOfItem(ledger, { ...request, byRun: request.run });
  if (project !== undefined) return project;
  const { lesson } = await ledger.requestPurpose(request.id);
  return lesson === undefined ? undefined : ((await ledger.lesson(lesson))?.project ?? undefined);
}

/** The project a run works in: its task's, its goal's, or the one whose folder it was run in. */
export async function projectOfRun(ledger: Ledger, run: RunRow): Promise<string | undefined> {
  const task = run.task === null ? undefined : await ledger.task(run.task);
  if (task?.project) return task.project;
  const goal = (await ledger.runContext(run.id))?.goal;
  const project = typeof goal === 'string' ? (await ledger.goal(goal))?.project : undefined;
  if (project) return project;
  if (run.space === null) return undefined;
  const { projectOfFolder } = await import('../sync/proposals.js');
  return projectOfFolder(await ledger.projects(), run.space);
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
  const known = lane === undefined ? undefined : lanes[lane];
  const vendor = known?.vendor ?? lane?.split('/')[0];
  return new Visible(ledger, (vendor ?? 'unknown').toLowerCase(), run, known?.run_by);
}
