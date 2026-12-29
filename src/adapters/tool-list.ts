// A list of tools where a tool level is meant, as in a flow's step: it becomes the smallest level
// that covers every tool named. A name no level covers can't be kept to, so it gives no level.
import { TOOL_LEVELS, type ToolLevel } from './contract.js';

/** The level each tool comes with; a level's own name counts too. */
const LEVEL_OF = new Map<string, ToolLevel>([
  ...TOOL_LEVELS.map((level) => [level, level] as const),
  ['glob', 'read'],
  ['grep', 'read'],
  ['write', 'edit'],
  ['bash', 'shell'],
]);

/** The tools a list may name, as an error says them. */
export const LISTED_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'] as const;

const levelOf = (name: string): ToolLevel | undefined => LEVEL_OF.get(name.trim().toLowerCase());

/** The names in a list that no level covers. */
export function unknownTools(names: readonly string[]): string[] {
  return names.filter((name) => levelOf(name) === undefined);
}

/**
 * The level a `tools` value stands for: a level itself, or the smallest one that covers a list
 * (`["Read", "Grep"]`, or `Read,Grep` as an older flow run keeps it). None when it names something
 * else.
 */
export function levelOfTools(value: unknown): ToolLevel | undefined {
  const names = typeof value === 'string' ? (value === '' ? [] : value.split(',')) : value;
  if (!Array.isArray(names)) return undefined;
  const levels = names.map((name) => (typeof name === 'string' ? levelOf(name) : undefined));
  if (levels.includes(undefined)) return undefined;
  return TOOL_LEVELS.findLast((level) => levels.includes(level)) ?? 'none';
}
