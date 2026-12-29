// `antctl project add <name> [path]`, `project set <name> --path <folder>`, `project remove <name>`,
// `project list` and `project show <project>` (P05 phase 3, P12 point 0.7, P23 point 3; FR-15.19,
// FR-15.20, FR-15.28, FR-15.06). `list` and `show` only read, so a console view may read them with
// `--json` (ADR-0033 point 2): a project's path and whether its folder is there, merge rules (as last
// read into its `project.toml`), setup recipe and worktrees, each worktree with whether it's there
// and its size from the last disk measurement.
import { changeOwnSetup, OWN_SETUP_HELP } from './own-option.js';
import { collect } from './create.js';
import { fallbackOption } from '../lanes/fallback-option.js';
import { readLanes } from '../lanes/lanes-file.js';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  addProject,
  belowWorkFolder,
  OWN_WORKTREES,
  removeProject,
  setProjectPath,
  setWorktrees,
} from '../agents/project.js';
import { declaredInstructionFiles } from '../context/build.js';
import { LedgerGuard } from '../mods/guard.js';
import { PartsLoader } from '../mods/loader.js';
import { ruleAboveLines } from '../agents/reach.js';
import { rulesAbove } from '../runs/guard.js';
import { PROJECT_FILE, projectDir, projectSettingsPath } from '../agents/files.js';
import { projectFiles } from '../agents/project.js';
import { editTomlFile } from '../files/toml-edit.js';
import { writeTextFile } from '../files/write.js';
import { writeRecorded } from '../history/recorder.js';
import { keptUse } from '../disk/measure.js';
import { nestDir } from '../home/home.js';
import { localMinute } from '../ui/ago.js';
import { AppError, UsageError } from '../errors.js';
import type { Ledger, ProjectRow } from '../ledger/ledger.js';
import { keptRules, rulesText, type MergeRules } from '../merge/rules.js';
import { COMMAND } from '../name.js';
import { commandLine, readRecipe, recipePath, type Recipe } from '../worktrees/recipe.js';
import { worktreeDir, worktreeRoot } from '../worktrees/worktrees.js';
import {
  folderNote,
  limitLine,
  projectStatuses,
  type FolderState,
  type LimitStatus,
} from './agents-status.js';
import type { CommandSpec, Context } from './context.js';
import { shortId } from './ids.js';
import { redactionNotices, withLedger } from './open.js';
import { withReadLedger } from './read-ledger.js';
import { table } from './status.js';
import { folderWithin } from '../files/folders.js';
import { sizeText } from '../units.js';

/**
 * Refuses a project folder that is the nest or inside it, as for your colony; a folder below your
 * colony's `work/` passes.
 */
function notInNest(ctx: Context, repo: string | undefined): void {
  const folder = path.resolve(ctx.io.cwd, repo ?? '.');
  const nest = nestDir(ctx.io.env, ctx.io.homedir, ctx.io.cwd);
  if (folderWithin(folder, nest) && !belowWorkFolder(folder, ctx.home.dir)) {
    throw new UsageError(
      `${folder} is in ${nest}, where colonies live, so it can't be a project's folder`,
      {
        fix: "give the project's own folder, e.g. its repo",
      },
    );
  }
}

const addCommand: CommandSpec = {
  name: 'add',
  summary: 'add a project: its folder in team/projects/, recorded in the ledger',
  needsHome: true,
  configure(command) {
    command
      .argument('<name>', 'its name: lowercase letters, digits and "-"')
      .argument(
        '[path]',
        "the project's own folder, e.g. its repo (default: the folder you're in)",
      );
  },
  async run(ctx, args) {
    const name = String(args[0]);
    const repo = typeof args[1] === 'string' ? args[1] : undefined;
    notInNest(ctx, repo);
    const added = await withLedger(ctx, (ledger) =>
      addProject(ledger, ctx.home.dir, name, repo, ctx.io.cwd),
    );
    const lines = [
      `added project ${name} (${added.project.path}), in ${added.dir}:`,
      ...added.wrote.map((file) => `  wrote ${file}`),
      ...added.folders.map((folder) => `  made ${folder}/`),
      ...added.kept.map((file) => `  kept ${file}, which was there`),
    ];
    // Fields, not `lines`, with `--json` (P19 point 12).
    ctx.io.stdout(
      ctx.json
        ? `${JSON.stringify({ name, path: added.project.path, dir: added.dir, wrote: added.wrote, madeFolders: added.folders, kept: added.kept }, null, 2)}\n`
        : lines.map((line) => `${line}\n`).join(''),
    );
    for (const line of redactionNotices(added.recorded)) ctx.io.stderr(`${line}\n`);
  },
};

/** `project set --paid-use`: yours only, written into its project.toml. */
async function changePaidUse(ctx: Context, name: string, paidUse: boolean): Promise<void> {
  const recorded = await withLedger(ctx, async (ledger) => {
    ledger.onlyYou('project set --paid-use');
    const project = await ledger.project(name);
    if (!project) {
      throw new AppError(`there's no project "${name}"`, {
        fix: `see the projects with \`${COMMAND} project list\``,
      });
    }
    return writeRecorded(ledger, ctx.home.dir, async () => {
      const file = path.join(projectDir(ctx.home.dir, name), PROJECT_FILE);
      if (!existsSync(file)) {
        mkdirSync(path.dirname(file), { recursive: true });
        await writeTextFile(file, projectFiles(name, project.path ?? '')[PROJECT_FILE]!);
      }
      await editTomlFile(file, [{ path: ['paid_use'], value: paidUse }]);
      return [projectSettingsPath(name)];
    });
  });
  ctx.io.stdout(`project ${name}: paid use ${paidUse ? 'allowed' : 'not allowed'}\n`);
  for (const line of redactionNotices(recorded)) ctx.io.stderr(`${line}\n`);
}

/** `project set --fallback`: yours only, written into its project.toml; none given takes it out. */
async function changeFallback(
  ctx: Context,
  name: string,
  typed: string[] | undefined,
): Promise<void> {
  const value =
    typed === undefined
      ? undefined
      : fallbackOption((await readLanes(ctx.home.dir)).file, (await ctx.settings()).similar, typed);
  const recorded = await withLedger(ctx, async (ledger) => {
    ledger.onlyYou('project set --fallback');
    const project = await ledger.project(name);
    if (!project) {
      throw new AppError(`there's no project "${name}"`, {
        fix: `see the projects with \`${COMMAND} project list\``,
      });
    }
    return writeRecorded(ledger, ctx.home.dir, async () => {
      const file = path.join(projectDir(ctx.home.dir, name), PROJECT_FILE);
      if (!existsSync(file)) {
        mkdirSync(path.dirname(file), { recursive: true });
        await writeTextFile(file, projectFiles(name, project.path ?? '')[PROJECT_FILE]!);
      }
      await editTomlFile(file, [
        {
          path: ['fallback'],
          value: value === undefined ? null : typeof value === 'string' ? value : [...value],
        },
      ]);
      return [projectSettingsPath(name)];
    });
  });
  const said = value === undefined ? 'nothing named' : JSON.stringify(value);
  ctx.io.stdout(`project ${name}: fallback ${said}\n`);
  for (const line of redactionNotices(recorded)) ctx.io.stderr(`${line}\n`);
}

/** `project set --worktrees`: where the project's new worktrees go. */
async function changeWorktrees(ctx: Context, name: string, folder: string): Promise<void> {
  const { cwd, homedir } = ctx.io;
  const { root, recorded, old } = await withLedger(ctx, async (ledger) => {
    const done = await setWorktrees(ledger, ctx.home.dir, { name, folder, cwd, homedir });
    const rows = (await ledger.worktrees()).filter((row) => row.project === name);
    const dirs = rows.map((row) => worktreeDir(ctx.home.dir, row.path));
    return { ...done, old: dirs.filter((dir) => !folderWithin(dir, done.root)) };
  });
  const stay =
    old.length === 0 ? '' : `; the ${old.length} there already stay until they are cleaned up`;
  ctx.io.stdout(
    ctx.json
      ? `${JSON.stringify({ name, worktrees: root, elsewhere: old }, null, 2)}\n`
      : `new worktrees of ${name} go in ${root}${stay}\n`,
  );
  for (const line of redactionNotices(recorded)) ctx.io.stderr(`${line}\n`);
}

const setCommand: CommandSpec = {
  name: 'set',
  summary: "change a project's own folder, or where its worktrees go",
  needsHome: true,
  configure(command) {
    command
      .argument('<name>', "the project's name")
      .option('--path <folder>', "the project's own folder")
      .option(
        '--worktrees <folder>',
        `the folder its new worktrees go in, or "${OWN_WORKTREES}" for ${COMMAND}'s own`,
      )
      .option('--paid-use', 'its jobs may go on for money once a plan is used up (only you)')
      .option('--no-paid-use', 'its jobs never go on for money')
      .option(
        '--fallback <what>',
        'what takes over in its jobs: models (repeatable), a group or "none" (only you)',
        collect,
      )
      .option('--no-fallbacks', 'nothing named for it: any equal model takes over (only you)')
      .option('--own-setup <what>', OWN_SETUP_HELP, collect)
      .addHelpText(
        'after',
        `\nExamples:\n  ${COMMAND} project set acme --path ../acme\n  ${COMMAND} project set acme --worktrees D:/worktrees`,
      );
  },
  async run(ctx, args, options) {
    const name = String(args[0]);
    const paid = typeof options.paidUse === 'boolean';
    if (paid) await changePaidUse(ctx, name, options.paidUse as boolean);
    const typed = options.fallback as string[] | undefined;
    const takes = typed !== undefined || options.fallbacks === false;
    if (takes) await changeFallback(ctx, name, typed);
    const ownSetup = options.ownSetup as string[] | undefined;
    if (ownSetup !== undefined) await changeOwnSetup(ctx, 'project', name, ownSetup);
    if (typeof options.worktrees === 'string') await changeWorktrees(ctx, name, options.worktrees);
    if (typeof options.path !== 'string') {
      if (paid || takes || ownSetup !== undefined || typeof options.worktrees === 'string') return;
      throw new UsageError('say what to change', { fix: 'give --path, --worktrees or --fallback' });
    }
    const folder = options.path;
    notInNest(ctx, folder);
    const changed = await withLedger(ctx, (ledger) =>
      setProjectPath(ledger, ctx.home.dir, name, folder, ctx.io.cwd),
    );
    const worktrees = changed.worktrees.map((row) => row.path);
    ctx.io.stdout(
      ctx.json
        ? `${JSON.stringify({ name, path: changed.project.path, worktrees }, null, 2)}\n`
        : `project ${name} works in ${changed.project.path} now\n`,
    );
    if (worktrees.length > 0) {
      ctx.io.stderr(
        `warning: worktrees of ${name} still there belong to its old folder until cleaned: ${worktrees.join(', ')}\n`,
      );
    }
    for (const line of redactionNotices(changed.recorded)) ctx.io.stderr(`${line}\n`);
  },
};

const removeCommand: CommandSpec = {
  name: 'remove',
  summary: 'remove a project; its history, tasks and files in team/projects/ stay',
  needsHome: true,
  configure(command) {
    command.argument('<name>', "the project's name");
  },
  async run(ctx, args) {
    const name = String(args[0]);
    await withLedger(ctx, (ledger) => removeProject(ledger, name));
    ctx.io.stdout(
      ctx.json
        ? `${JSON.stringify({ name, removed: true }, null, 2)}\n`
        : `removed project ${name}; its files in team/projects/${name}/ stay\n`,
    );
  },
};

/** One of a project's worktrees as `project show` gives it (FR-15.20). */
export interface ProjectWorktree {
  /** Its folder in yours, forward slashes, e.g. `work/<project>/t/<id8>`; absolute in a folder you chose. */
  path: string;
  /** Where it is on disk. */
  dir: string;
  kind: 'task' | 'person';
  agent: string | null;
  /** The task it belongs to now (a full id). */
  task: string | null;
  branch: string;
  base: string | null;
  createdAt: string;
  /** False when its folder is gone though the ledger still lists it. */
  there: boolean;
  /** Its size in bytes at the last disk measurement; null when it wasn't measured. */
  bytes: number | null;
}

/** A project's setup recipe: none, one that parsed, or why it doesn't. */
export type ProjectSetup =
  null | { file: string; recipe: Recipe } | { file: string; problem: string };

/** One project as `project show --json` gives it (FR-15.20). */
export interface ProjectView {
  name: string;
  /** The project's own folder (e.g. its repo); null on an old ledger. */
  path: string | null;
  /** `ok`, `none` (no folder) or `missing` (its folder isn't there). */
  pathState: FolderState;
  /** Its folder in yours: `team/projects/<name>`. */
  folder: string;
  creator: string;
  addedAt: string;
  limits: LimitStatus[];
  /** Its merge rules as last read into its `project.toml`; null before they were read. */
  merge: MergeRules | null;
  setup: ProjectSetup;
  /** Files with rules in a folder above the project's: no agent gets them. */
  rulesAbove: string[];
  /** The folder its new worktrees go in. */
  worktreeFolder: string;
  /** The worktrees still there, oldest first. */
  worktrees: ProjectWorktree[];
  /** Its worktrees' bytes at the last disk measurement (ADR-0013 §9), and when that was. */
  disk: { bytes: number | null; measuredAt: string | null };
}

/** One project as `project list --json` gives it. */
export interface ProjectListed {
  name: string;
  path: string | null;
  /** `ok`, `none` (no folder) or `missing` (its folder isn't there). */
  folder: FolderState;
  creator: string;
  addedAt: string;
  worktrees: number;
  /** When its merge rules were read; null before. */
  mergeReadAt: string | null;
  /** `ok`, `problem` (it doesn't parse) or `none`. */
  setup: 'ok' | 'problem' | 'none';
}

function setupOf(read: Awaited<ReturnType<typeof readRecipe>>, project: string): ProjectSetup {
  if (read === undefined) return null;
  return 'problem' in read
    ? { file: recipePath(project), problem: read.problem }
    : { file: recipePath(project), recipe: read.recipe };
}

/** The project `name`, or an error pointing to the list. */
async function knownProject(ledger: Ledger, name: string): Promise<ProjectRow> {
  const project = await ledger.project(name);
  if (!project) {
    throw new AppError(`there's no project "${name}"`, {
      fix: `see the projects with \`${COMMAND} project list\``,
    });
  }
  return project;
}

/** The names agent tools give their files with rules, e.g. `AGENTS.md`. */
export async function ruleFileNames(ctx: Context, ledger: Ledger): Promise<string[]> {
  const loader = new PartsLoader({
    home: ctx.home.dir,
    safe: ctx.safe,
    guard: new LedgerGuard(ledger, ctx.home.dir, { readOnly: true }),
    ...(ctx.io.builtInDir ? { builtInDir: ctx.io.builtInDir } : {}),
    ...(ctx.io.appVersion ? { appVersion: ctx.io.appVersion } : {}),
  });
  return declaredInstructionFiles(loader);
}

/** The files with rules above a project's folder, which no agent gets; none without a folder. */
export async function rulesAboveOf(
  ctx: Context,
  ledger: Ledger,
  folder: string | null | undefined,
): Promise<string[]> {
  if (folder === null || folder === undefined) return [];
  return rulesAbove(folder, ctx.io.homedir, await ruleFileNames(ctx, ledger));
}

/** `project show`'s view of one project. */
async function projectView(ctx: Context, ledger: Ledger, name: string): Promise<ProjectView> {
  const project = await knownProject(ledger, name);
  const home = ctx.home.dir;
  const status = (await projectStatuses(ctx, ledger)).find((one) => one.name === name);
  const use = await keptUse(ledger);
  const worktrees = (await ledger.worktrees())
    .filter((row) => row.project === name && row.removedAt === null)
    .map((row): ProjectWorktree => ({
      path: row.path,
      dir: worktreeDir(home, row.path),
      kind: row.kind,
      agent: row.agent,
      task: row.task,
      branch: row.branch,
      base: row.base,
      createdAt: row.createdAt,
      there: existsSync(worktreeDir(home, row.path)),
      bytes: use?.worktrees[row.path] ?? null,
    }));
  return {
    name,
    path: project.path,
    pathState: status?.folder ?? 'none',
    folder: projectDir(home, name),
    creator: project.creator,
    addedAt: project.addedAt,
    limits: status?.limits ?? [],
    merge: (await keptRules(home, name)) ?? null,
    setup: setupOf(await readRecipe(home, name), name),
    rulesAbove:
      status?.folder === 'ok' && project.path !== null
        ? await rulesAboveOf(ctx, ledger, project.path)
        : [],
    worktreeFolder: worktreeDir(home, worktreeRoot(home, name)),
    worktrees,
    disk: {
      bytes: use ? worktrees.reduce((sum, one) => sum + (one.bytes ?? 0), 0) : null,
      measuredAt: use ? new Date(use.at).toISOString() : null,
    },
  };
}

/** A recipe in one line: its setup command and what else it holds. */
function recipeLine(recipe: Recipe): string {
  return [
    recipe.setup ? `setup \`${commandLine(recipe.setup)}\`` : 'no setup command',
    ...(recipe.deps?.length ? [`${recipe.deps.length} shared dependency store(s)`] : []),
    ...(recipe.copy?.length ? [`${recipe.copy.length} file(s) copied in`] : []),
    ...(recipe.build_output?.length ? [`build output ${recipe.build_output.join(', ')}`] : []),
  ].join(', ');
}

/** `project show` as lines. */
function viewLines(view: ProjectView): string[] {
  const out = [
    `project ${view.name}`,
    `  path: ${view.path ?? 'none'}`,
    ...(folderNote(view.name, view.pathState)
      ? [`  ${folderNote(view.name, view.pathState)}`]
      : []),
    `  folder: ${view.folder}`,
    `  added by ${view.creator}, ${localMinute(view.addedAt)}`,
    `  limits: ${view.limits.map(limitLine).join('; ') || 'none'}`,
  ];
  if (view.merge) {
    out.push(
      ...rulesText(view.name, view.merge)
        .split('\n')
        .map((line) => `  ${line}`),
    );
  } else {
    out.push(
      `  merge rules: not read yet (read before its first merge, or by \`${COMMAND} merge rules ${view.name}\`)`,
    );
  }
  const setup = view.setup;
  if (setup === null) out.push('  setup recipe: none');
  else if ('problem' in setup) {
    out.push(`  setup recipe ${setup.file}: doesn't parse: ${setup.problem}`);
  } else out.push(`  setup recipe ${setup.file}: ${recipeLine(setup.recipe)}`);
  for (const file of view.rulesAbove) {
    out.push(...ruleAboveLines(file, view.name).map((line) => `  ${line}`));
  }
  if (view.worktrees.length === 0) {
    out.push(`  worktrees: none; new ones go in ${view.worktreeFolder}`);
  } else {
    out.push(
      `  worktrees (new ones go in ${view.worktreeFolder}):`,
      ...table([
        ['path', 'kind', 'agent', 'task', 'branch', 'size'],
        ...view.worktrees.map((one) => [
          one.path,
          one.kind,
          one.agent ?? '-',
          one.task === null ? '-' : shortId(one.task),
          one.branch,
          one.there ? (one.bytes === null ? '-' : sizeText(one.bytes)) : 'gone',
        ]),
      ]).map((line) => `    ${line}`),
    );
  }
  return out;
}

const listCommand: CommandSpec = {
  name: 'list',
  // Only reads: a console view may read from it (ADR-0033 point 2).
  reads: true,
  sameForAll: true,
  summary: 'list the projects: path, worktrees, merge rules and setup recipe',
  needsHome: true,
  configure(command) {
    command.addHelpText('after', `\nExample:\n  ${COMMAND} project list --json`);
  },
  async run(ctx) {
    const listed = await withReadLedger(ctx, async (ledger) => {
      const worktrees = (await ledger.worktrees()).filter((row) => row.removedAt === null);
      const out: ProjectListed[] = [];
      const statuses = await projectStatuses(ctx, ledger);
      for (const project of await ledger.projects()) {
        const read = await readRecipe(ctx.home.dir, project.name);
        out.push({
          name: project.name,
          path: project.path,
          folder: statuses.find((one) => one.name === project.name)?.folder ?? 'none',
          creator: project.creator,
          addedAt: project.addedAt,
          worktrees: worktrees.filter((row) => row.project === project.name).length,
          mergeReadAt: (await keptRules(ctx.home.dir, project.name))?.read_at ?? null,
          setup: read === undefined ? 'none' : 'problem' in read ? 'problem' : 'ok',
        });
      }
      return out;
    });
    if (ctx.json) {
      ctx.io.stdout(`${JSON.stringify({ projects: listed }, null, 2)}\n`);
      return;
    }
    if (listed.length === 0) {
      ctx.io.stdout(`no projects yet; \`${COMMAND} project add <name> [path]\` adds one\n`);
      return;
    }
    const lines = table([
      ['project', 'path', 'worktrees', 'merge rules', 'setup recipe'],
      ...listed.map((one) => [
        one.name,
        one.path ?? '-',
        String(one.worktrees),
        one.mergeReadAt === null ? 'not read' : `read ${one.mergeReadAt.slice(0, 10)}`,
        one.setup,
      ]),
    ]);
    const notes = listed.flatMap((one) => {
      const note = folderNote(one.name, one.folder);
      return note ? [`${one.name}: ${note}`] : [];
    });
    ctx.io.stdout([...lines, ...notes].map((line) => `${line}\n`).join(''));
  },
};

const showCommand: CommandSpec = {
  name: 'show',
  // Only reads: a console view may read from it (ADR-0033 point 2).
  reads: true,
  sameForAll: true,
  summary: 'show a project: its path, merge rules, setup recipe and worktrees',
  needsHome: true,
  configure(command) {
    command
      .argument('<project>', "the project's name, e.g. acme")
      .addHelpText('after', `\nExample:\n  ${COMMAND} project show acme --json`);
  },
  async run(ctx, args) {
    const view = await withReadLedger(ctx, (ledger) => projectView(ctx, ledger, String(args[0])));
    ctx.io.stdout(
      ctx.json
        ? `${JSON.stringify(view, null, 2)}\n`
        : viewLines(view)
            .map((line) => `${line}\n`)
            .join(''),
    );
  },
};

// `antctl project add|set|remove|list|show` (FR-15.19, FR-15.20, FR-15.28).
export const projectCommand: CommandSpec = {
  name: 'project',
  summary: 'add, change, remove, list or show projects',
  needsHome: true,
  subcommands: [addCommand, setCommand, removeCommand, listCommand, showCommand],
  run() {
    throw new UsageError('say what to do', {
      fix: `use \`${COMMAND} project add <name> [path]\`, \`project set <name> --path <folder>\`, \`project remove <name>\`, \`project list\` or \`project show <project>\``,
    });
  },
};
