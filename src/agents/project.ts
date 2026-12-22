// `antctl project add <name> [path]`, `project set` and `project remove` (FR-15.19, FR-15.28,
// FR-15.06): the project folder's default shape and a `project.added`, `project.changed` or
// `project.removed` row naming who did it. A project always has a folder of its own: the one given,
// or the one you're in. It asks nothing; what depends on the project is found out by the agents as
// they work. A file already there is kept as it is.
import { existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { AppError, UsageError } from '../errors.js';
import { editTomlFile, formatTomlValue } from '../files/toml-edit.js';
import { writeTextFile } from '../files/write.js';
import { writeRecorded } from '../history/recorder.js';
import type { Ledger, ProjectRow, RecordedFile, WorktreeRow } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { folderWithin } from '../sync/proposals.js';
import { WORK_DIR, worktreeDir } from '../worktrees/worktrees.js';
import { PROJECT_FILE, PROJECT_FOLDERS, projectDir } from './files.js';
import { badName } from './names.js';

export interface AddedProject {
  project: ProjectRow;
  dir: string;
  /** Files written and folders created, from your colony; files already there are kept. */
  wrote: string[];
  folders: string[];
  kept: string[];
  recorded: RecordedFile[];
}

/** The default files of a new project's folder. */
export function projectFiles(name: string, repo: string): Record<string, string> {
  return {
    [PROJECT_FILE]: [
      `# Project ${name}'s settings. Rules found out about the project (e.g. how it merges) are added here.`,
      `path = ${formatTomlValue(repo)}  # the project's own folder`,
      '',
    ].join('\n'),
    'setup.toml': [
      `# How a worktree of project ${name} is made ready, e.g. installing its dependencies. Agents fill`,
      '# it in as they find out.',
      '',
    ].join('\n'),
    'rules.md': '',
  };
}

/**
 * True when `folder` is strictly below your colony's folder of worktrees: the only place in the
 * nest or a colony where a project's folder may be, e.g. a git worktree somebody made there by hand.
 */
export function belowWorkFolder(folder: string, home: string): boolean {
  const work = path.join(home, WORK_DIR);
  return folderWithin(folder, work) && !folderWithin(work, folder);
}

/**
 * The folder `repo` names from `cwd` (the folder you're in when none is given), refused when it
 * isn't a folder, is your colony or inside it (but for a folder below its `work/`), is or is inside
 * a worktree antctl made, which it removes itself, or another project has exactly it.
 */
async function checkedFolder(
  ledger: Ledger,
  home: string,
  name: string,
  repo: string | undefined,
  cwd: string,
): Promise<string> {
  const folder = path.resolve(cwd, repo ?? '.');
  if (!existsSync(folder) || !statSync(folder).isDirectory()) {
    throw new UsageError(`${folder} isn't a folder`, { fix: "give the project's own folder" });
  }
  if (folderWithin(folder, home) && !belowWorkFolder(folder, home)) {
    throw new UsageError(
      `${folder} is your colony or inside it, so it can't be a project's folder`,
      {
        fix: "give the project's own folder, e.g. its repo",
      },
    );
  }
  const made = (await ledger.worktrees()).find((row) =>
    folderWithin(folder, worktreeDir(home, row.path)),
  );
  if (made) {
    throw new UsageError(
      `${folder} is in a worktree antctl made (${worktreeDir(home, made.path)}), and antctl removes those when their task ends, so it can't be a project's folder`,
      {
        fix: "give a worktree you made yourself, or the project's own folder, e.g. its repo",
      },
    );
  }
  const key = (one: string): string =>
    process.platform === 'win32' ? path.resolve(one).toLowerCase() : path.resolve(one);
  const other = (await ledger.projects()).find(
    (one) => one.name !== name && one.path !== null && key(one.path) === key(folder),
  );
  if (other) {
    throw new UsageError(`project ${other.name} works in ${folder} already`, {
      fix: 'give another folder',
    });
  }
  return folder;
}

/**
 * Adds project `name`, which works in `repo`, or in `cwd` when none is given. A name already taken
 * is refused, naming `project set` and `project remove`.
 */
export async function addProject(
  ledger: Ledger,
  home: string,
  name: string,
  repo: string | undefined,
  cwd: string,
): Promise<AddedProject> {
  const bad = badName(name);
  if (bad) throw new UsageError(`can't name a project "${name}": ${bad}`);
  const folder = await checkedFolder(ledger, home, name, repo, cwd);
  const dir = projectDir(home, name);
  const rel = `team/projects/${name}`;
  const wrote: string[] = [];
  const kept: string[] = [];
  const folders: string[] = [];
  let project: ProjectRow | undefined;
  const recorded = await writeRecorded(ledger, home, async () => {
    project = await ledger.addProject(name, folder);
    mkdirSync(dir, { recursive: true });
    for (const [file, text] of Object.entries(projectFiles(name, folder))) {
      const abs = path.join(dir, file);
      if (existsSync(abs)) {
        // A name added again after `project remove`: its kept settings get the new folder.
        if (file === PROJECT_FILE) {
          await editTomlFile(abs, [{ path: ['path'], value: folder }]);
          wrote.push(`${rel}/${file}`);
        } else kept.push(`${rel}/${file}`);
        continue;
      }
      await writeTextFile(abs, text);
      wrote.push(`${rel}/${file}`);
    }
    for (const sub of PROJECT_FOLDERS) {
      const abs = path.join(dir, sub);
      if (existsSync(abs)) continue;
      mkdirSync(abs, { recursive: true });
      folders.push(`${rel}/${sub}`);
    }
    return wrote;
  });
  return { project: project!, dir, wrote, folders, kept, recorded };
}

export interface ChangedProject {
  project: ProjectRow;
  /** Its worktrees still there: they belong to the old folder until cleaned. */
  worktrees: WorktreeRow[];
  recorded: RecordedFile[];
}

/**
 * Changes project `name`'s folder to `folder` (from `cwd`): a `project.changed` row, and the
 * `path` line of its `project.toml` with it.
 */
export async function setProjectPath(
  ledger: Ledger,
  home: string,
  name: string,
  folder: string,
  cwd: string,
): Promise<ChangedProject> {
  if (!(await ledger.project(name))) {
    throw new AppError(`there's no project "${name}"`, {
      fix: `see the projects with \`${COMMAND} project list\``,
    });
  }
  const checked = await checkedFolder(ledger, home, name, folder, cwd);
  let project: ProjectRow | undefined;
  const recorded = await writeRecorded(ledger, home, async () => {
    project = await ledger.changeProject(name, checked);
    const file = path.join(projectDir(home, name), PROJECT_FILE);
    if (!existsSync(file)) {
      mkdirSync(path.dirname(file), { recursive: true });
      await writeTextFile(file, projectFiles(name, checked)[PROJECT_FILE]!);
    } else {
      await editTomlFile(file, [{ path: ['path'], value: checked }]);
    }
    return [`team/projects/${name}/${PROJECT_FILE}`];
  });
  const worktrees = (await ledger.worktrees()).filter(
    (row) => row.project === name && row.removedAt === null,
  );
  return { project: project!, worktrees, recorded };
}

/** Removes project `name` from the ledger's projects; its folder in `team/projects/` stays. */
export async function removeProject(ledger: Ledger, name: string): Promise<void> {
  await ledger.removeProject(name);
}
