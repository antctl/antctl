// Suggest flows, the last row of the Setup screen (P68 phase 3; FR-17.59): what a sync of the folder
// would read and use, and how far one is. Counting and starting are the commands a session runs
// (`sync --list`, `sync --setup-answer`), each a program of its own: reading many sessions takes
// seconds, which must not freeze the UI, and a sync once started goes on when the UI closes.
import { execFile, spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { spaceOf } from '../desk/space.js';
import type { Context } from '../cli/context.js';
import { daemonLogFile } from '../daemon/daemon.js';
import type { Ledger } from '../ledger/ledger.js';
import { isFinalTask } from '../ledger/states.js';
import { sessionName } from '../sessions/names.js';
import { projectSession, routedQuestions } from '../sessions/route.js';
import type { Estimate } from '../sync/sources.js';
import type { SetupSuggest } from '../ui/setup/types.js';
import { dayText } from './words.js';

/** How long a finished count is shown again without counting anew. */
const COUNT_KEPT_MS = 10 * 60_000;
/** A count of a very large history is given up after this. */
const COUNT_LIMIT_MS = 3 * 60_000;

/** What `sync --list --json` says beside the sources. */
interface Listed {
  estimate: Estimate;
  anything: boolean;
  ready: boolean;
}

export interface Suggester {
  item(): Promise<SetupSuggest>;
  /** Starts a sync, or records "not now"; `item` says how it went. */
  answer(answer: 'yes' | 'no'): void;
  /** Grows when a count or a start ended, so the screen reads again. */
  version(): number;
  /** Ends a count that still runs; a start goes on. */
  close(): void;
}

/** The last thing a failed command said, without its `error:`. */
function whyOf(output: string): string {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const error = lines.filter((line) => /^error:/i.test(line)).at(-1) ?? lines.at(-1);
  return error?.replace(/^error:\s*/i, '') ?? 'it ended without saying why';
}

export function suggester(ctx: Context, ledger: Ledger, at: string): Suggester {
  const folder = spaceOf(at);
  const argv = (...rest: string[]): string[] => [
    ...(process.argv[1] ? [process.argv[1]] : []),
    '--colony',
    ctx.home.dir,
    'sync',
    '--folder',
    folder,
    ...rest,
  ];
  let version = 0;
  let count: { at: number; listed?: Listed; problem?: string } | undefined;
  let counting: ReturnType<typeof execFile> | undefined;
  let answering: 'yes' | 'no' | undefined;
  let problem: string | undefined;

  const startCount = (): void => {
    if (counting) return;
    counting = execFile(
      process.execPath,
      argv('--list', '--json'),
      {
        cwd: folder,
        env: ctx.io.env,
        windowsHide: true,
        timeout: COUNT_LIMIT_MS,
        maxBuffer: 64 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        counting = undefined;
        count = { at: Date.now() };
        try {
          if (error) throw error;
          count.listed = JSON.parse(stdout) as Listed;
        } catch {
          count.problem = error?.killed ? 'counting took too long' : whyOf(stderr);
        }
        version += 1;
      },
    );
  };

  /** The newest sync of the folder: when, and what its task waits for. */
  const lastSync = async (): Promise<
    ({ at: string; state: 'ended' | 'looking' | 'asks' } & { task?: string }) | undefined
  > => {
    const { SYNC_EVENTS } = await import('../sync/sources.js');
    const rows = await ledger.history({ type: SYNC_EVENTS.requested });
    const row = rows.reverse().find((one) => (one.body as { folder?: unknown }).folder === folder);
    if (!row) return undefined;
    const { task: id } = row.body as { task?: unknown };
    const task = typeof id === 'string' ? await ledger.task(id) : undefined;
    if (!task || isFinalTask(task.state)) return { at: row.at, state: 'ended' };
    const asks = (await ledger.mainQuestions()).some((one) => one.task === task.id);
    return { at: row.at, state: asks ? 'asks' : 'looking', task: task.id };
  };

  const item = async (): Promise<SetupSuggest> => {
    const { setupAnswer } = await import('../sync/sources.js');
    const last = await lastSync();
    const open = await projectSession(ledger, folder);
    const said = await setupAnswer(ledger, folder);
    const out: SetupSuggest = {
      folder,
      ...(said === undefined ? {} : { answer: said }),
      ...(last ? { last: dayText(last.at) } : {}),
      ...(open ? { session: sessionName(open) } : {}),
      ...(problem === undefined ? {} : { problem }),
      now: { state: 'counting' },
    };
    if (answering === 'yes') return { ...out, now: { state: 'starting' } };
    if (last?.state === 'looking') return { ...out, now: { state: 'looking', since: last.at } };
    if (last?.state === 'asks') {
      const to = (await routedQuestions(ledger, { pin: false })).find(
        (one) => one.request.task === last.task,
      )?.to;
      return { ...out, now: { state: 'asks', ...(to ? { session: sessionName(to) } : {}) } };
    }
    // Counted before the last sync, it would offer the same again.
    if (
      count &&
      (Date.now() - count.at > COUNT_KEPT_MS || (last && Date.parse(last.at) > count.at))
    ) {
      count = undefined;
    }
    if (!count) {
      startCount();
      return out;
    }
    if (!count.listed) return { ...out, now: { state: 'failed', why: count.problem ?? '' } };
    const { estimate, anything, ready } = count.listed;
    if (!anything) return { ...out, now: { state: 'nothing' } };
    if (!ready) return { ...out, now: { state: 'no-model' } };
    return {
      ...out,
      now: {
        state: 'ready',
        sessions: estimate.sessions,
        commits: estimate.commits,
        tokens: estimate.tokens + estimate.proposalsTokens,
        models: [...new Set(estimate.vendors.flatMap((one) => (one.lane ? [one.lane] : [])))],
      },
    };
  };

  return {
    item,
    version: () => version,
    answer(answer) {
      if (answering !== undefined) return;
      answering = answer;
      problem = undefined;
      // What it says goes to a file, not a pipe: with the UI closed a pipe would break and end it.
      const file = path.join(path.dirname(daemonLogFile(ctx.home.dir)), 'suggest.log');
      mkdirSync(path.dirname(file), { recursive: true });
      const out = openSync(file, 'w');
      let ended = false;
      const done = (failed: boolean, why?: string): void => {
        if (ended) return;
        ended = true;
        if (failed) problem = why ?? whyOf(readFileSync(file, 'utf8'));
        answering = undefined;
        version += 1;
      };
      const child = spawn(
        process.execPath,
        argv('--setup-answer', answer, ...(answer === 'yes' ? ['--for-project'] : [])),
        {
          cwd: folder,
          env: ctx.io.env,
          detached: true,
          windowsHide: true,
          stdio: ['ignore', out, out],
        },
      );
      closeSync(out);
      child.on('error', (error) => done(true, error.message));
      child.on('exit', (code) => done(code !== 0));
      child.unref();
    },
    close() {
      counting?.kill();
    },
  };
}
