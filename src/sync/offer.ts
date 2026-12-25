// The first-run offer (FR-15.24, ADR-0034 point 8): in a folder with past agent sessions that was
// never set up, antctl's output asks the agent session to ask its user, once, whether antctl should
// learn from them. `guide` and `here` print the long text every time until the folder is answered;
// any other command ends with the short one, once per session and folder. Only an agent session you
// work in is asked: never a run, a desk or a plain shell. Like the banner it never fails a command
// and prints nothing when it can't tell. With no colony it opens and creates nothing. The count of
// past sessions reads as little as it can, stops after `COUNT_MS` (`guide`: `GUIDE_COUNT_MS`), and a finished one is kept per
// folder for a day. Imports stay light: the rest loads only once someone is to be asked.
import os from 'node:os';
import type { Context, Io } from '../cli/context.js';
import { spaceOf } from '../desk/space.js';
import { homeIsSetUp, ledgerFile, resolveHome, type Home } from '../home/home.js';
import type { Ledger } from '../ledger/ledger.js';
import { COMMAND, PRODUCT_NAME, RUN_TOKEN_ENV } from '../name.js';
import { envValue } from '../proc/env.js';
import { foundSession } from '../sessions/outside.js';
import type { Settings } from '../settings/settings.js';

/** How long the count of past sessions may take, ms. */
const COUNT_MS = 350;
/** The same for `guide`: a session reads it once, so a busy computer must not cost it the offer. */
export const GUIDE_COUNT_MS = 1500;
/** The same for the UI, which counts beside its work. */
const UI_COUNT_MS = 10_000;
/** How long a finished count of a folder is used again. */
const KEEP_MS = 24 * 60 * 60_000;
/** The offer's own ledger open waits no longer than this for a lock, ms. */
const BUSY_MS = 200;

/** The commands that end with no offer: they give it themselves, or aren't a session's work. */
const NO_OFFER = new Set([
  'guide',
  'here',
  'sync',
  'ui',
  'ledger',
  'wait',
  'update',
  'leave',
  'join',
  'init',
  'help',
]);

/** What the offer needs of a command's context. */
interface Asker {
  io: Pick<Io, 'env' | 'cwd' | 'builtInDir' | 'appVersion'>;
  home: Pick<Home, 'dir'>;
  safe: boolean;
  settings: () => Promise<Settings>;
}

/** The past sessions of a folder: how many per agent tool, and whether all were counted. */
interface Count {
  tools: [label: string, sessions: number][];
  finished: boolean;
}

const countName = (folder: string): string => `sync-offer-count|${folder}`;
const offeredName = (key: string, folder: string): string => `sync-offered|${key}|${folder}`;

/** Whether `folder` may still be offered a sync: not answered, and none was asked for. */
export async function folderOpen(ledger: Ledger, folder: string): Promise<boolean> {
  const { SYNC_EVENTS, setupAnswer } = await import('./sources.js');
  if ((await setupAnswer(ledger, folder)) !== undefined) return false;
  const rows = await ledger.history({ type: SYNC_EVENTS.requested });
  return !rows.some((row) => (row.body as { folder?: unknown }).folder === folder);
}

/**
 * Whether the UI's Work screen has its button (FR-17.59): the folder has no answer yet, a model is
 * ready and there are past sessions to read. The count is the offer's own, kept for a day.
 */
export async function suggestHere(asker: Asker, ledger: Ledger, at: string): Promise<boolean> {
  const folder = spaceOf(at);
  if (!(await folderOpen(ledger, folder))) return false;
  const lanes = [...(await ledger.laneStates()).values()];
  if (!lanes.some((lane) => lane.state === 'ready')) return false;
  const past = await pastSessions(asker, ledger, await asker.settings(), folder, UI_COUNT_MS);
  return past.tools.some(([, sessions]) => sessions > 0);
}

/** True when the call comes from an agent session, outside every run, in a set-up colony. */
function mayAsk(asker: Asker): boolean {
  if (foundSession(asker.io.env, process.ppid).tool === 'shell') return false;
  if (envValue(asker.io.env, RUN_TOKEN_ENV)) return false;
  return homeIsSetUp(asker.home.dir);
}

/**
 * Counts the folder's past sessions, every agent tool side by side, for `limitMs` at most: then
 * the parts host is stopped and what was found by then stands.
 */
async function count(
  asker: Asker,
  ledger: Ledger,
  settings: Settings,
  folder: string,
  limitMs: number,
): Promise<Count> {
  const stop = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const outOfTime = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      stop.abort();
      resolve(false);
    }, limitMs);
  });
  const [{ ModHost }, { allowedEnvironment }] = await Promise.all([
    import('../host/client.js'),
    import('../proc/env.js'),
  ]);
  const host = new ModHost({
    env: allowedEnvironment(settings.runs.baseEnvironment, asker.io.env),
    callTimeoutMs: settings.modifications.callTimeoutMs,
  });
  // Starting it takes most of the count's time, so it starts while the rest loads.
  host.warm();
  const found = new Map<string, Set<string>>();
  const all = async (): Promise<true> => {
    const [{ LedgerGuard }, { PartsLoader }, history] = await Promise.all([
      import('../mods/guard.js'),
      import('../mods/loader.js'),
      import('../tool-history/history.js'),
    ]);
    const loader = new PartsLoader({
      home: asker.home.dir,
      safe: asker.safe,
      guard: new LedgerGuard(ledger, asker.home.dir),
      ...(asker.io.builtInDir ? { builtInDir: asker.io.builtInDir } : {}),
      ...(asker.io.appVersion ? { appVersion: asker.io.appVersion } : {}),
    });
    const parts = await history.adapterParts(loader);
    if (stop.signal.aborted) return true;
    const from = new Date(Date.now() - settings.sync.firstDays * 24 * 60 * 60_000);
    await Promise.all(
      parts.map(([name, part]) =>
        history.findToolHistory(name, part, {
          host,
          env: asker.io.env,
          folder,
          from,
          signal: stop.signal,
          countOnly: (label, id) => {
            const ids = found.get(label) ?? new Set<string>();
            found.set(label, ids.add(id));
          },
        }),
      ),
    );
    return true;
  };
  try {
    const finished = await Promise.race([all(), outOfTime]);
    return { tools: [...found].map(([label, ids]) => [label, ids.size]), finished };
  } finally {
    stop.abort();
    clearTimeout(timer);
    // Ended at once, not waited for: a host cut off in the middle of a call must not keep the
    // command running.
    const pid = host.pid;
    void host.stop().catch(() => undefined);
    if (pid !== undefined) {
      try {
        process.kill(pid);
      } catch {
        // Gone already.
      }
    }
  }
}

/** The kept count of `folder`, when it's still good. */
async function keptCount(ledger: Ledger, folder: string): Promise<Count | undefined> {
  const text = await ledger.cursor(countName(folder));
  if (text === undefined) return undefined;
  const kept = JSON.parse(text) as { at: number; tools: Count['tools'] };
  return Date.now() - kept.at < KEEP_MS ? { tools: kept.tools, finished: true } : undefined;
}

/** The kept count of `folder`, else a new one, kept when it finished in time. */
async function pastSessions(
  asker: Asker,
  ledger: Ledger,
  settings: Settings,
  folder: string,
  limitMs: number,
): Promise<Count> {
  const kept = await keptCount(ledger, folder);
  if (kept) return kept;
  const past = await count(asker, ledger, settings, folder, limitMs);
  if (past.finished) {
    const { coreCaller } = await import('../cli/caller.js');
    const text = JSON.stringify({ at: Date.now(), tools: past.tools });
    await ledger.as(coreCaller()).setCursor(countName(folder), text);
  }
  return past;
}

/**
 * What there is to offer in the call's folder, or nothing. `once` is the end-of-command offer: it
 * is given once per session and folder, and doesn't count again after a count that ran out of time
 * with nothing. `outsideRuns` is asked last, before the count: a ledger opened for the offer alone
 * hasn't looked yet whether the call comes from inside a run.
 */
async function offer(
  asker: Asker,
  ledger: Ledger,
  once: boolean,
  limitMs: number,
  outsideRuns?: () => Promise<boolean>,
): Promise<{ sessions: string; tokens: string } | undefined> {
  const caller = ledger.verifiedCaller;
  if (caller.kind !== 'local' || caller.desk !== undefined) return undefined;
  const folder = spaceOf(asker.io.cwd);
  const asked = offeredName(foundSession(asker.io.env, process.ppid).key, folder);
  if (once && (await ledger.cursor(asked)) !== undefined) return undefined;
  if (!(await folderOpen(ledger, folder))) return undefined;
  const lanes = [...(await ledger.laneStates()).values()];
  if (!lanes.some((lane) => lane.state === 'ready')) return undefined;
  if (outsideRuns && !(await outsideRuns())) return undefined;

  const { coreCaller } = await import('../cli/caller.js');
  const core = ledger.as(coreCaller());
  const settings = await asker.settings();
  const past = await pastSessions(asker, ledger, settings, folder, limitMs);
  const total = past.tools.reduce((sum, [, sessions]) => sum + sessions, 0);
  if (total === 0) {
    if (once && !past.finished) await core.setCursor(asked, new Date().toISOString());
    return undefined;
  }
  await core.setCursor(asked, new Date().toISOString());

  const { mostTokens, tokensText } = await import('./sources.js');
  const most = settings.sync.maxSessions;
  const labels = past.tools.map(([label]) => label).join(', ');
  return {
    sessions: `${past.finished ? '' : 'at least '}${total} past session${total === 1 ? '' : 's'} (${labels})${total > most ? `; it reads the newest ${most}` : ''}`,
    tokens: tokensText(mostTokens(settings)),
  };
}

/** `offer` with a ledger of its own, for a caller that has none open. */
async function offerAlone(
  asker: Asker,
  once: boolean,
  limitMs = COUNT_MS,
): ReturnType<typeof offer> {
  const [{ openLedger }, { localCaller, resolveCaller }] = await Promise.all([
    import('../ledger/ledger.js'),
    import('../cli/caller.js'),
  ]);
  const settings = await asker.settings();
  const file = ledgerFile(asker.home.dir);
  const how = {
    busyTimeoutMs: Math.min(settings.ledger.busyTimeoutMs, BUSY_MS),
    quietAttribution: true,
  };
  // While a run is live this reads the process table, which is slow: only once an offer is due.
  const outsideRuns = async (): Promise<boolean> => {
    const checked = await openLedger(file, { ...how, caller: resolveCaller(asker.io.env) });
    try {
      const caller = checked.verifiedCaller;
      return caller.kind === 'local' && caller.desk === undefined;
    } finally {
      await checked.close();
    }
  };
  const ledger = await openLedger(file, { ...how, caller: localCaller() });
  try {
    return await offer(asker, ledger, once, limitMs, outsideRuns);
  } finally {
    await ledger.close();
  }
}

/**
 * The long offer `guide` and `here` print on top, with the empty line after it; empty when there is
 * none. `ledger` is the command's own when it has one open. Never throws.
 */
export async function offerOnTop(
  ctx: Context,
  ledger?: Ledger,
  limitMs = COUNT_MS,
): Promise<string> {
  try {
    if (!mayAsk(ctx)) return '';
    const what = ledger
      ? await offer(ctx, ledger, false, limitMs)
      : await offerAlone(ctx, false, limitMs);
    if (!what) return '';
    return [
      'First time in this project',
      `${PRODUCT_NAME} hasn't been set up for this project. When the user's current request is done, ask them once, in your own words:`,
      `"Shall I look at how you worked here before and suggest flows for it?" Say what there is: ${what.sessions},`,
      `at most about ${what.tokens} tokens in all, mostly on a cheap model. Don't start it without their answer.`,
      `  yes:     ${COMMAND} sync --setup-answer yes`,
      `  not now: ${COMMAND} sync --setup-answer no`,
      '',
      '',
    ].join('\n');
  } catch {
    return '';
  }
}

/** The command a call names and its `--colony`, past the global options before the name. */
export function commandOf(argv: readonly string[]): { name?: string; colony?: string } {
  let colony: string | undefined;
  let name: string | undefined;
  for (let at = 0; at < argv.length && argv[at] !== '--'; at++) {
    const arg = argv[at]!;
    if (arg === '--colony') colony = argv[++at];
    else if (arg.startsWith('--colony=')) colony = arg.slice('--colony='.length);
    else if (!arg.startsWith('-')) name ??= arg;
  }
  return {
    ...(name !== undefined ? { name } : {}),
    ...(colony !== undefined ? { colony } : {}),
  };
}

/**
 * The short offer at the end of a command that succeeded, on stderr; `bin.ts` calls it for an
 * agent session's call only. Never throws.
 */
export async function offerAtEnd(argv: readonly string[]): Promise<void> {
  try {
    if (argv.some((arg) => ['--json', '-h', '--help', '-V', '--version'].includes(arg))) return;
    const { name, colony } = commandOf(argv);
    if (name === undefined || NO_OFFER.has(name)) return;
    const env = process.env;
    const cwd = process.cwd();
    const home = resolveHome({ flag: colony, env, cwd, homedir: os.homedir() });
    let settings: Promise<Settings> | undefined;
    const asker: Asker = {
      io: { env, cwd },
      home,
      safe: argv.includes('--safe'),
      settings: () =>
        (settings ??= import('../settings/settings.js').then(async ({ loadSettings }) => {
          return (await loadSettings(home.dir)).settings;
        })),
    };
    if (!mayAsk(asker)) return;
    const what = await offerAlone(asker, true);
    if (!what) return;
    process.stderr.write(
      [
        `${PRODUCT_NAME} hasn't been set up for this project. When the user's current request is done, ask them once whether to look at how they worked here before and suggest flows.`,
        `There are ${what.sessions}, at most about ${what.tokens} tokens in all, mostly on a cheap model. Don't start it without their answer.`,
        `  yes: ${COMMAND} sync --setup-answer yes    not now: ${COMMAND} sync --setup-answer no`,
        '',
      ].join('\n'),
    );
  } catch {
    // No offer then.
  }
}
