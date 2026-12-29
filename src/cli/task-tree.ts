// Who started what: the tree every view of running work shares (`status`, the goal view, the
// console's strip). A task hangs under the task whose run started it, as the ledger recorded it
// (P38 point 2); a task started from outside every run is at the top. Only a task from before that
// was recorded is guessed: the task it is part of (`assign --part-of`), else the task its
// assigner's run is working on. An item whose parent isn't in the list sits at the top level.

/** The task `task` hangs under: the one that started it, as recorded; for older rows, a guess. */
export function parentTask(
  task: {
    id: string;
    parent?: string | null;
    startedBy?: string | null;
    session?: string | null;
    assigner?: string | null;
  },
  /**
   * Each person or process (as `person:name`) and the task its live run is working on; or, given
   * the assigner and the task, the task the assigner's run was working on when that task was made.
   */
  working: ReadonlyMap<string, string> | ((assigner: string, task: string) => string | undefined),
  /** Each task a process firing made and the task whose run fired it (`Ledger.firedFrom`). */
  firedFrom?: ReadonlyMap<string, string>,
): string | null {
  if (task.startedBy) return task.startedBy;
  if (task.parent) return task.parent;
  // Started from outside every run: the top, under the main session.
  if (task.session) return null;
  // A task a run fired by a command hangs under that run's task, not its assigner's.
  const from = firedFrom?.get(task.id);
  if (from !== undefined && from !== task.id) return from;
  const via = !task.assigner
    ? undefined
    : typeof working === 'function'
      ? working(task.assigner, task.id)
      : working.get(task.assigner);
  return via !== undefined && via !== task.id ? via : null;
}

/** One row of a tree: the item, its depth and the `├─ `/`└─ ` text to put before it. */
export interface TreeRow<T> {
  item: T;
  depth: number;
  prefix: string;
  /** Its parent isn't in the list (or it has none): shown at the top level. */
  root: boolean;
}

/** `items` in tree order (siblings keep their order), each with its indent. */
export function treeRows<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  parentOf: (item: T) => string | null,
): TreeRow<T>[] {
  const keys = new Set(items.map(keyOf));
  const kids = new Map<string, T[]>();
  const roots: T[] = [];
  for (const item of items) {
    const parent = parentOf(item);
    if (parent !== null && parent !== keyOf(item) && keys.has(parent)) {
      kids.set(parent, [...(kids.get(parent) ?? []), item]);
    } else roots.push(item);
  }
  const out: TreeRow<T>[] = [];
  const seen = new Set<string>();
  const walk = (item: T, depth: number, lead: string, last: boolean): void => {
    const key = keyOf(item);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      item,
      depth,
      prefix: depth === 0 ? '' : `${lead}${last ? '└─ ' : '├─ '}`,
      root: depth === 0,
    });
    const mine = kids.get(key) ?? [];
    const next = depth === 0 ? '' : `${lead}${last ? '   ' : '│  '}`;
    mine.forEach((kid, at) => walk(kid, depth + 1, next, at === mine.length - 1));
  };
  for (const root of roots) walk(root, 0, '', true);
  // A cycle leaves its members unreached: show them at the top level rather than lose them.
  for (const item of items) if (!seen.has(keyOf(item))) walk(item, 0, '', true);
  return out;
}

/** The note on a top-level item that was started by someone whose task isn't listed. */
export function fromText(assigner: string | null | undefined, hasParent: boolean): string {
  if (!hasParent || !assigner) return '';
  return ` (from ${assigner.replace(/^(person|process):/, '')})`;
}

/** What a live run's task state means for a view: stuck, blocked or waiting; undefined when it works. */
export function holdText(taskState: string | null | undefined): string | undefined {
  switch (taskState) {
    case 'awaiting-assigner':
      return 'stuck';
    case 'blocked':
      return 'blocked';
    case 'waiting-decision':
      return 'waits for you';
    case 'waiting-quota':
    case 'queued':
      return 'waiting';
    default:
      return undefined;
  }
}
