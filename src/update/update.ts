// The update check's shared parts (P53; FR-15.35; ADR-0039): the file in the nest the daemon fills
// once a day with the latest version on npm, semantic-version comparison, and the words. Imports
// only node: modules, `name.ts` and `proc/env.ts`, since every command run in a terminal may load it.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PACKAGE_NAME, PRODUCT_NAME } from '../name.js';
import { envValue } from '../proc/env.js';

/** The file in the nest: `<nest>/update-check.json`. */
export const UPDATE_FILE = 'update-check.json';

/** How often the daemon asks npm, and how often a command shows the line. */
export const UPDATE_DAY_MS = 24 * 60 * 60_000;

/** Set to anything, nothing is checked or shown (a common convention). */
export const NO_UPDATE_ENV = 'NO_UPDATE_NOTIFIER';

/** What the file holds. */
export interface UpdateState {
  /** The latest version npm gave, if an ask succeeded. */
  latest?: string;
  /** When the daemon last asked (ISO), whether or not it got an answer. */
  checkedAt?: string;
  /** When a command last showed the line (ISO). */
  shownAt?: string;
}

/** The file's path in `nest`. */
export function updateFile(nest: string): string {
  return path.join(nest, UPDATE_FILE);
}

/** The file's contents; a missing or broken file counts as never checked. */
export function readUpdateState(nest: string): UpdateState {
  try {
    const raw = JSON.parse(readFileSync(updateFile(nest), 'utf8')) as Record<string, unknown>;
    const text = (key: string): string | undefined =>
      typeof raw[key] === 'string' ? raw[key] : undefined;
    const state: UpdateState = {};
    const latest = text('latest');
    const checkedAt = text('checkedAt');
    const shownAt = text('shownAt');
    if (latest !== undefined && parseVersion(latest)) state.latest = latest;
    if (checkedAt !== undefined) state.checkedAt = checkedAt;
    if (shownAt !== undefined) state.shownAt = shownAt;
    return state;
  } catch {
    return {};
  }
}

/** Merges `change` into the file, written whole (a temporary file renamed over it). Throws on failure. */
export function writeUpdateState(nest: string, change: UpdateState): void {
  const file = updateFile(nest);
  const next = { ...readUpdateState(nest), ...change };
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(temp, file);
}

/** True when `iso` is missing, unreadable, or at least `ms` before `now`. */
export function olderThan(iso: string | undefined, ms: number, now: number): boolean {
  if (iso === undefined) return true;
  const at = Date.parse(iso);
  return Number.isNaN(at) || now - at >= ms;
}

interface Version {
  core: [number, number, number];
  pre: string[];
}

const SEMVER =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;

/** A semantic version's parts, or undefined when `text` isn't one. */
export function parseVersion(text: string): Version | undefined {
  const m = SEMVER.exec(text.trim());
  if (!m) return undefined;
  return {
    core: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] === undefined ? [] : m[4].split('.'),
  };
}

/** Semantic-version precedence: negative when `a` < `b`, 0 when equal, positive when `a` > `b`. */
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) {
    const d = x.core[i]! - y.core[i]!;
    if (d !== 0) return d;
  }
  // A version without a prerelease ranks above one with.
  if (x.pre.length === 0 || y.pre.length === 0) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) {
      const d = Number(p) - Number(q);
      if (d !== 0) return d;
    } else if (pn !== qn) {
      return pn ? -1 : 1;
    } else if (p !== q) {
      return p < q ? -1 : 1;
    }
  }
  return 0;
}

/**
 * The newer version to tell of, or undefined: `latest` above `installed`, and not a prerelease
 * unless `installed` is one.
 */
export function newerVersion(installed: string, latest: string | undefined): string | undefined {
  if (latest === undefined) return undefined;
  const mine = parseVersion(installed);
  const theirs = parseVersion(latest);
  if (!mine || !theirs) return undefined;
  if (theirs.pre.length > 0 && mine.pre.length === 0) return undefined;
  return compareVersions(latest, installed) > 0 ? latest : undefined;
}

/** The command that updates antctl. */
export const UPDATE_COMMAND = `npm i -g ${PACKAGE_NAME}`;

/** The line a command prints: `antctl 0.1.3 is out (you have 0.1.2): npm i -g antctl`. */
export function updateLine(latest: string, installed: string): string {
  return `${PRODUCT_NAME} ${latest} is out (you have ${installed}): ${UPDATE_COMMAND}`;
}

/** True when `CI` is set to anything but `false` or `0`. */
export function inCi(env: NodeJS.ProcessEnv): boolean {
  const ci = envValue(env, 'CI');
  return ci !== undefined && ci !== '' && ci !== 'false' && ci !== '0';
}

/** True when the environment turns the check off: `NO_UPDATE_NOTIFIER` set, or CI. */
export function updateCheckOffByEnv(env: NodeJS.ProcessEnv): boolean {
  const off = envValue(env, NO_UPDATE_ENV);
  return (off !== undefined && off !== '') || inCi(env);
}
