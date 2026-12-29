// A main session's file history (P23 point 4): the files a main session's tool changes in its space are
// recorded as the desk run's file changes, the same mechanism as a run in a folder without version
// control. The daemon looks at the space: once when the desk opens (the baseline, copying its files
// into the colony's store), when Enter is typed into the main session's terminal (at most one look per
// 2 s), on each full cycle while the desk is live, and once when it ends. A look lists the files
// again (in a git folder, only the files git sees), reads only those whose size or time changed,
// and records what differs from the last look, with the turn number: the count of Enters so far, an
// Enter's look made before the count goes up. A space inside your colony or the nest is left to the
// colony's own recorder. While a run holds the project's folder, the main session doesn't look: the run's
// end records what changed, and a new baseline is taken once the folder is free.
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { localCaller, outsideCaller } from '../cli/caller.js';
import { projectName } from '../agents/create.js';
import { addProject } from '../agents/project.js';
import { diskUse, sizeText } from '../disk/measure.js';
import {
  BATCH,
  folderHolder,
  hasSecret,
  hasVersionControl,
  isAsSeen,
  projectLeftOut,
  walkFolder,
  type Found,
  type LeftOut,
} from '../history/project.js';
import {
  hasBlob,
  hashFile,
  keepSeen,
  projectFilePath,
  putBlob,
  readSeen,
  sha256,
  storeBytes,
  type SeenFile,
  wantBlob,
} from '../history/store.js';
import type { FileChange, Ledger, RunFile } from '../ledger/ledger.js';
import type { Settings } from '../settings/settings.js';
import { folderWithin, projectOfFolder } from '../sync/proposals.js';
import { git, gitEnvOf, gitWhy } from '../worktrees/git.js';

/** At most one look per this long for Enters typed. */
const ENTER_WINDOW_MS = 2000;

export interface ChatHistoryDeps {
  /** The ledger as the harness. */
  ledger: Ledger;
  /** Your colony's folder. */
  home: string;
  /** The nest's folder. */
  nest: string;
  env: NodeJS.ProcessEnv;
  /** The desk's run: the changes are its own. */
  run: string;
  /** The desk's space: the folder its tool works in. */
  space: string;
  settings: () => Settings;
  log: (line: string) => void;
}

/** A file as the last look found it: its hash when it was read (the stored copy's name). */
interface Seen {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  hash?: string;
}

/** A file's change found by a look, before it's recorded. */
interface Change {
  rel: string;
  kind: 'created' | 'changed' | 'deleted';
  old: Seen | undefined;
  now: Seen | undefined;
}

/** The main session's file history, one per live desk. */
export class ChatHistory {
  /** True for a space the colony's own recorder covers: nothing is looked at. */
  readonly skipped: boolean;
  /** What the looks recorded so far, one entry per file by its path in the project (a task run's report lists them). */
  private readonly recordedFiles = new Map<string, RunFile>();
  /** The files as the last look left them, by their path in the space; none before the baseline. */
  private state: Map<string, Seen> | undefined;
  /** Set while a run held the project's folder: the next look takes a new baseline. */
  private stale = false;
  private turn = 0;
  /** Enters typed that no look has counted yet. */
  private owed = 0;
  private lastEnterLook = 0;
  private timer: NodeJS.Timeout | undefined;
  private ended = false;
  /** The looks, one after another. */
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly deps: ChatHistoryDeps) {
    this.skipped = folderWithin(deps.space, deps.home) || folderWithin(deps.space, deps.nest);
  }

  /** Takes the space as it is now. Runs in the background; looks wait for it. */
  baseline(): Promise<void> {
    return this.queue(async () => {
      if (this.skipped) return;
      this.state = await this.takeBaseline();
    });
  }

  /** Enter was typed: a look now, or at the end of the window when one was made less than 2 s ago. */
  enter(): void {
    if (this.skipped || this.ended) return;
    this.owed++;
    if (this.timer) return;
    const wait = this.lastEnterLook + ENTER_WINDOW_MS - Date.now();
    if (wait <= 0) {
      void this.enterLook();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.enterLook();
    }, wait);
    this.timer.unref();
  }

  /** The files recorded as this run's so far, by path (a task's run lists them in its report). */
  recorded(): RunFile[] {
    return [...this.recordedFiles.values()].sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    );
  }

  /** One look, for the daemon's full cycle: under the turn now, or the turn given (a task's run counts its own). */
  look(turn?: number): Promise<void> {
    return this.queue(() => this.lookNow(turn ?? this.turn));
  }

  /** One last look, as the desk (or a task's run) ends. */
  final(turn?: number): Promise<void> {
    this.ended = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    return this.queue(() => this.lookNow(turn ?? this.turn));
  }

  private enterLook(): Promise<void> {
    this.lastEnterLook = Date.now();
    return this.queue(async () => {
      const typed = this.owed;
      this.owed = 0;
      await this.lookNow(this.turn);
      this.turn += typed;
    });
  }

  /** Runs `step` after the looks before it; its failure is logged, and never stops the next. */
  private queue(step: () => Promise<void>): Promise<void> {
    const next = this.chain.then(step).catch((error: unknown) => {
      this.deps.log(
        `main session history of ${this.deps.space}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    this.chain = next;
    return next;
  }

  /** The space's files: those git sees in a git folder, else the run walk's, outside the colony. */
  private async list(leftOut: LeftOut): Promise<Map<string, Found>> {
    const { space, home, settings, env } = this.deps;
    const inColony = folderWithin(home, space);
    if (hasVersionControl(space)) {
      const result = await git(
        gitEnvOf({ home, env, settings: settings() }),
        space,
        ['ls-files', '-co', '--exclude-standard', '-z'],
        { timeoutMs: 120_000 },
      );
      if (result.code === 0) {
        const names = [...new Set(result.stdout.split('\0').filter((name) => name !== ''))];
        const found = new Map<string, Found>();
        for (let at = 0; at < names.length; at += 64) {
          await Promise.all(
            names.slice(at, at + 64).map(async (rel) => {
              const abs = path.join(space, ...rel.split('/'));
              if (inColony && folderWithin(abs, home)) return;
              const stat = await lstat(abs).catch(() => undefined);
              if (!stat?.isFile()) return;
              const { size, mtimeMs, ctimeMs } = stat;
              found.set(rel, { abs, size, mtimeMs, ctimeMs });
            }),
          );
        }
        return found;
      }
      this.deps.log(`main session history of ${space}: git couldn't list it (${gitWhy(result)})`);
    }
    return walkFolder(space, leftOut, [home]);
  }

  /** What the run walk leaves out of the space: the project's own, else the settings' names. */
  private async leftOut(project: string | undefined, folder: string | null): Promise<LeftOut> {
    const { home, space } = this.deps;
    const settings = this.deps.settings();
    // The recipe's folders are named from the project's folder: they fit only when it's the space.
    if (
      project !== undefined &&
      folder !== null &&
      folderWithin(folder, space) &&
      folderWithin(space, folder)
    ) {
      return projectLeftOut(home, project, settings);
    }
    return { names: settings.history.skipFolders, paths: [] };
  }

  /** The project whose folder holds the space, with its folder. */
  private async projectOf(): Promise<{ name: string; folder: string } | undefined> {
    const projects = await this.deps.ledger.projects();
    const name = projectOfFolder(projects, this.deps.space);
    const folder = projects.find((one) => one.name === name)?.path;
    return name !== undefined && folder ? { name, folder } : undefined;
  }

  private async takeBaseline(): Promise<Map<string, Seen>> {
    const { home, space } = this.deps;
    const since = Date.now();
    const project = await this.projectOf();
    const found = await this.list(await this.leftOut(project?.name, project?.folder ?? null));
    const { files } = await this.scan(found, undefined, await readSeen(home, space));
    await keepSeen(home, space, files, since);
    return files;
  }

  private async lookNow(turn: number): Promise<void> {
    const { space, ledger } = this.deps;
    if (this.skipped) return;
    if (!(await lstat(space).catch(() => undefined))?.isDirectory()) return;
    const project = await this.projectOf();
    // The run's end records what changed while it held the folder.
    if (project && (await folderHolder(ledger, project.name))) {
      this.stale = true;
      return;
    }
    if (this.state === undefined || this.stale) {
      this.state = await this.takeBaseline();
      this.stale = false;
      return;
    }
    const found = await this.list(await this.leftOut(project?.name, project?.folder ?? null));
    const scanned = await this.scan(found, this.state);
    if (scanned.changes.length > 0) {
      await this.record(scanned.changes, turn, project);
    }
    this.state = scanned.files;
  }

  /**
   * Reads the files whose size or time differ from `old`, copies new versions into the store
   * (leaving out secrets and files over the cap; nothing new when the disk budget would go over),
   * and lists what changed. With no `old` it's a baseline: nothing is a change, and only the files
   * not as `known` from the last one are read.
   */
  private async scan(
    found: ReadonlyMap<string, Found>,
    old: ReadonlyMap<string, Seen> | undefined,
    known?: ReadonlyMap<string, SeenFile>,
  ): Promise<{ files: Map<string, Seen>; changes: Change[] }> {
    const { home } = this.deps;
    const { history, disk } = this.deps.settings();
    const files = new Map<string, Seen>();
    const changes: Change[] = [];
    const pending: { abs: string; hash: string; size: number }[] = [];
    for (const rel of [...found.keys()].sort()) {
      const file = found.get(rel)!;
      const was = old?.get(rel);
      const { size, mtimeMs, ctimeMs } = file;
      if (was?.size === size && was.mtimeMs === mtimeMs && was.ctimeMs === ctimeMs) {
        files.set(rel, was);
        continue;
      }
      const kept = known?.get(rel);
      if (isAsSeen(home, kept, file)) {
        files.set(rel, kept);
        continue;
      }
      let seen: Seen;
      try {
        if (file.size > history.maxFileBytes) {
          // Listed, not copied; read only for a change, to tell a touch from an edit.
          seen =
            old === undefined
              ? { size, mtimeMs, ctimeMs }
              : { size, mtimeMs, ctimeMs, hash: await hashFile(file.abs) };
        } else {
          const bytes = await readFile(file.abs);
          const hash = sha256(bytes);
          seen = { size, mtimeMs, ctimeMs, hash };
          if (hasBlob(home, hash)) await wantBlob(home, hash);
          else if (was?.hash !== hash && !hasSecret(bytes)) {
            if (disk.budgetBytes === null) await putBlob(home, bytes);
            else pending.push({ abs: file.abs, hash, size: bytes.length });
          }
        }
      } catch {
        // Gone or locked since it was listed: as it was.
        if (was) files.set(rel, was);
        continue;
      }
      files.set(rel, seen);
      if (old === undefined) continue;
      if (was === undefined) changes.push({ rel, kind: 'created', old: undefined, now: seen });
      else if (was.hash === undefined || seen.hash === undefined || was.hash !== seen.hash) {
        changes.push({ rel, kind: 'changed', old: was, now: seen });
      }
    }
    if (old !== undefined) {
      for (const [rel, was] of old) {
        if (!found.has(rel)) changes.push({ rel, kind: 'deleted', old: was, now: undefined });
      }
    }
    if (pending.length > 0) await this.copyPending(pending);
    return { files, changes };
  }

  /** Copies the new versions when the disk budget allows; else says so and copies none. */
  private async copyPending(
    pending: readonly { abs: string; hash: string; size: number }[],
  ): Promise<void> {
    const { ledger, home, settings, space, log } = this.deps;
    const budget = settings().disk.budgetBytes!;
    const adding = [...new Map(pending.map((one) => [one.hash, one.size])).values()].reduce(
      (a, b) => a + b,
      0,
    );
    const used = (await diskUse(ledger, home)).total + (await storeBytes(home));
    if (used + adding > budget) {
      log(
        `main session history of ${space}: ${sizeText(adding)} more in file history's store is over the disk budget (${sizeText(budget)}, ${sizeText(used)} used): its changes are listed, not copied, so they can't be undone`,
      );
      return;
    }
    for (const one of pending) {
      try {
        await putBlob(home, await readFile(one.abs));
      } catch {
        // Gone since it was read: its change is listed, not copied.
      }
    }
  }

  /** Records `changes` as the desk run's, under the project that holds the space. */
  private async record(
    changes: readonly Change[],
    turn: number,
    holder: { name: string; folder: string } | undefined,
  ): Promise<void> {
    const { ledger, home, space, run } = this.deps;
    const project = holder ?? (await this.addSpaceAsProject());
    const base = path.relative(project.folder, space).split(path.sep).join('/');
    const inProject = (rel: string): string => (base === '' ? rel : `${base}/${rel}`);
    const stored = (seen: Seen | undefined): string | null | false => {
      if (seen === undefined) return null;
      return seen.hash !== undefined && hasBlob(home, seen.hash) ? seen.hash : false;
    };
    // Turn 0 is what changed before the first message: counted with the first turn.
    const runs = [{ run, turn: Math.max(1, turn) }];
    const rows: FileChange[] = changes.map((change) => ({
      path: projectFilePath(project.name, inProject(change.rel)),
      hash: change.now?.hash ?? null,
      text: null,
      stat: change.now ? { size: change.now.size, mtimeMs: change.now.mtimeMs } : null,
      kind: change.kind,
      store: { before: stored(change.old), after: change.now ? stored(change.now) : null },
      runs,
      project: project.name,
    }));
    // A file whose latest recorded version is this one already (e.g. an undo, recorded as yours)
    // isn't the main session's change.
    const fresh: FileChange[] = [];
    for (const row of rows) {
      const latest = (await ledger.fileChanges(row.path)).at(-1)?.body as
        { hash?: unknown } | undefined;
      if (latest === undefined || (latest.hash ?? null) !== row.hash) fresh.push(row);
    }
    const writer = ledger.as(outsideCaller());
    for (let i = 0; i < fresh.length; i += BATCH) {
      await writer.recordFiles(fresh.slice(i, i + BATCH));
    }
    const kept = new Set(fresh.map((row) => row.path));
    for (const change of changes) {
      const rel = inProject(change.rel);
      if (!kept.has(projectFilePath(project.name, rel))) continue;
      const before = this.recordedFiles.get(rel);
      if (before?.change === 'created' && change.kind === 'deleted') {
        this.recordedFiles.delete(rel);
        continue;
      }
      this.recordedFiles.set(rel, {
        path: rel,
        change: before?.change === 'created' && change.kind === 'changed' ? 'created' : change.kind,
        undoable: before ? before.undoable : stored(change.old) !== false,
      });
    }
  }

  /** The space as a project, by the rule `assign` uses for a one-off task in a folder. */
  private async addSpaceAsProject(): Promise<{ name: string; folder: string }> {
    const { ledger, home, space } = this.deps;
    const taken = new Set((await ledger.projects()).map((one) => one.name));
    const name = projectName(space, taken);
    const added = await addProject(ledger.as(localCaller()), home, name, space, space);
    return { name, folder: added.project.path ?? space };
  }
}
