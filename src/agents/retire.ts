// Retiring a person or process (FR-14.10, FR-14.12, FR-03.05; DESIGN A8; P05 point 0.13): the
// retire is recorded with who did it, what the agent was responsible for is handed over through
// one list of steps, and its folder moves to `_retired/` with nothing deleted. What it hands over
// goes to its creator, or the next one up that isn't retired, or you. This plan's steps pass the
// limits it set and the grants it gave, end the `as` grants naming a retired person, so its
// processes are held until they get a new `as` grant or are retired. Its tasks, goals and requests
// pass on, and its reused worktrees are removed once their tasks have moved (FR-14.10).
import { existsSync, mkdirSync, readdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { coreCaller } from '../cli/caller.js';
import { AppError, RefusedError, UsageError } from '../errors.js';
import { endHoldingRuns, runningAs } from '../grants/change.js';
import { grantKey, grantsOf } from '../grants/grants.js';
import { writeRecorded } from '../history/recorder.js';
import {
  GRANT_EVENTS,
  LIMIT_EVENTS,
  type AgentRow,
  type HistoryEvent,
  type Ledger,
  type RecordedFile,
} from '../ledger/ledger.js';
import { writeCopies } from '../limits/change.js';
import { limitsOf } from '../limits/limits.js';
import type { Setter } from '../limits/rules.js';
import type { ProcessId } from '../proc/start-time.js';
import type { GitEnv } from '../worktrees/git.js';
import { removableWorktrees, removeWorktree } from '../worktrees/worktrees.js';
import { AGENT_FOLDERS, RETIRED_FOLDER, agentDir } from './files.js';
import { parseAgentRef, type AgentKind } from './names.js';

export interface RetireEnv {
  ledger: Ledger;
  home: string;
  /** How a process's liveness is judged; for tests. */
  isAlive?: (process: ProcessId) => Promise<boolean>;
  /** How the harness's git calls run, to remove its reused worktrees; none leaves them to cleanup. */
  git?: GitEnv;
}

/** What one hand-over step needs: the retired agent and who its responsibilities pass to. */
export interface HandOver {
  env: RetireEnv;
  agent: AgentRow;
  /** Its creator, or the next one up that isn't retired, or you. */
  heir: Setter;
}

/** What a step hands over: rows to write as `core`, and what follows once they're written. */
export interface StepResult {
  events: HistoryEvent[];
  /** Readable copies to rewrite. */
  copies: string[];
  /** Lines saying what passed, for the command's output. */
  lines: string[];
  /** Runs once the rows are written: returns more lines. */
  after?: () => Promise<string[]>;
}

export interface RetireStep {
  name: string;
  run: (handOver: HandOver) => Promise<StepResult>;
}

/** Every person and process ref, and every project's, as limit targets. */
async function allTargets(ledger: Ledger): Promise<string[]> {
  return [
    ...(await ledger.agents()).map((agent) => agent.ref),
    ...(await ledger.projects()).map((project) => `project:${project.name}`),
  ];
}

/** The limits it set pass to its heir (FR-03.05, FR-14.10). */
const passLimits: RetireStep = {
  name: 'limits it set',
  async run({ env, agent, heir }) {
    const limits = await limitsOf(env.ledger, await allTargets(env.ledger));
    const out: StepResult = { events: [], copies: [], lines: [] };
    for (const [target, held] of limits) {
      for (const entry of held.values()) {
        if (entry.setter !== agent.ref) continue;
        out.events.push({
          type: LIMIT_EVENTS.passed,
          body: { target, key: entry.key, from: agent.ref, to: heir, row: entry.row },
        });
        out.copies.push(target);
        out.lines.push(`limit ${entry.key} on ${target} passes to ${heir}`);
      }
    }
    return out;
  },
};

/** The grants it gave pass to its heir (ADR-0012 §3, P05 point 0.13). */
const passGrants: RetireStep = {
  name: 'grants it gave',
  async run({ env, agent, heir }) {
    const agents = (await env.ledger.agents()).map((one) => one.ref);
    const grants = await grantsOf(env.ledger, agents);
    const out: StepResult = { events: [], copies: [], lines: [] };
    for (const [ref, held] of grants) {
      for (const grant of held.grants.values()) {
        if (grant.giver !== agent.ref) continue;
        out.events.push({
          type: GRANT_EVENTS.passed,
          body: {
            agent: ref,
            kind: grant.kind,
            name: grant.name,
            from: agent.ref,
            to: heir,
            row: grant.row,
          },
        });
        out.copies.push(ref);
        out.lines.push(`grant ${grant.kind} ${grant.name} to ${ref} passes to ${heir}`);
      }
    }
    return out;
  },
};

/**
 * The processes running as a retired person stop holding that grant and are held, not run,
 * until they're granted `as` another person or are retired; their running runs end (FR-14.10).
 */
const holdProcesses: RetireStep = {
  name: 'processes running as it',
  async run({ env, agent }) {
    const out: StepResult = { events: [], copies: [], lines: [] };
    if (agent.kind !== 'person') return out;
    const processes = await runningAs(env.ledger, agent.name);
    const grants = await grantsOf(env.ledger, processes);
    for (const ref of processes) {
      const grant = grants.get(ref)!.grants.get(grantKey('as', agent.name))!;
      out.events.push({
        type: GRANT_EVENTS.revoked,
        body: {
          agent: ref,
          kind: 'as',
          name: agent.name,
          by: 'core',
          giver: grant.giver,
          retired: true,
        },
      });
      out.copies.push(ref);
      out.lines.push(`${ref} ran as ${agent.name}: held until it's granted \`as\` another person`);
    }
    if (processes.length > 0) {
      out.after = async () =>
        (await endHoldingRuns(env, processes, `${agent.ref}, which it ran as, was retired`)).map(
          (run) => `ended run ${run}, which ran as ${agent.name}: revoked`,
        );
    }
    return out;
  },
};

/**
 * Its work passes on (P06 point 0.24): its open tasks' runs are stopped and they go back to their
 * assigners (a retired process's queued firings are dropped); the tasks it assigned, the goals it
 * plans, the requests to it and its items not yet handled pass to its heir.
 */
const passWork: RetireStep = {
  name: 'tasks, goals, requests and inbox items',
  run({ env, agent, heir }) {
    return Promise.resolve({
      events: [],
      copies: [],
      lines: [],
      after: () => env.ledger.as(coreCaller()).handOverWork(agent.ref, heir),
    });
  },
};

/**
 * A retired person's reused worktrees (`work/<project>/<person>/`) go once their tasks have moved
 * (FR-14.10, ADR-0013 §8): removed now when their task is final or another's, else left to the
 * cleanup job, which removes them once it is.
 */
const passWorktrees: RetireStep = {
  name: 'its reused worktrees',
  async run({ env, agent }) {
    const out: StepResult = { events: [], copies: [], lines: [] };
    const reused = (await env.ledger.worktrees()).filter(
      (row) => row.kind === 'person' && row.agent === agent.ref,
    );
    if (reused.length === 0) return out;
    out.after = async () => {
      const lines: string[] = [];
      const removable = new Set((await removableWorktrees(env.ledger)).map((row) => row.path));
      for (const row of reused) {
        if (!removable.has(row.path) || !env.git) {
          lines.push(`its worktree ${row.path} goes to the cleanup job once its task has moved`);
          continue;
        }
        const removal = await removeWorktree(
          { ledger: env.ledger.as(coreCaller()), home: env.home, git: env.git },
          row,
          { why: `${agent.ref} was retired` },
        ).catch((error: unknown) => {
          if (!(error instanceof AppError)) throw error;
          return { removed: false, tries: 0, why: error.message };
        });
        lines.push(
          removal.removed
            ? `its worktree ${row.path} is removed`
            : 'kept' in removal && removal.kept === true
              ? `its worktree ${row.path} is kept: ${removal.why}`
              : `its worktree ${row.path} goes to the cleanup job: ${removal.why ?? 'it could not be removed'}`,
        );
      }
      return lines;
    };
    return out;
  },
};

/** The hand-over steps, in order; the next plans add theirs. */
export const RETIRE_STEPS: readonly RetireStep[] = [
  passLimits,
  passGrants,
  holdProcesses,
  passWork,
  passWorktrees,
];

/** Who a retired agent's responsibilities pass to: its creator, the next one up, or you. */
export async function heirOf(ledger: Ledger, agent: AgentRow): Promise<Setter> {
  let creator: Setter = agent.creator;
  const seen = new Set<string>([agent.ref]);
  while (creator !== 'you' && !seen.has(creator)) {
    seen.add(creator);
    const above = parseAgentRef(creator);
    const row = above ? await ledger.agent(above.name) : undefined;
    if (!row) return 'you';
    if (row.retiredAt === null) return creator;
    creator = row.creator;
  }
  return 'you';
}

/** Every file under `dir`, relative to it with forward slashes. */
function filesUnder(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...filesUnder(path.join(dir, entry.name), relative));
    else if (entry.isFile()) out.push(relative);
  }
  return out;
}

export interface Retired {
  agent: AgentRow;
  heir: Setter;
  /** Where its folder is now, if it had one. */
  dir?: string;
  lines: string[];
  recorded: RecordedFile[];
}

/**
 * `antctl retire person|process <name>` (FR-14.10, FR-14.12): open to anyone (FR-03.23).
 * Records the retire, hands over through `RETIRE_STEPS`, then moves the folder to `_retired/`,
 * recorded in file history.
 */
export async function retire(env: RetireEnv, kind: AgentKind, name: string): Promise<Retired> {
  const { ledger } = env;
  const found = await ledger.agent(name);
  if (!found) throw new UsageError(`there's no person or process named "${name}"`);
  if (found.kind !== kind) {
    throw new UsageError(`${name} is a ${found.kind}, not a ${kind}`, {
      fix: `use \`retire ${found.kind} ${name}\``,
    });
  }
  if (found.retiredAt !== null) {
    throw new RefusedError(`${kind} ${name} is retired already`);
  }
  const heir = await heirOf(ledger, found);
  const agent = await ledger.retireAgent(name);
  const results: StepResult[] = [];
  for (const step of RETIRE_STEPS) results.push(await step.run({ env, agent, heir }));
  const events = results.flatMap((result) => result.events);
  if (events.length > 0) await ledger.writeHandOver(events);
  const lines = results.flatMap((result) => result.lines);
  for (const result of results) if (result.after) lines.push(...(await result.after()));
  // The folder moves last, so a retire is recorded even when moving it fails.
  const from = agentDir(env.home, kind, name);
  const to = path.join(env.home, AGENT_FOLDERS[kind], RETIRED_FOLDER, name);
  let dir: string | undefined;
  const recorded = await writeRecorded(ledger, env.home, async () => {
    if (!existsSync(from)) return [];
    const files = filesUnder(from);
    mkdirSync(path.dirname(to), { recursive: true });
    renameSync(from, to);
    dir = to;
    const base = `${AGENT_FOLDERS[kind]}`;
    return files.flatMap((file) => [
      `${base}/${name}/${file}`,
      `${base}/${RETIRED_FOLDER}/${name}/${file}`,
    ]);
  });
  recorded.push(
    ...(await writeCopies(ledger, env.home, [...new Set(results.flatMap((r) => r.copies))])),
  );
  return { agent, heir, ...(dir ? { dir } : {}), lines, recorded };
}
