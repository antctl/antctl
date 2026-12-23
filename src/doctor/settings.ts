// Doctor's check that no setting is skipped without a word (P58): keys in antctl.toml and lanes.toml
// that nothing reads, and limits or grants written into a settings file by hand, which the ledger
// doesn't hold, so they change nothing.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { AppError } from '../errors.js';
import { readTextFile } from '../files/text.js';
import { parseToml } from '../files/toml.js';
import { unknownKeyText, unknownKeys, type UnknownKey } from '../files/unknown-keys.js';
import { LANES_FILE, LanesFileSchema } from '../lanes/lanes-file.js';
import type { Ledger } from '../ledger/ledger.js';
import { copyPath, mismatchOf } from '../limits/copies.js';
import { COMMAND, SETTINGS_FILE } from '../name.js';
import { SettingsFileSchema } from '../settings/settings.js';
import type { Finding } from './doctor.js';

/** Keys an earlier `init` wrote that nothing reads any more: not a mistake of whoever has them. */
const RETIRED = new Set(['ledger.keep_file_history', 'runs.start_rate', 'console']);

/** A key nothing reads, and its file; `retired` for one antctl wrote itself, earlier. */
export interface UnknownSetting {
  file: string;
  one: UnknownKey;
  retired: boolean;
}

/** The keys of antctl.toml and lanes.toml that nothing reads; a file that doesn't parse has none here. */
export async function unknownSettings(home: string): Promise<UnknownSetting[]> {
  const out: UnknownSetting[] = [];
  for (const [file, schema] of [
    [SETTINGS_FILE, SettingsFileSchema],
    [LANES_FILE, LanesFileSchema],
  ] as const) {
    const abs = path.join(home, file);
    if (!existsSync(abs)) continue;
    try {
      const text = await readTextFile(abs);
      const found = unknownKeys(schema, parseToml(text, abs), text);
      out.push(...found.map((one) => ({ file, one, retired: RETIRED.has(one.key) })));
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
    }
  }
  return out;
}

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
