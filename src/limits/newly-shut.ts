// A project limit set before the company that runs a model counted as well may now leave a model
// out that it let through (Claude inside Antigravity, limited to anthropic). You're told once, with
// the command that allows it again.
import { readLanes } from '../lanes/lanes-file.js';
import { DAEMON_EVENTS, type Ledger } from '../ledger/ledger.js';
import { allowCommand, allowedCompanies, outsiders } from './companies.js';
import { currentLimits } from './limits.js';

const CURSOR = 'companies-told';

/** Tells you, the first time it's asked, what each project's limit now shuts out. */
export async function tellNewlyShut(ledger: Ledger, home: string): Promise<string[]> {
  if ((await ledger.cursor(CURSOR)) !== undefined) return [];
  const { lanes } = (await readLanes(home)).file;
  const told: string[] = [];
  for (const { name: project } of await ledger.projects()) {
    // A limit of its own: one it only inherits is told for the project that sets it.
    if (!(await currentLimits(ledger, `project:${project}`)).has('allowed_vendors')) continue;
    const allowed = (await allowedCompanies(ledger, project))!;
    // By who runs them, the models whose maker the limit lets through.
    const shut = new Map<string, string[]>();
    for (const [name, lane] of Object.entries(lanes)) {
      if (!allowed.includes(lane.vendor.toLowerCase())) continue;
      for (const runner of outsiders(allowed, lane)) {
        shut.set(runner, [...(shut.get(runner) ?? []), name]);
      }
    }
    for (const [runner, names] of shut) {
      const why = `project ${project} may be seen by ${allowed.join(', ')} only, and that now holds for who runs a model too: ${names.join(', ')} no longer get it, since ${runner} runs them. To allow ${runner} (all its models) again, run \`${allowCommand(project, allowed, [runner])}\``;
      await ledger.recordDaemon(DAEMON_EVENTS.alert, { why }, 'alert');
      told.push(why);
    }
  }
  await ledger.setCursor(CURSOR, new Date().toISOString());
  return told;
}
