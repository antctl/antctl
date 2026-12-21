import { readdirSync } from 'node:fs';
import path from 'node:path';
import { indexEntries, indexText } from '../abilities/index.js';
import { UsageError } from '../errors.js';
import { KINDS, type Kind } from '../mods/kinds.js';
import {
  PartsLoader,
  effectiveParts,
  layerLabel,
  type Layer,
  type Part,
  type Resolution,
} from '../mods/loader.js';
import type { Ledger } from '../ledger/ledger.js';
import { partFiles } from '../mods/guard.js';
import { readBooks } from '../mods/upkeep.js';
import { KIND_FOLDERS } from '../mods/kinds.js';
import { lastUpdateChanges } from '../mods/update.js';
import { COMMAND } from '../name.js';
import type { CommandSpec, Context } from './context.js';
import { guardedLoader } from './open.js';
import { withReadLedger } from './read-ledger.js';

/** One line of `antctl mods`. */
export interface ModEntry {
  kind: Kind;
  name: string;
  /** The name it's used under: its own, or the built-in it overrides. */
  usedAs?: string;
  from: string;
  project?: string;
  dir: string;
  version?: string;
  status: 'in use' | 'shadowed' | 'refused' | 'not loaded';
  /** What it hides, by where each comes from. */
  shadows: string[];
  /** For a shadowed part: where the part in use comes from. */
  shadowedBy?: string;
  reason?: string;
  /** What it did (ADR-0010 point 8): its calls, failures, strikes in a row and last error. */
  calls?: number;
  failures?: number;
  strikes?: number;
  lastError?: string | null;
  /** When it's switched off (FR-04.16): why, who made it, and its files, whose history undoes it. */
  switchedOff?: { why: string; maker: string; at: string; files: string[] };
  /**
   * When the built-in it takes the place of changed in the latest update (FR-04.10): that app
   * version, and the built-in's folder to compare with.
   */
  builtInChanged?: { version: string; builtIn: string };
  /**
   * Who changed its files last, by file history (ADR-0029): the row's actor, when, and whether the
   * change counts as yours (the Parts view's "who last changed it", P12 phase 9). Missing when
   * none of its files was recorded.
   */
  changed?: { by: string; at: string; yours: boolean };
}

function entryFor(part: Part, resolutions: Map<string, Resolution>): ModEntry {
  const entry: ModEntry = {
    kind: part.kind,
    name: part.name,
    from: layerLabel(part.layer),
    dir: part.dir,
    status: 'refused',
    shadows: [],
  };
  if (part.layer.kind === 'project') entry.project = part.layer.project;
  if (!part.manifest) {
    entry.reason = part.refused ?? 'refused';
    return entry;
  }
  const usedAs = part.manifest.overrides ?? part.manifest.name;
  entry.usedAs = usedAs;
  entry.version = part.manifest.version;
  if (part.notLoaded !== undefined) {
    entry.status = 'not loaded';
    entry.reason = part.notLoaded;
    return entry;
  }
  const resolution = resolutions.get(usedAs);
  if (resolution?.part.dir === part.dir) {
    entry.status = 'in use';
    entry.shadows = resolution.shadows.map((shadow) => layerLabel(shadow.layer));
  } else {
    entry.status = 'shadowed';
    if (resolution) entry.shadowedBy = layerLabel(resolution.part.layer);
  }
  return entry;
}

/** Projects that have a `mods/` folder. */
function projectsWithMods(home: string): string[] {
  const root = path.join(home, 'team', 'projects');
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((name) => {
        try {
          return readdirSync(path.join(root, name, 'mods')).length > 0;
        } catch {
          return false;
        }
      })
      .sort();
  } catch {
    return [];
  }
}

export interface ModsListing {
  /** Additions, overrides and refused parts from your colony and projects. */
  entries: ModEntry[];
  /** Built-in parts in use, as `<kind>/<name>`. */
  builtIn: string[];
  /** Built-in parts that failed, with their counters (FR-04.22). */
  builtInFailing?: { key: string; calls: number; failures: number; lastError: string | null }[];
}

/**
 * Adds what each part did and whether it's switched off (ADR-0010 point 8), from bookkeeping and
 * the `mod.rolled-back` rows, to a listing.
 */
export async function withUpkeep(
  listing: ModsListing,
  ledger: Ledger,
  home: string,
): Promise<ModsListing> {
  const books = await readBooks(ledger);
  for (const entry of listing.entries) {
    const where = path.relative(home, entry.dir).split(path.sep).join('/');
    const book = books.get(where);
    if (book) {
      entry.calls = book.calls;
      entry.failures = book.failures;
      entry.strikes = book.strikes;
      entry.lastError = book.lastError;
    }
    let latest: Awaited<ReturnType<Ledger['fileAuthor']>>;
    for (const file of partFiles(home, entry.dir)) {
      const author = await ledger.fileAuthor(file);
      if (author && (!latest || author.at > latest.at)) latest = author;
    }
    if (latest) {
      entry.changed = { by: latest.actor, at: latest.at, yours: latest.text === 'yours' };
    }
    const off = await ledger.rolledBack(where);
    if (off && entry.status === 'not loaded' && entry.reason?.startsWith('switched off')) {
      const body = off.body as { why?: string; maker?: string };
      entry.switchedOff = {
        why: body.why ?? '',
        maker: body.maker ?? 'you',
        at: off.at,
        files: partFiles(home, entry.dir),
      };
    }
  }
  const failing = [...books.values()].filter(
    (book) => book.where.startsWith('built-in/') && book.failures > 0,
  );
  if (failing.length > 0) {
    listing.builtInFailing = failing.map((book) => ({
      key: book.key,
      calls: book.calls,
      failures: book.failures,
      lastError: book.lastError,
    }));
  }
  return listing;
}

/**
 * Marks your parts that take the place of a built-in the latest update changed (FR-04.10, ADR-0010
 * point 10), from the latest `app.version` row.
 */
export async function withUpdates(
  listing: ModsListing,
  ledger: Ledger,
  builtInDir: string,
): Promise<ModsListing> {
  const update = await lastUpdateChanges(ledger);
  if (!update) return listing;
  for (const entry of listing.entries) {
    if (entry.usedAs === undefined || !update.changed.has(`${entry.kind}/${entry.usedAs}`))
      continue;
    entry.builtInChanged = {
      version: update.version,
      builtIn: path.join(builtInDir, KIND_FOLDERS[entry.kind], entry.usedAs),
    };
  }
  return listing;
}

/** What `antctl mods` lists, for global work or one project's (FR-04.09, FR-04.11). */
export async function listMods(loader: PartsLoader, project?: string): Promise<ModsListing> {
  const entries: ModEntry[] = [];
  const builtIn: string[] = [];
  const isOwnLayer = (layer: Layer): boolean =>
    project === undefined ? layer.kind === 'folder' : layer.kind !== 'built-in';
  for (const kind of KINDS) {
    const layers = await loader.scan(kind, project);
    const resolutions = effectiveParts(layers);
    for (const part of layers.flat()) {
      if (isOwnLayer(part.layer)) entries.push(entryFor(part, resolutions));
    }
    for (const [name, resolution] of resolutions) {
      if (resolution.part.layer.kind === 'built-in') builtIn.push(`${kind}/${name}`);
    }
    if (project === undefined && !loader.safe) {
      // Each project's own parts, judged within that project's work.
      for (const other of projectsWithMods(loader.home)) {
        const projectLayers = await loader.scan(kind, other);
        const projectResolutions = effectiveParts(projectLayers);
        // A kind read from your colony only (views) has no project layer to list.
        const own = (projectLayers[0] ?? []).filter((part) => part.layer.kind === 'project');
        for (const part of own) entries.push(entryFor(part, projectResolutions));
      }
    }
  }
  return { entries, builtIn };
}

/** What a part did, when it was called: `12 call(s), 1 failure(s) (1 in a row), last error: …`. */
function didText(entry: ModEntry): string {
  if (!entry.calls) return '';
  const failures = entry.failures ?? 0;
  const strikes = entry.strikes ? ` (${entry.strikes} in a row)` : '';
  const last = failures > 0 && entry.lastError ? `, last error: ${entry.lastError}` : '';
  return `; ${entry.calls} call(s), ${failures} failure(s)${strikes}${last}`;
}

function describe(entry: ModEntry): string {
  if (entry.status === 'refused') return `refused: ${entry.reason ?? ''}`;
  if (entry.switchedOff) {
    const file = entry.switchedOff.files[0];
    const undo = file ? `; its changes, and how to undo one: \`${COMMAND} history ${file}\`` : '';
    return `not loaded: ${entry.reason ?? ''}; made by ${entry.switchedOff.maker}${undo}`;
  }
  if (entry.status === 'not loaded') return `not loaded: ${entry.reason ?? ''}`;
  const overrides = entry.usedAs !== entry.name ? ` (used as ${entry.usedAs})` : '';
  if (entry.status === 'shadowed') {
    return `not used: ${entry.shadowedBy ?? 'another part'} has the same name${overrides}`;
  }
  const what =
    entry.shadows.length === 0 ? 'adds it' : `overrides ${entry.shadows.join(', then ')}`;
  const where = entry.project === undefined ? '' : `, for project ${entry.project}'s work only`;
  const changed = entry.builtInChanged
    ? `; the built-in changed in ${entry.builtInChanged.version}: compare with ${entry.builtInChanged.builtIn}`
    : '';
  return `${what}${where}${overrides}${didText(entry)}${changed}`;
}

export function modsLines(listing: ModsListing, safe: boolean): string[] {
  const out: string[] = [];
  if (safe)
    out.push('safe mode: only the built-in parts load; your colony and projects are ignored');
  if (listing.entries.length === 0) {
    out.push(
      safe ? 'no modifications load in safe mode' : 'no modifications: every part is built in',
    );
  } else {
    const rows = listing.entries.map((entry) => [
      `${entry.kind}/${entry.name}${entry.version ? ` ${entry.version}` : ''}`,
      entry.from,
      describe(entry),
    ]);
    const widths = [0, 1].map((i) => Math.max(...rows.map((row) => row[i]!.length)));
    for (const row of rows) {
      out.push(`${row[0]!.padEnd(widths[0]!)}  ${row[1]!.padEnd(widths[1]!)}  ${row[2]}`);
    }
  }
  if (listing.builtIn.length > 0) out.push(`built-in parts in use: ${listing.builtIn.join(', ')}`);
  for (const one of listing.builtInFailing ?? []) {
    out.push(
      `built-in ${one.key}: ${one.calls} call(s), ${one.failures} failure(s)${one.lastError ? `, last error: ${one.lastError}` : ''}; it's never switched off`,
    );
  }
  return out;
}

// `antctl mods [--project <p>]` (P03 phase 1; FR-04.09, FR-04.11, ADR-0004): every addition and
// override, what each shadows, and where the part in use comes from.
export const modsCommand: CommandSpec = {
  name: 'mods',
  // Only reads: a console view may read from it (ADR-0033 point 2).
  reads: true,
  summary: 'list modifications: what each adds or overrides, and which part is in use',
  needsHome: true,
  configure(command) {
    command
      .option('--project <name>', "show what's in use for this project's work")
      .option('--index', "print the abilities' short index, as a run's start-up context has it");
  },
  async run(ctx: Context, _args, options) {
    const project = options.project as string | undefined;
    if (project !== undefined && (/[\\/]/.test(project) || /^\.\.?$/.test(project))) {
      throw new UsageError(`bad project name "${project}"`, {
        fix: 'give the name of its folder in team/projects/',
      });
    }
    if (options.index === true) {
      // The short index (FR-04.02, P08 point 0.3), built from what the loader sees now.
      const entries = await withReadLedger(ctx, async (ledger) =>
        indexEntries(await guardedLoader(ctx, ledger).effective('ability', project)),
      );
      ctx.io.stdout(
        ctx.json
          ? `${JSON.stringify(entries, null, 2)}\n`
          : `${indexText(entries) || 'no abilities'}\n`,
      );
      return;
    }
    // Your colony is recorded first, then each part checked against who last changed it (FR-04.21).
    const listing = await withReadLedger(ctx, async (ledger) => {
      const loader = guardedLoader(ctx, ledger);
      const listed = await withUpkeep(await listMods(loader, project), ledger, ctx.home.dir);
      return withUpdates(listed, ledger, loader.builtInDir);
    });
    if (ctx.json) {
      ctx.io.stdout(`${JSON.stringify(listing, null, 2)}\n`);
      return;
    }
    ctx.io.stdout(
      modsLines(listing, ctx.safe)
        .map((line) => `${line}\n`)
        .join(''),
    );
  },
};
