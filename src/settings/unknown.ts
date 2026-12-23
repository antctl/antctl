// The keys of a colony's settings files that nothing reads (P58), for doctor and for status.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { AppError } from '../errors.js';
import { readTextFile } from '../files/text.js';
import { parseToml } from '../files/toml.js';
import { unknownKeys, type UnknownKey } from '../files/unknown-keys.js';
import { LANES_FILE, LanesFileSchema } from '../lanes/lanes-file.js';
import { SETTINGS_FILE } from '../name.js';
import { SettingsFileSchema } from './settings.js';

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
