// What the keys of the UI do to a job (P93): each runs the same command as you would type, as you,
// and gives back what it printed. And a job's files, to open them.
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { CommandSpec, Context } from '../cli/context.js';
import { AppError, QuietExit } from '../errors.js';
import type { Ledger } from '../ledger/ledger.js';
import type { TreeNode } from '../tree/build.js';

export type Act = 'merge' | 'retry' | 'drop';

/** What a command said, and whether it did what was asked. */
export interface ActResult {
  ok: boolean;
  lines: string[];
}

/** A file of a job: how it is named, and where it is on the disk; no `at` when it isn't there. */
export interface JobFile {
  name: string;
  at?: string;
  /** It may be another job's or your own. */
  maybe?: true;
}

/** What of a row says that its files may be others now, or elsewhere. */
export const rowKey = (node: TreeNode): string =>
  [node.id, node.state, node.run, node.ended, node.standing].join('|');

const linesOf = (text: string): string[] =>
  text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line !== '');

/** Runs a command as this UI's own `ctx`, its printed text kept. */
async function ran(ctx: Context, command: CommandSpec, args: string[]): Promise<ActResult> {
  let out = '';
  const keep = (text: string): void => void (out += text);
  const own: Context = { ...ctx, json: false, io: { ...ctx.io, stdout: keep, stderr: keep } };
  try {
    await command.run!(own, args, {});
    return { ok: true, lines: linesOf(out) };
  } catch (error) {
    if (error instanceof QuietExit) return { ok: false, lines: linesOf(out) };
    const what = error instanceof Error ? error.message : String(error);
    const fix = error instanceof AppError ? error.fix : undefined;
    return { ok: false, lines: [...linesOf(out), ...linesOf(what), ...(fix ? linesOf(fix) : [])] };
  }
}

export async function act(ctx: Context, what: Act, task: string): Promise<ActResult> {
  if (what === 'merge') {
    return ran(ctx, (await import('../cli/merge.js')).mergeCommand, [task]);
  }
  return ran(ctx, (await import('../cli/task.js')).taskCommand, [task, what]);
}

/** The diff of a job or a flow run, as `diff` prints it. */
export async function diffOf(ctx: Context, id: string): Promise<ActResult> {
  return ran(ctx, (await import('../cli/diff.js')).diffCommand, [id]);
}

/** The files a job or a flow run changed or made, those in the project first. */
export async function filesOf(ctx: Context, ledger: Ledger, node: TreeNode): Promise<JobFile[]> {
  const home = ctx.home.dir;
  const [{ visibleFor }, { gitEnvOf }] = await Promise.all([
    import('../ledger/visible.js'),
    import('../worktrees/git.js'),
  ]);
  const visible = await visibleFor(ledger, home);
  const git = gitEnvOf({ home, env: ctx.io.env, settings: await ctx.settings() });
  const place = (base: string | undefined, name: string): JobFile => {
    const at = base === undefined ? undefined : path.resolve(base, name);
    return { name, ...(at !== undefined && existsSync(at) ? { at } : {}) };
  };
  const folderOf = async (project: string | null): Promise<string | undefined> =>
    project === null ? undefined : ((await ledger.project(project))?.path ?? undefined);
  if (node.kind === 'flow-run') {
    const run = await ledger.flowRun(node.id);
    if (!run) return [];
    const { runChange } = await import('../outputs/run-change.js');
    const change = await runChange({ ledger, home, git, visible }, run);
    const base = await folderOf(run.project);
    return change.files.map((file) => place(base, file.path));
  }
  const task = await ledger.task(node.id);
  if (!task || (await ledger.runs(task.id)).length === 0) return [];
  const [{ taskResult }, { readLanes }] = await Promise.all([
    import('../cli/task-result.js'),
    import('../lanes/lanes-file.js'),
  ]);
  const { file: lanes } = await readLanes(home);
  const result = await taskResult({ ledger, home, lanes, visible, git }, task);
  // Not in your folder yet: the job's own copy holds it.
  const copy = result.where.find((one) => one.kind === 'worktree' && one.there);
  const base = !result.merged && copy ? copy.path : await folderOf(result.project);
  const made = result.where.find((one) => one.kind === 'outputs');
  return [
    ...result.changed.map((file) => ({
      ...place(base, file.path),
      ...(file.maybe ? { maybe: true as const } : {}),
    })),
    ...(made?.files ?? []).map((name) => place(made!.path, name)),
    ...result.outside.map((file) => ({ ...place(path.dirname(file), file), name: file })),
  ];
}
