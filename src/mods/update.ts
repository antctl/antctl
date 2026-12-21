// After an update (FR-04.10, FR-16.06; ADR-0010 point 10, ADR-0031 point 5; P11 point 0.18). The
// first command that opens the ledger after the app's version changed writes an `app.version` row
// (`core`) with the version, a hash per built-in part and each example's version, and compares them
// with the previous row: your overrides whose built-in's hash changed, and your copies (creation
// rows with `from`, parts naming an `example`) whose example's version changed, go into one notice
// in your inbox. Nothing in your colony is changed. A command on the same version only reads the
// latest row's version.
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { examplesIndex } from '../example/index.js';
import { filesHash } from '../example/manifest.js';
import { APP_EVENTS, REGISTRY_EVENTS, type HistoryRow, type Ledger } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { KIND_FOLDERS, KINDS, type Kind } from './kinds.js';
import { PartsLoader, projectModsDir, type Layer, type Part } from './loader.js';

/** The app a command runs as: its version, its built-in parts and its examples. */
export interface AppFacts {
  version: string;
  builtInDir: string;
  examplesDir: string;
}

/** One of your parts that takes the place of a built-in that changed. */
export interface ChangedOverride {
  /** Your part, `<kind>/<name>`. */
  part: string;
  /** The built-in it takes the place of, `<kind>/<name>`. */
  overrides: string;
  /** Your part's folder, from your colony. */
  where: string;
  /** The built-in's folder in the app, to compare with. */
  builtIn: string;
}

/** One of your copies of an example whose version changed. */
export interface ChangedCopy {
  /** `person:<name>` or `process:<name>`, or a part's `<kind>/<name>`. */
  copy: string;
  example: string;
  /** The version it was copied from. */
  copied: string;
  /** The example's version in this app; null when the app no longer has it. */
  now: string | null;
  /** The example's folder in this app, to compare with; null when it's gone. */
  folder: string | null;
}

/** What `noteAppVersion` found. */
export interface AppUpdate {
  row: HistoryRow;
  previous: string | null;
  overrides: ChangedOverride[];
  copies: ChangedCopy[];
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

/** A short hash of every built-in part's files, by `<kind>/<name>`. */
export function builtInHashes(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const kind of KINDS) {
    const root = path.join(dir, KIND_FOLDERS[kind]);
    for (const name of folders(root)) {
      // 16 hex digits tell versions of one part apart; the row stays readable.
      out[`${kind}/${name}`] = filesHash(path.join(root, name)).slice(0, 16);
    }
  }
  return out;
}

/** Each example's version in the app, by its name. */
export function exampleVersions(dir: string): Record<string, string> {
  return Object.fromEntries(examplesIndex(dir).map((entry) => [entry.name, entry.version]));
}

/** The keys whose values differ between `before` and `after`, added and removed ones included. */
function changedKeys(before: Record<string, string>, after: Record<string, string>): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((key) => before[key] !== after[key]).sort();
}

/** `<example>@<version>` split at its last `@`. */
export function splitFrom(from: string): { example: string; version: string } | undefined {
  const at = from.lastIndexOf('@');
  if (at <= 0 || at === from.length - 1) return undefined;
  return { example: from.slice(0, at), version: from.slice(at + 1) };
}

/** Every person and process not retired that was copied from an example, by `<kind>:<name>`. */
export async function agentCopies(
  ledger: Ledger,
): Promise<Map<string, { example: string; copied: string }>> {
  const live = new Set<string>(
    (await ledger.agents()).filter((agent) => agent.retiredAt === null).map((agent) => agent.ref),
  );
  const out = new Map<string, { example: string; copied: string }>();
  for (const [kind, type] of [
    ['person', REGISTRY_EVENTS.personCreated],
    ['process', REGISTRY_EVENTS.processCreated],
  ] as const) {
    for (const row of await ledger.history({ type })) {
      const body = row.body as { name?: unknown; from?: unknown };
      if (typeof body.name !== 'string' || typeof body.from !== 'string') continue;
      const ref = `${kind}:${body.name}`;
      const from = splitFrom(body.from);
      if (from && live.has(ref)) out.set(ref, { example: from.example, copied: from.version });
    }
  }
  return out;
}

/** Your parts: your colony's and each project's own, every kind. */
async function yourParts(home: string, builtInDir: string): Promise<Part[]> {
  const loader = new PartsLoader({ home, builtInDir });
  const projects = folders(path.join(home, 'team', 'projects'));
  const parts: Part[] = [];
  for (const kind of KINDS) {
    const layers: { layer: Layer; root: string }[] = [
      { layer: { kind: 'folder' }, root: path.join(home, KIND_FOLDERS[kind]) },
      ...projects.map((project) => ({
        layer: { kind: 'project', project } as Layer,
        root: projectModsDir(home, project, kind),
      })),
    ];
    for (const { layer, root } of layers)
      parts.push(...(await loader.scanLayer(kind, layer, root)));
  }
  return parts;
}

const slashes = (home: string, dir: string): string =>
  path.relative(home, dir).split(path.sep).join('/');

/** The one notice's text: what changed, and where to look. */
function noticeText(
  previous: string,
  version: string,
  overrides: readonly ChangedOverride[],
  copies: readonly ChangedCopy[],
): string {
  const parts = [
    `${COMMAND} was updated from ${previous} to ${version}; nothing in your colony was changed`,
  ];
  if (overrides.length > 0) {
    parts.push(
      `built-ins you override changed: ${overrides.map((one) => `${one.overrides} (yours: ${one.where}; compare with ${one.builtIn})`).join(', ')}; see \`${COMMAND} mods\``,
    );
  }
  if (copies.length > 0) {
    parts.push(
      `examples you copied changed: ${copies
        .map(
          (one) =>
            `${one.example} ${one.copied} → ${one.now ?? 'removed'} (${one.copy}${one.folder ? `; compare with ${one.folder}` : ''})`,
        )
        .join(', ')}`,
    );
  }
  return parts.join('. ');
}

/**
 * Writes the `app.version` row when the latest one names another version (or there's none), with
 * one notice in your inbox when something of yours is affected (P11 point 0.18). Returns what it
 * wrote, or undefined when nothing was due.
 */
export async function noteAppVersion(
  ledger: Ledger,
  home: string,
  app: AppFacts,
): Promise<AppUpdate | undefined> {
  const latest = (await ledger.history({ type: APP_EVENTS.version, limit: 1 }))[0];
  const before = latest?.body as
    | { version?: string; parts?: Record<string, string>; examples?: Record<string, string> }
    | undefined;
  if (before?.version === app.version) return undefined;
  const parts = builtInHashes(app.builtInDir);
  const examples = exampleVersions(app.examplesDir);
  const overrides: ChangedOverride[] = [];
  const copies: ChangedCopy[] = [];
  let changed: string[] = [];
  let examplesChanged: string[] = [];
  if (before) {
    changed = changedKeys(before.parts ?? {}, parts);
    examplesChanged = changedKeys(before.examples ?? {}, examples);
    const changedSet = new Set(changed);
    const examplesSet = new Set(examplesChanged);
    const folderOf = new Map(examplesIndex(app.examplesDir).map((one) => [one.name, one.folder]));
    const copyOf = (copy: string, example: string, copied: string): void => {
      const now = examples[example] ?? null;
      if (!examplesSet.has(example) || now === copied) return;
      copies.push({ copy, example, copied, now, folder: folderOf.get(example) ?? null });
    };
    for (const part of await yourParts(home, app.builtInDir)) {
      const manifest = part.manifest;
      if (!manifest) continue;
      const usedAs = `${part.kind}/${manifest.overrides ?? manifest.name}`;
      if (changedSet.has(usedAs)) {
        const [kind, name] = usedAs.split('/') as [Kind, string];
        overrides.push({
          part: `${part.kind}/${part.name}`,
          overrides: usedAs,
          where: slashes(home, part.dir),
          builtIn: path.join(app.builtInDir, KIND_FOLDERS[kind], name),
        });
      }
      if (manifest.example && manifest.exampleVersion) {
        copyOf(`${part.kind}/${part.name}`, manifest.example, manifest.exampleVersion);
      }
    }
    for (const [ref, copy] of await agentCopies(ledger)) copyOf(ref, copy.example, copy.copied);
  }
  const notify = overrides.length > 0 || copies.length > 0;
  const previous = before?.version ?? null;
  const row = await ledger.recordAppVersion(
    {
      version: app.version,
      previous,
      parts,
      examples,
      changed,
      examples_changed: examplesChanged,
      overrides,
      copies,
      ...(notify ? { text: noticeText(previous ?? '?', app.version, overrides, copies) } : {}),
    },
    latest?.id,
    notify,
  );
  return row ? { row, previous, overrides, copies } : undefined;
}

/**
 * The built-ins that changed in the latest update, by `<kind>/<name>`, with the version that
 * changed them; empty before any update.
 */
export async function lastUpdateChanges(
  ledger: Ledger,
): Promise<{ version: string; changed: Set<string> } | undefined> {
  const latest = (await ledger.history({ type: APP_EVENTS.version, limit: 1 }))[0];
  const body = latest?.body as { version?: unknown; changed?: unknown } | undefined;
  if (!body || typeof body.version !== 'string' || !Array.isArray(body.changed)) return undefined;
  return {
    version: body.version,
    changed: new Set(body.changed.filter((one): one is string => typeof one === 'string')),
  };
}
