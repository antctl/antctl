// The checks an assignment gets at once (P06 point 0.5; FR-09.07, FR-03.08–FR-03.10, FR-03.13,
// FR-03.16, FR-09.17, FR-09.18, FR-09.20): what `plan`, `assign` and a move can know before any
// run starts. The assignee is a current person (or a bare lane); the task's chain isn't a runaway
// (10 deep); the assigner's `can_assign` and the chain's `max_depth` allow it; the lane is
// in lanes.toml and within the assignee's and the assigner's `allowed_lanes` and the project's
// `allowed_vendors`; the effort is within `max_effort`; the lane's adapter supports every ability
// the assignee needs; a person works in the task's project (P17); a bare lane's credentials are
// ones its assigner holds. The dispatcher checks them all again at the start, since limits change
// (ADR-0027).
import { modelHint } from '../adapters/facts.js';
import { abilityProblem, worksIn, type AgentInfo } from '../agents/load.js';
import { COMMAND } from '../name.js';
import { agentDir, GLOBAL_SCOPE } from '../agents/files.js';
import { parseAgentRef, type CreatorRef } from '../agents/names.js';
import { holds, holdsGrant } from '../grants/grants.js';
import type { Effort } from '../lanes/effort.js';
import type { LanesFile } from '../lanes/lanes-file.js';
import type { Ledger, TaskOwner } from '../ledger/ledger.js';
import {
  checkCanAssign,
  checkDepth,
  checkEffort,
  checkLane,
  type Refusal,
} from '../limits/check.js';
import { heldLimits } from '../limits/check-data.js';
import type { PartsLoader } from '../mods/loader.js';

/** The most levels a chain of assignments may have before it looks like a runaway loop (issue 24). */
const MAX_CHAIN = 10;

export interface AssignmentDeps {
  ledger: Ledger;
  lanes: LanesFile;
  home: string;
  /** Every person and process as loaded from your colony. */
  agents: readonly AgentInfo[];
  loader: PartsLoader;
}

/** One assignment to check. */
export interface Assignment {
  /** Who gives it: you, or an agent. */
  assigner: CreatorRef;
  /** The task's chain (FR-09.07): agents that may not be given it. */
  chain: readonly string[];
  /**
   * The assigners from the first agent down, the last one giving this task (FR-03.10); you start
   * no chain.
   */
  links: readonly string[];
  owner: TaskOwner;
  lane: string;
  /**
   * False when the assigner didn't pick the lane of a person or process with its own: the
   * assignee's `allowed_lanes` and the project's `allowed_vendors` decide (P44 point 4).
   * Default true (a bare lane is always the assigner's choice).
   */
  laneByAssigner?: boolean;
  effort: Effort;
  project: string | null;
  /** For a bare lane: the abilities and credentials named for its task (FR-09.20). */
  abilities?: readonly string[];
  credentials?: readonly string[];
}

/** Why an assignment is refused; `limit` when a limit said no (recorded as `limit.refused`). */
export interface AssignmentProblem {
  why: string;
  limit?: Refusal;
}

/** Everything that refuses `assignment` now; none when it's allowed. */
export async function assignmentProblems(
  deps: AssignmentDeps,
  assignment: Assignment,
): Promise<AssignmentProblem[]> {
  const { ledger, lanes } = deps;
  const problems: AssignmentProblem[] = [];
  const limit = (verdict: { allowed: true } | Refusal): void => {
    if (!verdict.allowed) problems.push({ why: verdict.why, limit: verdict });
  };
  const person = parseAgentRef(assignment.owner);
  const bare = assignment.owner.startsWith('bare:');
  let info: AgentInfo | undefined;
  if (person) {
    const row = await ledger.agent(person.name);
    if (!row || row.kind !== person.kind) {
      // Made by hand: its folder is there, but antctl has it on no list.
      const { existsSync } = await import('node:fs');
      if (!row && existsSync(agentDir(deps.home, person.kind, person.name))) {
        problems.push({
          why: `${person.name}'s folder is there, but ${COMMAND} doesn't know this ${person.kind} yet; \`${COMMAND} create ${person.kind} ${person.name}\` adds it and keeps its files`,
        });
        return problems;
      }
      // The closest name of that kind, when one is near enough to be a typo (FR-09.33).
      const { nearest } = await import('../files/nearest.js');
      const near = nearest(
        person.name,
        deps.agents.filter((agent) => agent.kind === person.kind).map((agent) => agent.name),
      );
      const hint = near === undefined ? '' : ` (did you mean ${near}?)`;
      problems.push({ why: `there's no ${person.kind} ${person.name}${hint}` });
      return problems;
    }
    if (row.retiredAt !== null) {
      problems.push({ why: `${person.kind} ${person.name} is retired` });
      return problems;
    }
    info = deps.agents.find((agent) => agent.name === person.name);
    // A person works only in its projects, unless it works everywhere (DESIGN A2, P17).
    if (info && !worksIn(info, assignment.project)) {
      const own = info.projects ?? [];
      problems.push({
        why: `${person.name} doesn't work in project ${assignment.project} (${own.length > 0 ? `its projects: ${own.join(', ')}` : 'it has no project'}); add it with \`${COMMAND} person add-project ${person.name} ${assignment.project}\``,
      });
    }
    const scope = info?.process?.scope;
    const { project } = assignment;
    if (scope !== undefined && scope !== GLOBAL_SCOPE && project !== null && scope !== project) {
      problems.push({ why: `${person.name} works only in project ${scope}, not in ${project}` });
    }
    // The same person may be in a chain many times (a worker starting another worker): a new task
    // can't wait on one above it, so only a runaway depth is refused (issue 24).
    if (assignment.chain.length >= MAX_CHAIN) {
      problems.push({
        why: `the task's chain is ${assignment.chain.length} deep (${assignment.chain.join(' → ')}); more than ${MAX_CHAIN} levels looks like a runaway loop`,
      });
    }
  }
  const assigner =
    assignment.assigner === 'you' ? [] : await heldLimits(ledger, assignment.assigner);
  if (person && assignment.assigner !== 'you') {
    limit(checkCanAssign({ assigner, assignee: person.name }));
  }
  const links = [];
  for (const agent of assignment.links) {
    links.push({ agent, limits: await heldLimits(ledger, agent) });
  }
  limit(checkDepth(links));
  const lane = lanes.lanes[assignment.lane];
  if (!lane) {
    const hint = await modelHint(assignment.lane, Object.keys(lanes.lanes));
    problems.push({ why: `there's no lane ${assignment.lane} in lanes.toml${hint}` });
    return problems;
  }
  const assignee = await heldLimits(ledger, bare ? 'bare' : assignment.owner);
  limit(
    checkLane({
      lane: assignment.lane,
      vendor: lane.vendor,
      runBy: lane.run_by,
      assignee,
      assigner,
      assignerPicked: bare || assignment.laneByAssigner !== false,
      ...(assignment.project
        ? { project: await heldLimits(ledger, `project:${assignment.project}`) }
        : {}),
    }),
  );
  limit(
    checkEffort({
      lane: assignment.lane,
      asked: assignment.effort,
      offered: lane.efforts as Effort[] | undefined,
      limits: assignee,
    }),
  );
  // A process needs its own abilities, never its person's (FR-01.09).
  const abilities = bare
    ? (assignment.abilities ?? [])
    : (info?.person?.abilities ?? info?.process?.abilities ?? []);
  if (abilities.length > 0) {
    const parts = await deps.loader.effective('ability', assignment.project ?? undefined);
    for (const ability of abilities) {
      const problem = abilityProblem(parts, ability, lanes, assignment.lane);
      if (problem) problems.push({ why: problem });
    }
  }
  if (bare && assignment.assigner !== 'you' && (assignment.credentials ?? []).length > 0) {
    const holding = await holds(ledger, assignment.assigner);
    for (const credential of assignment.credentials ?? []) {
      if (!holdsGrant(holding, 'credential', credential)) {
        problems.push({
          why: `${assignment.assigner} doesn't hold credential ${credential}, so it can't pass it to a bare lane`,
        });
      }
    }
  }
  return problems;
}
