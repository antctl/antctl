// The one loader for every kind of part (ADR-0004, FR-04.08, FR-04.11, FR-04.15). A name resolves
// through the project's `mods/<kind>/`, then your colony's `<kind>/`, then the app's built-in
// parts; the first valid match wins. It only reads manifests: part code runs in the modification
// host, never here (ADR-0010).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { APP_DIR, appVersion } from '../app.js';
import { AppError } from '../errors.js';
import { coreRefusal, type PartGuard } from './guard.js';
import { GLOBAL_ONLY, KIND_FOLDERS, KINDS, manifestFile, type Kind } from './kinds.js';
import { readManifest, type Manifest } from './manifest.js';
import { satisfies } from './semver.js';

/** Where the app's built-in parts live: `parts/<kind>/<name>/` in the built app (ADR-0010). */
export const BUILT_IN_DIR = path.join(APP_DIR, 'dist', 'parts');

/** Where a part comes from, most specific first. */
export type Layer =
  { kind: 'project'; project: string } | { kind: 'folder' } | { kind: 'built-in' };

/** One part folder the loader found, valid or refused. */
export interface Part {
  kind: Kind;
  /** The folder's name. */
  name: string;
  dir: string;
  layer: Layer;
  /** The manifest, when it's valid. */
  manifest?: Manifest;
  /** Why the part is refused: its manifest is invalid, or it doesn't work with this app. */
  refused?: string;
  /**
   * Why a part with a valid manifest isn't loaded: it takes a core command's place (FR-04.20),
   * or a run of an agent with `can_create_mods = false` last changed it (FR-04.21).
   */
  notLoaded?: string;
  /** It and a part from another example register the same global name (FR-16.07). */
  clash?: string;
}

/** A valid part, with the name it's used under. */
export interface LoadedPart extends Part {
  manifest: Manifest;
}

/** What a name resolves to, and what it shadows. */
export interface Resolution {
  /** The name looked up: the part's own name, or the one it overrides. */
  name: string;
  part: LoadedPart;
  /** Valid parts further down the order with the same name, which this one hides. */
  shadows: LoadedPart[];
}

export interface LoaderOptions {
  /** Your colony. */
  home: string;
  /** `--safe`: only the built-in parts load (FR-04.15). */
  safe?: boolean;
  /** The built-in parts' folder; the app's own by default. */
  builtInDir?: string;
  /** The app version manifests are checked against. */
  appVersion?: string;
  /**
   * Checks each part from your colony or a project against file history (FR-04.21) and records
   * the ones that don't load; without it, only the core commands' names are checked.
   */
  guard?: PartGuard;
}

/** The folder holding a project's parts of one kind. */
export function projectModsDir(home: string, project: string, kind: Kind): string {
  return path.join(home, 'team', 'projects', project, 'mods', KIND_FOLDERS[kind]);
}

export function layerLabel(layer: Layer): string {
  switch (layer.kind) {
    case 'project':
      return `project ${layer.project}`;
    case 'folder':
      return 'your colony';
    case 'built-in':
      return 'built-in';
  }
}

/** True when `dir` holds a file, at any depth: a folder with nothing in it is no part. */
function holdsFile(dir: string): boolean {
  try {
    return readdirSync(dir, { withFileTypes: true }).some(
      (entry) => entry.isFile() || (entry.isDirectory() && holdsFile(path.join(dir, entry.name))),
    );
  } catch {
    return false;
  }
}

/**
 * The part folders directly inside `dir`, by name; dot-folders are skipped, and so are folders with
 * no file in them (e.g. what's left after `history --undo` removed a part's only file).
 */
function partFolders(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .filter((name) => holdsFile(path.join(dir, name)))
      .sort();
  } catch (error) {
    // Not there, or under a file where a folder should be (doctor's to say): no parts either way.
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw error;
  }
}

/** The name a valid part answers to: the built-in it overrides, else its own. */
function usedAs(part: LoadedPart): string {
  return part.manifest.overrides ?? part.manifest.name;
}

export class PartsLoader {
  readonly home: string;
  readonly safe: boolean;
  readonly builtInDir: string;
  readonly appVersion: string;
  readonly guard: PartGuard | undefined;

  constructor(options: LoaderOptions) {
    this.home = options.home;
    this.safe = options.safe ?? false;
    this.builtInDir = options.builtInDir ?? BUILT_IN_DIR;
    this.appVersion = options.appVersion ?? appVersion();
    this.guard = options.guard;
  }

  /**
   * The layers searched for `project`'s work, most specific first; a project's only for kinds that
   * aren't global-only (none are today).
   */
  layers(project?: string, kind?: Kind): { layer: Layer; root: (kind: Kind) => string }[] {
    const layers: { layer: Layer; root: (kind: Kind) => string }[] = [];
    if (!this.safe) {
      if (project !== undefined && (kind === undefined || !GLOBAL_ONLY.has(kind))) {
        layers.push({
          layer: { kind: 'project', project },
          root: (kind) => projectModsDir(this.home, project, kind),
        });
      }
      layers.push({
        layer: { kind: 'folder' },
        root: (kind) => path.join(this.home, KIND_FOLDERS[kind]),
      });
    }
    layers.push({
      layer: { kind: 'built-in' },
      root: (kind) => path.join(this.builtInDir, KIND_FOLDERS[kind]),
    });
    return layers;
  }

  /** Every part folder of `kind` in one layer, each checked. */
  async scanLayer(kind: Kind, layer: Layer, root: string): Promise<Part[]> {
    const parts: Part[] = [];
    // Global names two examples' parts in this layer both register (FR-16.07).
    const clashes =
      layer.kind === 'built-in'
        ? new Map<string, string>()
        : await layerClashes(path.dirname(root));
    for (const name of partFolders(root)) {
      const dir = path.join(root, name);
      const part: Part = { kind, name, dir, layer };
      try {
        const manifest = await readManifest(dir, kind);
        if (!satisfies(this.appVersion, manifest.supports)) {
          part.refused = `${manifest.file}: it works with app versions ${manifest.supports}, and this app is ${this.appVersion}`;
        } else {
          part.manifest = manifest;
        }
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        part.refused = error.fix ? `${error.message}; ${error.fix}` : error.message;
      }
      // Built-in parts are the app's own; the guard holds for yours (FR-04.20, FR-04.21).
      if (part.manifest && layer.kind !== 'built-in') {
        const guarded = {
          kind,
          name: part.manifest.name,
          dir,
          ...(part.manifest.overrides ? { overrides: part.manifest.overrides } : {}),
        };
        const why = this.guard ? await this.guard.notLoaded(guarded) : coreRefusal(guarded);
        if (why !== undefined) part.notLoaded = why;
        const clash = clashes.get(dir);
        if (clash !== undefined && part.notLoaded === undefined) {
          part.notLoaded = clash;
          part.clash = clash;
        }
      }
      parts.push(part);
    }
    return parts;
  }

  /** Every part folder of `kind` for `project`'s work, layer by layer, most specific first. */
  async scan(kind: Kind, project?: string): Promise<Part[][]> {
    const layers = await Promise.all(
      this.layers(project, kind).map(({ layer, root }) => this.scanLayer(kind, layer, root(kind))),
    );
    return layers;
  }

  /**
   * The effective part for every name of `kind` in `project`'s work (or global work without
   * one): the first valid match by name, most specific layer first.
   */
  async effective(kind: Kind, project?: string): Promise<Map<string, Resolution>> {
    return effectiveParts(await this.scan(kind, project));
  }

  /** The part used for `name` of `kind`, or undefined when there's none. */
  async resolve(kind: Kind, name: string, project?: string): Promise<Resolution | undefined> {
    return (await this.effective(kind, project)).get(name);
  }
}

/** The global names a part registers (FR-16.07): what it `adds`, its events, an output type's own name. */
export function globalNames(kind: Kind, manifest: Manifest): string[] {
  return [
    ...manifest.adds.map((add) => `${add.kind} ${add.name}`),
    ...manifest.events.map((type) => `event type ${type}`),
    ...(kind === 'output-type' ? [`output-type ${manifest.name}`] : []),
  ];
}

/** The last clashes found per layer, with the manifests' sizes and times they were found from. */
const clashCache = new Map<string, { key: string; clashes: Map<string, string> }>();

/**
 * The parts in one layer (your colony, or a project's `mods/`) that clash (FR-16.07, ADR-0031
 * point 6): two parts copied from different examples registering the same global name both fail to
 * load. Each such part's folder, with why.
 */
export async function layerClashes(base: string): Promise<Map<string, string>> {
  // Only parts whose manifest names an example can clash; the answer is kept while no manifest in
  // the layer changed, since the loader asks for it on every scan.
  const copied: { kind: Kind; dir: string }[] = [];
  const signature: string[] = [];
  for (const kind of KINDS) {
    const root = path.join(base, KIND_FOLDERS[kind]);
    for (const name of partFolders(root)) {
      const dir = path.join(root, name);
      const file = path.join(dir, manifestFile(kind));
      try {
        const stat = statSync(file);
        signature.push(`${file}:${stat.size}:${stat.mtimeMs}`);
        if (/^\s*example\s*=/m.test(readFileSync(file, 'utf8'))) copied.push({ kind, dir });
      } catch {
        // No manifest: the part is refused on its own.
      }
    }
  }
  const key = signature.join('\n');
  const kept = clashCache.get(base);
  if (kept && kept.key === key) return kept.clashes;
  const claims = new Map<string, { dir: string; key: string; example: string }[]>();
  for (const { kind, dir } of copied) {
    let manifest: Manifest;
    try {
      manifest = await readManifest(dir, kind);
    } catch {
      continue;
    }
    if (manifest.example === undefined) continue;
    for (const global of globalNames(kind, manifest)) {
      const list = claims.get(global) ?? [];
      list.push({ dir, key: `${kind}/${manifest.name}`, example: manifest.example });
      claims.set(global, list);
    }
  }
  const out = new Map<string, string>();
  clashCache.set(base, { key, clashes: out });
  for (const [global, list] of claims) {
    if (new Set(list.map((one) => one.example)).size < 2) continue;
    for (const one of list) {
      const others = list
        .filter((other) => other.example !== one.example)
        .map((other) => `${other.key} (from example ${other.example})`);
      out.set(
        one.dir,
        `it registers the ${global}, as ${others.join(' and ')} does, so neither loads: remove or rename one (FR-16.07)`,
      );
    }
  }
  return out;
}

/** Resolves names over layers (most specific first): the first valid part per name wins. */
export function effectiveParts(layers: Part[][]): Map<string, Resolution> {
  const result = new Map<string, Resolution>();
  for (const parts of layers) {
    const valid = parts.filter(
      (part): part is LoadedPart => part.manifest !== undefined && part.notLoaded === undefined,
    );
    // Within one layer, a part named X wins over another that says it overrides X.
    const inLayer = new Map<string, LoadedPart>();
    for (const part of valid) {
      const name = usedAs(part);
      const there = inLayer.get(name);
      if (
        !there ||
        (there.manifest.overrides !== undefined && part.manifest.overrides === undefined)
      ) {
        inLayer.set(name, part);
      }
    }
    for (const [name, part] of inLayer) {
      const found = result.get(name);
      if (found) found.shadows.push(part);
      else result.set(name, { name, part, shadows: [] });
    }
  }
  return result;
}

/** Every kind, for listing. */
export const ALL_KINDS: readonly Kind[] = KINDS;
