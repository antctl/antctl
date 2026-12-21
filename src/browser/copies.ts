// A task's copy of antctl's browser profile (ADR-0016 points 3–5, 8; FR-05.03, FR-05.07;
// P08 point 0.15): made at a browser task's first start when its agent is granted a site, from
// `browser/main/` read under the lease `browser:main` (so no copy is made while `browser open` has
// it), skipping caches and lock files; trimmed to the granted sites and checked again, a leftover
// cookie of another site deleting the copy and refusing the start; kept across the task's runs;
// trimmed again after a revoke; deleted when the task is final, and at the daemon's start for a
// final or unknown task. The copy's lease `browser:<task>` is held by the run's launcher or by
// `browser open --task`, never both.
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { resolveNeeds } from '../abilities/needs.js';
import { BROWSER_COPIES } from '../disk/measure.js';
import { AppError } from '../errors.js';
import { BROWSER_EVENTS, type Ledger, type TaskRow } from '../ledger/ledger.js';
import { isFinalTask } from '../ledger/states.js';
import type { Resolution } from '../mods/loader.js';
import { COMMAND } from '../name.js';
import { isAlive } from '../proc/start-time.js';
import type { BrowserDriver } from './driver.js';
import type { PinnedBrowser } from './pinned.js';
import { grantedSites } from './run.js';

/** antctl's own browser profile (FR-05.01). */
export const MAIN_PROFILE = path.join('browser', 'main');

/** The main profile's one writer (ADR-0016 point 3). */
export const MAIN_LEASE = 'browser:main';

/** A task copy's lease: its run's launcher, or `browser open --task`. */
export function copyLease(task: string): string {
  return `browser:${task}`;
}

export function mainProfile(home: string): string {
  return path.join(home, MAIN_PROFILE);
}

export function copyDir(home: string, task: string): string {
  return path.join(home, BROWSER_COPIES, task);
}

/** What a copy leaves out: caches, and the lock files of a profile in use. */
const SKIPPED_NAMES = new Set([
  'Cache',
  'Code Cache',
  'GPUCache',
  'DawnCache',
  'GrShaderCache',
  'ShaderCache',
  'SingletonLock',
  'SingletonCookie',
  'SingletonSocket',
  'lockfile',
  'DevToolsActivePort',
]);

function copied(from: string, source: string): boolean {
  const rel = path.relative(from, source);
  if (rel === '') return true;
  const parts = rel.split(path.sep);
  if (parts.some((part) => SKIPPED_NAMES.has(part))) return false;
  return !/(^|[\\/])Service Worker[\\/]CacheStorage([\\/]|$)/.test(rel);
}

/** A folder's size in bytes, links not followed. */
function sizeOf(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    try {
      total += lstatSync(path.join(entry.parentPath, entry.name)).size;
    } catch {
      // Gone meanwhile.
    }
  }
  return total;
}

/**
 * The sites `task`'s copy holds logins for, from its latest `browser.copied` or `browser.trimmed`
 * row; undefined while it has no copy.
 */
export async function copySites(
  ledger: Ledger,
  home: string,
  task: string,
): Promise<string[] | undefined> {
  if (!existsSync(copyDir(home, task))) return undefined;
  let latest: { at: string; sites: string[] } | undefined;
  for (const type of [BROWSER_EVENTS.copied, BROWSER_EVENTS.trimmed]) {
    for (const row of await ledger.history({ type })) {
      const body = row.body as { task?: unknown; sites?: unknown };
      if (body.task !== task || !Array.isArray(body.sites)) continue;
      if (!latest || row.id > latest.at) latest = { at: row.id, sites: body.sites as string[] };
    }
  }
  return latest?.sites;
}

/** How long a copy waits for another copy this process is making. */
const SELF_WAIT_MS = 60_000;

export interface CopyDeps {
  ledger: Ledger;
  home: string;
  driver: BrowserDriver;
  browser: PinnedBrowser;
}

/** Deletes `task`'s copy, a few tries; false when it's held open (the cleanup job tries again). */
export async function removeCopy(home: string, task: string): Promise<boolean> {
  try {
    await rm(copyDir(home, task), { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    return true;
  } catch {
    return false;
  }
}

/**
 * The copy `task`'s run uses (ADR-0016 point 4): the one it has, trimmed again when a site it holds
 * was taken back since; or a new one from the main profile, trimmed to `sites`. A copy still holding
 * a cookie of a site not granted is deleted and the start refused; the main profile open in
 * `browser open` makes the start wait (an error, so the task stays queued).
 */
export async function prepareCopy(
  deps: CopyDeps,
  input: { task: string; sites: readonly string[] },
): Promise<{ profile: string } | { refused: string }> {
  const { ledger, home, driver, browser } = deps;
  const dir = copyDir(home, input.task);
  const kept = await copySites(ledger, home, input.task);
  const refuse = async (found: readonly string[]): Promise<{ refused: string }> => {
    const left = [...new Set(found.map((host) => host.replace(/^\./, '')))].sort();
    await removeCopy(home, input.task);
    await ledger.recordHarness(BROWSER_EVENTS.refused, { task: input.task, left: [...left] });
    return {
      refused: `its copy of the browser profile still held cookies of ${left.join(', ')} after it was trimmed to ${input.sites.join(', ')}, so the copy was deleted`,
    };
  };
  if (kept !== undefined) {
    // A site granted after the copy was made isn't added; one taken back is trimmed away.
    const keep = kept.filter((site) => input.sites.includes(site));
    const gone = kept.filter((site) => !input.sites.includes(site));
    if (gone.length === 0) return { profile: dir };
    const trimmed = await driver.trim({ executable: browser.executable, profile: dir, keep });
    if (trimmed.left.length > 0) return refuse(trimmed.left);
    await ledger.recordHarness(BROWSER_EVENTS.trimmed, {
      task: input.task,
      sites: keep,
      removed: gone,
      cleared: trimmed.cleared,
    });
    return { profile: dir };
  }
  const started = Date.now();
  // Another copy this process is making holds the lease for a moment: wait for it.
  let taken = await ledger.takeLease(MAIN_LEASE);
  for (let waited = 0; !taken.taken && taken.lease.holder.pid === process.pid; waited += 100) {
    if (waited >= SELF_WAIT_MS) break;
    await sleep(100);
    taken = await ledger.takeLease(MAIN_LEASE);
  }
  if (!taken.taken) {
    throw new AppError(
      `the main browser profile is open in \`${COMMAND} browser open\` (pid ${taken.lease.holder.pid}); task ${input.task.slice(-8)}'s copy waits for it`,
    );
  }
  try {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    const main = mainProfile(home);
    if (existsSync(main)) {
      await cp(main, dir, { recursive: true, filter: (source) => copied(main, source) });
    }
  } finally {
    await ledger.releaseLease(MAIN_LEASE);
  }
  const trimmed = await driver.trim({
    executable: browser.executable,
    profile: dir,
    keep: input.sites,
  });
  if (trimmed.left.length > 0) return refuse(trimmed.left);
  await ledger.recordHarness(BROWSER_EVENTS.copied, {
    task: input.task,
    sites: [...input.sites],
    cleared: trimmed.cleared,
    bytes: sizeOf(dir),
    ms: Date.now() - started,
  });
  return { profile: dir };
}

/** Whether `task`'s next run uses a copy of the profile it doesn't have yet. */
export async function needsNewCopy(
  ledger: Ledger,
  home: string,
  task: Pick<TaskRow, 'id' | 'owner'>,
  abilities: readonly string[],
  parts: ReadonlyMap<string, Resolution>,
): Promise<boolean> {
  if (task.owner === null || abilities.length === 0) return false;
  const resolved = resolveNeeds(parts, abilities);
  if ('problem' in resolved || !resolved.needs.browser) return false;
  if ((await grantedSites(ledger, task.owner)).length === 0) return false;
  return (await copySites(ledger, home, task.id)) === undefined;
}

/**
 * Why `task` waits for its browser (ADR-0016 points 3 and 5), or undefined: a new copy while the
 * main profile is open in `browser open`, or its copy open in `browser open --task`.
 */
export async function copyWait(
  ledger: Ledger,
  home: string,
  task: Pick<TaskRow, 'id' | 'owner'>,
  abilities: readonly string[],
  parts: ReadonlyMap<string, Resolution>,
): Promise<string | undefined> {
  const own = await ledger.lease(copyLease(task.id));
  if (own && (await isAlive(own.holder))) {
    return `its browser copy is open in \`${COMMAND} browser open --task\``;
  }
  if (!(await needsNewCopy(ledger, home, task, abilities, parts))) return undefined;
  const main = await ledger.lease(MAIN_LEASE);
  return main && (await isAlive(main.holder))
    ? `the main browser profile is open in \`${COMMAND} browser open\`; no copy is made meanwhile`
    : undefined;
}

/**
 * At the daemon's start (ADR-0016 point 8): deletes each copy whose task is final or unknown, so a
 * waiting task keeps its copy. Returns the tasks whose copies went.
 */
export async function removeStaleCopies(ledger: Ledger, home: string): Promise<string[]> {
  const dir = path.join(home, BROWSER_COPIES);
  if (!existsSync(dir)) return [];
  const removed: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const task = await ledger.task(entry.name);
    if (task && !isFinalTask(task.state)) continue;
    if (await removeCopy(home, entry.name)) removed.push(entry.name);
  }
  return removed;
}
