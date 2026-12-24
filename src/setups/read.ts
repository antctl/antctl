// Reads the ready setups the app ships: each a folder in `examples/setups/` whose `example.toml`
// has a `[setup]` table, with its fleet file in `files/`. Reading checks nothing beyond the
// manifest's shape and loads nothing into your colony.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { UsageError } from '../errors.js';
import { EXAMPLE_MANIFEST, EXAMPLES_DIR } from '../example/index.js';
import {
  EXAMPLE_FILES,
  SETUP_FLEET,
  readExampleManifest,
  subfolders,
  type SetupTable,
} from '../example/manifest.js';
import { nearest } from '../files/nearest.js';

/** The folder of the ready setups the app ships. */
export const SETUPS_DIR = path.join(EXAMPLES_DIR, 'setups');

export interface Setup {
  name: string;
  /** `setups/<name>`. */
  fullName: string;
  version: string;
  description: string;
  folder: string;
  /** Its `[setup]` table; the model slots and blanks keep the file's order. */
  setup: SetupTable;
  /** The text of its fleet file. */
  source: string;
}

/** Every ready setup under `dir`, by name. */
export async function readSetups(dir = SETUPS_DIR): Promise<Setup[]> {
  const out: Setup[] = [];
  for (const name of subfolders(dir)) {
    const folder = path.join(dir, name);
    const fleet = path.join(folder, EXAMPLE_FILES, SETUP_FLEET);
    if (!existsSync(path.join(folder, EXAMPLE_MANIFEST)) || !existsSync(fleet)) continue;
    const manifest = readExampleManifest(folder);
    if (manifest.setup === undefined) continue;
    out.push({
      name,
      fullName: `setups/${name}`,
      version: manifest.version,
      description: manifest.description,
      folder,
      setup: manifest.setup,
      source: readFileSync(fleet, 'utf8'),
    });
  }
  return out;
}

/** The ready setup named `name`. */
export async function readSetup(name: string, dir = SETUPS_DIR): Promise<Setup> {
  const setups = await readSetups(dir);
  const found = setups.find((one) => one.name === name);
  if (found) return found;
  const names = setups.map((one) => one.name);
  const close = nearest(name, names);
  throw new UsageError(`there's no setup named "${name}"`, {
    fix:
      close !== undefined
        ? `did you mean \`${close}\`?`
        : names.length === 0
          ? 'no setups are installed with this app'
          : `use one of ${names.join(', ')}`,
  });
}
