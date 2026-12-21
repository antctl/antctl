// The project's merge rules, shown before its first merge (P30 point 5, F18 "merge rules"): once
// per project, in plain words, when the project has rules. `merge.ts` calls it; it owns no merge.
import { firstTime } from '../agents/reach.js';
import type { Ledger } from '../ledger/ledger.js';
import { keptRules, rulesText, type MergeRules } from '../merge/rules.js';

/**
 * The lines that say what a project's merge rules are, the first time `project` is merged in this
 * colony, and none after. `rules` are the ones the merge just read; without them the rules kept in
 * the project's `project.toml` are used. A project with no rules gets no lines, and isn't marked,
 * so they're shown once there are some.
 */
export async function mergeRulesLines(
  ledger: Pick<Ledger, 'firstTime'>,
  home: string,
  project: string,
  rules?: MergeRules,
): Promise<string[]> {
  const known = rules ?? (await keptRules(home, project));
  if (!known) return [];
  if (!(await firstTime(ledger, `first_merge_${project}`))) return [];
  return [rulesText(project, known), ''];
}
