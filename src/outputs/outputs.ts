// What tasks produced, and where it is (FR-12.18; P11 point 0.8): each output of each report, with
// its type, value, task, run and origin. A `file` or `doc` with a relative path is resolved against
// the folder its run worked in (recorded with the run's start), then against its task's outputs
// folder; one that's no longer there is marked gone, with why when the ledger knows it (its
// worktree was removed). A link (`url`, `pr`) is where it is; other types have no place.
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { HistoryRow, Ledger, OutputRow, RunRow } from '../ledger/ledger.js';
import type { Visible } from '../ledger/visible.js';
import { outputsDir } from '../runs/folder.js';
import { git, type GitEnv } from '../worktrees/git.js';
import { worktreeDir } from '../worktrees/worktrees.js';
import { foldCase, pathIn } from '../files/folders.js';
import { coversFile } from '../history/writes.js';

/** The types whose value is a path. */
const PATH_TYPES = new Set(['file', 'doc']);
/** The types whose value is a link. */
const LINK_TYPES = new Set(['url', 'pr']);

/** With no task or goal, this many of the latest outputs (may change). */
export const LATEST_OUTPUTS = 20;

export interface ListedOutput extends OutputRow {
  /** Where it is: a full path, a link, or none for a type with no place. */
  where: string | null;
  /** `here` (a path that exists), `gone`, `link`, or `none`. */
  state: 'here' | 'gone' | 'link' | 'none';
  /** Why it's gone, when that's known. */
  gone?: string;
  /** True for what the harness found of a code task's work (R05 M8), not a report's output. */
  found?: true;
  /**
   * True for a changed file in a shared folder that nothing shows this run wrote: it changed while
   * the run was there, and may be someone else's.
   */
  maybe?: true;
}

/** What the turns of some runs recorded as written. */
export interface RunWrites {
  /** Colony-relative paths. */
  colony: string[];
  /** Paths relative to the project's folder. */
  project: string[];
  /** Full paths outside the project. */
  outside: string[];
}

/** The files the runs' own tool actions wrote, as their turns recorded them, and those their reports name. */
export async function writesOfRuns(
  ledger: Ledger,
  runs: readonly { id: string; startedAt: string }[],
): Promise<RunWrites> {
  const out: RunWrites = { colony: [], project: [], outside: [] };
  if (runs.length === 0) return out;
  const ids = new Set(runs.map((run) => run.id));
  const since = runs.map((run) => run.startedAt).sort()[0]!;
  const add = (to: string[], list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const one of list) if (typeof one === 'string') to.push(one);
  };
  for (const row of await ledger.history({ type: 'run.turn', since })) {
    const body = (row.body ?? {}) as Record<string, unknown>;
    if (typeof body.run !== 'string' || !ids.has(body.run)) continue;
    add(out.colony, body.writes);
    add(out.project, body.project_writes);
    add(out.outside, body.outside_writes);
  }
  // A file made by a script of its own shows in no action, but the run says so itself.
  for (const { id } of runs) {
    const named =
      (await ledger.report(id))?.outputs.filter((one) => PATH_TYPES.has(one.type)) ?? [];
    const cwd = named.length > 0 ? await ledger.runCwd(id) : undefined;
    if (cwd === undefined) continue;
    for (const one of named) {
      // One it says it removed or moved is its doing too.
      const file = plainPath(one.value, true);
      const inside = file === undefined ? undefined : pathIn(cwd, path.resolve(cwd, file));
      if (inside !== undefined && inside !== '') out.project.push(inside);
    }
  }
  return out;
}

/** True for a run whose writes nothing records: a command step, or a session of yours. */
export function writesUnknown(run: Pick<RunRow, 'kind'>): boolean {
  return run.kind === 'command' || run.kind === 'desk';
}

/**
 * Whose a change is that a look of `run` found at `file` (relative to the project's folder), when the
 * file's `latest` recorded change is one of another run that worked there at the same time and was
 * looked at first: `theirs` when only that run shows the write; `mine` (the row to claim) when only
 * this one does; else both have it, as nobody can tell. Undefined when there is no such change.
 */
export async function whoseChange(
  ledger: Ledger,
  run: RunRow,
  mine: RunWrites,
  file: string,
  latest: HistoryRow | undefined,
): Promise<'theirs' | 'both' | { mine: number } | undefined> {
  const body = (latest?.body ?? {}) as { runs?: unknown; undo_of?: unknown };
  const runs = Array.isArray(body.runs) ? body.runs.map(String) : [];
  if (!latest || runs.length === 0 || runs.includes(run.id)) return undefined;
  if (body.undo_of !== undefined || latest.at < run.startedAt) return undefined;
  const others = (await Promise.all(runs.map((id) => ledger.run(id)))).filter(
    (one) => one !== undefined,
  );
  const theirs = ownWrote(await writesOfRuns(ledger, others), file);
  if (ownWrote(mine, file)) return theirs ? 'both' : { mine: latest.seq };
  return theirs ? 'theirs' : 'both';
}

/** True when the recorded writes cover `file`, a path relative to the project's folder. */
export function ownWrote(writes: RunWrites, file: string): boolean {
  return writes.project.some((write) => coversFile(write, file)) || wroteFile(writes.colony, file);
}

/** True when one of `writes` is `file`, or a folder above it (paths may differ by a leading folder). */
function wroteFile(writes: readonly string[], file: string): boolean {
  const f = foldCase(file);
  return writes.some((raw) => {
    const w = foldCase(raw).replace(/\/+$/, '');
    return w === f || f.startsWith(`${w}/`) || w.endsWith(`/${f}`) || f.endsWith(`/${w}`);
  });
}

/** Why a run's working folder isn't there any more, when the ledger knows. */
async function goneWhy(ledger: Ledger, home: string, cwd: string): Promise<string | undefined> {
  const relative = pathIn(home, cwd);
  const worktree = relative === undefined ? undefined : await ledger.worktree(relative);
  if (worktree?.removedAt) return 'worktree removed';
  if (!existsSync(cwd)) return 'its working folder was removed';
  return undefined;
}

/** Says a file is gone on purpose, e.g. `old.toml (removed)`. */
const GONE_ON_PURPOSE = /\b(?:remov|delet|gone|renam|moved)/i;

/**
 * The path in what a report gives for a file, for `missingOutputs`: agents add a note, as in
 * `notes.md (the summary)`. None when it isn't one plain path (a pattern, a list, a file gone on
 * purpose), since then nobody can tell whether it should be there.
 */
function plainPath(value: string, goneToo = false): string | undefined {
  const text = value.trim();
  const note = /^(.*?)\s+[(–—-]\s*(.*)$/s.exec(text);
  if (!goneToo && note && GONE_ON_PURPOSE.test(note[2]!)) return undefined;
  const named = (note?.[1] ?? text).replace(/^[`'"]|[`'"]$/g, '').trim();
  return named === '' || /[*?<>|\n]|, |\.\.\./.test(named) ? undefined : named;
}

/** The files and documents of a report that aren't there, as it names them (P71 point 1). */
export async function missingOutputs(
  ledger: Ledger,
  home: string,
  of: { run: string; task: string },
  outputs: readonly { type: string; value: string }[],
): Promise<string[]> {
  const cwd = await ledger.runCwd(of.run);
  const missing: string[] = [];
  for (const output of outputs) {
    if (!PATH_TYPES.has(output.type)) continue;
    const named = plainPath(output.value);
    if (named === undefined) continue;
    const places = [output.value.trim(), named].flatMap((one) =>
      path.isAbsolute(one)
        ? [one]
        : [...(cwd === undefined ? [] : [cwd]), outputsDir(home, of.task)].map((dir) =>
            path.resolve(dir, one),
          ),
    );
    if (!places.some((one) => existsSync(one))) missing.push(named);
  }
  return missing;
}

/** Where one output is (P11 point 0.8). */
async function place(ledger: Ledger, home: string, row: OutputRow): Promise<ListedOutput> {
  if (LINK_TYPES.has(row.type)) return { ...row, where: row.value, state: 'link' };
  if (!PATH_TYPES.has(row.type)) return { ...row, where: null, state: 'none' };
  const value = row.value.trim();
  const cwd = await ledger.runCwd(row.run);
  // As it was given, then without a note after it, e.g. `notes.md (the summary)` (P71).
  const candidates = [...new Set([value, plainPath(value) ?? value])].flatMap((one) =>
    path.isAbsolute(one)
      ? [one]
      : [
          ...(cwd === undefined ? [] : [path.resolve(cwd, one)]),
          ...(row.goal === null ? [] : [path.resolve(outputsDir(home, row.task), one)]),
        ],
  );
  const found = candidates.find((one) => existsSync(one));
  if (found) return { ...row, where: found, state: 'here' };
  const where = candidates[0] ?? value;
  const why =
    cwd === undefined || path.isAbsolute(value) ? undefined : await goneWhy(ledger, home, cwd);
  return { ...row, where, state: 'gone', ...(why ? { gone: why } : {}) };
}

/**
 * Lists outputs (FR-12.18): of a task, of a goal's tasks, or the latest `LATEST_OUTPUTS`; filtered
 * by type, and by what the caller may see (ADR-0018): an output of a project hidden from a run's
 * vendor is counted, not shown.
 */
export async function listOutputs(
  ledger: Ledger,
  home: string,
  visible: Visible,
  filter: { task?: string; goal?: string; type?: string } = {},
): Promise<ListedOutput[]> {
  const rows = await ledger.outputRows({
    ...filter,
    ...(filter.task === undefined && filter.goal === undefined ? { limit: LATEST_OUTPUTS } : {}),
  });
  const shown = await visible.filter(rows, (row) => row.project);
  const out: ListedOutput[] = [];
  for (const row of shown) out.push(await place(ledger, home, row));
  return out;
}

/** The commits on `branch` since `base` in `dir`, newest first, as `<sha> <subject>`. */
async function commitsSince(
  deps: GitEnv,
  dir: string,
  base: string | null,
  branch: string,
): Promise<string[]> {
  try {
    const range = base ? `${base}..${branch}` : branch;
    const result = await git(deps, dir, ['log', '--format=%h %s', '-n', '20', range]);
    if (result.code !== 0) return [];
    return result.stdout
      .split(/\r?\n/)
      .map((one) => one.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * What a code task handed in beyond its report's outputs (R05 M8): the worktree it worked in and
 * its branch, the commits on that branch since its base (with `git`), and the files its runs
 * changed in a folder without a worktree. Each is a row of origin `core` on the task's latest
 * run; one its report already names is left out.
 */
export async function workOutputs(
  ledger: Ledger,
  home: string,
  task: string,
  options: { git?: GitEnv; reported?: readonly OutputRow[] } = {},
): Promise<ListedOutput[]> {
  const row = await ledger.task(task);
  const runs = await ledger.runs(task);
  const last = runs.at(-1);
  if (!row || !last) return [];
  const base = {
    run: last.id,
    task,
    goal: row.goal,
    project: row.project,
    at: last.endedAt ?? last.startedAt,
    origin: 'core' as const,
    found: true as const,
  };
  const named = new Set((options.reported ?? []).map((one) => `${one.type} ${one.value}`));
  const out: ListedOutput[] = [];
  const add = (one: ListedOutput): void => {
    if (!named.has(`${one.type} ${one.value}`)) out.push(one);
  };
  const worktrees = (await ledger.worktrees({ all: true })).filter((one) => one.task === task);
  const worktree = worktrees.find((one) => one.removedAt === null) ?? worktrees.at(-1);
  if (worktree) {
    const dir = worktreeDir(home, worktree.path);
    const there = worktree.removedAt === null && existsSync(dir);
    add({
      ...base,
      type: 'worktree',
      value: worktree.path,
      where: dir,
      state: there ? 'here' : 'gone',
      ...(there ? {} : { gone: 'worktree removed' }),
    });
    add({ ...base, type: 'branch', value: worktree.branch, where: worktree.repo, state: 'none' });
    if (options.git) {
      const at = there ? dir : worktree.repo;
      for (const commit of await commitsSince(options.git, at, worktree.base, worktree.branch)) {
        add({ ...base, type: 'commit', value: commit, where: null, state: 'none' });
      }
    }
  }
  const folder = row.project ? (await ledger.project(row.project))?.path : undefined;
  const seen = new Set<string>();
  // A shared folder (no worktree): only what the tool actions of its runs wrote is the agent's.
  let writes: RunWrites | undefined;
  for (const run of runs) {
    const files = (await ledger.report(run.id))?.files ?? [];
    if (files.length > 0 && !worktree) writes ??= await writesOfRuns(ledger, runs);
    for (const file of files) {
      if (seen.has(file.path)) continue;
      seen.add(file.path);
      const where = folder ? path.join(folder, ...file.path.split('/')) : null;
      const own = writes === undefined || ownWrote(writes, file.path);
      add({
        ...base,
        run: run.id,
        type: 'changed',
        value: `${file.path} (${file.change})`,
        ...(own ? {} : { maybe: true as const }),
        where,
        state:
          where === null || file.change === 'deleted'
            ? 'none'
            : existsSync(where)
              ? 'here'
              : 'gone',
      });
    }
  }
  return out;
}
