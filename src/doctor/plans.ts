// Doctor's look at how your plans get used (FR-08.06, FR-11.05, FR-13.19): the models with no
// confirmed tier, the plans work with no model named never reaches, the budgets a plan can't be held
// to yet, and a setting left in antctl.toml that nothing reads. Changes nothing but the note that the
// last one was told.
import path from 'node:path';
import { existsSync } from 'node:fs';
import { AppError } from '../errors.js';
import { readTextFile } from '../files/text.js';
import { parseToml } from '../files/toml.js';
import { lanesWithoutTier, unreachedPlans } from '../lanes/tier.js';
import { readLanes } from '../lanes/lanes-file.js';
import type { Ledger } from '../ledger/ledger.js';
import { COMMAND, SETTINGS_FILE } from '../name.js';
import { budgetsSet } from '../limits/limits.js';
import type { Finding } from './doctor.js';

/** Models named in one finding before the rest are counted. */
const SHOWN = 3;

function named(names: readonly string[]): string {
  const shown = names.slice(0, SHOWN).join(', ');
  return names.length > SHOWN ? `${shown} and ${names.length - SHOWN} more` : shown;
}

/** True when antctl.toml still sets `[runs] start_rate`, which `tool_start_rate` stands in for. */
async function oldStartRate(home: string): Promise<boolean> {
  const file = path.join(home, SETTINGS_FILE);
  if (!existsSync(file)) return false;
  try {
    const table = parseToml(await readTextFile(file), file) as { runs?: Record<string, unknown> };
    return table.runs?.start_rate !== undefined;
  } catch (error) {
    // A broken settings file has its own finding.
    if (error instanceof AppError) return false;
    throw error;
  }
}

export async function checkPlans(ledger: Ledger, home: string): Promise<Finding[]> {
  const findings: Finding[] = [];
  let lanes;
  try {
    lanes = (await readLanes(home)).file;
  } catch (error) {
    // A broken lanes.toml has its own finding.
    if (error instanceof AppError) return [];
    throw error;
  }
  const states = await ledger.laneStates();
  const without = lanesWithoutTier(lanes, states);
  if (without.length > 0) {
    findings.push({
      check: 'lanes',
      level: 'info',
      message: `${without.length} ready model(s) have no tier, so they get work only when named: ${named(without)}`,
      fix: `\`${COMMAND} lane tier <model> cheap|mid|strong\` sets one`,
    });
  }
  for (const plan of unreachedPlans(lanes, states)) {
    findings.push({
      check: 'lanes',
      level: 'info',
      message: `work with no model named never uses ${plan.pool}: its ready models are all strong or have no tier (${named(plan.lanes)})`,
      fix: `to let one get such work: \`${COMMAND} lane tier <model> cheap\``,
    });
  }
  const budgets = await budgetsSet(ledger);
  if (budgets.length > 0) {
    const { budgetHolds, budgetNotes } = await import('../quota/estimate.js');
    const holds = await budgetHolds(ledger, lanes);
    for (const budget of budgets) {
      for (const note of budgetNotes(budget.value, holds, false)) {
        findings.push({ check: 'lanes', level: 'warning', message: `${budget.on}: ${note}` });
      }
    }
  }
  if ((await oldStartRate(home)) && (await ledger.firstTime('old_start_rate'))) {
    findings.push({
      check: 'settings',
      level: 'info',
      message: `start_rate in ${SETTINGS_FILE} isn't used: the limit is per agent tool now, tool_start_rate, 10 a minute by default`,
      fix: 'remove the start_rate line, or set tool_start_rate under [runs]',
    });
  }
  return findings;
}
