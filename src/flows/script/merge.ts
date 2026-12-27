// The copies the agents of a flow script work in (P74 phase 4): whether one holds anything, and
// joining several into the project's folder, one after another.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { mergeLease } from '../../merge/merge.js';
import { AppError } from '../../errors.js';
import {
  MERGE_EVENTS,
  WORKTREE_EVENTS,
  type Ledger,
  type ScriptCallRow,
  type ScriptState,
  type WorktreeRow,
} from '../../ledger/ledger.js';
import { joinCopies, type CopyToJoin } from '../../worktrees/copies.js';
import { COMMAND, PRODUCT_NAME } from '../../name.js';
import { notSavedWords, unsavedRepoWords } from '../../reports/saved.js';
import { gitOut, type GitEnv } from '../../worktrees/git.js';
import { saveWork } from '../../worktrees/save.js';
import { removeWorktree, worktreeDir } from '../../worktrees/worktrees.js';

interface Deps {
  ledger: Ledger;
  home: string;
  git: () => GitEnv;
}

/** The step a copy is named by: a conversation's first turn, or the step that made it. */
function makerOf(state: ScriptState, one: ScriptCallRow): string | undefined {
  if (one.call.in !== undefined) return one.call.in;
  if (one.call.copy !== true) return undefined;
  const talk = one.call.talk;
  return talk === undefined
    ? one.step
    : (state.calls.find((call) => call.call.talk === talk)?.step ?? one.step);
}

/** The folder of a copy now, whoever of its agents worked in it last. */
async function copyRow(deps: Deps, run: string, maker: string): Promise<WorktreeRow | undefined> {
  const task = await deps.ledger.scriptCopyHolder(run, maker);
  const row = task === undefined ? undefined : await deps.ledger.worktreeOf(task);
  return row && existsSync(worktreeDir(deps.home, row.path)) ? row : undefined;
}

/** Notes, once, which copy an agent worked in. */
export async function noteCopy(deps: Deps, state: ScriptState, one: ScriptCallRow): Promise<void> {
  const maker = makerOf(state, one);
  if (maker === undefined || one.call.kind === 'cmd') return;
  if (state.outputs.some((output) => output.entry === one.entry && output.name === 'copy')) return;
  const row = await copyRow(deps, state.run.id, maker);
  await deps.ledger.recordFlowOutputs(one.entry, [
    { name: 'copy', kind: 'text', value: row === undefined ? '' : maker },
  ]);
}

/** Removes the copies of an ended run; what was committed in them stays on their branches. */
export async function cleanScriptCopies(deps: Deps, run: string): Promise<void> {
  const tasks = new Set((await deps.ledger.flowEntries(run)).map((one) => one.task));
  for (const row of await deps.ledger.worktrees()) {
    if (row.task === null || !tasks.has(row.task) || row.kind !== 'task') continue;
    if ((await deps.ledger.runningRuns()).some((one) => one.task === row.task)) continue;
    await removeWorktree({ ...deps, git: deps.git() }, row, { why: 'its flow run ended' });
  }
}

export interface MergeValue {
  merged: string[];
  /** `how`: one line for each file, for whoever solves it. */
  conflicts: { copy: string; files: string[]; how: string[] }[];
  files: string[];
  /** Ignored files of yours that stayed, the copies' versions left out. */
  kept?: string[];
  /** Inner repositories of the copies that couldn't be saved, so aren't joined. */
  unsaved?: string[];
}

/** The conflict last marked in a copy: its commit, its files, and when. */
async function conflictIn(
  ledger: Ledger,
  path: string,
): Promise<{ commit: string; files: string[]; how: string[]; seq: number } | undefined> {
  const last = (await ledger.history({ type: WORKTREE_EVENTS.handover }))
    .filter((row) => {
      const body = row.body as { path?: string; conflict?: unknown; joined?: unknown };
      return body.path === path && (body.conflict !== undefined || body.joined !== undefined);
    })
    .at(-1);
  const conflict = (last?.body as { conflict?: { commit: string; files: string[]; how: string[] } })
    ?.conflict;
  return conflict === undefined ? undefined : { ...conflict, seq: last!.seq };
}

/** The ended runs that still have a copy or a kept conversation. */
export async function leftoverRuns(ledger: Ledger, home: string): Promise<string[]> {
  const held = new Set<string>();
  for (const row of await ledger.worktrees()) {
    const task = row.task === null ? undefined : await ledger.task(row.task);
    const entry = task?.flowEntry ? await ledger.flowEntry(task.flowEntry) : undefined;
    if (entry) held.add(entry.run);
  }
  return (await ledger.flowRuns({ state: 'ended' }))
    .filter((run) => run.driver === 'script')
    .filter(
      (run) => held.has(run.id) || existsSync(path.join(home, 'runs', 'flows', run.id, 'kept')),
    )
    .map((run) => run.id);
}

/** Joins the copies named into the project's folder; undefined while another merge of it is on. */
export async function mergeCopies(
  deps: Deps,
  state: ScriptState,
  copies: readonly string[],
): Promise<MergeValue | undefined> {
  const { ledger } = deps;
  const project = state.run.project;
  const folder = project === null ? undefined : (await ledger.project(project))?.path;
  if (!folder) throw new AppError('the flow works in no project, so there is nothing to join into');
  const git = deps.git();
  const lease = await ledger.takeLease(mergeLease(project!));
  if (!lease.taken) return undefined;
  try {
    return await joinAll(deps, state, copies, { project: project!, folder, git });
  } finally {
    await ledger.releaseLease(mergeLease(project!));
  }
}

async function joinAll(
  deps: Deps,
  state: ScriptState,
  copies: readonly string[],
  into: { project: string; folder: string; git: GitEnv },
): Promise<MergeValue> {
  const { ledger, home } = deps;
  const { project, folder, git } = into;
  const list: (CopyToJoin & { row: WorktreeRow })[] = [];
  const unsolved: MergeValue['conflicts'] = [];
  const unsaved: string[] = [];
  for (const id of [...new Set(copies)]) {
    const row = await copyRow(deps, state.run.id, id);
    if (row === undefined || row.base === null) {
      throw new AppError(`the copy of ${id} is gone, so its work can't be joined`);
    }
    const dir = worktreeDir(home, row.path);
    // What a command left there uncommitted goes with it.
    try {
      const saved = await saveWork(git, dir, {
        message: `What was left in the copy of ${id}`,
        base: row.base,
        identity: () =>
          Promise.resolve([
            '-c',
            `user.name=${PRODUCT_NAME}`,
            '-c',
            `user.email=${COMMAND}@localhost`,
          ]),
      });
      unsaved.push(...saved.unsaved.map((name) => unsavedRepoWords(name, dir)));
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      throw new AppError(
        `the copy of ${id} is ${notSavedWords({ why: error.message.split(/\r?\n/)[0]!, dir })}`,
      );
    }
    const head = await gitOut(git, dir, ['rev-parse', 'HEAD']);
    const conflict = await conflictIn(ledger, row.path);
    // Nothing done since the conflict was marked, and nobody who was asked said it is right so.
    if (
      conflict !== undefined &&
      conflict.commit === head &&
      !state.calls.some(
        (one) =>
          one.answer === 'done' && one.answeredSeq! > conflict.seq && makerOf(state, one) === id,
      )
    ) {
      unsolved.push({ copy: id, files: conflict.files, how: conflict.how });
      continue;
    }
    list.push({ id, dir, base: row.base, head, row, marked: conflict?.files ?? [] });
  }
  const done = await joinCopies(git, folder, list);
  for (const one of done.conflicts) {
    if (one.base === undefined) continue;
    const { row } = list.find((copy) => copy.id === one.id)!;
    // Its own changes count from the folder as it is now.
    await ledger.recordWorktree(WORKTREE_EVENTS.handover, {
      path: row.path,
      from: row.task,
      to: row.task,
      base: one.base,
      why: 'a conflict to solve',
      conflict: { commit: one.commit, files: one.files, how: one.how },
    });
  }
  for (const one of done.joined) {
    const { row, head } = list.find((copy) => copy.id === one.id)!;
    if (row.task === null) continue;
    // Joined once: what is done in it later counts from here.
    await ledger.recordWorktree(WORKTREE_EVENTS.handover, {
      path: row.path,
      from: row.task,
      to: row.task,
      base: head,
      why: 'joined into the folder',
      joined: true,
    });
    await ledger.recordHarness(
      MERGE_EVENTS.merged,
      { task: row.task, commit: head, route: 'folder', files: one.files.length },
      { project },
    );
  }
  return {
    merged: done.joined.map((one) => one.id),
    conflicts: [
      ...unsolved,
      ...done.conflicts.map((one) => ({ copy: one.id, files: one.files, how: one.how })),
    ],
    files: done.files,
    ...(done.kept.length > 0 ? { kept: done.kept } : {}),
    ...(unsaved.length > 0 ? { unsaved } : {}),
  };
}
