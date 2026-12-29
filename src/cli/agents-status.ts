// Persons, processes and projects in `antctl status` (P05 phases 3 and 4; FR-01.07, FR-14.06,
// FR-12.17): each agent with its state, creator and lanes, invalid ones with why, its limits with
// who set each and where an inherited one comes from, and any mismatch in its readable copy;
// `status <agent>` shows one in full, a person with its latest start-up context and lessons (P09).
import { statSync } from 'node:fs';
import { loadAgents, type AgentInfo, type LoadEnv } from '../agents/load.js';
import { giverText, holdingsOf, type GrantEntry } from '../grants/grants.js';
import { readLanes } from '../lanes/lanes-file.js';
import { nextFiring } from '../daemon/fire.js';
import type { AgentPause, Ledger } from '../ledger/ledger.js';
import { keptTokens, nextOwn } from '../runs/kept-own.js';
import { tokensPhrase } from '../scorecard/tokens.js';
import { DEFAULT_SETTINGS, loadSettings } from '../settings/settings.js';
import { mismatchOf, type CopyDifference } from '../limits/copies.js';
import { limitText, type LimitValue } from '../limits/keys.js';
import { limitsOf, treeLimitsOf, type LimitEntry } from '../limits/limits.js';
import { examplesIndex, EXAMPLES_DIR } from '../example/index.js';
import { agentCopies } from '../mods/update.js';
import { COMMAND } from '../name.js';
import { shortId } from './ids.js';
import type { Context } from './context.js';
import { guardedLoader } from './open.js';

/** One limit as `status` shows it. */
export interface LimitStatus {
  key: string;
  value: LimitValue;
  setter: string;
  at: string;
  /** Copied from this creator at creation, or in a tightening's cascade. */
  inheritedFrom?: string;
}

/** A person or process as `antctl status` shows it. */
export interface AgentStatus {
  name: string;
  kind: string;
  /**
   * `ready`, `invalid`, `held` (a process whose person was retired), `paused` (FR-11.32) or
   * `retired`.
   */
  state: string;
  creator: string | null;
  /** A person's default lane then its fallbacks; a process's lane, or its tier. */
  lanes: string[];
  /** The effort of its runs when nothing nearer names one; none for the default. */
  effort?: string;
  abilities: string[];
  /** A person's projects, or a process's scope when it's a project. */
  projects: string[];
  /** A person working in every project (DESIGN A2). */
  everywhere?: boolean;
  problems: { file: string; line?: number; key?: string; why: string }[];
  createdAt: string | null;
  retiredAt: string | null;
  dir: string;
  /** Its own limits (FR-12.17). */
  limits: LimitStatus[];
  /** Tree-counted limits set on a creator above, which hold for it too (ADR-0009 §5). */
  treeLimits: { key: string; value: LimitValue; on: string; setter: string }[];
  /** Where its readable copy differs from the ledger (FR-03.04). */
  mismatch: CopyDifference[];
  /** Its grants with who gave each, and what it holds through the person it runs as (FR-03.18). */
  grants: GrantStatus[];
  /** A process held because the person it ran as was retired (P05 point 0.13). */
  held?: { person: string; at: string };
  /** Its kept conversations, for a person that is on or sleeps (P57). */
  kept?: KeptStatus[];
  /** Who paused it, when and why (FR-11.32): it gets no new runs until it's resumed. */
  paused?: AgentPause;
  /** The credentials its runs were given, each with its last run (FR-07.11). */
  credentialsUsed: { name: string; run: string; at: string }[];
  /**
   * A person's latest start-up context: its size, run and time (ADR-0008 point 8, P09 point 0.11);
   * none before its first run.
   */
  context?: { tokens: number; chars: number; run: string; at: string };
  /** A person's lessons whose files are there, and how many of them are unreviewed. */
  lessons?: { total: number; unreviewed: number };
  /**
   * The example it was copied from (FR-16.05, FR-16.06): its name, the version copied, the version
   * this app has (null when it no longer has it) and its folder, to compare with.
   */
  example?: { name: string; copied: string; now: string | null; folder: string | null };
  /** A process's mode, report_to, triggers and skip_if. */
  process?: {
    mode: string;
    reportTo: string | null;
    when: { schedule?: string; events?: string[]; messages?: boolean };
    skipIf: unknown;
    /**
     * When its schedule fires next (FR-12.17), as the daemon works it out: `due` when that time
     * has passed, so it fires at the daemon's next cycle; null with no schedule, for a retired or
     * invalid process, or once a one-time process has fired.
     */
    nextFiring: { at: string; due: boolean } | null;
  };
}

/** One grant as `status` shows it. */
/** A kept conversation as `status` shows it (P57). */
export interface KeptStatus {
  goal: string | null;
  project: string | null;
  /** `waiting`, `working` or `sleeping`. */
  state: 'waiting' | 'working' | 'sleeping';
  since: string;
  by: string;
  turns: number;
  /** The tokens it used so far. */
  tokens: number;
  /** When it looks around or for work by itself next. */
  next?: string;
}

/** A kept conversation in a line: `on in goal ab12cd34, waiting; 4 turns since 10:02, by you`. */
export function keptLine(kept: KeptStatus, time: (iso: string) => string): string {
  const place =
    kept.goal !== null
      ? ` in goal ${shortId(kept.goal)}`
      : kept.project !== null
        ? ` in project ${kept.project}`
        : '';
  const what = kept.state === 'sleeping' ? `sleeps${place}` : `on${place}, ${kept.state}`;
  const next = kept.next ? `, looks by itself next ${time(kept.next)}` : '';
  return `${what}${next}; ${kept.turns} turn${kept.turns === 1 ? '' : 's'}, ${tokensPhrase(kept.tokens)} since ${time(kept.since)}, turned on by ${kept.by}`;
}

export interface GrantStatus {
  kind: string;
  name: string;
  giver: string;
  at: string;
  /** Held through this person, which the process runs as (FR-01.09). */
  through?: string;
}

function grantStatus(grant: GrantEntry, through?: string): GrantStatus {
  return {
    kind: grant.kind,
    name: grant.name,
    giver: giverText(grant.giver),
    at: grant.at,
    ...(through ? { through } : {}),
  };
}

/** Whether a project's own folder is usable. */
export type FolderState = 'ok' | 'none' | 'missing';

/** The state of a project's own folder `folder`: none given, not there, or fine. */
export function folderState(folder: string | null): FolderState {
  if (folder === null) return 'none';
  try {
    return statSync(folder).isDirectory() ? 'ok' : 'missing';
  } catch {
    return 'missing';
  }
}

/** What to do about a project whose folder isn't usable, or undefined when it is. */
export function folderNote(name: string, state: FolderState): string | undefined {
  if (state === 'ok') return undefined;
  const fix = `${COMMAND} project set ${name} --path <folder>`;
  return state === 'none' ? `no folder: ${fix}` : `folder missing: ${fix}`;
}

/** A project as `status` shows it: its folder, who added it, and its limit. */
export interface ProjectStatus {
  name: string;
  path: string | null;
  /** `ok`; `none` when it has no folder; `missing` when its folder isn't there. */
  folder: FolderState;
  creator: string;
  limits: LimitStatus[];
  mismatch: CopyDifference[];
}

function limitStatus(entry: LimitEntry): LimitStatus {
  return {
    key: entry.key,
    value: entry.value,
    setter: entry.setter,
    at: entry.at,
    ...(entry.inheritedFrom ? { inheritedFrom: entry.inheritedFrom } : {}),
  };
}

/** What loading agents needs, from your colony and the ledger. */
export async function loadEnv(ctx: Context, ledger: Ledger): Promise<LoadEnv> {
  const { file: lanes } = await readLanes(ctx.home.dir);
  return {
    home: ctx.home.dir,
    lanes,
    registry: await ledger.agents(),
    projects: new Set((await ledger.projects()).map((project) => project.name)),
    loader: guardedLoader(ctx, ledger),
    ledger,
  };
}

export function agentStatus(info: AgentInfo): AgentStatus {
  const status: AgentStatus = {
    name: info.name,
    kind: info.kind,
    state: info.state,
    creator: info.creator ?? null,
    lanes: [],
    abilities: [],
    projects: [],
    problems: info.problems,
    createdAt: info.createdAt ?? null,
    retiredAt: info.retiredAt ?? null,
    dir: info.dir,
    limits: [],
    treeLimits: [],
    mismatch: [],
    grants: [],
    credentialsUsed: [],
  };
  if (info.person) {
    const named = [info.person.fallback ?? []].flat().filter((one) => one.includes('/'));
    status.lanes = [info.person.default_lane, ...info.person.fallback_lanes, ...named];
    if (info.person.effort) status.effort = info.person.effort;
    status.abilities = info.person.abilities;
    status.projects = info.projects ?? [];
    status.everywhere = info.everywhere === true;
  }
  if (info.process) {
    const p = info.process;
    status.lanes = [p.lane ?? (p.tier ? `tier ${p.tier}` : 'cheapest ready lane')];
    if (p.effort) status.effort = p.effort;
    status.abilities = p.abilities;
    status.projects = p.scope === 'global' ? [] : [p.scope];
    status.process = {
      mode: p.mode,
      reportTo: p.report_to ?? null,
      when: { ...(p.when ?? {}) },
      skipIf: p.skip_if ?? null,
      nextFiring: null,
    };
  }
  return status;
}

/**
 * Every person and process as `status` shows them, with their limits read from checked rows: a
 * row that fails stops the command (P05 point 0.9).
 */
export async function agentStatuses(ctx: Context, ledger: Ledger): Promise<AgentStatus[]> {
  const statuses = (await loadAgents(await loadEnv(ctx, ledger))).map(agentStatus);
  const known = statuses.filter((one) => one.createdAt !== null);
  const copies = await agentCopies(ledger);
  const examples = new Map(
    examplesIndex(ctx.io.examplesDir ?? EXAMPLES_DIR).map((one) => [one.name, one]),
  );
  // What each agent needs of the ledger is read once for all of them.
  const refs = known.map((one) => `${one.kind}:${one.name}`);
  const limits = await limitsOf(ledger, refs);
  const above = await treeLimitsOf(
    ledger,
    known.map((one) => one.name),
  );
  const holdings = await holdingsOf(ledger, refs);
  const uses = await ledger.credentialUsesOf(refs);
  const contexts = await ledger.latestContexts(
    known.filter((one) => one.kind === 'person').map((one) => `person:${one.name}`),
  );
  const allLessons = await ledger.lessons();
  const pauses = await ledger.pauses();
  const kept = await ledger.kept();
  const settings = kept.some((one) => one.check)
    ? (await loadSettings(ctx.home.dir)).settings
    : DEFAULT_SETTINGS;
  const live = new Set((await ledger.runningRuns()).map((run) => run.id));
  for (const status of known) {
    const ref = `${status.kind}:${status.name}`;
    const on = kept.filter((one) => one.agent === ref);
    if (on.length > 0) {
      status.kept = [];
      for (const one of on) {
        const next = await nextOwn(ledger, one, settings, Date.now());
        status.kept.push({
          goal: one.goal,
          project: one.project,
          state:
            one.state === 'sleeping'
              ? 'sleeping'
              : one.runs.some((run) => live.has(run))
                ? 'working'
                : 'waiting',
          since: one.since,
          by: one.by,
          turns: one.runs.length,
          tokens: await keptTokens(ledger, one),
          ...(next ? { next: new Date(next.at).toISOString() } : {}),
        });
      }
      if (status.state === 'ready') {
        status.state = kept.some((one) => one.agent === ref && one.state === 'on')
          ? 'on'
          : 'sleeping';
      }
    }
    status.limits = [...limits.get(ref)!.values()].map(limitStatus);
    const copy = copies.get(ref);
    if (copy) {
      const example = examples.get(copy.example);
      status.example = {
        name: copy.example,
        copied: copy.copied,
        now: example?.version ?? null,
        folder: example?.folder ?? null,
      };
    }
    status.treeLimits = above.get(status.name)!;
    status.credentialsUsed = uses.get(ref)!;
    const holding = holdings.get(ref)!;
    status.grants = [
      ...holding.own.map((grant) => grantStatus(grant)),
      ...holding.fromPerson.map((grant) => grantStatus(grant, `person:${holding.as!.name}`)),
    ];
    if (holding.held && status.state !== 'retired') {
      // Held, not run, until it's granted `as` another person or retired (P05 point 0.13).
      status.held = holding.held;
      if (status.state === 'ready') status.state = 'held';
    }
    const pause = pauses.get(ref);
    if (pause && status.state !== 'retired') {
      status.paused = pause;
      if (['ready', 'held', 'on'].includes(status.state)) status.state = 'paused';
    }
    if (status.process && status.state !== 'retired' && status.state !== 'invalid') {
      const fired = status.process.mode === 'once' && (await ledger.processGoal(status.name));
      status.process.nextFiring = fired
        ? null
        : ((await nextFiring(
            ledger,
            status.name,
            status.process.when.schedule,
            status.createdAt ?? undefined,
          )) ?? null);
    }
    if (status.state !== 'retired') {
      const read = { limits: limits.get(ref)!, holding };
      status.mismatch = await mismatchOf(ledger, ctx.home.dir, ref, read);
    }
    if (status.kind === 'person') {
      const latest = contexts.get(ref);
      if (latest) status.context = { ...latest.size, run: latest.run, at: latest.at };
      const lessons = allLessons.filter((lesson) => lesson.person === status.name);
      status.lessons = {
        total: lessons.length,
        unreviewed: lessons.filter((lesson) => lesson.status === 'unreviewed').length,
      };
    }
  }
  return statuses;
}

/** Every project, with its limit and any mismatch in its readable copy. */
export async function projectStatuses(ctx: Context, ledger: Ledger): Promise<ProjectStatus[]> {
  const projects = await ledger.projects();
  const limits = await limitsOf(
    ledger,
    projects.map((project) => `project:${project.name}`),
  );
  const out: ProjectStatus[] = [];
  for (const project of projects) {
    const ref = `project:${project.name}`;
    out.push({
      name: project.name,
      path: project.path,
      folder: folderState(project.path),
      creator: project.creator,
      limits: [...limits.get(ref)!.values()].map(limitStatus),
      mismatch: await mismatchOf(ledger, ctx.home.dir, ref, { limits: limits.get(ref)! }),
    });
  }
  return out;
}

/** Where a problem is: `file, line 3, key report_to`. */
export function where(problem: AgentStatus['problems'][number]): string {
  return [
    problem.file,
    problem.line ? `line ${problem.line}` : '',
    problem.key ? `key ${problem.key}` : '',
  ]
    .filter(Boolean)
    .join(', ');
}

/** A limit's value as the table shows it: plain text without quotes, else as TOML (`low`, `3`). */
function plainValue(key: string, value: LimitValue): string {
  return typeof value === 'string' ? value : limitText(key, value);
}

/** A limit on one line: `max_effort = "high" (set by you, copied from person:ana)`. */
export function limitLine(limit: LimitStatus): string {
  const from = limit.inheritedFrom ? `, copied from ${limit.inheritedFrom}` : '';
  return `${limit.key} = ${limitText(limit.key, limit.value)} (set by ${limit.setter}${from})`;
}

/** A grant on one line: `credential deploy-token (given by you)`. */
export function grantLine(grant: GrantStatus): string {
  const through = grant.through ? `, through ${grant.through}, which it runs as` : '';
  return `${grant.kind} ${grant.name} (given by ${grant.giver}${through})`;
}

/** Who paused an agent (FR-11.32), and how it runs again. */
export function pausedLine(name: string, pause: AgentPause, time: (iso: string) => string): string {
  const why = pause.why ? ` (${pause.why})` : '';
  return `paused by ${pause.by}, ${time(pause.at)}${why}; \`${COMMAND} resume ${name}\` lets it run again`;
}

/** When a process fires next (FR-12.17), in words. */
export function firingText(
  next: { at: string; due: boolean },
  time: (iso: string) => string,
): string {
  return next.due
    ? `due since ${time(next.at)}: at the background helper's next check`
    : time(next.at);
}

/** Why a process is held (P05 point 0.13). */
export function heldLine(held: { person: string }): string {
  return `held: it ran as person:${held.person}, which is retired; grant it \`as\` another person, or retire it`;
}

/** A mismatch on one line: what the file says, and what holds. */
export function mismatchLine(difference: CopyDifference): string {
  const copy = difference.copy === null ? 'nothing' : JSON.stringify(difference.copy);
  const held =
    difference.ledger === null ? 'nothing' : limitText(difference.key, difference.ledger);
  return `${difference.key}: the file's copy says ${copy}; ${COMMAND}'s own record holds ${held}, which is what applies`;
}

/**
 * The agents' table, then a line per reason an agent is invalid, per mismatch, per pause, and for
 * each process with a schedule, when it fires next.
 */
export function agentLines(
  agents: readonly AgentStatus[],
  table: (rows: string[][]) => string[],
  time: (iso: string) => string = (iso) => iso,
  detailed = false,
): string[] {
  if (agents.length === 0) return [];
  // A person's limits show their values (`max_effort=low`), a creator's marked `*` (P30 point 3).
  const rows = [
    ['agent', 'kind', 'state', 'creator', detailed ? 'lanes' : 'models', 'limits'],
    ...agents.map((agent) => [
      agent.name,
      agent.kind,
      agent.state,
      agent.creator ?? '-',
      agent.lanes.join(', ') || '-',
      [
        ...agent.limits.map((limit) => `${limit.key}=${plainValue(limit.key, limit.value)}`),
        ...agent.treeLimits.map((l) => `${l.key}=${plainValue(l.key, l.value)}*`),
      ].join(', ') || '-',
    ]),
  ];
  const notes = agents.flatMap((agent) => [
    ...agent.problems.map((problem) => `${agent.name}: ${where(problem)}: ${problem.why}`),
    ...agent.mismatch.map((difference) => `${agent.name}: mismatch: ${mismatchLine(difference)}`),
    ...(agent.held ? [`${agent.name}: ${heldLine(agent.held)}`] : []),
    ...(agent.kept ?? []).map((one) => `${agent.name}: ${keptLine(one, time)}`),
    ...(agent.paused ? [`${agent.name}: ${pausedLine(agent.name, agent.paused, time)}`] : []),
    ...(agent.process?.nextFiring && !agent.paused
      ? [`${agent.name}: fires next ${firingText(agent.process.nextFiring, time)}`]
      : []),
    ...(agent.lessons && agent.lessons.unreviewed > 0
      ? [
          `${agent.name}: ${agent.lessons.unreviewed} unreviewed lesson${agent.lessons.unreviewed === 1 ? '' : 's'} (${COMMAND} review)`,
        ]
      : []),
  ]);
  const tree = agents.some((agent) => agent.treeLimits.length > 0)
    ? ['* set on a creator above, counted with everything it created']
    : [];
  return ['', ...table(rows), ...tree, ...notes];
}

/** The projects, a line each with its limit and mismatches. */
export function projectLines(projects: readonly ProjectStatus[]): string[] {
  if (projects.length === 0) return [];
  const out = [''];
  for (const project of projects) {
    const limits = project.limits.map(limitLine).join('; ') || 'no limits';
    out.push(`project ${project.name}${project.path ? ` (${project.path})` : ''}: ${limits}`);
    const note = folderNote(project.name, project.folder);
    if (note) out.push(`  ${note}`);
    for (const difference of project.mismatch) out.push(`  mismatch: ${mismatchLine(difference)}`);
  }
  return out;
}

/**
 * Where a copy came from (FR-16.06): `copied from example core/orchestrator 1.0.0; this app has
 * 1.1.0: compare with <folder>`. Your copy is never changed by an update.
 */
export function exampleLine(example: NonNullable<AgentStatus['example']>): string {
  const head = `copied from example ${example.name} ${example.copied}`;
  if (example.now === null) return `${head}; this app no longer has it`;
  if (example.now === example.copied) return `${head} (the same in this app)`;
  return `${head}; this app has ${example.now}: compare with ${example.folder ?? 'its folder'}`;
}

/** One agent, a field per line (`antctl status <agent>`). */
export function oneAgentLines(agent: AgentStatus, time: (iso: string) => string): string[] {
  const out = [
    `${agent.kind} ${agent.name}: ${agent.state}`,
    `  folder: ${agent.dir}`,
    `  creator: ${agent.creator ?? 'none in the ledger'}${agent.createdAt ? `, ${time(agent.createdAt)}` : ''}`,
  ];
  if (agent.retiredAt) out.push(`  retired: ${time(agent.retiredAt)}`);
  if (agent.example) out.push(`  ${exampleLine(agent.example)}`);
  if (agent.lanes.length > 0) out.push(`  models: ${agent.lanes.join(', ')}`);
  if (agent.effort) out.push(`  effort: ${agent.effort}`);
  out.push(`  abilities: ${agent.abilities.join(', ') || 'none'}`);
  if (agent.kind === 'person') {
    const own = agent.projects.join(', ') || 'none';
    out.push(`  projects: ${agent.everywhere ? `every project (its own: ${own})` : own}`);
  }
  if (agent.kind === 'person') {
    const context = agent.context;
    out.push(
      context
        ? `  start-up context: about ${context.tokens.toLocaleString('en-US')} tokens (${context.chars.toLocaleString('en-US')} characters), run ${context.run.slice(-8)}, ${time(context.at)}`
        : '  start-up context: none yet',
    );
    if (agent.lessons) {
      out.push(`  lessons: ${agent.lessons.total}, ${agent.lessons.unreviewed} unreviewed`);
    }
  }
  if (agent.process) {
    const p = agent.process;
    const when = [
      p.when.schedule ? `schedule "${p.when.schedule}"` : '',
      p.when.events?.length ? `events ${p.when.events.join(', ')}` : '',
      p.when.messages ? 'messages' : '',
    ].filter(Boolean);
    out.push(
      `  mode: ${p.mode}`,
      `  report to: ${p.reportTo ?? 'none'}`,
      `  scope: ${agent.projects[0] ?? 'global'}`,
      `  when: ${when.join('; ') || 'nothing'}`,
    );
    if (p.skipIf !== null) out.push(`  skip if: ${JSON.stringify(p.skipIf)}`);
    if (p.nextFiring) out.push(`  next firing: ${firingText(p.nextFiring, time)}`);
  }
  if (agent.limits.length === 0 && agent.treeLimits.length === 0) {
    out.push('  limits: none');
  } else {
    out.push('  limits:');
    for (const limit of agent.limits) out.push(`    ${limitLine(limit)}`);
    for (const limit of agent.treeLimits) {
      out.push(
        `    ${limit.key} = ${limitText(limit.key, limit.value)} (on ${limit.on}, counted with everything it created)`,
      );
    }
  }
  if (agent.grants.length === 0) {
    out.push('  grants: none');
  } else {
    out.push('  grants:');
    for (const grant of agent.grants) out.push(`    ${grantLine(grant)}`);
  }
  for (const use of agent.credentialsUsed) {
    out.push(`  used credential ${use.name}: last by run ${use.run.slice(-8)}, ${time(use.at)}`);
  }
  for (const difference of agent.mismatch) out.push(`  mismatch: ${mismatchLine(difference)}`);
  if (agent.held) out.push(`  ${heldLine(agent.held)}`);
  if (agent.paused) out.push(`  ${pausedLine(agent.name, agent.paused, time)}`);
  for (const problem of agent.problems) out.push(`  invalid: ${where(problem)}: ${problem.why}`);
  return out;
}
