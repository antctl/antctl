// The examples index (ADR-0031 points 2 and 4, FR-16.01, FR-16.02; P11 point 0.14): one line per
// example in the app's `examples/` folder (one example right under it, a pack's examples
// at `examples/<pack>/<name>/`), its name, kind, description and folder, for the main session's
// start-up context and `antctl desk --print`. It only reads the manifests: nothing in `examples/`
// is loaded or runs. A folder with no readable `example.toml` is left out; an empty or missing
// `examples/` folder gives an empty index.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'smol-toml';
import { APP_DIR } from '../app.js';

/** Each example's manifest file (here, not in manifest.ts, so the folder's path stays cheap to load). */
export const EXAMPLE_MANIFEST = 'example.toml';

/**
 * The app's examples folder: the package's `examples/` as the build writes it into `dist/`, with
 * the command's and product's names filled in, so a rename stays a change to src/name.ts.
 */
export const EXAMPLES_DIR = path.join(APP_DIR, 'dist', 'examples');

/** One example as the index shows it. */
export interface ExampleEntry {
  /** `<pack>/<name>` inside a pack, the name itself otherwise. */
  name: string;
  kind: string;
  description: string;
  /** Its version, as its manifest gives it ('' when it gives none). */
  version: string;
  folder: string;
}

/** The folders right below `dir`, by name; none when it can't be read. */
function folders(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/** The manifest's name, kind, description and version, or undefined when it can't be read. */
function manifest(
  folder: string,
): { name: string; kind: string; description: string; version: string } | undefined {
  try {
    const data = parse(readFileSync(path.join(folder, EXAMPLE_MANIFEST), 'utf8')) as Record<
      string,
      unknown
    >;
    const { name, kind, description, version } = data;
    if (typeof name !== 'string' || typeof kind !== 'string') return undefined;
    return {
      name,
      kind,
      description: typeof description === 'string' ? description : '',
      version: typeof version === 'string' ? version : '',
    };
  } catch {
    return undefined;
  }
}

/** The app's own examples, once read: they come with this build and don't change while it runs. */
let own: readonly ExampleEntry[] | undefined;

/** Every example under `dir` with a readable manifest, by name. */
export function examplesIndex(dir: string = EXAMPLES_DIR): ExampleEntry[] {
  if (dir !== EXAMPLES_DIR) return readIndex(dir);
  if (own === undefined || own.length === 0) own = readIndex(dir);
  return own.map((entry) => ({ ...entry }));
}

function readIndex(dir: string): ExampleEntry[] {
  const out: ExampleEntry[] = [];
  for (const top of folders(dir)) {
    const folder = path.join(dir, top);
    const own = manifest(folder);
    if (own) {
      out.push({ ...own, folder });
      continue;
    }
    // A pack: its examples one level down, named inside it.
    for (const inner of folders(folder)) {
      const found = manifest(path.join(folder, inner));
      if (!found) continue;
      const name = found.name.includes('/') ? found.name : `${top}/${found.name}`;
      out.push({ ...found, name, folder: path.join(folder, inner) });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** The index as a start-up context's section (Markdown). */
export function examplesText(entries: readonly ExampleEntry[]): string {
  return [
    '## Examples',
    '',
    entries.length === 0
      ? 'No examples are installed with this app.'
      : 'Samples to copy from when a request fits one; nothing here runs unless it is copied. One line each: name (kind): description (folder).',
    ...(entries.length === 0 ? [] : ['']),
    ...entries.map(
      (entry) =>
        `- ${entry.name} (${entry.kind}): ${entry.description || 'no description'} (${entry.folder})`,
    ),
  ].join('\n');
}
