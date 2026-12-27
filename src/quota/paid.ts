// Paid use: a plan that is used up counts as empty, also when its company would go on for money.
// `paid_use = true` allows it, the nearest saying winning: the job (`assign --paid-use`), the
// flow's step, the agent (`person.toml`, `process.toml`), the project (`project.toml`), everything
// (`[runs] paid_use` in antctl.toml). The default is no.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { projectDir, PROJECT_FILE, settingsPath } from '../agents/files.js';
import { parseAgentRef } from '../agents/names.js';
import { readTextFile } from '../files/text.js';
import { parseToml } from '../files/toml.js';
import type { Ledger, PoolStateRow } from '../ledger/ledger.js';

/** `paid_use` in a settings file, when it says; a file that can't be read says nothing. */
export async function paidUseSaid(file: string): Promise<boolean | undefined> {
  if (!existsSync(file)) return undefined;
  try {
    const said = (parseToml(await readTextFile(file), file) as { paid_use?: unknown }).paid_use;
    return typeof said === 'boolean' ? said : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a run may go on for money once its plan is used up. */
export async function paidUseOf(
  deps: { ledger: Ledger; home: string },
  input: {
    /** The run's task; its creation says what the job or the flow's step said. */
    task?: string | null | undefined;
    /** The agent's ref, e.g. `person:ana`. */
    agent?: string | null | undefined;
    project?: string | null | undefined;
    /** `[runs] paid_use` of antctl.toml. */
    everywhere: boolean;
  },
): Promise<boolean> {
  if (input.task) {
    const created = (await deps.ledger.taskCreated(input.task))?.body as
      { paid_use?: unknown } | undefined;
    if (typeof created?.paid_use === 'boolean') return created.paid_use;
  }
  const ref = parseAgentRef(input.agent ?? '');
  if (ref) {
    const file = path.join(deps.home, ...settingsPath(ref.kind, ref.name).split('/'));
    const said = await paidUseSaid(file);
    if (said !== undefined) return said;
  }
  if (input.project) {
    const said = await paidUseSaid(path.join(projectDir(deps.home, input.project), PROJECT_FILE));
    if (said !== undefined) return said;
  }
  return input.everywhere;
}

/** The cursor holding until when `pool` is out only because it would go on for money. */
export const paidCursor = (pool: string): string => `paid-pool:${pool}`;

/**
 * The pools that are out only for runs that may not spend money: a run that may still uses them.
 * A real limit error on one takes it off the list.
 */
export async function paidPools(
  ledger: Ledger,
  states: ReadonlyMap<string, PoolStateRow>,
): Promise<Set<string>> {
  const out = new Set<string>();
  for (const [pool, state] of states) {
    if (state.state !== 'out' || state.until === null) continue;
    if ((await ledger.cursor(paidCursor(pool))) === state.until) out.add(pool);
  }
  return out;
}
