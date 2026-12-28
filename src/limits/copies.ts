// Readable copies of limits and grants (FR-03.04, FR-03.18, FR-12.17, ADR-0009 §1, ADR-0012 §3,
// ADR-0005 §6; P05 point 0.10): the harness owns `[limits]` and `[grants]` in `person.toml` and
// `process.toml`, `as_person` in `process.toml` and `allowed_vendors` and `budget` in `project.toml`, and
// rewrites only those lines at each change. Tree-counted limits set on a
// creator above show as comments saying where they come from. A copy that differs from the ledger
// changes nothing; when the recorder records a change to one, the difference is recorded.
import path from 'node:path';
import {
  AGENT_FOLDERS,
  SETTINGS_FILES,
  projectSettingsPath,
  settingsPath,
} from '../agents/files.js';
import { parseAgentRef } from '../agents/names.js';
import { AppError } from '../errors.js';
import { readTextFile } from '../files/text.js';
import { parseToml, type TomlTable } from '../files/toml.js';
import { setTomlValue } from '../files/toml-edit.js';
import { pathKey, scanTomlLines } from '../files/toml-lines.js';
import { giverText, grantLines, holds, type Holding } from '../grants/grants.js';
import type { Ledger } from '../ledger/ledger.js';
import {
  PROJECT_LIMIT_KEYS,
  isLimitKey,
  limitToml,
  parseLimit,
  sameLimit,
  tomlKey,
  type LimitValue,
} from './keys.js';
import { currentLimits, treeLimits, values, type LimitEntry, type TreeLimit } from './limits.js';
import { setterText } from './rules.js';

/** The settings file holding `target`'s readable copy, from your colony (forward slashes). */
export function copyPath(target: string): string | undefined {
  const project = /^project:(.+)$/.exec(target);
  if (project) return projectSettingsPath(project[1]!);
  const agent = parseAgentRef(target);
  return agent ? settingsPath(agent.kind, agent.name) : undefined;
}

/** The target whose readable copy `file` (from your colony, forward slashes) holds, if any. */
export function copyTarget(file: string): string | undefined {
  const project = /^team\/projects\/([^/]+)\/project\.toml$/.exec(file);
  if (project) return `project:${project[1]}`;
  for (const kind of ['person', 'process'] as const) {
    const match = new RegExp(
      `^${AGENT_FOLDERS[kind]}/([^/_.][^/]*)/${SETTINGS_FILES[kind].replace('.', '\\.')}$`,
    ).exec(file);
    if (match) return `${kind}:${match[1]}`;
  }
  return undefined;
}

/** `[limits]`'s lines: each own limit with who set it, then tree-counted ones from above. */
export function limitLines(
  own: ReadonlyMap<string, LimitEntry>,
  tree: readonly TreeLimit[],
): string[] {
  const lines = [...own.values()].map((entry) => {
    const from = entry.inheritedFrom ? `, copied from ${entry.inheritedFrom}` : '';
    return `${tomlKey(entry.key)} = ${limitToml(entry.key, entry.value)}  # set by ${setterText(entry.setter)}${from}`;
  });
  for (const limit of tree) {
    lines.push(
      `# ${tomlKey(limit.key)} = ${limitToml(limit.key, limit.value)}  (on ${limit.on}, counted with everything it created)`,
    );
  }
  return lines;
}

const HEADER = (name: string): RegExp => new RegExp(`^\\s*\\[\\s*${name}\\s*\\]\\s*(#.*)?$`);
const ANY_HEADER = /^\s*\[/;
const COMMENT = /^\s*#/;

/**
 * `text` with table `name`'s lines replaced by `body`, or the table added at the end. The table
 * runs to the next header, less the comments right above that header after a blank line (they
 * belong to it) and the blank lines before it.
 */
export function replaceTable(
  text: string,
  name: string,
  body: readonly string[],
  file: string,
): string {
  const lines = text.split('\n');
  const header = lines.findIndex((line) => HEADER(name).test(line));
  let result: string[];
  if (header < 0) {
    const end = lines.at(-1) === '' ? lines.length - 1 : lines.length;
    const gap = end > 0 && lines[end - 1]!.trim() !== '' ? [''] : [];
    result = [...lines.slice(0, end), ...gap, `[${name}]`, ...body, ''];
  } else {
    let end = header + 1;
    while (end < lines.length && !ANY_HEADER.test(lines[end]!)) end++;
    let stop = end;
    if (end < lines.length) {
      let comments = end;
      while (comments > header + 1 && COMMENT.test(lines[comments - 1]!)) comments--;
      if (comments < end && (comments === header + 1 || lines[comments - 1]!.trim() === '')) {
        stop = comments;
      }
    }
    while (stop > header + 1 && lines[stop - 1]!.trim() === '') stop--;
    result = [...lines.slice(0, header + 1), ...body, ...lines.slice(stop)];
  }
  let out = result.join('\n');
  if (!out.endsWith('\n')) out += '\n';
  parseToml(out, file);
  return out;
}

/** `text` with the top-level `key` set to `value` (with `comment`), or removed when undefined. */
export function replaceTopKey(
  text: string,
  key: string,
  value: string | undefined,
  comment: string,
  file: string,
): string {
  let lines = text.split('\n');
  const entry = scanTomlLines(text).entries.get(pathKey([key]));
  if (entry?.kind === 'value') lines.splice(entry.line - 1, entry.endLine - entry.line + 1);
  let out = lines.join('\n');
  if (value === undefined) return out;
  out = setTomlValue(out, [key], 0, file);
  lines = out.split('\n');
  const at = scanTomlLines(out).entries.get(pathKey([key]))!.line - 1;
  lines[at] = `${key} = ${value}  # ${comment}`;
  out = lines.join('\n');
  parseToml(out, file);
  return out;
}

/** A settings file's copy of `target`'s limits, as written; undefined when it can't be read. */
export async function readCopy(home: string, target: string): Promise<TomlTable | undefined> {
  const file = copyPath(target);
  if (!file) return undefined;
  let table: TomlTable;
  try {
    const abs = path.join(home, ...file.split('/'));
    table = parseToml(await readTextFile(abs), abs);
  } catch (error) {
    if (error instanceof AppError) return undefined;
    throw error;
  }
  if (target.startsWith('project:')) {
    const keys = PROJECT_LIMIT_KEYS.filter((key) => table[key] !== undefined);
    return Object.fromEntries(keys.map((key) => [key, table[key]!]));
  }
  const limits = table.limits;
  return typeof limits === 'object' && limits !== null && !Array.isArray(limits)
    ? (limits as TomlTable)
    : {};
}

/** A settings file's copy of an agent's grants, as written: `[grants]` and `as_person`. */
export async function readGrantCopy(home: string, target: string): Promise<TomlTable | undefined> {
  const agent = parseAgentRef(target);
  const file = copyPath(target);
  if (!agent || !file) return undefined;
  let table: TomlTable;
  try {
    const abs = path.join(home, ...file.split('/'));
    table = parseToml(await readTextFile(abs), abs);
  } catch (error) {
    if (error instanceof AppError) return undefined;
    throw error;
  }
  const grants =
    typeof table.grants === 'object' && table.grants !== null && !Array.isArray(table.grants)
      ? (table.grants as TomlTable)
      : {};
  const out: TomlTable = {
    'grants.credentials': grants.credentials ?? [],
    'grants.sites': grants.sites ?? [],
  };
  if (agent.kind === 'process' && table.as_person !== undefined) out.as_person = table.as_person;
  return out;
}

/** Where a grant copy differs from what the agent holds of its own (ADR-0012 §3). */
export function grantDifferences(copy: TomlTable, holding: Holding): CopyDifference[] {
  const out: CopyDifference[] = [];
  const own = (kind: string): string[] =>
    holding.own
      .filter((grant) => grant.kind === kind)
      .map((grant) => grant.name)
      .sort();
  for (const [key, kind] of [
    ['grants.credentials', 'credential'],
    ['grants.sites', 'site'],
  ] as const) {
    const written = copy[key];
    const held = own(kind);
    const list =
      Array.isArray(written) && written.every((item) => typeof item === 'string')
        ? [...(written as string[])].sort()
        : undefined;
    if (list === undefined || list.join('\n') !== held.join('\n')) {
      out.push({ key, copy: written ?? null, ledger: held });
    }
  }
  if (holding.ref.startsWith('process:')) {
    const written = copy.as_person;
    const held = holding.as?.name ?? null;
    if ((written ?? null) !== held)
      out.push({ key: 'as_person', copy: written ?? null, ledger: held });
  }
  return out;
}

/** A key whose copy differs from the ledger: what each says (null for none). */
export interface CopyDifference {
  key: string;
  copy: unknown;
  ledger: LimitValue | null;
}

/** Where `copy` (the file's table) differs from `own` (the ledger's values). */
export function copyDifferences(
  copy: TomlTable,
  own: ReadonlyMap<string, LimitValue>,
): CopyDifference[] {
  const out: CopyDifference[] = [];
  for (const key of [...new Set([...Object.keys(copy), ...own.keys()])].sort()) {
    const written = copy[key];
    const held = own.get(key);
    let same: boolean;
    if (written !== undefined && isLimitKey(key)) {
      try {
        same = sameLimit(key, parseLimit(key, written), held);
      } catch {
        same = false;
      }
    } else {
      same = written === undefined && held === undefined;
    }
    if (!same) out.push({ key, copy: written ?? null, ledger: held ?? null });
  }
  return out;
}

/** Where `target`'s readable copy differs from the ledger now; none when it can't be read. */
export async function mismatchOf(
  ledger: Ledger,
  home: string,
  target: string,
  /** `target`'s limits and grants, when the caller read them already, e.g. for a whole list. */
  read: { limits?: ReadonlyMap<string, LimitEntry>; holding?: Holding } = {},
): Promise<CopyDifference[]> {
  const copy = await readCopy(home, target);
  if (!copy) return [];
  const limits = copyDifferences(
    copy,
    values(read.limits ?? (await currentLimits(ledger, target))),
  );
  const grants = await readGrantCopy(home, target);
  if (!grants) return limits;
  return [...limits, ...grantDifferences(grants, read.holding ?? (await holds(ledger, target)))];
}

/**
 * Records an `agent.mismatch` row for each recorded change to a settings file whose copy differs
 * from the ledger (P05 point 0.10). Never fails the recording: a copy it can't read, or limits it
 * can't trust, are left for the command that reads them.
 */
export async function recordMismatches(
  ledger: Ledger,
  home: string,
  files: readonly string[],
): Promise<void> {
  for (const file of files) {
    const target = copyTarget(file);
    if (!target) continue;
    const name = target.slice(target.indexOf(':') + 1);
    const known = target.startsWith('project:')
      ? (await ledger.project(name)) !== undefined
      : (await ledger.agent(name))?.retiredAt === null;
    if (!known) continue;
    try {
      const differences = await mismatchOf(ledger, home, target);
      if (differences.length > 0) {
        await ledger.recordMismatch({ target, file, differences });
      }
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
    }
  }
}

/** The new text of `target`'s settings file with its readable copy, or undefined. */
export async function copyText(
  ledger: Ledger,
  home: string,
  target: string,
): Promise<string | undefined> {
  const file = copyPath(target);
  if (!file) return undefined;
  const abs = path.join(home, ...file.split('/'));
  let text: string;
  try {
    text = await readTextFile(abs);
    parseToml(text, abs);
  } catch (error) {
    // A missing or broken file keeps its copy until it can be read again.
    if (error instanceof AppError) return undefined;
    throw error;
  }
  const own = await currentLimits(ledger, target);
  if (target.startsWith('project:')) {
    for (const key of PROJECT_LIMIT_KEYS) {
      const entry = own.get(key);
      text = replaceTopKey(
        text,
        key,
        entry ? limitToml(key, entry.value) : undefined,
        entry ? `a readable copy: set by ${setterText(entry.setter)}` : '',
        abs,
      );
    }
    return text;
  }
  const agent = parseAgentRef(target)!;
  const holding = await holds(ledger, target);
  text = replaceTable(text, 'grants', grantLines(holding), abs);
  if (agent.kind === 'process') {
    text = replaceTopKey(
      text,
      'as_person',
      holding.as ? JSON.stringify(holding.as.name) : undefined,
      holding.as ? `a readable copy: given by ${giverText(holding.as.giver)}` : '',
      abs,
    );
  }
  return replaceTable(text, 'limits', limitLines(own, await treeLimits(ledger, agent.name)), abs);
}
