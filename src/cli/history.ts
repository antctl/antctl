// `antctl history <file>` (P01 phase 7; FR-12.09, FR-12.11, ADR-0029) and `antctl history --run
// <run>` (DESIGN A6, P16 phase 2): a file's changes, or the changes one run made, with the lines
// each added and removed; comparing versions; undoing one change, one file of a run, or all of a
// run's, yours only, each undo a change of its own. A file in a project folder without version
// control is named `project:<project>/<path>` (or by its path inside the project's folder); its
// versions come from file history's store, `history/blobs/`.
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError, RefusedError, UsageError } from '../errors.js';
import { writeTextFile } from '../files/write.js';
import { diffLines, unifiedDiff } from '../history/diff.js';
import { isGitOwn } from '../history/project.js';
import {
  asText,
  isLeftOut,
  readVersion,
  recordHeld,
  waitForFileHistory,
} from '../history/recorder.js';
import {
  isProjectPath,
  parseProjectPath,
  projectFilePath,
  putBlob,
  readBlob,
  sha256,
} from '../history/store.js';
import { fullCommit, handedIn } from '../host-api/handed-in.js';
import { projectRepo } from '../host-api/requests.js';
import { LEASES, type HistoryRow, type Ledger } from '../ledger/ledger.js';
import { mustSee, projectOfRun, visibleFor } from '../ledger/visible.js';
import { COMMAND } from '../name.js';
import { gitOut } from '../worktrees/git.js';
import type { CommandSpec, Context } from './context.js';
import { parseNumstat, seenChanges } from './diff.js';
import { standingChange, sureChanges } from '../outputs/undo.js';
import { resolveId, shortId } from './ids.js';
import { localTime } from './ledger.js';
import { cliHostDeps } from './merge.js';
import { redactionNotices, withLedger } from './open.js';
import { withReadLedger } from './read-ledger.js';
import { pathIn, sameFolder } from '../files/folders.js';

/** A project folder's file's versions in file history's store (P16 phase 2). */
interface Store {
  /** Its hash in the store; null for no file; false when it wasn't copied. */
  before: string | null | false;
  after: string | null | false;
}

/** What a file.changed row holds (ADR-0029). */
interface FileBody {
  path: string;
  change: 'created' | 'changed' | 'deleted';
  hash: string | null;
  content: string | null;
  previous: string | null;
  kept?: boolean;
  undo_of?: number;
  /** The `outside` change it claims for its run, found before the run's action list showed it. */
  claims?: number;
  /** The runs whose action lists show the write, when it's a run's; shared when more than one. */
  runs?: string[];
  shared?: boolean;
  /** For an `outside` change: the runs live while it was made (FR-12.11). */
  runs_live?: string[];
  /** A project folder's file: its versions in the store. */
  store?: Store;
}

const bodyOf = (row: HistoryRow): FileBody => row.body as FileBody;

/** `file` as a path inside your colony, relative with forward slashes. */
export function folderPath(home: string, file: string): string {
  const normal = pathIn(home, path.resolve(home, file));
  if (normal === undefined) {
    throw new UsageError(`${file} isn't a file in your colony`, {
      fix: 'give its path inside your colony, e.g. persons/ana/person.toml',
    });
  }
  if (isLeftOut(normal)) {
    throw new UsageError(`${normal.split('/')[0]}/ is left out of file history`, {
      fix: 'file history covers your settings, persons, memory, knowledge, rules and the like',
    });
  }
  return normal;
}

/**
 * A file named on the command line as file history names it: `project:<project>/<path>`; a path
 * inside a project's folder (absolute, or from the folder you're in when it's a project's, where
 * that file is or has history); else a file in your colony.
 */
async function historyPath(
  ledger: Ledger,
  home: string,
  cwd: string,
  file: string,
): Promise<string> {
  if (isProjectPath(file)) {
    const parsed = parseProjectPath(file.replace(/\\/g, '/'));
    if (!parsed || !(await ledger.project(parsed.project))) {
      throw new UsageError(`${file} names no project's file`, {
        fix: 'give project:<project>/<path inside its folder>',
      });
    }
    return projectFilePath(parsed.project, parsed.rel);
  }
  const abs = path.resolve(cwd, file);
  if (path.isAbsolute(file) || pathIn(home, cwd) === undefined) {
    for (const project of await ledger.projects()) {
      if (!project.path || pathIn(home, abs) !== undefined) continue;
      const rel = pathIn(project.path, abs);
      if (rel === undefined) continue;
      const named = projectFilePath(project.name, rel);
      if (path.isAbsolute(file) || existsSync(abs) || (await ledger.fileChanges(named)).length > 0)
        return named;
    }
  }
  return folderPath(home, file);
}

/** The lines a change added and removed (FR-12.09); null for a change whose text wasn't kept. */
export interface ChangeCounts {
  added: number | null;
  removed: number | null;
}

/** A text's lines for counting: none for no file, and no last empty line after a final newline. */
function linesOf(text: string | null): string[] {
  if (text === null || text === '') return [];
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

/** How many lines `row` added and removed, from its versions before and after (FR-12.09). */
export async function changeCounts(
  ledger: Ledger,
  home: string,
  row: HistoryRow,
): Promise<ChangeCounts> {
  try {
    const was = await before(ledger, home, row);
    const now = await after(ledger, home, row);
    let added = 0;
    let removed = 0;
    for (const line of diffLines(linesOf(was), linesOf(now))) {
      if (line.op === '+') added++;
      else if (line.op === '-') removed++;
    }
    return { added, removed };
  } catch (error) {
    // A version that isn't text, or was scrubbed, or wasn't copied: nothing to count.
    if (error instanceof AppError) return { added: null, removed: null };
    throw error;
  }
}

/** `+3 −1`, or `+? −?` when the text wasn't kept. */
export function countsText(counts: ChangeCounts): string {
  return `+${counts.added ?? '?'} −${counts.removed ?? '?'}`;
}

/** True when the version before `row` can't be written back: it wasn't copied. */
function notUndoable(body: FileBody): boolean {
  return body.store !== undefined && body.store.before === false;
}

/**
 * One change as a line: number, time, who, what (with the file's name when `withPath`), and the
 * lines it added and removed.
 */
export function formatChange(row: HistoryRow, counts?: ChangeCounts, withPath = false): string {
  const body = bodyOf(row);
  const parts = [`#${row.seq}`, localTime(row.at), row.actor, body.change];
  if (withPath) parts.push(body.path);
  if (counts) parts.push(countsText(counts));
  if (body.undo_of !== undefined) parts.push(`undo of #${body.undo_of}`);
  if (body.claims !== undefined) parts.push(`claims #${body.claims}: this run shows the write`);
  if (body.shared)
    parts.push(`shared by ${(body.runs ?? []).map((run) => `run:${run}`).join(', ')}`);
  if (body.runs_live?.length) {
    parts.push(`while ${body.runs_live.map((run) => `run:${run}`).join(', ')} live: learned`);
  }
  if (body.kept === false) parts.push('(not text: content not kept)');
  if (notUndoable(body)) parts.push("(its earlier content wasn't copied: it can't be undone)");
  return parts.join('  ');
}

function findChange(changes: HistoryRow[], ledger: Ledger, ref: string, file: string): HistoryRow {
  const match = /^#?(\d+)$/.exec(ref.trim());
  if (!match) throw new UsageError(`bad change "${ref}"`, { fix: 'give its number, such as #12' });
  const seq = Number(match[1]);
  const row = changes.find((change) => change.seq === seq && change.machine === ledger.machine);
  if (!row) {
    throw new AppError(`#${seq} isn't a change of ${file}`, {
      fix: `see its changes with \`${COMMAND} history ${file}\``,
    });
  }
  return row;
}

/** A blob's text, or an error saying why it's gone. */
async function blobText(ledger: Ledger, hash: string, what: string): Promise<string> {
  const text = await ledger.getBlob(hash);
  if (text === null) throw new AppError(`${what} was scrubbed from the ledger`);
  if (text === undefined) throw new AppError(`${what} is missing from the ledger`);
  return text;
}

/** A project file's version from the store: its bytes, null for no file, or why it's not kept. */
async function storedBytes(
  home: string,
  hash: string | null | false,
  what: string,
): Promise<Buffer | null> {
  if (hash === null) return null;
  if (hash === false) {
    throw new AppError(`${what} wasn't copied (over the size cap or the disk budget)`);
  }
  const bytes = await readBlob(home, hash);
  if (bytes === undefined) throw new AppError(`${what} is missing from file history's store`);
  return bytes;
}

/** A stored version as text, or an error when it isn't text. */
function storedText(bytes: Buffer | null, what: string): string | null {
  if (bytes === null) return null;
  const text = asText(bytes);
  if (text === null) throw new AppError(`${what} isn't text`);
  return text;
}

/** The file's content after `row`; null when the change deleted it. */
async function after(ledger: Ledger, home: string, row: HistoryRow): Promise<string | null> {
  const body = bodyOf(row);
  const what = `the version after #${row.seq}`;
  if (body.store) return storedText(await storedBytes(home, body.store.after, what), what);
  if (body.change === 'deleted') return null;
  if (body.content === null) throw new AppError(`${what} isn't text, so it wasn't kept`);
  return blobText(ledger, body.content, what);
}

/** The file's content before `row`; null when it didn't exist before it. */
async function before(ledger: Ledger, home: string, row: HistoryRow): Promise<string | null> {
  const body = bodyOf(row);
  const what = `the version before #${row.seq}`;
  if (body.store) return storedText(await storedBytes(home, body.store.before, what), what);
  if (body.previous !== null) return blobText(ledger, body.previous, what);
  if (body.change === 'created') return null;
  throw new AppError(`${what} isn't text, so it wasn't kept`);
}

async function compare(
  ledger: Ledger,
  home: string,
  changes: HistoryRow[],
  file: string,
  refs: string[],
): Promise<string[]> {
  if (refs.length > 2) throw new UsageError('--compare takes one or two changes');
  const first = findChange(changes, ledger, refs[0]!, file);
  const [labelA, a, labelB, b] =
    refs.length === 1
      ? [
          `before #${first.seq}`,
          await before(ledger, home, first),
          `after #${first.seq}`,
          await after(ledger, home, first),
        ]
      : await (async () => {
          const second = findChange(changes, ledger, refs[1]!, file);
          return [
            `after #${first.seq}`,
            await after(ledger, home, first),
            `after #${second.seq}`,
            await after(ledger, home, second),
          ] as const;
        })();
  const name = (label: string, text: string | null): string =>
    `${file} ${label}${text === null ? ' (no file)' : ''}`;
  const hunks = unifiedDiff(a ?? '', b ?? '');
  if (hunks.length === 0 && (a === null) === (b === null))
    return [`no differences between ${labelA} and ${labelB}`];
  return [`--- ${name(labelA, a)}`, `+++ ${name(labelB, b)}`, ...hunks];
}

/** What one undo did. */
interface Undone {
  line: string;
  notices: string[];
}

/**
 * Writes back a colony file's content from before `target` and records that as a new change,
 * "undo of #n", under whoever asked (ADR-0029 point 2). The caller holds the file-history lease.
 */
async function undoColonyFile(
  ledger: Ledger,
  home: string,
  file: string,
  target: HistoryRow,
): Promise<Undone> {
  const wanted = await before(ledger, home, target);
  const abs = path.join(home, ...file.split('/'));
  const current = await readVersion(abs);
  if (wanted === null ? current === undefined : current?.text === wanted) {
    return {
      line: `${file} already has its content from before #${target.seq}; nothing to undo`,
      notices: [],
    };
  }
  if (wanted === null) await rm(abs);
  else await writeTextFile(abs, wanted);
  const now = await readVersion(abs);
  const [recorded] = await ledger.recordFiles([
    {
      path: file,
      hash: now?.hash ?? null,
      text: now?.text ?? null,
      stat: now?.stat ?? null,
      undoOf: target.seq,
    },
  ]);
  const what =
    wanted === null
      ? `removed ${file}, which #${target.seq} created`
      : `${file} is back to its content from before #${target.seq}`;
  return {
    line: `undid #${target.seq}: ${what}; recorded as #${recorded!.row.seq}`,
    notices: redactionNotices(recorded ? [recorded] : []),
  };
}

/**
 * Writes back a project folder's file from before `target`, from file history's store, and records
 * that as a new change, "undo of #n" (P16 phase 2). The content it replaces is copied first (under
 * the size cap), so the undo can be undone too. A file edited since the job left it stays as it is,
 * unless `overEdits`; then your version is copied whatever its size. Agents share the folder, so one
 * that works there now is no reason to refuse, but it is said.
 */
async function undoProjectFile(
  ledger: Ledger,
  home: string,
  capBytes: number,
  file: string,
  target: HistoryRow,
  overEdits: boolean,
): Promise<Undone> {
  const { project, rel } = parseProjectPath(file)!;
  // Recorded by an older version: putting it back would move a branch or drop commits.
  if (isGitOwn(rel)) throw new AppError(`${file} is git's own, so it isn't undone`);
  const folder = (await ledger.project(project))?.path;
  if (!folder) throw new AppError(`project ${project} has no folder to undo ${rel} in`);
  const body = bodyOf(target);
  if (body.store?.before === false) {
    throw new AppError(
      `${file}'s content from before #${target.seq} wasn't copied (over the size cap or the disk budget), so it can't be undone`,
    );
  }
  const wanted = await storedBytes(
    home,
    body.store?.before ?? null,
    `the version before #${target.seq}`,
  );
  const abs = path.join(folder, ...rel.split('/'));
  const current = existsSync(abs) ? await readFile(abs) : undefined;
  if (wanted === null ? current === undefined : current !== undefined && current.equals(wanted)) {
    return {
      line: `${file} already has its content from before #${target.seq}; nothing to undo`,
      notices: [],
    };
  }
  const edited = !(await asLeft(ledger, file, target, current));
  if (edited && !overEdits) {
    throw new AppError(
      `${file} was edited since the job, so it's left as it is (\`--over-my-edits\` undoes it too)`,
      {
        fix: 'your version is kept in the history either way',
      },
    );
  }
  const replaced: string | null | false =
    current === undefined
      ? null
      : edited || current.length <= capBytes
        ? await putBlob(home, current)
        : false;
  if (wanted === null) {
    await rm(abs);
  } else {
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, wanted);
  }
  const stat = wanted === null ? null : await lstat(abs);
  const [recorded] = await ledger.recordFiles([
    {
      path: file,
      hash: wanted === null ? null : sha256(wanted),
      text: null,
      stat: stat ? { size: stat.size, mtimeMs: stat.mtimeMs } : null,
      kind: wanted === null ? 'deleted' : current === undefined ? 'created' : 'changed',
      store: { before: replaced, after: wanted === null ? null : sha256(wanted) },
      undoOf: target.seq,
      project,
    },
  ]);
  const what =
    wanted === null
      ? `removed ${file}, which #${target.seq} created`
      : `${file} is back to its content from before #${target.seq}`;
  return {
    line: `undid #${target.seq}: ${what}; recorded as #${recorded!.row.seq}`,
    notices: await workingIn(ledger, project, folder),
  };
}

/** A note for each task whose agent works in `folder` itself now: it may not expect the undo. */
async function workingIn(ledger: Ledger, project: string, folder: string): Promise<string[]> {
  const tasks = new Set<string>();
  for (const run of await ledger.runningRuns()) {
    if (run.task === null) continue;
    const cwd = await ledger.runCwd(run.id);
    if (cwd !== undefined && sameFolder(cwd, folder)) tasks.add(run.task);
  }
  return [...tasks].map(
    (task) => `note: task ${shortId(task)} works in project ${project}'s folder now`,
  );
}

/**
 * Whether the file is still as the job that made `target` left it, going by its own changes and the
 * undos of them (your later edits are in neither).
 */
async function asLeft(
  ledger: Ledger,
  file: string,
  target: HistoryRow,
  current: Buffer | undefined,
): Promise<boolean> {
  const runs = bodyOf(target).runs ?? [];
  const last =
    (await ledger.fileChanges(file))
      .filter(
        (row) =>
          row.seq > target.seq &&
          (bodyOf(row).undo_of !== undefined ||
            (bodyOf(row).runs ?? []).some((run) => runs.includes(run))),
      )
      .at(-1) ?? target;
  const body = bodyOf(last);
  if (body.change === 'deleted') return current === undefined;
  if (current === undefined) return false;
  const left = body.store?.after;
  return sha256(current) === (typeof left === 'string' ? left : body.hash);
}

/**
 * Undoes `targets` (each a file and the change whose earlier content goes back), yours only
 * (FR-12.28): colony files under the file-history lease, after what changed outside is recorded,
 * so the recorder never takes the write for a change made outside. What can't be undone is listed
 * after the rest is done.
 */
async function undoAll(
  ledger: Ledger,
  home: string,
  capBytes: number,
  targets: readonly { file: string; target: HistoryRow }[],
  overEdits: boolean,
): Promise<{ lines: string[]; notices: string[]; failed: string[] }> {
  // Yours only (FR-12.28): a run is refused, and recorded, before a file is touched (ADR-0023).
  ledger.onlyYou('history --undo');
  const lines: string[] = [];
  const notices: string[] = [];
  const failed: string[] = [];
  const colony = targets.filter((one) => !isProjectPath(one.file));
  if (colony.length > 0) {
    if (!(await waitForFileHistory(ledger))) {
      throw new RefusedError('another process is recording file history right now', {
        fix: 'try again in a moment',
      });
    }
    try {
      notices.push(...redactionNotices(await recordHeld(ledger, home)));
      for (const { file, target } of colony) {
        try {
          const done = await undoColonyFile(ledger, home, file, target);
          lines.push(done.line);
          notices.push(...done.notices);
        } catch (error) {
          if (!(error instanceof AppError) || targets.length === 1) throw error;
          failed.push(`${file}: ${error.message}`);
        }
      }
    } finally {
      await ledger.releaseLease(LEASES.fileHistory);
    }
  }
  for (const { file, target } of targets.filter((one) => isProjectPath(one.file))) {
    try {
      const done = await undoProjectFile(ledger, home, capBytes, file, target, overEdits);
      lines.push(done.line);
      notices.push(...done.notices.filter((one) => !notices.includes(one)));
    } catch (error) {
      if (!(error instanceof AppError) || targets.length === 1) throw error;
      failed.push(`${file}: ${error.message}`);
    }
  }
  return { lines, notices, failed };
}

/** Each change with the lines it added and removed, as `history` prints them. */
async function listChanges(
  ctx: Context,
  ledger: Ledger,
  changes: HistoryRow[],
  empty: string,
  withPath: boolean,
): Promise<void> {
  const counted = [];
  for (const row of changes) {
    counted.push({ row, counts: await changeCounts(ledger, ctx.home.dir, row) });
  }
  if (ctx.json) {
    ctx.io.stdout(`${JSON.stringify(counted.map(({ row, counts }) => ({ ...row, ...counts })))}\n`);
  } else if (changes.length === 0) {
    ctx.io.stdout(`${empty}\n`);
  } else {
    ctx.io.stdout(
      counted.map(({ row, counts }) => `${formatChange(row, counts, withPath)}\n`).join(''),
    );
  }
}

/** The first change a run made to each file it changed, in the order of its files' names. */
function firstPerFile(changes: HistoryRow[]): { file: string; target: HistoryRow }[] {
  const first = new Map<string, HistoryRow>();
  for (const row of changes) {
    const file = bodyOf(row).path;
    if (!first.has(file)) first.set(file, row);
  }
  return [...first]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([file, target]) => ({ file, target }));
}

/** What the last of `changes` to `file` left there, by its hash. */
function lastOf(changes: readonly HistoryRow[], file: string): string | null | undefined {
  return changes.map(bodyOf).findLast((one) => one.path === file)?.hash;
}

/** The file of a run's changes `text` names: as listed, or by its path in a project's folder. */
function runFileNamed(changes: HistoryRow[], text: string, run: string): string {
  const wanted = text.replace(/\\/g, '/').replace(/^\.\//, '');
  const files = [...new Set(changes.map((row) => bodyOf(row).path))];
  if (files.includes(wanted)) return wanted;
  const matches = files.filter((file) => parseProjectPath(file)?.rel === wanted);
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new UsageError(`"${text}" names a file in more than one project`, {
      fix: `give it as listed, e.g. ${matches[0]}`,
    });
  }
  throw new AppError(`run ${shortId(run)} changed no file ${text}`, {
    fix: `see its changes with \`${COMMAND} history --run ${shortId(run)}\``,
  });
}

/** Prints what undoing did, and fails when something couldn't be undone. */
function undoneOut(ctx: Context, result: { lines: string[]; notices: string[]; failed: string[] }) {
  for (const line of result.notices) ctx.io.stderr(`${line}\n`);
  ctx.io.stdout(result.lines.map((line) => `${line}\n`).join(''));
  if (result.failed.length > 0) {
    throw new AppError(
      `${result.failed.length} file(s) couldn't be undone:\n${result.failed.map((line) => `  ${line}`).join('\n')}`,
    );
  }
}

/**
 * The ledger for `history`: it records your folder's changes first (ADR-0029), except when the
 * daemon runs a call that only reads (no `--undo`) with its own ledger: the daemon records them on
 * its cycle, and the read takes the ledger as it is (P25).
 */
function ledgerFor<T>(
  ctx: Context,
  reading: boolean,
  fn: (ledger: Ledger) => Promise<T>,
): Promise<T> {
  return reading && ctx.ledger ? withReadLedger(ctx, fn) : withLedger(ctx, fn, { record: true });
}

export const historyCommand: CommandSpec = {
  name: 'history',
  // Only reads: a console view may read from it (ADR-0033 point 2).
  reads: (_args, options) => options.undo === undefined,
  readsSpec: { unless: ['--undo'] },
  sameForAll: true,
  summary: "list a file's or a run's changes, compare two of them, or undo them",
  needsHome: true,
  configure(command) {
    command
      .argument(
        '[file]',
        "a file in your colony, e.g. persons/ana/person.toml, or a project folder's file",
      )
      .option('--run <run>', 'the changes one run made, instead of one file')
      .option(
        '--compare <changes...>',
        'compare the file after two changes, or before and after one, e.g. --compare 7 12',
      )
      .option(
        '--undo [change]',
        "write back the content from before this change; with --run, all of the run's changes, or one file of them",
      )
      .option('--over-my-edits', 'with --undo: undo files edited since the job left them too');
  },
  async run(ctx, args, options) {
    const fileArg = args[0] === undefined ? undefined : String(args[0]);
    const runArg = options.run as string | undefined;
    const refs = options.compare as string[] | undefined;
    const undoRef = options.undo as string | true | undefined;
    const overEdits = options.overMyEdits === true;
    if (overEdits && undoRef === undefined)
      throw new UsageError('--over-my-edits goes with --undo');
    if (refs && undoRef !== undefined) throw new UsageError('give --compare or --undo, not both');
    if (runArg !== undefined && fileArg !== undefined) {
      throw new UsageError('give a file or --run, not both', {
        fix: `to undo one file of a run: \`${COMMAND} history --run <run> --undo <file>\``,
      });
    }
    if (runArg === undefined && fileArg === undefined) {
      throw new UsageError('give a file or --run <run>');
    }
    if (runArg !== undefined && refs) {
      throw new UsageError('--compare takes a file, not --run');
    }
    const settings = await ctx.settings();
    const home = ctx.home.dir;
    await ledgerFor(ctx, undoRef === undefined, async (ledger) => {
      if (undoRef !== undefined) ledger.onlyYou('history --undo');
      if (runArg !== undefined) {
        const run = await resolveId(ledger, 'run', runArg);
        const visible = await visibleFor(ledger, home);
        const row = await ledger.run(run);
        if (row && !visible.all) await mustSee(visible, await projectOfRun(ledger, row));
        const changes = await seenChanges(visible, await ledger.runFileChanges(run));
        if (changes.length === 0) {
          const runRow = await ledger.run(run);
          const taskRow = runRow?.task ? await ledger.task(runRow.task) : undefined;
          const handed = taskRow ? await handedIn(ledger, taskRow.id) : undefined;
          if (taskRow?.project && handed?.sha) {
            const deps = await cliHostDeps(ctx, ledger);
            const repo = await projectRepo(deps, taskRow.project);
            // The handed-in id as a full sha (a short one works).
            const sha = repo ? await fullCommit(deps.git, repo.path, handed.sha) : undefined;
            if (repo && !sha) {
              throw new AppError(`commit ${handed.sha} isn't a single commit of ${repo.path}`);
            }
            if (repo && sha) {
              const stats = parseNumstat(
                await gitOut(deps.git, repo.path, ['show', '--numstat', '--format=', sha]),
              );
              if (undoRef !== undefined) {
                ctx.io.stdout(
                  `run ${shortId(run)} worked in a git worktree (commit ${sha.slice(0, 12)}): undo a merged commit with \`${COMMAND} merge --undo ${shortId(taskRow.id)}\`\n`,
                );
                return;
              }
              if (ctx.json) {
                ctx.io.stdout(
                  `${JSON.stringify(
                    {
                      run,
                      task: taskRow.id,
                      project: taskRow.project,
                      commit: sha,
                      branch: handed.type === 'commit' ? handed.branch : undefined,
                      files: stats,
                    },
                    null,
                    2,
                  )}\n`,
                );
                return;
              }
              if (stats.length === 0) {
                ctx.io.stdout(
                  `run ${shortId(run)} committed ${sha.slice(0, 12)} with no file changes\n`,
                );
                return;
              }
              const branch = handed.type === 'commit' ? ` on ${handed.branch}` : '';
              ctx.io.stdout(
                `run ${shortId(run)} committed ${sha.slice(0, 12)}${branch} (in project ${taskRow.project}):\n`,
              );
              for (const one of stats) {
                ctx.io.stdout(`  ${one.path}  +${one.added}/-${one.removed}\n`);
              }
              ctx.io.stdout(
                `see \`${COMMAND} diff ${shortId(taskRow.id)}\` for the diff, or \`${COMMAND} merge --undo ${shortId(taskRow.id)}\` to revert a local merge\n`,
              );
              return;
            }
          }
        }
        if (undoRef === undefined) {
          await listChanges(ctx, ledger, changes, `run ${shortId(run)} changed no file`, true);
          return;
        }
        const targets = firstPerFile(changes);
        const chosen =
          undoRef === true
            ? targets
            : targets.filter((one) => one.file === runFileNamed(changes, undoRef, run));
        if (chosen.length === 0) {
          ctx.io.stdout(`run ${shortId(run)} changed no file; nothing to undo\n`);
          return;
        }
        // A file changed again since the run is left as it is and named (FR-12.30).
        // An undo of one of the run's own changes (this run's file undone alone) isn't a later change.
        const ours = new Set(changes.map((row) => row.id));
        const oursSeq = new Set(changes.map((row) => row.seq));
        const undoable: typeof chosen = [];
        const since: string[] = [];
        // A file nothing shows the run wrote may be yours or another job's: only by name, or with the flag.
        const made = undoRef === true && !overEdits && row;
        const unsure = new Set(
          made
            ? (await sureChanges(ledger, row, changes)).unsure.map((one) => bodyOf(one).path)
            : [],
        );
        const left: string[] = [];
        for (const one of chosen) {
          if (unsure.has(one.file)) {
            const rel = parseProjectPath(one.file)?.rel ?? one.file;
            left.push(
              `left ${rel} as it is: it changed while this run worked, but nothing shows the run wrote it; to undo it too: ${COMMAND} history --run ${shortId(run)} --undo "${rel}"`,
            );
            continue;
          }
          const rows = await ledger.fileChanges(one.file);
          const latest = rows.at(-1);
          // A later run's change that was undone doesn't count either: the file is as this run left it.
          const standing = standingChange(rows);
          const undoOf = (latest?.body as { undo_of?: number } | undefined)?.undo_of;
          if (
            latest &&
            !overEdits &&
            !ours.has(latest.id) &&
            !(standing !== undefined && ours.has(standing.id)) &&
            bodyOf(latest).hash !== lastOf(changes, one.file) &&
            !(undoOf !== undefined && oursSeq.has(undoOf))
          ) {
            since.push(
              `${one.file}: changed since the run (#${latest.seq}), so it's left as it is (\`--over-my-edits\` undoes it too)`,
            );
          } else {
            undoable.push(one);
          }
        }
        const result =
          undoable.length === 0
            ? { lines: [], notices: [], failed: [] }
            : await undoAll(ledger, home, settings.history.maxFileBytes, undoable, overEdits);
        undoneOut(ctx, {
          ...result,
          lines: [...result.lines, ...left],
          failed: [...since, ...result.failed],
        });
        return;
      }
      const file = await historyPath(ledger, home, ctx.io.cwd, fileArg!);
      const visible = await visibleFor(ledger, home);
      if (!visible.all) {
        await mustSee(
          visible,
          parseProjectPath(file)?.project ?? (await ledger.fileAuthor(file))?.project,
        );
      }
      const changes = await ledger.fileChanges(file);
      if (undoRef !== undefined) {
        if (undoRef === true) {
          throw new UsageError('--undo takes the change to undo, e.g. --undo 12');
        }
        const target = findChange(changes, ledger, undoRef, file);
        undoneOut(
          ctx,
          await undoAll(ledger, home, settings.history.maxFileBytes, [{ file, target }], overEdits),
        );
        return;
      }
      if (refs) {
        const lines = await compare(ledger, home, changes, file, refs);
        ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
        return;
      }
      // Each change with the lines it added and removed (FR-12.09).
      await listChanges(ctx, ledger, changes, `no recorded changes to ${file}`, false);
    });
  },
};
