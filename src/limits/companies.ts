// A project's companies (`allowed_vendors`): the limit holds for the company that made a model and
// for the one that runs it, so gets the text. A project inside another one is held by both.
import path from 'node:path';
import type { Ledger } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { currentLimits, limitsOf } from './limits.js';

/**
 * Whether any project is closed to some companies, so that who asks matters: a removed one too, as
 * its rows stay hidden. True as well when its limits can't be trusted.
 */
export async function anyClosed(ledger: Ledger): Promise<boolean> {
  try {
    const limits = await limitsOf(ledger, await ledger.limitedProjects());
    return [...limits.values()].some((one) => one.has('allowed_vendors'));
  } catch {
    return true;
  }
}

/** A lane as far as its companies go: its maker, and who runs it when that is known. */
export interface Companied {
  vendor: string;
  run_by?: string | undefined;
}

/** The companies that must both be allowed, the maker first. */
export function companiesOf(lane: Companied): string[] {
  const maker = lane.vendor.toLowerCase();
  const runner = lane.run_by?.toLowerCase();
  return runner === undefined || runner === maker ? [maker] : [maker, runner];
}

/** The lane's companies `allowed` leaves out; none when there is no limit. */
export function outsiders(allowed: readonly string[] | undefined, lane: Companied): string[] {
  if (allowed === undefined) return [];
  const names = allowed.map((one) => one.toLowerCase());
  return companiesOf(lane).filter((one) => !names.includes(one));
}

/** The command that adds `add` to a project's companies, typed by you. */
export function allowCommand(
  project: string,
  allowed: readonly string[],
  add: readonly string[],
): string {
  return `${COMMAND} limit set ${project} allowed_vendors ${[...new Set([...allowed, ...add])].join(',')}`;
}

/** True when folder `inner` is inside `outer`, not the same one. */
function under(outer: string, inner: string): boolean {
  const relative = path.relative(path.resolve(outer), path.resolve(inner));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** The projects whose folders hold `project`'s folder. */
export async function outerProjects(ledger: Ledger, project: string): Promise<string[]> {
  const projects = await ledger.projects();
  const own = projects.find((one) => one.name === project)?.path;
  if (!own) return [];
  return projects
    .filter((one) => one.name !== project && one.path !== null && under(one.path, own))
    .map((one) => one.name);
}

/**
 * The companies `project` may be seen by: its own limit and that of every project around it, all
 * of which must allow one; undefined when none limits them.
 */
export async function allowedCompanies(
  ledger: Ledger,
  project: string,
): Promise<string[] | undefined> {
  let allowed: string[] | undefined;
  for (const name of [project, ...(await outerProjects(ledger, project))]) {
    const limit = (await currentLimits(ledger, `project:${name}`)).get('allowed_vendors');
    if (!limit) continue;
    const names = (limit.value as string[]).map((one) => one.toLowerCase());
    allowed = allowed === undefined ? names : allowed.filter((one) => names.includes(one));
  }
  return allowed;
}
