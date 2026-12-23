// Doctor's check that no setting is skipped without a word (P58): keys in antctl.toml and lanes.toml
// that nothing reads, and limits or grants written into a settings file by hand, which the ledger
// doesn't hold, so they change nothing.
import { unknownKeyText } from '../files/unknown-keys.js';
import type { Ledger } from '../ledger/ledger.js';
import { copyPath, mismatchOf } from '../limits/copies.js';
import { COMMAND } from '../name.js';
import { unknownSettings } from '../settings/unknown.js';
import type { Finding } from './doctor.js';

/** The findings about unknown keys. */
export async function checkSettings(home: string): Promise<Finding[]> {
  return (await unknownSettings(home)).map(({ file, one, retired }) => ({
    check: 'settings',
    level: retired ? 'info' : 'warning',
    message: retired
      ? `${file}, line ${one.line ?? '?'}: \`${one.key}\` is no longer used`
      : unknownKeyText(file, one),
    fix: one.near === undefined ? 'remove the line' : `did you mean \`${one.near}\`?`,
  }));
}

/** A value as the file and the ledger have it, for a person to read. */
const said = (value: unknown): string =>
  value === undefined || value === null ? 'none' : JSON.stringify(value);

/** The findings about limits and grants in a settings file that aren't the ones that hold. */
export async function checkCopies(ledger: Ledger, home: string): Promise<Finding[]> {
  const targets = [
    ...(await ledger.agents()).filter((one) => one.retiredAt === null).map((one) => one.ref),
    ...(await ledger.projects()).map((one) => `project:${one.name}`),
  ];
  const findings: Finding[] = [];
  for (const target of targets) {
    for (const one of await mismatchOf(ledger, home, target)) {
      const grant = one.key.startsWith('grants.') || one.key === 'as_person';
      const value = Array.isArray(one.copy) ? one.copy.join(',') : String(one.copy);
      findings.push({
        check: 'settings',
        level: 'warning',
        message: `${copyPath(target)!}: \`${one.key}\` is ${said(one.copy)} in the file, but ${said(one.ledger)} is what holds: a change in the file does nothing`,
        fix: grant
          ? `change it with \`${COMMAND} grant\``
          : one.copy === null
            ? `\`${COMMAND} limit remove ${target} ${one.key}\` removes it`
            : `\`${COMMAND} limit set ${target} ${one.key} ${value}\` sets it`,
      });
    }
  }
  return findings;
}
