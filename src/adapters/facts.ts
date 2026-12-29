// What the app has to know of each agent tool, from its adapter's manifest: its names, who runs
// its models and how a session in it is told apart. Every command loads this, so it stays light:
// the shipped adapters come from one JSON file the build writes, and the TOML parser is loaded
// only when a manifest has to be read.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { APP_DIR } from '../app.js';
import { COMMAND, ENV_PREFIX, PRODUCT_NAME } from '../name.js';

export interface ToolFacts {
  /** The adapter's name, a lane's `tool`. */
  tool: string;
  /** `[adapter] tool`. */
  label: string;
  /** `[adapter] short`, else the label. */
  short: string;
  /** `runs_models` as written, may be "{provider}". */
  runsModels?: string;
  session?: { name: string; env: string[]; id?: string; pid?: string; program?: string[] };
  shipped: boolean;
}

const NAME = /^[a-z0-9][a-z0-9-]*$/;

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

const texts = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.length > 0 && value.every((one) => text(one) !== undefined)
    ? (value as string[])
    : undefined;

function sessionOf(table: unknown): ToolFacts['session'] {
  if (typeof table !== 'object' || table === null) return undefined;
  const says = table as Record<string, unknown>;
  const name = text(says.name);
  const env = texts(says.env);
  if (name === undefined || !NAME.test(name) || env === undefined) return undefined;
  const id = text(says.id);
  const pid = text(says.pid);
  const program = texts(says.program);
  return {
    name,
    env,
    ...(id ? { id } : {}),
    ...(pid ? { pid } : {}),
    ...(program ? { program } : {}),
  };
}

let toml: typeof import('smol-toml') | undefined;

/** The facts whose manifest has its own `short`: the others may take a shipped namesake's. */
const saysShort = new WeakSet<ToolFacts>();

/** One part folder's facts; nothing when its manifest can't be read (the loader tells of it). */
function factsIn(folder: string, name: string, shipped: boolean): ToolFacts | undefined {
  try {
    const source = readFileSync(path.join(folder, 'adapter.toml'), 'utf8')
      // Only the sources hold these: the build fills them in.
      .replaceAll('{{command}}', COMMAND)
      .replaceAll('{{product}}', PRODUCT_NAME)
      .replaceAll('{{env_prefix}}', ENV_PREFIX);
    toml ??= createRequire(import.meta.url)('smol-toml') as typeof import('smol-toml');
    const manifest = toml.parse(source) as {
      name?: unknown;
      overrides?: unknown;
      adapter?: Record<string, unknown>;
    };
    const says = manifest.adapter;
    const label = text(says?.tool);
    if (manifest.name !== name || says === undefined || label === undefined) return undefined;
    const runsModels = text(says.runs_models);
    const session = sessionOf(says.session);
    const facts: ToolFacts = {
      // As the loader names it: the adapter it overrides, else its own.
      tool: text(manifest.overrides) ?? name,
      label,
      short: text(says.short) ?? label,
      ...(runsModels ? { runsModels } : {}),
      ...(session ? { session } : {}),
      shipped,
    };
    if (text(says.short)) saysShort.add(facts);
    return facts;
  } catch {
    return undefined;
  }
}

/** The facts of every adapter folder directly in `dir`, by folder name; none when it isn't there. */
export function readFacts(dir: string, shipped: boolean): ToolFacts[] {
  let names: string[];
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
  return names.flatMap((name) => factsIn(path.join(dir, name), name, shipped) ?? []);
}

let shippedKept: readonly ToolFacts[] | undefined;

/** The adapters that come with the app: from the build's file, else from the sources. */
export function shippedFacts(): readonly ToolFacts[] {
  if (shippedKept) return shippedKept;
  try {
    const file = path.join(APP_DIR, 'dist', 'adapters', 'facts.json');
    shippedKept = JSON.parse(readFileSync(file, 'utf8')) as ToolFacts[];
  } catch {
    shippedKept = readFacts(path.join(APP_DIR, 'src', 'parts', 'adapters'), true);
  }
  return shippedKept;
}

let colony: string | undefined;
const byColony = new Map<string, { all: readonly ToolFacts[]; stamp: string; looked: number }>();

/** How often a long-lived process looks whether the colony's adapters changed. */
const LOOK_EVERY_MS = 5_000;

/** Changes when an adapter folder comes or goes, or its manifest is written; empty with no folder. */
function stampOf(dir: string): string {
  const changed = (file: string): number | undefined =>
    statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  try {
    const folder = changed(dir);
    if (folder === undefined) return '';
    const inside = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `${entry.name}:${changed(path.join(dir, entry.name, 'adapter.toml'))}`);
    return [folder, ...inside].join(' ');
  } catch {
    return '';
  }
}

/** The shipped facts with the colony's over them; what a namesake doesn't say stays as shipped. */
function withOwn(own: readonly ToolFacts[]): readonly ToolFacts[] {
  if (own.length === 0) return shippedFacts();
  const all = new Map(shippedFacts().map((one) => [one.tool, one]));
  for (const one of own) {
    const base = all.get(one.tool);
    const short = base && !saysShort.has(one) ? { short: base.short } : {};
    all.set(one.tool, { ...base, ...one, ...short });
  }
  return [...all.values()];
}

/** Which colony's adapters `toolFacts()` reads. */
export function useColony(home: string): void {
  colony = home;
}

/**
 * The shipped adapters, then the colony's own; one of the colony's replaces a shipped namesake.
 * The same list until the colony's adapters change.
 */
export function toolFacts(): readonly ToolFacts[] {
  if (colony === undefined) return shippedFacts();
  const kept = byColony.get(colony);
  const now = performance.now();
  if (kept && now - kept.looked < LOOK_EVERY_MS) return kept.all;
  const dir = path.join(colony, 'adapters');
  const stamp = stampOf(dir);
  if (kept && kept.stamp === stamp) {
    kept.looked = now;
    return kept.all;
  }
  const all = withOwn(stamp === '' ? [] : readFacts(dir, false));
  byColony.set(colony, { all, stamp, looked: now });
  return all;
}

export function factsOf(tool: string): ToolFacts | undefined {
  return toolFacts().find((one) => one.tool === tool);
}

export function shortName(tool: string): string | undefined {
  return factsOf(tool)?.short;
}

/** A tool as people call it; one with no adapter by its own name. */
export function nameOf(tool: string): string {
  return shortName(tool) ?? tool;
}

/** The name a tool's sessions go by: `claude-code` is `claude`. */
export function sessionNameOf(tool: string): string {
  return factsOf(tool)?.session?.name ?? tool.replace(/-code$/, '').replace(/-cli$/, '');
}

/** How to add the tool of `lane` (or a tool's own name), for an error; empty when it has an adapter. */
export function addToolHint(lane: string): string {
  const tool = lane.split('/')[0]!;
  if (!NAME.test(tool) || factsOf(tool) !== undefined) return '';
  return `; if ${tool} is an agent tool, add it with \`${COMMAND} create tool ${tool}\``;
}

/** What to do about a model that isn't there: the one of `models` it was meant to be, else `addToolHint`. */
export async function modelHint(name: string, models: readonly string[]): Promise<string> {
  const { nearestModel } = await import('../files/nearest.js');
  const near = nearestModel(name, models);
  return near === undefined ? addToolHint(name) : `; did you mean \`${near}\`?`;
}
