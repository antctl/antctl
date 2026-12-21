// Writing part folders for tests of the loader, the modification host and adapters.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PartsLoader, type LoadedPart } from '../src/mods/loader.js';
import { COMMAND } from '../src/name.js';

/** A manifest's text; `extra` lines go after the common fields. */
export function manifestText(
  name: string,
  options: { kind?: string; extra?: string; entry?: string | null; supports?: string } = {},
): string {
  const kind = options.kind ?? 'adapter';
  const lines = [
    'schema = 1',
    `name = "${name}"`,
    `kind = "${kind}"`,
    'version = "1.0.0"',
    `description = "the ${name} part"`,
    `${COMMAND} = "${options.supports ?? '>=0.0.0'}"`,
  ];
  const entry = options.entry === undefined ? 'index.js' : options.entry;
  if (entry !== null) lines.push(`entry = "${entry}"`);
  if (options.extra) lines.push(options.extra);
  if (kind === 'adapter' && !options.extra?.includes('[adapter]')) {
    lines.push('', '[adapter]', `tool = "Tool ${name}"`);
  }
  if (kind === 'hook' && !options.extra?.includes('[hook]')) {
    lines.push('', '[hook]', 'events = ["goal.done"]');
  }
  return `${lines.join('\n')}\n`;
}

/** Writes a part folder with a manifest and an index.js; returns its folder. */
export function writePart(
  root: string,
  name: string,
  options: Parameters<typeof manifestText>[1] & { code?: string; manifest?: string } = {},
): string {
  const kind = options.kind ?? 'adapter';
  const folder = kind === 'ability' ? 'abilities' : `${kind}s`;
  const dir = path.join(root, folder, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${kind}.toml`), options.manifest ?? manifestText(name, options));
  writeFileSync(path.join(dir, 'index.js'), options.code ?? 'export const marker = 1;\n');
  // An ability's full text is required (P08 point 0.2).
  if (kind === 'ability') writeFileSync(path.join(dir, 'ability.md'), `# ${name}\n`);
  return dir;
}

/** A loaded part from `writePart`'s folder, for calling through the modification host. */
export async function loadedPart(
  root: string,
  name: string,
  code: string,
  options: { extra?: string } = {},
): Promise<LoadedPart> {
  const builtIn = path.join(root, 'built-in');
  writePart(builtIn, name, { code, ...options });
  const loader = new PartsLoader({ home: path.join(root, 'home'), builtInDir: builtIn });
  const resolution = await loader.resolve('adapter', name);
  if (!resolution) throw new Error(`${name} didn't load`);
  return resolution.part;
}
