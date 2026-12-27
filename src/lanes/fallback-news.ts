// Work may now go on with another company's equal model when a plan is used up. Whoever had the app
// before is told once, with the command that turns it off.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { DAEMON_EVENTS, type Ledger } from '../ledger/ledger.js';
import { COMMAND, SETTINGS_FILE } from '../name.js';
import { loadSettings } from '../settings/settings.js';
import { agentFallback } from './fallback.js';

const CURSOR = 'fallback-told';

export async function tellFallbackNews(ledger: Ledger, home: string): Promise<string[]> {
  if ((await ledger.cursor(CURSOR)) !== undefined) return [];
  await ledger.setCursor(CURSOR, new Date().toISOString());
  // A new colony had no other rule to lose.
  if ((await ledger.runsByAgent()).size === 0) return [];
  const { settings } = await loadSettings(home);
  const kept: string[] = [];
  if (!settings.runs.fallbackAnyVendor) kept.push(SETTINGS_FILE);
  for (const agent of await ledger.agents()) {
    if (agent.retiredAt !== null || agent.kind !== 'person') continue;
    if (!existsSync(path.join(home, 'persons', agent.name))) continue;
    if ((await agentFallback(home, agent.ref)).anyVendor === false) kept.push(agent.name);
  }
  const why = [
    `when a plan is used up, work now goes on by itself with an equal model on another plan, another company's too: only with tools you set up, never against a project's limit, and it is said each time (\`${COMMAND} lane similar\` shows who is equal). To keep all work with its own company, run \`${COMMAND} lane other-companies off\``,
    ...(kept.length === 0
      ? []
      : [`\`fallback_any_vendor = false\` is written in ${kept.join(', ')} and is kept there`]),
  ].join('. ');
  await ledger.recordDaemon(DAEMON_EVENTS.alert, { why }, 'alert');
  return [why];
}
