// What doctor says of the fallbacks you named: a list that can't help, a group or model that isn't
// there. Nothing is changed: something named stays as it is.
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { Finding } from '../doctor/doctor.js';
import { COMMAND } from '../name.js';
import type { Settings } from '../settings/settings.js';
import { agentFallback, fullName, uselessList } from './fallback.js';
import { readLanes } from './lanes-file.js';
import { similarGroups } from './similar.js';

export async function fallbackFindings(home: string, settings: Settings): Promise<Finding[]> {
  let lanes;
  try {
    lanes = (await readLanes(home)).file;
  } catch {
    // A broken lanes.toml is told of elsewhere.
    return [];
  }
  const groups = similarGroups(lanes, settings.similar);
  const findings: Finding[] = [];
  const say = (message: string): void => {
    findings.push({ check: 'lanes', level: 'warning', message });
  };
  for (const [name, models] of Object.entries(settings.similar)) {
    const gone = models.filter((one) => lanes.lanes[fullName(lanes, one)] === undefined);
    if (gone.length > 0) say(`the group ${name} names no model of yours: ${gone.join(', ')}`);
  }
  for (const [kind, folder] of [
    ['person', 'persons'],
    ['process', 'processes'],
  ] as const) {
    const dir = path.join(home, folder);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const own = await agentFallback(home, `${kind}:${entry.name}`);
      if (!own.said) continue;
      if ('group' in own.said && !groups.has(own.said.group)) {
        say(
          `${entry.name}: there's no group "${own.said.group}" (\`${COMMAND} lane similar\`), so nothing takes over for it`,
        );
      }
      if (!('lanes' in own.said)) continue;
      const useless = uselessList(lanes, own.lane, own.said.lanes);
      if (useless !== undefined) say(`${entry.name}: ${useless}`);
    }
  }
  return findings;
}
