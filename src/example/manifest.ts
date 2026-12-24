// Examples' manifests (ADR-0031 points 2–4, FR-16.01–FR-16.03, FR-16.05; P11 points 0.14, 0.15).
// Each example is a folder with `example.toml` (in the manifest format every part shares,
// ADR-0005) and `files/`, what is copied: a person's content as `create person --files` takes it,
// a process's `process.md`, procedures and rules, and its parts under `files/<kind>/<name>/`, each
// carrying `example` and `example_version`. A pack is a folder with `pack.toml` holding examples.
// Everything an example names must be in its folder or shipped with the app (FR-16.03). Reading a
// manifest loads nothing and runs nothing.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import * as v from 'valibot';
import { appVersion } from '../app.js';
import { AppError } from '../errors.js';
import {
  FLOWS_FOLDER,
  PERSON_FILES,
  PERSON_FOLDERS,
  PROCESS_FLOW,
  PROCESS_MODES,
} from '../agents/files.js';
import { parseToml, validateToml } from '../files/toml.js';
import { BUILT_IN_DIR } from '../mods/loader.js';
import { KIND_FOLDERS, KINDS, kindOfFolder, type Kind } from '../mods/kinds.js';
import { MANIFEST_SCHEMA, PART_NAME, readManifest } from '../mods/manifest.js';
import { parseRange, parseVersion, satisfies } from '../mods/semver.js';
import { EXAMPLE_MANIFEST } from './index.js';
import { COMMAND } from '../name.js';

export { EXAMPLE_MANIFEST };

/** A pack's manifest file. */
export const PACK_MANIFEST = 'pack.toml';

/** The folder in an example holding what is copied. */
export const EXAMPLE_FILES = 'files';

/** What an example is (ADR-0031 point 2). */
export const EXAMPLE_KINDS = ['person', 'process', 'flow', 'setup', 'part'] as const;
export type ExampleKind = (typeof EXAMPLE_KINDS)[number];

export { EXAMPLE_NAME } from '../mods/manifest.js';

const name = v.pipe(
  v.string(),
  v.regex(PART_NAME, 'must be lowercase letters, digits and dashes, e.g. orchestrator'),
);
const version = v.pipe(
  v.string(),
  v.check((text) => parseVersion(text) !== undefined, 'must be a version such as 1.0.0'),
);
const range = v.pipe(
  v.string(),
  v.check((text) => parseRange(text) !== undefined, 'must be a version range such as >=0.1.0'),
);
const description = v.pipe(
  v.string(),
  v.minLength(1, 'must say in one line what it is'),
  v.check((text) => !/[\r\n]/.test(text), 'must be one line'),
);

const COMMON = {
  schema: v.literal(MANIFEST_SCHEMA, `must be ${MANIFEST_SCHEMA}`),
  name,
  version,
  [COMMAND]: range,
  description,
};

const PackSchema = v.strictObject(COMMON);

const SuggestsSchema = v.strictObject({
  tier: v.optional(v.picklist(['cheap', 'mid', 'strong'])),
  fallback_tiers: v.optional(v.array(v.picklist(['cheap', 'mid', 'strong']))),
  abilities: v.optional(v.array(name)),
  mode: v.optional(v.picklist(PROCESS_MODES)),
  schedule: v.optional(v.string()),
  events: v.optional(v.array(v.string())),
  messages: v.optional(v.boolean()),
  report_to: v.optional(v.string()),
  skip_if: v.optional(name),
  as_person: v.optional(v.string()),
});

const line = v.pipe(
  v.string(),
  v.minLength(1, "can't be empty"),
  v.check((text) => !/[\r\n]/.test(text), 'must be one line'),
);

/** A ready setup's own table: what it needs, the models and answers to ask for, how to start it. */
const SetupSchema = v.strictObject({
  fits: line,
  needs: v.optional(
    v.strictObject({
      vendors: v.optional(
        v.pipe(v.number(), v.integer('must be a whole number'), v.minValue(1, 'must be 1 or more')),
      ),
      git: v.optional(v.boolean()),
    }),
    {},
  ),
  /** The command that starts it, alone. */
  start: line,
  /** What else to know about starting it, in plain words. */
  note: v.optional(line),
  used: v.optional(line),
  models: v.optional(
    v.record(
      name,
      v.strictObject({
        tier: v.picklist(['cheap', 'mid', 'strong'], 'must be one of cheap, mid, strong'),
        for: line,
        other_vendor_than: v.optional(name),
      }),
    ),
    {},
  ),
  blanks: v.optional(
    v.record(name, v.strictObject({ ask: line, default: v.optional(v.string()) })),
    {},
  ),
});

export type SetupTable = v.InferOutput<typeof SetupSchema>;

/** A setup's fleet file, in its `files/`. */
export const SETUP_FLEET = 'fleet.toml';

const ExampleSchema = v.strictObject({
  ...COMMON,
  kind: v.picklist(EXAMPLE_KINDS, `must be one of ${EXAMPLE_KINDS.join(', ')}`),
  parts: v.optional(
    v.array(
      v.strictObject({ kind: v.picklist(KINDS, `must be one of ${KINDS.join(', ')}`), name }),
    ),
  ),
  suggests: v.optional(SuggestsSchema),
  setup: v.optional(SetupSchema),
});

export type ExampleManifest = v.InferOutput<typeof ExampleSchema>;

/** An example as found in the app: valid, or with what's wrong. */
export interface Example {
  /** `<pack>/<name>` inside a pack, its own name otherwise. */
  name: string;
  folder: string;
  manifest?: ExampleManifest;
  /** Why it doesn't load; none when it's valid. */
  problems: string[];
}

/** The folders right below `dir`, by name; none when it can't be read. */
export function subfolders(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function readTable<S extends v.GenericSchema>(file: string, schema: S): v.InferOutput<S> {
  const text = readFileSync(file, 'utf8');
  return validateToml(schema, parseToml(text, file), text, file);
}

function errorText(error: unknown): string {
  if (error instanceof AppError)
    return error.fix ? `${error.message}; ${error.fix}` : error.message;
  return error instanceof Error ? error.message : String(error);
}

/** An example's manifest as written; throws when it doesn't read. */
export function readExampleManifest(folder: string): ExampleManifest {
  return readTable(path.join(folder, EXAMPLE_MANIFEST), ExampleSchema);
}

/** Checks a pack's `pack.toml`; its problems, none when it's valid. */
export function checkPack(folder: string, app = appVersion()): string[] {
  const file = path.join(folder, PACK_MANIFEST);
  try {
    const pack = readTable(file, PackSchema);
    const problems: string[] = [];
    if (pack.name !== path.basename(folder)) {
      problems.push(
        `${file}: name is "${pack.name}", but the folder is "${path.basename(folder)}"`,
      );
    }
    if (!satisfies(app, pack[COMMAND])) {
      problems.push(`${file}: it works with app versions ${pack[COMMAND]}, and this app is ${app}`);
    }
    return problems;
  } catch (error) {
    return [errorText(error)];
  }
}

/** The abilities and checks the app ships, by name. */
function shipped(builtInDir: string, kind: Kind): Set<string> {
  return new Set(subfolders(path.join(builtInDir, KIND_FOLDERS[kind])));
}

/** What an example's `files/` may hold besides its parts' folders, by its kind. */
function contentAllowed(kind: ExampleKind): { files: string[]; folders: string[] } {
  switch (kind) {
    case 'person':
      return { files: [...PERSON_FILES], folders: [...PERSON_FOLDERS] };
    case 'process':
      return { files: [PROCESS_FLOW], folders: [] };
    default:
      // A flow or setup holds procedures and rules to copy into the persons that use them; a
      // ready setup also its fleet file.
      return {
        files: ['rules.md', 'decisions.toml', ...(kind === 'setup' ? [SETUP_FLEET] : [])],
        folders: ['procedures', 'knowledge'],
      };
  }
}

/**
 * Checks one example folder (FR-16.02, FR-16.03): its manifest; its files for its kind; each part
 * it lists in `files/<kind>/<name>/`, valid, carrying the example's name and version, and none
 * unlisted; and each ability or check it suggests, shipped with the app or in its parts.
 */
export async function checkExample(
  folder: string,
  fullName: string,
  options: { builtInDir?: string; app?: string } = {},
): Promise<Example> {
  const builtInDir = options.builtInDir ?? BUILT_IN_DIR;
  const app = options.app ?? appVersion();
  const file = path.join(folder, EXAMPLE_MANIFEST);
  let manifest: ExampleManifest;
  try {
    manifest = readExampleManifest(folder);
  } catch (error) {
    return { name: fullName, folder, problems: [errorText(error)] };
  }
  const problems: string[] = [];
  if (manifest.name !== path.basename(folder)) {
    problems.push(
      `${file}: name is "${manifest.name}", but the folder is "${path.basename(folder)}"`,
    );
  }
  if (!satisfies(app, manifest[COMMAND])) {
    problems.push(
      `${file}: it works with app versions ${manifest[COMMAND]}, and this app is ${app}`,
    );
  }
  if (manifest.setup && manifest.kind !== 'setup') {
    problems.push(`${file}: only a setup has [setup]; set kind = "setup" or remove the table`);
  }
  const files = path.join(folder, EXAMPLE_FILES);
  const fleet = path.join(files, SETUP_FLEET);
  if (manifest.setup && !existsSync(fleet)) {
    problems.push(
      `${file}: [setup] needs ${EXAMPLE_FILES}/${SETUP_FLEET}; add it or remove [setup]`,
    );
  }
  if (!manifest.setup && manifest.kind === 'setup' && existsSync(fleet)) {
    problems.push(
      `${EXAMPLE_FILES}/${SETUP_FLEET} needs [setup] in ${file}; add it or remove the file`,
    );
  }
  if (manifest.setup && existsSync(fleet)) {
    // Loaded only here: many commands load this module.
    const { checkSetup } = await import('../setups/check.js');
    problems.push(...checkSetup(fullName, manifest.setup, readFileSync(fleet, 'utf8')));
  }
  if (!existsSync(files) || !statSync(files).isDirectory()) {
    problems.push(`${folder} has no ${EXAMPLE_FILES}/ folder: what is copied goes there`);
    return { name: fullName, folder, manifest, problems };
  }
  const allowed = contentAllowed(manifest.kind);
  const listed = new Set((manifest.parts ?? []).map((part) => `${part.kind}/${part.name}`));
  const found = new Set<string>();
  for (const entry of readdirSync(files, { withFileTypes: true })) {
    const kind = entry.isDirectory() ? kindOfFolder(entry.name) : undefined;
    if (kind) {
      for (const part of subfolders(path.join(files, entry.name))) found.add(`${kind}/${part}`);
      continue;
    }
    const ok = entry.isDirectory()
      ? allowed.folders.includes(entry.name)
      : allowed.files.includes(entry.name);
    if (!ok) {
      problems.push(
        `${EXAMPLE_FILES}/${entry.name}${entry.isDirectory() ? '/' : ''} doesn't belong in a ${manifest.kind} example`,
      );
    }
  }
  if (manifest.kind === 'process') {
    const flow = path.join(files, PROCESS_FLOW);
    if (!existsSync(flow) || readFileSync(flow, 'utf8').trim() === '') {
      problems.push(`a process example needs its ${EXAMPLE_FILES}/${PROCESS_FLOW}`);
    }
  }
  for (const key of listed) {
    if (!found.has(key))
      problems.push(`it lists the part ${key}, which isn't in ${EXAMPLE_FILES}/`);
  }
  const ownParts = new Map<Kind, Set<string>>();
  for (const key of found) {
    const [kind, partName] = key.split('/') as [Kind, string];
    if (!listed.has(key))
      problems.push(`${EXAMPLE_FILES}/${KIND_FOLDERS[kind]}/${partName} isn't in its parts`);
    const dir = path.join(files, KIND_FOLDERS[kind], partName);
    try {
      const part = await readManifest(dir, kind);
      if (part.example !== fullName || part.exampleVersion !== manifest.version) {
        problems.push(
          `${part.file}: a part an example brings says where it comes from: example = "${fullName}" and example_version = "${manifest.version}"`,
        );
      }
      if (!satisfies(app, part.supports)) {
        problems.push(
          `${part.file}: it works with app versions ${part.supports}, and this app is ${app}`,
        );
      }
    } catch (error) {
      problems.push(errorText(error));
    }
    ownParts.set(kind, (ownParts.get(kind) ?? new Set()).add(partName));
  }
  const abilities = shipped(builtInDir, 'ability');
  for (const ability of manifest.suggests?.abilities ?? []) {
    if (!abilities.has(ability) && !ownParts.get('ability')?.has(ability)) {
      problems.push(
        `it suggests the ability ${ability}, which the app doesn't ship and it doesn't bring`,
      );
    }
  }
  const check = manifest.suggests?.skip_if;
  if (check && !shipped(builtInDir, 'check').has(check) && !ownParts.get('check')?.has(check)) {
    problems.push(
      `its skip_if names the check ${check}, which the app doesn't ship and it doesn't bring`,
    );
  }
  return { name: fullName, folder, manifest, problems };
}

/** Every example and pack under `dir` (the analyzer's and each pack's), checked, by name. */
export async function readExamples(
  dir: string,
  options: { builtInDir?: string; app?: string } = {},
): Promise<{ examples: Example[]; packs: { name: string; folder: string; problems: string[] }[] }> {
  const examples: Example[] = [];
  const packs: { name: string; folder: string; problems: string[] }[] = [];
  for (const top of subfolders(dir)) {
    // examples/flows/ holds example flow files (P24), not an example or a pack.
    if (top === FLOWS_FOLDER) continue;
    const folder = path.join(dir, top);
    if (existsSync(path.join(folder, EXAMPLE_MANIFEST))) {
      examples.push(await checkExample(folder, top, options));
      continue;
    }
    if (!existsSync(path.join(folder, PACK_MANIFEST))) {
      packs.push({
        name: top,
        folder,
        problems: [`${folder} has neither ${EXAMPLE_MANIFEST} nor ${PACK_MANIFEST}`],
      });
      continue;
    }
    packs.push({ name: top, folder, problems: checkPack(folder, options.app) });
    for (const inner of subfolders(folder)) {
      examples.push(await checkExample(path.join(folder, inner), `${top}/${inner}`, options));
    }
  }
  return { examples: examples.sort((a, b) => a.name.localeCompare(b.name)), packs };
}

/** Every file under `dir`, relative with forward slashes, sorted. */
function filesUnder(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...filesUnder(path.join(dir, entry.name), relative));
    else if (entry.isFile()) out.push(relative);
  }
  return out.sort();
}

/** A hash of the files under `dir` and their paths, as a creation row records it. */
export function filesHash(dir: string, keep: (relative: string) => boolean = () => true): string {
  const hash = createHash('sha256');
  for (const file of filesUnder(dir).filter(keep)) {
    hash.update(`${file}\0`);
    hash.update(readFileSync(path.join(dir, ...file.split('/'))));
    hash.update('\0');
  }
  return hash.digest('hex');
}

/**
 * Where a `--files` folder came from (FR-16.05, ADR-0031 point 4): when it's an example's
 * `files/` (any folder beside an `example.toml`), the example's name (`<pack>/<name>` inside a
 * pack) and version. The harness names no example to do it.
 */
export function exampleOfFiles(dir: string): { name: string; version: string } | undefined {
  const folder = path.dirname(path.resolve(dir));
  const file = path.join(folder, EXAMPLE_MANIFEST);
  if (!existsSync(file)) return undefined;
  try {
    const data = parseToml(readFileSync(file, 'utf8'), file);
    if (typeof data.name !== 'string' || typeof data.version !== 'string') return undefined;
    const pack = path.dirname(folder);
    const inPack = existsSync(path.join(pack, PACK_MANIFEST));
    return {
      name: inPack ? `${path.basename(pack)}/${data.name}` : data.name,
      version: data.version,
    };
  } catch {
    return undefined;
  }
}

/** The part folders (`hooks/`, `abilities/`, …) in an example's `files/`, copied by hand. */
export function partFoldersIn(dir: string): string[] {
  return subfolders(dir)
    .filter((folder) => kindOfFolder(folder) !== undefined)
    .flatMap((folder) => subfolders(path.join(dir, folder)).map((part) => `${folder}/${part}`));
}
