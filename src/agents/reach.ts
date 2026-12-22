// What agents can reach, said plainly (P19 point 8, P30 point 5): antctl never limits it by
// default; an agent acts as you. It's said once per project folder, on that folder's first job,
// naming the tool that job runs on, and never again in `status`. The suggestion text is this small
// table, by the tool's id; `doctor --verbose` keeps every tool's details.
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { ToolLevel } from '../adapters/contract.js';
import { COMMAND } from '../name.js';
import type { Ledger } from '../ledger/ledger.js';

/** The one line (DESIGN A8 "Agents are yours"). */
export const REACH_LINE = 'agents act as you: they can read and change what you can';

/** Each agent tool's own way to narrow what it reaches, and where to set it. */
const NARROW: Readonly<Record<string, string>> = {
  'claude-code':
    "Claude Code's permission rules and allowed directories, in its settings.json (`/permissions` in its main session)",
  codex: "Codex's sandbox mode and approval policy, in its config.toml (`~/.codex/config.toml`)",
  antigravity: "Gemini's sandbox and approval settings, in its own settings file",
  opencode: "OpenCode's `permission` section, in its opencode.json",
};

/** Each agent tool as a person calls it. */
const TOOL_NAMES: Readonly<Record<string, string>> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Gemini (Antigravity)',
  opencode: 'OpenCode',
};

/** The suggestion for `tool`, or for every tool when none is given or it's not in the table. */
export function reachSuggestion(tool?: string): string {
  const one = tool === undefined ? undefined : NARROW[tool];
  return one
    ? `to narrow it, use ${one}`
    : `to narrow it, use your agent tool's own permission settings (\`${COMMAND} doctor --verbose\` lists each tool's)`;
}

/** The line and its suggestion, as lines of text, for a main session's header (the tool it runs on). */
export function reachLines(tool?: string): string[] {
  return [REACH_LINE, `  ${reachSuggestion(tool)}`];
}

/** Every tool's suggestion, for `doctor --verbose`'s details. */
export function reachDetails(): string {
  return `${REACH_LINE}; to narrow it, use the agent tool's own settings: ${Object.values(NARROW).join('; ')}`;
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

/** The ledger key a folder's first-job line is recorded under: one per project folder. */
function folderKey(folder: string): string {
  const resolved = path.resolve(folder);
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return `first_job_${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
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
  /** The project folder (or space) the job is in. */
  folder: string;
  /** The agent tool the job runs on (its adapter's id, e.g. `claude-code`). */
  tool?: string | undefined;
  /** The project's name, for the budget line; `<project>` when it has none. */
  project?: string | undefined;
  /** Whether the plan the job runs on can be held to a budget (FR-13.19): without, none is offered. */
  budgetHolds: () => Promise<boolean>;
}

/**
 * The lines the first job in a project folder prints, and none for a later one (P30 point 5, F4):
 * what agents can reach, naming the tool this job runs on; then, as opt-ins, lowering the tools
 * level and, where the job's plan can hold one, a budget. Called by `assign` once per job; it records
 * the folder as told. `status` never calls it.
 */
export async function firstJobLines(
  ledger: Pick<Ledger, 'firstTime'>,
  input: FirstJobInput,
): Promise<string[]> {
  if (!(await firstTime(ledger, folderKey(input.folder)))) return [];
  const tool = input.tool === undefined ? undefined : TOOL_NAMES[input.tool];
  const project = input.project ?? '<project>';
  const cap = (await input.budgetHolds())
    ? `; to cap what a project spends: \`${COMMAND} limit set ${project} budget <percent>\``
    : '';
  return [
    `${REACH_LINE}${tool ? ` (this job runs on ${tool})` : ''}`,
    `  ${reachSuggestion(input.tool)}`,
    `  to give a job less: add --tools read, edit or shell${cap}`,
  ];
}
