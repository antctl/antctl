// Shared by P30's tests (docs/plans/P30-r09-fixes.md): a git project with a finished task whose work is
// on its branch (a removed copy of the folder), a usage row for what it cost, and small readers of the
// ledger. Runs are made straight in the ledger, as test/r06-git-review.test.ts does; no model is called.
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { QUOTA_EVENTS } from '../src/ledger/ledger.js';
import type { EndReason } from '../src/ledger/states.js';
import { PIPE_ENV } from '../src/name.js';
import { PipeServer } from '../src/pipe/server.js';
import { endTask } from '../src/runs/end.js';
import { recordReport } from '../src/runs/runner.js';
import { assign, core, fleet, liveRun, ok, withCore } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { cli } from './work-helpers.js';

export const git = (cwd: string, args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

/** A git repository `shop` on its main branch with one commit holding `price.js`. */
export function makeRepo(): { repo: string; main: string } {
  const repo = path.join(tempDir(), 'shop');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.name', 'Test']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  writeFileSync(path.join(repo, 'price.js'), 'old\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-qm', 'init']);
  return { repo, main: git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']) };
}

export interface Finished {
  home: string;
  repo: string;
  main: string;
  /** The long task id. */
  task: string;
  short: string;
  branch: string;
  sha: string;
  run: string;
}

export interface FinishOptions {
  /** The file the task commits on its branch (default `SUMMARY.md`). */
  file?: string;
  content?: string;
  title?: string;
  /** Money its run reported, in dollars. */
  cost?: number;
  /** Also report the file as an output at the path of its removed copy of the folder. */
  fileOutput?: boolean;
  /** The task's final state: `done` (default). */
  summary?: string;
}

/** A fleet with project `shop` (git) and, in it, one finished task of ana's whose commit is on a branch. */
export async function finishedIn(
  home: string,
  repo: string,
  main: string,
  options: FinishOptions = {},
): Promise<Finished> {
  const file = options.file ?? 'SUMMARY.md';
  const content = options.content ?? 'the summary text\n';
  const task = await assign(home, [
    'ana',
    '--task',
    options.title ?? 'write the summary',
    '--project',
    'shop',
  ]);
  const short = task.slice(-8);
  const branch = `antctl/ana/${short}`;
  git(repo, ['checkout', '-qb', branch]);
  writeFileSync(path.join(repo, file), content);
  git(repo, ['add', file]);
  git(repo, ['commit', '-qm', `add ${file}`]);
  const sha = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['checkout', '-q', main]);
  let run = '';
  await withCore(home, async (ledger) => {
    const started = await ledger.startRun({
      task,
      lane: 'claude-code/haiku',
      kind: 'task',
      agent: 'person:ana',
      why: 'test',
      effort: 'low',
    });
    run = started.id;
    if (options.cost !== undefined) {
      await ledger.append({
        type: QUOTA_EVENTS.usage,
        body: {
          run,
          task,
          lane: 'claude-code/haiku',
          pool: 'claude-plan',
          unit: 'tokens',
          source: 'reported',
          amounts: { input: 1_000, output: 300, cost_usd: options.cost },
        },
      });
    }
    await recordReport(
      ledger,
      { run, task, runKind: 'task', turn: 1, agent: 'person:ana' },
      {
        status: 'done',
        summary: options.summary ?? 'wrote the summary',
        outputs: [
          ...(options.fileOutput === false
            ? []
            : [
                {
                  type: 'file',
                  value: path.join(home, 'work', 'shop', 't', short, file),
                },
              ]),
          { type: 'commit', value: `${branch} ${sha}` },
        ],
        unsure: 'none',
        next: 'none',
      },
      'command',
    );
    await ledger.endRun(run, { reason: 'report', task: 'done' });
  });
  return { home, repo, main, task, short, branch, sha, run };
}

/** A fleet (person ana) with project `shop` and one finished git task; see `FinishOptions`. */
export async function finishedGit(options: FinishOptions = {}): Promise<Finished> {
  const home = await fleet(['ana']);
  const { repo, main } = makeRepo();
  await ok(home, ['project', 'add', 'shop', repo]);
  return finishedIn(home, repo, main, options);
}

/** `antctl <argv>` with your PATH, so git is found. */
export const withGit = (home: string, argv: string[]) => cli(home, argv, process.env);

/** How many rows the ledger holds (its history's end): what a read command must leave unchanged. */
export function ledgerEnd(home: string): Promise<number> {
  return withCore(home, (ledger) => ledger.historyEnd());
}

/** The plain-words list of P30 point 3: words everyday output doesn't use. */
export const PLAIN_WORDS: [string, RegExp][] = [
  ['colony', /\bcolon(y|ies)\b/i],
  ['nest', /\bnest\b/i],
  ['lane', /\blanes?\b/i],
  ['bare', /\bbare\b/i],
  ['one-off goal', /one-off goal/i],
  ['ledger', /\bledger\b/i],
  ['daemon', /\bdaemon\b/i],
  ['worktree', /\bworktrees?\b/i],
  ['pool', /\bpools?\b/i],
  ['quota', /\bquota\b/i],
  ['weighted', /\bweighted\b/i],
  ['handed in', /\bhanded in\b/i],
];

/** The words from `PLAIN_WORDS` that `text` uses, ignoring command names and paths in backticks. */
export function usedWords(text: string): string[] {
  // Commands (`antctl daemon --detach`) stay as typed (adjustment 6): only prose is checked.
  const prose = text.replace(/`[^`]*`/g, '').replace(/[A-Za-z]:\/[^\s]*/g, '');
  return PLAIN_WORDS.filter(([, pattern]) => pattern.test(prose)).map(([name]) => name);
}

/**
 * A task of ana's in project `shop` whose run raised the request `question` to you and ended
 * waiting, so the task is `waiting-decision`; its ids.
 */
export async function askedQuestion(
  home: string,
  question: string,
  title = 'pick a database',
): Promise<{ task: string; short: string; request: string }> {
  const task = await assign(home, ['ana', '--task', title, '--project', 'shop']);
  const live = await liveRun(home, 'person:ana', { task });
  const ledger = await core(home);
  const server = await PipeServer.start({ ledger });
  try {
    server.open(live.token, live.identity);
    await ok(home, ['request', 'you', question], { ...live.env, [PIPE_ENV]: server.address });
  } finally {
    await server.stop();
    await ledger.close();
  }
  await endRunAs(home, live.run, 'waiting');
  const request = await withCore(home, async (l) => (await l.requests({ task }))[0]!.id);
  return { task, short: task.slice(-8), request };
}

/** Ends run `run` with `reason`, its task moved as the harness moves it. */
export async function endRunAs(home: string, run: string, reason: EndReason): Promise<void> {
  await withCore(home, async (ledger) => {
    const row = (await ledger.run(run))!;
    const task = await endTask(ledger, row, reason, { report: undefined, interruptionsInARow: 2 });
    await ledger.endRun(run, { reason, ...(task ? { task } : {}) });
  });
}

/** A task of ana's in `shop` whose run ended `stuck`: held for its assigner (you). */
export async function heldTask(home: string, title = 'a stuck job'): Promise<string> {
  const task = await assign(home, ['ana', '--task', title, '--project', 'shop']);
  const live = await liveRun(home, 'person:ana', { task });
  await endRunAs(home, live.run, 'stuck');
  return task;
}

/** The pool windows lanes.toml needs for the plan's weekly share to show (the fleet's haiku lane's pool). */
export function withWindows(home: string, estimate = 10_000): void {
  appendFileSync(
    path.join(home, 'lanes.toml'),
    `
[pools.claude-plan]
spare_threshold = 70

[[pools.claude-plan.windows]]
name = "five_hour"
period = "5h"
source = "reported"
quota_estimate = ${estimate}

[[pools.claude-plan.windows]]
name = "seven_day"
period = "weekly"
source = "reported"
quota_estimate = ${estimate * 10}
`,
  );
}

/** A seven-day window usage report saying `used` of the plan (0.56 is 56%). */
export const weekly = (used: number) => ({
  windows: [
    {
      name: 'seven_day',
      period: 'weekly',
      used,
      resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
    },
  ],
});

/** A finished run of `task` on `lane` (pool `pool`) with one usage row of `body`. */
export async function usedRun(
  home: string,
  task: string,
  body: Record<string, unknown>,
  lane = 'claude-code/haiku',
  pool = 'claude-plan',
): Promise<void> {
  await withCore(home, async (ledger) => {
    const run = await ledger.startRun({
      task,
      lane,
      kind: 'task',
      agent: 'person:ana',
      why: 'test',
      effort: 'low',
    });
    await ledger.append({
      type: QUOTA_EVENTS.usage,
      body: { run: run.id, task, lane, pool, unit: 'tokens', source: 'reported', ...body },
    });
    await ledger.endRun(run.id, { reason: 'report', task: 'done' });
  });
}
