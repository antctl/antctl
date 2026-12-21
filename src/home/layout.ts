// Your colony's layout (FR-15.03, ADR-0004) and the default files `init` writes into it (FR-15.04,
// FR-15.05). The defaults ship in the app's `defaults/` folder, one comment per key.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { APP_DIR } from '../app.js';
import { COLONY_ENV, COMMAND, NEST_ENV, PRODUCT_NAME, SETTINGS_FILE } from '../name.js';
import { LEDGER_DIR } from './home.js';

/**
 * The folders `init` creates, empty (FR-15.03). Folders named per person, process, project, run or
 * task appear when those do; `ledger/` gets the ledger file itself.
 */
export const LAYOUT_FOLDERS: readonly string[] = [
  'abilities',
  'adapters',
  'triggers',
  'commands',
  'output-types',
  'front-doors',
  'hooks',
  'checks',
  'persons',
  'processes',
  'flows',
  'fleets',
  'team/knowledge',
  'team/projects',
  LEDGER_DIR,
  `${LEDGER_DIR}/digests`,
  `${LEDGER_DIR}/backups`,
  `${LEDGER_DIR}/logs`,
  'mods-state',
  'browser',
  'work',
  'outputs',
  'runs',
];

/** The app's folder of default files. */
export const DEFAULTS_DIR = path.join(APP_DIR, 'defaults');

/** A settings file `init` writes when it's missing: its name in your colony and in `defaults/`. */
export interface DefaultFile {
  /** Path in your colony, forward slashes. */
  path: string;
  /** File name in the app's `defaults/` folder. */
  source: string;
}

/** `credentials.toml` isn't one: it's optional (FR-15.05). */
export const DEFAULT_FILES: readonly DefaultFile[] = [
  { path: SETTINGS_FILE, source: 'settings.toml' },
  { path: 'lanes.toml', source: 'lanes.toml' },
  { path: 'brief.md', source: 'brief.md' },
];

/**
 * The default files say the product's name, command and environment variables through
 * placeholders, so renaming stays a change to src/name.ts only.
 */
const PLACEHOLDERS: Record<string, string> = {
  '{{product}}': PRODUCT_NAME,
  '{{command}}': COMMAND,
  '{{colony_env}}': COLONY_ENV,
  '{{nest_env}}': NEST_ENV,
};

export function fillPlaceholders(text: string): string {
  return text.replace(/\{\{[a-z_]+\}\}/g, (token) => {
    const value = PLACEHOLDERS[token];
    if (value === undefined) throw new Error(`unknown placeholder ${token} in a default file`);
    return value;
  });
}

/** A default file's text as `init` writes it. */
export function defaultText(file: DefaultFile, dir: string = DEFAULTS_DIR): string {
  return fillPlaceholders(readFileSync(path.join(dir, file.source), 'utf8'));
}
