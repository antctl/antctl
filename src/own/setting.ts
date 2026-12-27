// How much of what you set up in your agent tools a run gets: `own_setup`. `all` (the default) is
// your own session in that folder, `project` only what the project set up, `skills` only the skills
// (listed by antctl, the same on every tool), `none` nothing, or the names of exactly what it gets.
// The nearest saying wins: the job (`assign --own-setup`), the flow's step, the agent
// (`person.toml`, `process.toml`), the project (`project.toml`), everything (`[runs] own_setup`).
import { existsSync } from 'node:fs';
import path from 'node:path';
import { projectDir, PROJECT_FILE, settingsPath } from '../agents/files.js';
import { parseAgentRef } from '../agents/names.js';
import { readTextFile } from '../files/text.js';
import { parseToml } from '../files/toml.js';
import type { Ledger } from '../ledger/ledger.js';
import { ownSetupValue, type OwnSetup } from './value.js';

export * from './value.js';

/** `own_setup` in a settings file, when it says; a file that can't be read says nothing. */
export async function ownSetupSaid(file: string): Promise<OwnSetup | undefined> {
  if (!existsSync(file)) return undefined;
  try {
    const data = parseToml(await readTextFile(file), file) as { own_setup?: unknown };
    return ownSetupValue(data.own_setup);
  } catch {
    return undefined;
  }
}

/** What a run of `task`, `agent` and `project` gets: the nearest saying. */
export async function ownSetupOf(
  deps: { ledger: Ledger; home: string },
  input: {
    /** The run's task; its creation says what the job or the flow's step said. */
    task?: string | null | undefined;
    /** The agent's ref, e.g. `person:ana`. */
    agent?: string | null | undefined;
    project?: string | null | undefined;
    /** `[runs] own_setup` of antctl.toml. */
    everywhere: OwnSetup;
  },
): Promise<OwnSetup> {
  if (input.task) {
    const created = (await deps.ledger.taskCreated(input.task))?.body as
      { own_setup?: unknown } | undefined;
    const said = ownSetupValue(created?.own_setup);
    if (said !== undefined) return said;
  }
  const ref = parseAgentRef(input.agent ?? '');
  if (ref) {
    const file = path.join(deps.home, ...settingsPath(ref.kind, ref.name).split('/'));
    const said = await ownSetupSaid(file);
    if (said !== undefined) return said;
  }
  if (input.project) {
    const file = path.join(projectDir(deps.home, input.project), PROJECT_FILE);
    const said = await ownSetupSaid(file);
    if (said !== undefined) return said;
  }
  return input.everywhere;
}
