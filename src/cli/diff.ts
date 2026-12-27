// `antctl diff <task>` (FR-06.22, P18 phase 2, R06 B3/M5): shows the unified diff of a task's
// handed-in commit (even after its worktree was removed), or the file-history changes for a task
// in a folder without version control. `diff --run <run>` (or `--chat`, the newest main session of the
// folder you're in) shows a run's recorded file changes, from file history's store (P23 point 4).
import { AppError, UsageError } from '../errors.js';
import { diffLines, toLines, unifiedDiff } from '../history/diff.js';
import { chatRunOf } from '../history/project.js';
import { asText } from '../history/recorder.js';
import { parseProjectPath, readBlob } from '../history/store.js';
import { fullCommit, handedIn } from '../host-api/handed-in.js';
import { notSavedOf, notSavedWords } from '../reports/saved.js';
import { projectRepo } from '../host-api/requests.js';
import { mustSee, projectOfRun, visibleFor, type Visible } from '../ledger/visible.js';
import type { HistoryRow, Ledger } from '../ledger/ledger.js';
import { gitOut } from '../worktrees/git.js';
import type { CommandSpec, Context } from './context.js';
import { resolveId, shortId } from './ids.js';
import { cliHostDeps } from './merge.js';
import { withReadLedger } from './read-ledger.js';

export interface DiffFileStat {
  path: string;
  added: number;
  removed: number;
}

/** Parses `git show --numstat --format= <sha>` output into file stats. */
export function parseNumstat(stdout: string): DiffFileStat[] {
  const out: DiffFileStat[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!match) continue;
    out.push({
      added: match[1] === '-' ? 0 : Number(match[1]),
      removed: match[2] === '-' ? 0 : Number(match[2]),
      path: match[3]!,
    });
  }
  return out;
}

/** The changes the caller may see: a file of a hidden project is left out. */
export async function seenChanges(
  visible: Visible,
  changes: HistoryRow[],
): Promise<HistoryRow[]> {
  return visible.filter(
    changes,
    (row) => parseProjectPath((row.body as { path?: string }).path ?? '')?.project,
  );
}

/** The task's diff: its handed-in commit, else the file-history rows of its runs. */
async function taskDiff(ctx: Context, ledger: Ledger, id: string) {
  const task = (await ledger.task(id))!;
  const visible = await visibleFor(ledger, ctx.home.dir);
  await mustSee(visible, task.project);
  const lost = await notSavedOf(ledger, id);
  if (lost) throw new AppError(`task ${shortId(id)} is ${task.state}, ${notSavedWords(lost)}`);
  const handed = await handedIn(ledger, id);
  if (task.project && handed?.sha) {
    const deps = await cliHostDeps(ctx, ledger);
    const repo = await projectRepo(deps, task.project);
    // The handed-in id as a full sha (a short one works).
    const sha = repo ? await fullCommit(deps.git, repo.path, handed.sha) : undefined;
    if (repo && !sha) {
      throw new AppError(`commit ${handed.sha} isn't a single commit of ${repo.path}`);
    }
    if (repo && sha) {
      const numstat = await gitOut(deps.git, repo.path, ['show', '--numstat', '--format=', sha]);
      const patch = await gitOut(deps.git, repo.path, ['show', '--stat', '--patch', sha]);
      return {
        kind: 'git' as const,
        task: id,
        project: task.project,
        commit: sha,
        branch: handed.type === 'commit' ? handed.branch : undefined,
        files: parseNumstat(numstat),
        diff: patch,
      };
    }
  }
  // Fallback: file-history rows recorded for this task's runs (non-git folder).
  const runs = await ledger.runs(id);
  const files: DiffFileStat[] = [];
  const lines: string[] = [];
  for (const run of runs) {
    const changes = await seenChanges(visible, await ledger.runFileChanges(run.id));
    for (const one of changes) {
      const body = one.body as { path?: string; added?: number; removed?: number };
      const file = body.path ?? '';
      const added = body.added ?? 0;
      const removed = body.removed ?? 0;
      if (!file) continue;
      files.push({ path: file, added, removed });
      lines.push(`${file} (+${added}/-${removed})`);
    }
  }
  return {
    kind: 'files' as const,
    task: id,
    project: task.project,
    files,
    diff: lines.join('\n'),
  };
}

/** What a recorded change's version holds: its text, null for no file, or why it can't be shown. */
async function versionText(
  ledger: Ledger,
  home: string,
  body: ChangeBody,
  side: 'before' | 'after',
): Promise<string | null | { why: string }> {
  if (body.store) {
    const hash = body.store[side];
    if (hash === null) return null;
    if (hash === false) return { why: `its ${side} version wasn't copied` };
    const bytes = await readBlob(home, hash);
    if (bytes === undefined) return { why: `its ${side} version is missing from the store` };
    return asText(bytes) ?? { why: 'not text' };
  }
  if (side === 'after' && body.change === 'deleted') return null;
  if (side === 'before' && body.change === 'created') return null;
  const hash = side === 'after' ? body.content : body.previous;
  if (hash === null) return { why: 'not text' };
  const text = await ledger.getBlob(hash);
  return typeof text === 'string' ? text : { why: `its ${side} version was scrubbed` };
}

/** A file of a run's recorded changes, net over the run. */
export interface RunDiffFile extends DiffFileStat {
  change: 'created' | 'changed' | 'deleted';
}

/** The slice of a file.changed row `diff --run` reads. */
interface ChangeBody {
  path: string;
  change: 'created' | 'changed' | 'deleted';
  content: string | null;
  previous: string | null;
  store?: { before: string | null | false; after: string | null | false };
}

/**
 * The unified diff of the file changes recorded for a run, from the store: each file from the
 * version before the run's first change to it to the version after its last.
 */
async function recordedDiff(ledger: Ledger, home: string, run: string, changes: HistoryRow[]) {
  const bodies = new Map<string, ChangeBody[]>();
  for (const row of changes) {
    const body = row.body as ChangeBody;
    bodies.set(body.path, [...(bodies.get(body.path) ?? []), body]);
  }
  const projects = new Set([...bodies.keys()].map((file) => parseProjectPath(file)?.project));
  const files: RunDiffFile[] = [];
  const parts: string[] = [];
  for (const file of [...bodies.keys()].sort()) {
    const list = bodies.get(file)!;
    const was = await versionText(ledger, home, list[0]!, 'before');
    const now = await versionText(ledger, home, list.at(-1)!, 'after');
    const shown = projects.size > 1 ? file : (parseProjectPath(file)?.rel ?? file);
    if (typeof was === 'object' && was !== null) {
      files.push({ path: file, change: list.at(-1)!.change, added: 0, removed: 0 });
      parts.push(`${shown}: ${was.why}, so no diff`);
      continue;
    }
    if (typeof now === 'object' && now !== null) {
      files.push({ path: file, change: list.at(-1)!.change, added: 0, removed: 0 });
      parts.push(`${shown}: ${now.why}, so no diff`);
      continue;
    }
    if (was === now) continue;
    const hunks = unifiedDiff(was ?? '', now ?? '');
    let added = 0;
    let removed = 0;
    for (const line of diffLines(toLines(was ?? ''), toLines(now ?? ''))) {
      if (line.op === '+') added++;
      else if (line.op === '-') removed++;
    }
    files.push({
      path: file,
      change: was === null ? 'created' : now === null ? 'deleted' : 'changed',
      added,
      removed,
    });
    parts.push(
      [
        `--- ${was === null ? '/dev/null' : `a/${shown}`}`,
        `+++ ${now === null ? '/dev/null' : `b/${shown}`}`,
        ...hunks,
      ].join('\n'),
    );
  }
  return { kind: 'files' as const, run, files, diff: parts.join('\n') };
}

export const diffCommand: CommandSpec = {
  name: 'diff',
  reads: true,
  summary:
    'show the diff of what a task or run changed (its handed-in commit or recorded file changes)',
  needsHome: true,
  configure(command) {
    command
      .argument('[task]', 'a task id (or its end)')
      .option('--run <run>', "a run's recorded file changes, from file history's store")
      .option('--chat', "the newest main session in the folder you're in, as --run");
  },
  async run(ctx, args, options) {
    const target = args[0] === undefined ? undefined : String(args[0]);
    const runArg = options.run as string | undefined;
    const chat = options.chat === true;
    if ([target !== undefined, runArg !== undefined, chat].filter(Boolean).length !== 1) {
      throw new UsageError('give a task, --run <run> or --chat, one of them');
    }
    const out = await withReadLedger(ctx, async (ledger) => {
      if (target !== undefined)
        return taskDiff(ctx, ledger, await resolveId(ledger, 'task', target));
      const run = chat
        ? await chatRunOf(ledger, ctx.io.cwd)
        : await resolveId(ledger, 'run', runArg!);
      const visible = await visibleFor(ledger, ctx.home.dir);
      const row = await ledger.run(run);
      if (row && !visible.all) await mustSee(visible, await projectOfRun(ledger, row));
      const changes = await seenChanges(visible, await ledger.runFileChanges(run));
      if (changes.length > 0) return recordedDiff(ledger, ctx.home.dir, run, changes);
      // A worktree run records no file changes: its task's handed-in commit is its diff.
      const task = row?.task;
      return task ? taskDiff(ctx, ledger, task) : recordedDiff(ledger, ctx.home.dir, run, []);
    });
    if (ctx.json) {
      ctx.io.stdout(`${JSON.stringify(out, null, 2)}\n`);
      return;
    }
    if (!out.diff.trim()) {
      ctx.io.stdout(
        'run' in out
          ? `run ${shortId(out.run)} changed no file\n`
          : `task ${shortId(out.task)} changed no file\n`,
      );
      return;
    }
    ctx.io.stdout(out.diff.endsWith('\n') ? out.diff : `${out.diff}\n`);
  },
};
