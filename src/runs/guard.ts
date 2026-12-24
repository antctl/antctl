// "Only antctl's setup" before a turn (ADR-0020, FR-08.15): your user-level tool files are hashed, and
// a change since the last run is recorded and pointed out. A repo's own instruction files, from its
// root down to the working folder, are project content antctl loads itself (FR-01.14). One above the
// project's folder reaches no agent, since no shipped tool loads it (P70): `rulesAbove` finds those,
// to say so.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { importsOnly } from '../files/imports-only.js';
import type { Ledger } from '../ledger/ledger.js';
import { expand } from '../proc/resolve.js';

/** The event type of a tool's user-level files' hashes. */
export const TOOL_FILES = 'tool.files';

const same = (a: string, b: string): boolean =>
  process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

/** The repo root holding `dir`: the nearest folder, `dir` included, with a `.git`. */
export function repoRoot(dir: string): string | undefined {
  let at = path.resolve(dir);
  for (;;) {
    if (existsSync(path.join(at, '.git'))) return at;
    const parent = path.dirname(at);
    if (parent === at) return undefined;
    at = parent;
  }
}

/**
 * The files with rules above a project's own folder, nearest first: in a folder over its repo (e.g. a
 * workspace's `AGENTS.md`), which no agent gets. Your home folder and what is over it don't count.
 */
export function rulesAbove(folder: string, homedir: string, names: readonly string[]): string[] {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  const out: string[] = [];
  let dir = path.dirname(path.resolve(repoRoot(folder) ?? folder));
  while (!same(dir, path.resolve(homedir)) && path.dirname(dir) !== dir) {
    try {
      for (const name of readdirSync(dir)) {
        // One that only imports another (e.g. a `CLAUDE.md` with `@AGENTS.md`) says nothing itself.
        if (!wanted.has(name.toLowerCase())) continue;
        const file = path.join(dir, name);
        if (!importsOnly(readFileSync(file, 'utf8'))) out.push(file);
      }
    } catch {
      // A folder that can't be read names none.
    }
    dir = path.dirname(dir);
  }
  return out;
}

/** Each file's sha256, or null when it isn't there, by its expanded path. */
export async function hashFiles(
  templates: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const template of templates) {
    const file = expand(template, env);
    if (file === undefined || file in out) continue;
    out[file] = await readFile(file).then(
      (data) => createHash('sha256').update(data).digest('hex'),
      () => null,
    );
  }
  return out;
}

/**
 * Records `tool`'s user-level files' hashes when they differ from the last record, and returns
 * the files that changed since then (none the first time). `ledger` writes as the harness.
 */
export async function noteToolFiles(
  ledger: Ledger,
  tool: string,
  hashes: Record<string, string | null>,
): Promise<string[]> {
  const rows = await ledger.history({ type: TOOL_FILES });
  const last = rows.reverse().find((row) => (row.body as { tool?: unknown }).tool === tool);
  const before = (last?.body as { files?: Record<string, string | null> } | undefined)?.files;
  const changed = before
    ? Object.keys({ ...before, ...hashes }).filter((file) => before[file] !== hashes[file])
    : [];
  if (!before || changed.length > 0) {
    await ledger.append({ type: TOOL_FILES, body: { tool, files: hashes } });
  }
  return changed;
}
