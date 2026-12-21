// The colonies you've opened (FR-15.21, FR-17.12; DESIGN A10 "Spaces and several colonies";
// ADR-0033 point 7): a list kept per user in the nest, `colonies.toml`, so the console of one
// colony can open another. `init` and the console add the colony they work on, with when it was
// last opened; the list is kept newest first. A colony that's gone stays listed (deleting one
// colony leaves the rest). A missing or broken file reads as an empty list, and the next write
// rewrites it whole. Written atomically (a temp file renamed over it), so a crash never leaves
// half a list.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse, stringify } from 'smol-toml';
import { spaceOf } from '../desk/space.js';
import { writeTextFile } from '../files/write.js';
import { COLONIES_FILE, PRODUCT_NAME } from '../name.js';
import { nestDir } from './home.js';

/** One colony you've opened. */
export interface KnownColony {
  /** Its absolute path, spelled as the OS spells it (one colony is one entry however it was typed). */
  path: string;
  /** When `init` or the console last opened it (ISO time). */
  lastOpened: string;
}

/** The file in the nest listing the colonies you've opened. */
export function coloniesFile(env: NodeJS.ProcessEnv, homedir: string): string {
  return path.join(nestDir(env, homedir), COLONIES_FILE);
}

/** A colony's path as the list keeps it: absolute and real, as `spaceOf` spells a path. */
export function colonyKey(dir: string): string {
  return spaceOf(dir);
}

/** What the list file holds: its colonies, newest first, and why it was read as empty, if it was. */
export interface KnownColonies {
  colonies: KnownColony[];
  /** Why the file was read as an empty list (it's broken); none when it's fine or missing. */
  broken?: string;
}

/** Reads the list; a missing or broken file is an empty list. */
export async function readKnownColonies(file: string): Promise<KnownColonies> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return { colonies: [] };
  }
  let data: unknown;
  try {
    data = parse(text);
  } catch (error) {
    const why = (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';
    return { colonies: [], broken: why };
  }
  const entries = (data as { colony?: unknown }).colony;
  if (entries !== undefined && !Array.isArray(entries)) {
    return { colonies: [], broken: '`colony` is not a list of tables' };
  }
  const colonies: KnownColony[] = [];
  const seen = new Set<string>();
  for (const entry of entries ?? []) {
    if (entry === null || typeof entry !== 'object') continue;
    const { path: dir, last_opened: at } = entry as Record<string, unknown>;
    if (typeof dir !== 'string' || dir === '' || seen.has(dir)) continue;
    seen.add(dir);
    const when = at instanceof Date ? at.toISOString() : typeof at === 'string' ? at : '';
    colonies.push({ path: dir, lastOpened: when });
  }
  return { colonies: sortColonies(colonies) };
}

/** Newest first; a colony with no readable time last. */
function sortColonies(colonies: KnownColony[]): KnownColony[] {
  const time = (one: KnownColony): number => {
    const ms = Date.parse(one.lastOpened);
    return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
  };
  return [...colonies].sort((a, b) => time(b) - time(a));
}

/** The list as its file holds it. */
function coloniesText(colonies: readonly KnownColony[]): string {
  const body = stringify({
    colony: colonies.map((one) => ({ path: one.path, last_opened: one.lastOpened })),
  });
  return `# The colonies you've opened, the last opened first. Written by ${PRODUCT_NAME}.\n\n${body}\n`;
}

/**
 * Notes that the colony `dir` was opened now: added to the list, or moved to its top with the new
 * time. A broken list is rewritten with only this colony. Returns the list as written.
 */
export async function noteColonyOpened(
  file: string,
  dir: string,
  at: Date = new Date(),
): Promise<KnownColony[]> {
  const key = colonyKey(dir);
  const { colonies } = await readKnownColonies(file);
  const next = sortColonies([
    { path: key, lastOpened: at.toISOString() },
    ...colonies.filter((one) => one.path !== key),
  ]);
  await writeTextFile(file, coloniesText(next));
  return next;
}
