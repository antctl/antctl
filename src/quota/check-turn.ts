// The check turn (P32, ADR-0030 point 13, FR-13.24): for a tool that tells its limits only in a turn's
// stream, one one-word turn on its cheapest lane (the adapter's test model), at the lowest effort,
// with the tool's own tools off where it can, in a folder of its own. It is a run like any other
// (a `desk` run with `ask` and no task, why "limit check"), so it is recorded honestly: its usage
// counts in its pool, and the windows its turn reports move the pool's windows as after any run.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CHECK_EFFORT } from '../lanes/effort.js';
import { LIMIT_CHECK_WHY } from '../ledger/ledger.js';
import { allowedEnvironment } from '../proc/env.js';
import { cleanUpTask } from '../runs/cleanup.js';
import { runTask, type RunnerDeps, type RunOutcome } from '../runs/runner.js';
import { trimOf, usedOf } from '../runs/slim.js';
import type { TurnEnd, TurnPick } from './refresh.js';
import { COMMAND } from '../name.js';

/** What the turn says: one word back. */
export const CHECK_TURN_PROMPT = 'Reply with OK.';

/** The turn's start-up context. */
const CHECK_TURN_CONTEXT =
  'This is a limit check: reply with the one word asked for, nothing else.\n';

/** Its own base, used where the tool can swap its base prompt for one. */
const CHECK_TURN_BASE = 'Answer in as few words as asked.';

/** Runs one check turn on `pick`; the run's end is what it returns. */
export async function runCheckTurn(deps: RunnerDeps, pick: TurnPick): Promise<TurnEnd> {
  const folder = randomUUID();
  const cwd = mkdtempSync(path.join(tmpdir(), `${COMMAND}-limit-check-`));
  try {
    // No tools where the tool can turn them off, and its slim base: a sliver of the limit.
    const used = usedOf({ tools: 'none', base: 'slim' }, await trimOf(deps.host, pick.part));
    let outcome: RunOutcome | undefined;
    try {
      outcome = await runTask(deps, {
        task: null,
        kind: 'desk',
        ask: true,
        folder,
        cwd,
        lane: {
          name: pick.name,
          tool: pick.lane.tool,
          model: pick.lane.model,
          pool: pick.lane.pool,
          efforts: pick.lane.efforts,
        },
        part: pick.part,
        program: pick.program,
        why: LIMIT_CHECK_WHY,
        effort: CHECK_EFFORT,
        prompt: CHECK_TURN_PROMPT,
        context: CHECK_TURN_CONTEXT,
        goal: 'desk',
        tools: used.tools,
        base: used.base,
        ...(used.base === 'slim' ? { baseBody: CHECK_TURN_BASE } : {}),
        honoured: used.honoured,
        timeoutMs: deps.settings.runs.checkTurnTimeoutMs,
      });
    } finally {
      // Its session leaves the tool and its folder goes, as a check run's do.
      await cleanUpTask(
        {
          home: deps.home,
          host: deps.host,
          env: allowedEnvironment(deps.settings.runs.baseEnvironment, deps.env),
        },
        folder,
        outcome ? [{ spec: outcome.spec, toolEnv: outcome.toolEnv }] : [],
        pick.part,
        pick.program,
      ).catch(() => undefined);
    }
    return { reason: outcome.reason, ...(outcome.why === undefined ? {} : { why: outcome.why }) };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
