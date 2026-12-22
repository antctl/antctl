// Doctor's line on a built-in trigger that keeps failing (FR-11.29): the one place it's told while no
// open task or process depends on it, since nothing then waits on you. Read only.
import { PULLS_TRIGGER, REPOS_TRIGGER } from '../daemon/host-triggers.js';
import { keptTrigger } from '../daemon/triggers.js';
import type { Ledger } from '../ledger/ledger.js';
import type { Finding } from './doctor.js';

const WHAT: Readonly<Record<string, string>> = {
  [REPOS_TRIGGER]: "a project's new commits can't be read",
  [PULLS_TRIGGER]: "a project's pull requests can't be read",
};

export async function checkTriggers(ledger: Ledger): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const name of [REPOS_TRIGGER, PULLS_TRIGGER]) {
    const kept = await keptTrigger(ledger, name);
    if (kept.failures === 0 || kept.why === undefined) continue;
    findings.push({
      check: 'git',
      level: 'info',
      message: `${WHAT[name]}: ${kept.why} (${kept.failures} time${kept.failures === 1 ? '' : 's'} in a row; it keeps trying, less often)`,
      fix: 'check the network and your login to the repository; it matters once a task or a process there needs it',
    });
  }
  return findings;
}
