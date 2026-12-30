// A job's check, tried once as the job starts (P93): in a copy of the folder as it is then, beside the
// job, so nothing waits for it and nothing of yours changes. A check that can't run at all is told at
// once; one that passes already proves little when it passes at the end.
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Ledger } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { credentialPatterns, SECRET_PATTERNS } from '../redact/patterns.js';
import { redactText } from '../redact/redact.js';
import { commitOfNow } from '../worktrees/copies.js';
import { git, gitOut, isGitRepo, type GitEnv } from '../worktrees/git.js';
import { runCheckCommand, type CheckRan } from './command.js';

export const CHECK_BEFORE_EVENT = 'check.before';

/** How long it may take: it is only a look, and the job goes on beside it. */
const LIMIT_MS = 120_000;
/** A project with more files than this isn't copied for it. */
const MOST_FILES = 20_000;
/** Folders git leaves out that a check needs: linked into the copy, not copied. */
const DEPS = new Set(['node_modules', '.venv', 'venv', 'vendor']);
const MOST_LINKS = 50;
const WHY_CHARS = 160;

export interface CheckBefore {
  /** `cant-run`: its command isn't there; `skipped`: it wasn't tried. */
  state: 'passed' | 'failed' | 'cant-run' | 'skipped';
  /** What it said, or why it wasn't tried; one line. */
  why: string | null;
}

/** What a shell says of a command it doesn't find, and npm of a script. */
const NOT_THERE =
  /is not recognized as an internal or external command|command not found|: not found|npm error missing script/i;

/** The line of `output` that says most: the first that names an error, else the last. */
function tellingLine(output: string): string {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const line =
    lines.find((one) => NOT_THERE.test(one)) ??
    lines.find((one) => /^(?:\w*error\b|\w*Error:|✖|FAIL)/i.test(one)) ??
    lines.at(-1) ??
    '';
  return line.length > WHY_CHARS ? `${line.slice(0, WHY_CHARS - 1)}…` : line;
}

/** What the look found; undefined when it was cut off and says nothing. */
export function readBefore(ran: CheckRan, output: string): CheckBefore | undefined {
  if (ran.timedOut) return { state: 'skipped', why: 'it takes longer than two minutes' };
  if (ran.code === 0) return { state: 'passed', why: null };
  const said = tellingLine(output);
  if (ran.code === undefined) {
    return ran.error === undefined ? undefined : { state: 'cant-run', why: ran.error };
  }
  if (ran.code === 9009 || ran.code === 127 || NOT_THERE.test(said)) {
    const name =
      /'([^']+)' is not recognized/.exec(said)?.[1] ??
      /([^\s:]+): (?:command )?not found/.exec(said)?.[1];
    if (name !== undefined) return { state: 'cant-run', why: `"${name}" is no command here` };
    return { state: 'cant-run', why: said === '' ? 'its command was not found' : said };
  }
  return { state: 'failed', why: `exit ${ran.code}${said === '' ? '' : `: ${said}`}` };
}

export interface CheckBeforeInput {
  ledger: Ledger;
  git: GitEnv;
  task: string;
  command: string;
  /** Where the job works. */
  folder: string;
  env: Record<string, string>;
  /** Ends it with the job's run. */
  signal: AbortSignal;
}

/** Tries the check and records what came of it. It never throws: the job doesn't depend on it. */
export async function checkBefore(input: CheckBeforeInput): Promise<void> {
  try {
    const found = await lookBefore(input);
    if (found === undefined || input.signal.aborted) return;
    await input.ledger.recordHarness(
      CHECK_BEFORE_EVENT,
      {
        ...{ task: input.task, check: input.command, state: found.state, said: found.why },
        // The words of the notice.
        why: `its check can't run: \`${input.command}\` (${found.why ?? 'no reason given'})`,
      },
      found.state === 'cant-run' ? { tell: 'assigner', kind: 'notice' } : {},
    );
  } catch {
    // Without it the job is as it was before there was such a look.
  }
}

async function lookBefore(input: CheckBeforeInput): Promise<CheckBefore | undefined> {
  const { folder, signal } = input;
  if (!(await isGitRepo(input.git, folder))) {
    return { state: 'skipped', why: 'the folder has no version control to copy it from' };
  }
  const commit = await commitOfNow(input.git, folder);
  const root = await gitOut(input.git, folder, ['rev-parse', '--show-toplevel']);
  const inner = await gitOut(input.git, folder, ['rev-parse', '--show-prefix']);
  const names = await gitOut(input.git, root, ['ls-tree', '-r', '--name-only', commit]);
  if (names.split('\n').length > MOST_FILES) {
    return { state: 'skipped', why: 'the project is too big to copy for it' };
  }
  const temp = mkdtempSync(path.join(tmpdir(), `${COMMAND}-check-before-`));
  const links: string[] = [];
  try {
    const tree = path.join(temp, 'tree');
    mkdirSync(tree);
    // An index of its own, so yours isn't touched and no worktree is left to clean up.
    const own: GitEnv = {
      ...input.git,
      env: { ...input.git.env, GIT_INDEX_FILE: path.join(temp, 'index') },
    };
    await gitOut(own, root, ['read-tree', commit]);
    await gitOut(own, root, ['checkout-index', '-a', '-f', `--prefix=${tree}${path.sep}`]);
    const ignored = await git(input.git, root, [
      ...['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'],
    ]);
    for (const name of ignored.stdout.split('\0')) {
      const rel = name.replace(/\/$/, '');
      if (rel === name || links.length >= MOST_LINKS || !DEPS.has(path.posix.basename(rel)))
        continue;
      const at = path.join(tree, rel);
      if (existsSync(at) || !existsSync(path.dirname(at))) continue;
      symlinkSync(path.join(root, rel), at, process.platform === 'win32' ? 'junction' : 'dir');
      links.push(at);
    }
    if (signal.aborted) return undefined;
    const ran = await runCheckCommand(input.command, {
      cwd: path.join(tree, inner),
      env: input.env,
      signal,
      timeoutMs: LIMIT_MS,
    });
    if (signal.aborted) return undefined;
    const output = redactText(ran.output, [
      ...credentialPatterns(input.ledger.hiddenValues()),
      ...SECRET_PATTERNS,
    ]).value;
    // The copy's own path means nothing to who reads it.
    return readBefore(ran, output.replaceAll(`${tree}${path.sep}`, '').replaceAll(tree, '.'));
  } finally {
    // The links first and by name, so removing the copy never reaches into your folders.
    let unlinked = true;
    for (const at of links) {
      try {
        unlinkSync(at);
      } catch {
        unlinked = !existsSync(at) && unlinked;
      }
    }
    if (unlinked) {
      try {
        rmSync(temp, { recursive: true, force: true });
      } catch {
        // A file still held by what the check started: the temporary folder is cleaned by the OS.
      }
    }
  }
}

/** What the look found for `task`, when there was one. */
export async function beforeOf(ledger: Ledger, task: string): Promise<CheckBefore | undefined> {
  const row = (await ledger.history({ type: CHECK_BEFORE_EVENT })).findLast(
    (one) => (one.body as { task?: unknown }).task === task,
  );
  if (row === undefined) return undefined;
  const { state, said } = row.body as { state: CheckBefore['state']; said?: unknown };
  return { state, why: typeof said === 'string' ? said : null };
}
