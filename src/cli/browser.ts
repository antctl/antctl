// `antctl browser open [site] [--task <id>]` (FR-05.02, FR-05.04, FR-05.05; ADR-0016 points 3
// and 5; P08 phase 12): a visible window, for you only, in your own terminal. Without `--task`
// it's on antctl's main profile, one window at a time under the lease `browser:main`: you log in
// once, and tasks granted that site get the login. With `--task` it's on that task's copy, while
// no run of the task is live: you log in or finish something by hand; when you close it, a site
// named is offered to keep for later tasks (`[y/N]`), merged into the main profile under its lease,
// and the task's open requests to you are answered, so it gets a new run.
import { existsSync, mkdirSync } from 'node:fs';
import { copyDir, copyLease, MAIN_LEASE, mainProfile } from '../browser/copies.js';
import { playwrightDriver, stateOfSite, type StorageState } from '../browser/driver.js';
import { appBrowserTool, readyBrowser } from '../browser/pinned.js';
import { RefusedError, UsageError } from '../errors.js';
import { checkGrant } from '../grants/change.js';
import { BROWSER_EVENTS, type Ledger } from '../ledger/ledger.js';
import { COMMAND, PRODUCT_NAME } from '../name.js';
import { actorOf, coreCaller } from './caller.js';
import type { CommandSpec, Context } from './context.js';
import { resolveId, shortId } from './ids.js';
import { withLedger } from './open.js';

/** How long the keep question waits for your answer. */
const KEEP_ANSWER_MS = 5 * 60_000;

function onlyYou(ledger: Ledger): void {
  const caller = ledger.verifiedCaller;
  if (caller.kind !== 'local' && caller.kind !== 'owner') {
    throw new RefusedError(`only you open the browser's window, not ${actorOf(caller)}`, {
      fix: `report needs-decision with --to you; your owner opens it with \`${COMMAND} browser open --task <id>\``,
    });
  }
}

/**
 * What was typed as the site: its host, and the page to open. A full address opens that page; its
 * site is the host without `www.`, as logins are mostly kept for the whole site.
 */
export function siteAndPage(typed: string): { site: string; url: string } {
  if (/^https?:\/\//i.test(typed) && URL.canParse(typed)) {
    const url = new URL(typed);
    return { site: url.hostname.replace(/^www\./, ''), url: url.href };
  }
  const site = typed.toLowerCase();
  return { site, url: `https://${site}` };
}

/** The main profile's window (FR-05.02): one at a time. */
async function openMain(
  ctx: Context,
  ledger: Ledger,
  site: string | undefined,
  url: string | undefined,
): Promise<string[]> {
  onlyYou(ledger);
  const ready = await readyBrowser(ctx.io.browser ?? appBrowserTool(), (line) =>
    ctx.io.stderr(`${line}\n`),
  );
  if ('problem' in ready) throw new RefusedError(ready.problem);
  const driver = ctx.io.browserDriver?.(ready.browser) ?? playwrightDriver(ready.browser.core);
  const taken = await ledger.takeLease(MAIN_LEASE);
  if (!taken.taken) {
    throw new RefusedError(
      `the main browser profile is open already (pid ${taken.lease.holder.pid}): one window at a time`,
      { fix: 'close that window first' },
    );
  }
  const profile = mainProfile(ctx.home.dir);
  try {
    mkdirSync(profile, { recursive: true });
    ctx.io.stdout(
      `opening ${site ?? 'the browser'} on ${COMMAND}'s own profile; log in, then close the window\n`,
    );
    await driver.window({
      executable: ready.browser.executable,
      profile,
      url,
      onCapture: () => undefined,
    });
  } finally {
    await ledger.releaseLease(MAIN_LEASE);
  }
  return [
    `the window is closed; a browser task whose agent is granted a site gets that site's login (\`${COMMAND} grant <agent> site <site>\`)`,
  ];
}

/** Asks whether to keep `site`'s login; true only on y or yes. */
async function keepIt(ctx: Context, site: string): Promise<boolean> {
  ctx.io.stdout(`keep ${site} login for later tasks? [y/N] `);
  const answer = (await ctx.io.readLine?.(KEEP_ANSWER_MS))?.trim().toLowerCase();
  return answer === 'y' || answer === 'yes';
}

/** A task's copy's window (FR-05.04, FR-05.05). */
async function openTask(
  ctx: Context,
  ledger: Ledger,
  idText: string,
  site: string | undefined,
  url: string | undefined,
): Promise<string[]> {
  onlyYou(ledger);
  const id = await resolveId(ledger, 'task', idText);
  const dir = copyDir(ctx.home.dir, id);
  if (!existsSync(dir)) {
    throw new UsageError(`task ${shortId(id)} has no browser copy`, {
      fix: `a copy is made when a browser task of an agent granted a site starts; \`${COMMAND} browser open\` opens the main profile`,
    });
  }
  if ((await ledger.runs(id)).some((run) => run.state === 'running')) {
    throw new RefusedError(
      `a run of task ${shortId(id)} is live, and a profile is open in one browser at a time`,
      { fix: 'open it once the task waits for you' },
    );
  }
  const ready = await readyBrowser(ctx.io.browser ?? appBrowserTool(), (line) =>
    ctx.io.stderr(`${line}\n`),
  );
  if ('problem' in ready) throw new RefusedError(ready.problem);
  const driver = ctx.io.browserDriver?.(ready.browser) ?? playwrightDriver(ready.browser.core);
  const lease = copyLease(id);
  const taken = await ledger.takeLease(lease);
  if (!taken.taken) {
    throw new RefusedError(
      `task ${shortId(id)}'s browser copy is open already (pid ${taken.lease.holder.pid})`,
    );
  }
  let last: StorageState | undefined;
  try {
    ctx.io.stdout(
      `opening task ${shortId(id)}'s browser${site ? ` at ${site}` : ''}; do what it needs, then close the window\n`,
    );
    await driver.window({
      executable: ready.browser.executable,
      profile: dir,
      url,
      onCapture: (state) => {
        last = state;
      },
    });
  } finally {
    await ledger.releaseLease(lease);
  }
  const lines: string[] = [];
  let kept = false;
  if (site !== undefined && last === undefined) {
    lines.push(
      `${site}'s login couldn't be read, so it is in this task's browser only; to keep it for later tasks, log in with \`${COMMAND} browser open ${site}\``,
    );
  }
  if (site !== undefined && last !== undefined && (await keepIt(ctx, site))) {
    const state = stateOfSite(last, site);
    const main = await ledger.takeLease(MAIN_LEASE);
    if (!main.taken) {
      lines.push(
        `${site}'s login wasn't kept: the main profile is open (pid ${main.lease.holder.pid}); log in there with \`${COMMAND} browser open ${site}\``,
      );
    } else {
      try {
        const profile = mainProfile(ctx.home.dir);
        mkdirSync(profile, { recursive: true });
        await driver.addState({ executable: ready.browser.executable, profile, state });
      } finally {
        await ledger.releaseLease(MAIN_LEASE);
      }
      await ledger.as(coreCaller()).recordHarness(BROWSER_EVENTS.kept, {
        task: id,
        site,
        cookies: state.cookies.length,
        origins: state.origins.length,
        by: 'you',
      });
      kept = true;
      lines.push(
        `kept ${site}'s login (${state.cookies.length} cookie(s)) for later tasks granted ${site}`,
      );
    }
  }
  // Closing the window answers the task's requests to you, so it gets a new run.
  const answer = `done by hand in the task's browser${site ? ` at ${site}` : ''}${kept ? `; the login is kept for later tasks` : ''}`;
  for (const request of await ledger.requests({ task: id, state: 'open' })) {
    if (request.addressee !== 'you') continue;
    await ledger.answerRequest(request.id, answer);
    lines.push(`answered request ${shortId(request.id)}: ${answer}`);
  }
  return lines;
}

const openCommand: CommandSpec = {
  name: 'open',
  // It asks whether to keep a login, and waits for the window you log in through.
  terminal: { kind: 'prompt' },
  summary: `open a browser window on ${PRODUCT_NAME}'s profile, or on a task's copy (--task)`,
  needsHome: true,
  configure(command) {
    command
      .argument('[site]', 'the site or page to open, e.g. example.com')
      .option('--task <id>', 'the task whose copy to open, to log in or finish by hand');
  },
  async run(ctx, args, options) {
    const typed = args[0] === undefined ? undefined : siteAndPage(String(args[0]));
    const site = typed?.site;
    if (site !== undefined) checkGrant('site', site);
    if (ctx.io.isTerminal !== true) {
      throw new UsageError('the browser opens a window for you, so this needs your terminal', {
        fix: `run \`${COMMAND} browser open${site ? ` ${site}` : ''}\` in your own terminal`,
      });
    }
    const task = options.task as string | undefined;
    const lines = await withLedger(
      ctx,
      (ledger) =>
        task === undefined
          ? openMain(ctx, ledger, site, typed?.url)
          : openTask(ctx, ledger, task, site, typed?.url),
      { poke: true },
    );
    ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
  },
};

export const browserCommand: CommandSpec = {
  name: 'browser',
  summary: `${PRODUCT_NAME}'s browser profile: log in once, or finish a task's step by hand`,
  needsHome: true,
  subcommands: [openCommand],
  run() {
    throw new UsageError('say what to do with the browser', {
      fix: `use \`${COMMAND} browser open [site] [--task <id>]\``,
    });
  },
};
