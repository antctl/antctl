// What agents can reach, said plainly (P19 point 8, P30 point 5, P70): antctl never limits it by
// default; an agent acts as you, and your agent tools' own settings are nothing to rely on, since
// what a run gets of them depends on its `own_setup` and on what its tool can load (ADR-0020). It's said once per project folder, at that folder's first job or
// flow start, and never again in `status`; `doctor --verbose` keeps it.
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { ToolLevel } from '../adapters/contract.js';
import { COMMAND } from '../name.js';
import type { Ledger } from '../ledger/ledger.js';

/** The one line (DESIGN A8 "Agents are yours"). */
export const REACH_LINE = 'agents act as you: they can read and change what you can';

/** What you may count on and shouldn't, for an agent antctl runs (P70 point 1). */
export const SETTINGS_LINE =
  "don't rely on your agent tools' own settings, hooks or deny rules, yours or a project's, to limit them";

/** How every agent is given a rule, whatever its tool. */
const RULE_LINE = `for a rule every agent follows: \`${COMMAND} rule add everyone "<rule>"\``;

/** Each agent tool as a person calls it. */
const TOOL_NAMES: Readonly<Record<string, string>> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Gemini (Antigravity)',
  opencode: 'OpenCode',
};

/** The whole of it in one line, for `doctor --verbose`'s details. */
export function reachDetails(): string {
  return `${REACH_LINE}; ${SETTINGS_LINE}; to give a job less: \`--tools read\`, \`edit\` or \`shell\`; ${RULE_LINE}`;
}

/** How a project is told to use a file with rules above its folder, which no agent gets. */
export function ruleAboveLines(file: string, project: string): string[] {
  return [
    `no agent gets ${file}: it is above the project's folder`,
    `  to use it: \`${COMMAND} rule add project:${project} "Read ${file.replace(/\\/g, '/')} first and follow it."\``,
  ];
}

/** What a tools level lets a task's agent touch, in plain words (P30 point 5). */
const TOOLS_WORDS: Readonly<Record<ToolLevel, string>> = {
  none: "can't use any tools",
  read: 'can read',
  edit: 'can edit files',
  ['shell']: 'can run commands',
  full: 'can do anything you can',
};

/** A task's tools level in plain words: "can read", "can edit files", "can run commands", "can do anything you can". */
export function toolsInWords(level: ToolLevel | string | null | undefined): string {
  return TOOLS_WORDS[(level ?? 'full') as ToolLevel] ?? TOOLS_WORDS.full;
}

/**
 * The level a task's agent runs at in plain words; when the tool can't keep to the level asked, both:
 * "can do anything you can (asked: read; OpenCode can't limit its tools)" (P50).
 */
export function toolsRunInWords(asked: ToolLevel, used: ToolLevel, limit?: string): string {
  const words = toolsInWords(used);
  return asked === used || limit === undefined ? words : `${words} (asked: ${asked}; ${limit})`;
}

/**
 * The ledger key a folder's first-job lines are recorded under: one per project folder. A new name
 * than before P70, whose lines said the tools' own settings limit agents: a folder that was told so
 * is told once more.
 */
function folderKey(folder: string): string {
  const resolved = path.resolve(folder);
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return `first_reach_${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
}

/**
 * True the first time `key` is asked for in this colony, and records it so no later call is: a
 * notice shown once (P19 point 8). It's kept in the ledger, so the colony gets no extra folder. A
 * ledger that can't be written to counts as already shown.
 */
export async function firstTime(ledger: Pick<Ledger, 'firstTime'>, key: string): Promise<boolean> {
  try {
    return await ledger.firstTime(key);
  } catch {
    return false;
  }
}

export interface FirstJobInput {
  /** The project folder (or space) the job or flow is in. */
  folder: string;
  /** The agent tool the job runs on (its adapter's id, e.g. `claude-code`). */
  tool?: string | undefined;
  /** The project's name, for the budget line; `<project>` when it has none. */
  project?: string | undefined;
  /** Whether the plan the job runs on can be held to a budget (FR-13.19): without, none is offered. */
  budgetHolds?: () => Promise<boolean>;
  /** True for a flow's start, whose steps name their own tools. */
  flow?: boolean;
  /** The files with rules above the project's folder, which no agent gets. */
  rulesAbove?: () => Promise<string[]>;
}

/**
 * The lines the first job or flow start in a project folder prints, and none for a later one (P30
 * point 5, P70): what agents can reach, naming the tool this job runs on; that the tools' own
 * settings don't hold for them; then, as opt-ins, lowering the tools level, a budget where the job's
 * plan can hold one, a rule for every agent, and the files with rules above the project's folder.
 * It records the folder as told. `status` never calls it.
 */
export async function firstJobLines(
  ledger: Pick<Ledger, 'firstTime'>,
  input: FirstJobInput,
): Promise<string[]> {
  if (!(await firstTime(ledger, folderKey(input.folder)))) return [];
  const tool = input.tool === undefined ? undefined : TOOL_NAMES[input.tool];
  const project = input.project ?? '<project>';
  const cap = (await input.budgetHolds?.())
    ? `; to cap what a project spends: \`${COMMAND} limit set ${project} budget <percent>\``
    : '';
  return [
    `${REACH_LINE}${tool ? ` (this job runs on ${tool})` : ''}`,
    `  ${SETTINGS_LINE}`,
    input.flow === true
      ? '  to give a step less: tools = "read", "edit" or "shell" in the flow'
      : `  to give a job less: add --tools read, edit or shell${cap}`,
    `  ${RULE_LINE}`,
    ...((await input.rulesAbove?.()) ?? [])
      .flatMap((file) => ruleAboveLines(file, project))
      .map((line) => `  ${line}`),
  ];
}
