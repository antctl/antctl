// What you and the project set up in the agent tools: each tool's adapter says where its tool
// keeps each kind of thing (`ownSetup()`), and this reads those places. Only names, descriptions
// and paths are kept for showing; a tool server's settings are kept only to start it, and never
// printed. Nothing here writes, and nothing calls a model.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { OwnPlaces, OwnTable } from '../adapters/contract.js';
import { parseToml } from '../files/toml.js';
import type { RepoPlace } from '../context/repo.js';

export type Kind = 'skill' | 'subagent' | 'command' | 'server' | 'hook' | 'plugin' | 'instructions';
export type Scope = 'project' | 'personal';

export interface Found {
  kind: Kind;
  name: string;
  scope: Scope;
  /** The adapter whose places it was found in. */
  tool: string;
  /** Its file, or the settings file that names it. */
  path: string;
  description?: string;
  /** A tool server's settings, secrets included: never printed. */
  config?: Record<string, unknown>;
  /** A plug-in's full name as its settings have it, e.g. `notes@market`. */
  id?: string;
  /** A plug-in's own folder. */
  dir?: string;
  /** A project's file the run's worktree lacks, found in the project's own folder. */
  elsewhere?: true;
}

export interface Where {
  homedir: string;
  /** The environment a run gets, for a tool's variables that move its folder. */
  env: Record<string, string>;
  /** The run's repo, or folder; none leaves the project's own places out. */
  repo?: RepoPlace | undefined;
}

/** `${VAR:-~/x}/y` and `~/y` as paths. */
export function expand(place: string, where: Where): string {
  const filled = place.replace(
    /\$\{([A-Za-z0-9_]+)(?::-([^}]*))?\}/g,
    (_, name: string, other: string | undefined) => where.env[name] || other || '',
  );
  return path.resolve(filled.replace(/^~(?=$|[\\/])/, where.homedir));
}

/** A project's places are looked at from the root down to the working folder, in both checkouts. */
export function projectFolders(repo: RepoPlace): { dir: string; elsewhere: boolean }[][] {
  const root = path.resolve(repo.root);
  const relative = path.relative(root, path.resolve(repo.work));
  const steps = relative === '' || relative.startsWith('..') ? [] : relative.split(path.sep);
  return Array.from({ length: steps.length + 1 }, (_, i) => [
    { dir: path.join(root, ...steps.slice(0, i)), elsewhere: false },
    ...(repo.fallbackRoot
      ? [{ dir: path.join(path.resolve(repo.fallbackRoot), ...steps.slice(0, i)), elsewhere: true }]
      : []),
  ]);
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

function text(file: string): string | undefined {
  try {
    return statSync(file).isFile() ? readFileSync(file, 'utf8').replace(/^\uFEFF/, '') : undefined;
  } catch {
    return undefined;
  }
}

const isDir = (dir: string): boolean => {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
};

/** `name` and `description` of a Markdown file's header, block values joined into one line. */
export function headerOf(source: string): { name?: string; description?: string } {
  const header = /^---\r?\n([^]*?)\r?\n---/.exec(source)?.[1];
  const out: { name?: string; description?: string } = {};
  if (header === undefined) return out;
  const lines = header.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^(name|description):\s*(.*)$/.exec(lines[i]!);
    if (!match) continue;
    let value = match[2]!.trim();
    const block = /^[>|][+-]?$/.test(value);
    if (block) value = '';
    while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]!)) value += ` ${lines[++i]!.trim()}`;
    value = value.trim().replace(/^(["'])(.*)\1$/, '$2');
    if (value !== '') out[match[1] as 'name' | 'description'] = value;
  }
  return out;
}

type Base = Pick<Found, 'scope' | 'tool' | 'elsewhere'>;

/** `<dir>/<name>/SKILL.md`, each one. */
function skills(dir: string, base: Base): Found[] {
  return listDir(dir).flatMap((folder) => {
    const file = path.join(dir, folder, 'SKILL.md');
    const source = text(file);
    if (source === undefined) return [];
    const header = headerOf(source);
    return [
      {
        ...base,
        kind: 'skill' as const,
        name: header.name ?? folder,
        path: file,
        ...(header.description ? { description: header.description } : {}),
      },
    ];
  });
}

/** Each folder of `dir` as a plug-in. */
function plugins(dir: string, base: Base): Found[] {
  return listDir(dir)
    .map((name) => path.join(dir, name))
    .filter(isDir)
    .map((full) => ({ ...base, kind: 'plugin', name: path.basename(full), path: full, dir: full }));
}

/** `<dir>/*.md` (and `.toml`), each one. */
function files(dir: string, kind: Kind, base: Base): Found[] {
  return listDir(dir)
    .filter((file) => /\.(md|toml)$/i.test(file))
    .flatMap((file) => {
      const full = path.join(dir, file);
      const source = text(full);
      if (source === undefined) return [];
      const header = headerOf(source);
      return [
        {
          ...base,
          kind,
          name: header.name ?? file.replace(/\.(md|toml)$/i, ''),
          path: full,
          ...(header.description ? { description: header.description } : {}),
        },
      ];
    });
}

const isTable = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A settings file as a table; JSON may have comments. Undefined when it can't be read. */
function settings(file: string, format: 'json' | 'toml'): Record<string, unknown> | undefined {
  const source = text(file);
  if (source === undefined) return undefined;
  try {
    if (format === 'toml') return parseToml(source, file);
    const plain = source.replace(
      /("(?:\\.|[^"\\])*")|\/\/.*$|\/\*[^]*?\*\//gm,
      (_, kept: string | undefined) => kept ?? '',
    );
    const value: unknown = JSON.parse(plain.replace(/,(\s*[}\]])/g, '$1'));
    return isTable(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

const samePath = (a: string, b: string): boolean => {
  const norm = (one: string): string => {
    const full = path.resolve(one).replaceAll('\\', '/');
    return process.platform === 'win32' ? full.toLowerCase() : full;
  };
  return norm(a) === norm(b);
};

/** The value at `key` (dots between), and with `byFolder` at `byFolder.<the project's folder>.key`. */
function valueAt(data: Record<string, unknown>, table: OwnTable, where: Where): unknown {
  let at: unknown = data;
  if (table.byFolder !== undefined) {
    const all: unknown = data[table.byFolder];
    const folders = where.repo
      ? [where.repo.work, where.repo.root, where.repo.fallbackRoot].filter(
          (one) => one !== undefined,
        )
      : [];
    const found = isTable(all)
      ? Object.entries(all).find(([folder]) => folders.some((one) => samePath(one, folder)))
      : undefined;
    at = found?.[1];
  }
  for (const key of table.key.split('.')) at = isTable(at) ? at[key] : undefined;
  return at;
}

/** A plug-in's folder, from the file that lists where each is installed. */
function installed(table: OwnTable, name: string, where: Where): string | undefined {
  if (table.installed === undefined) return undefined;
  const data = settings(expand(table.installed, where), 'json');
  const entry: unknown = isTable(data?.plugins) ? data.plugins[name] : undefined;
  const first: unknown = Array.isArray(entry) ? entry[0] : entry;
  return isTable(first) && typeof first.installPath === 'string' ? first.installPath : undefined;
}

function entries(table: OwnTable, file: string, where: Where, base: Base): Found[] {
  const data = settings(file, table.format);
  if (data === undefined) return [];
  const value = valueAt(data, table, where);
  if (table.kind === 'accounts') {
    return Array.isArray(value)
      ? value
          .filter((one): one is string => typeof one === 'string')
          .map((name) => ({ ...base, kind: 'server' as const, name, path: file, account: true }))
      : [];
  }
  if (!isTable(value)) return [];
  return Object.entries(value).flatMap(([name, entry]): Found[] => {
    if (table.kind === 'hook') {
      if (!Array.isArray(entry)) return [];
      return [{ ...base, kind: 'hook', name, path: file }];
    }
    if (table.kind === 'plugin') {
      if (entry === false || (isTable(entry) && entry.enabled === false)) return [];
      const dir = installed(table, name, where);
      return [
        {
          ...base,
          kind: 'plugin',
          name: name.split('@')[0]!,
          id: name,
          path: file,
          ...(dir ? { dir } : {}),
        },
      ];
    }
    if (!isTable(entry) || entry.enabled === false || entry.disabled === true) return [];
    // `servers` in a table of servers is the newer layout, read by its own key.
    if (!('command' in entry || 'url' in entry || 'type' in entry)) return [];
    return [{ ...base, kind: 'server', name, path: file, config: entry }];
  });
}

/** An online account of yours, as a tool server it brings. */
export interface Account extends Found {
  account: true;
}

export const isAccount = (one: Found): one is Account => 'account' in one;

/** Everything found in the places of `tools`, the project's first. */
export function findOwn(tools: ReadonlyMap<string, OwnPlaces>, where: Where): Found[] {
  const out: Found[] = [];
  const seen = new Set<string>();
  const add = (found: Found[]): void => {
    for (const one of found) {
      const key = `${one.tool} ${one.kind} ${one.scope} ${one.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(one);
    }
  };
  // A level's file the worktree lacks is read from the project's own folder.
  const levels = where.repo ? projectFolders(where.repo).reverse() : [];
  for (const [tool, places] of tools) {
    const project = places.project ?? {};
    for (const level of levels) {
      for (const { dir, elsewhere } of level) {
        const base: Base = {
          scope: 'project',
          tool,
          ...(elsewhere ? { elsewhere: true as const } : {}),
        };
        for (const one of project.skills ?? []) add(skills(path.join(dir, one), base));
        for (const one of project.subagents ?? [])
          add(files(path.join(dir, one), 'subagent', base));
        for (const one of project.commands ?? []) add(files(path.join(dir, one), 'command', base));
        for (const one of project.plugins ?? []) add(plugins(path.join(dir, one), base));
        for (const table of project.tables ?? []) {
          add(entries(table, path.join(dir, table.file), where, base));
        }
      }
    }
    const own = places.personal ?? {};
    const base: Base = { scope: 'personal', tool };
    for (const one of own.skills ?? []) add(skills(expand(one, where), base));
    for (const one of own.subagents ?? []) add(files(expand(one, where), 'subagent', base));
    for (const one of own.commands ?? []) add(files(expand(one, where), 'command', base));
    for (const one of own.plugins ?? []) add(plugins(expand(one, where), base));
    for (const one of own.instructions ?? []) {
      const file = expand(one, where);
      const found = isDir(file)
        ? files(file, 'instructions', base)
        : text(file) === undefined
          ? []
          : [{ ...base, kind: 'instructions' as const, name: path.basename(file), path: file }];
      add(found);
    }
    for (const table of own.tables ?? []) {
      add(entries(table, expand(table.file, where), where, base));
    }
  }
  // A plug-in's skills are the skills of whoever turned it on.
  for (const plugin of out.filter((one) => one.kind === 'plugin' && one.dir !== undefined)) {
    add(skills(path.join(plugin.dir!, 'skills'), { scope: plugin.scope, tool: plugin.tool }));
  }
  return out;
}
