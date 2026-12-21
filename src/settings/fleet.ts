// Settings in a fleet file (P24 point 11): the `[settings]` tables are the tables of the settings
// file. Applying merges only the keys that are there into the file's own text, by editing their
// lines so your comments survive, and checks the merged result with the settings schema. Saving
// reads back the keys whose value differs from the defaults.
import * as v from 'valibot';
import { parseToml } from '../files/toml.js';
import { formatTomlValue, setTomlValue, type TomlEditValue } from '../files/toml-edit.js';
import { DEFAULT_SETTINGS, SettingsFileSchema, settingsFrom } from './settings.js';

export type SettingsTable = Record<string, unknown>;

/** One value a merge changes: its dotted path, what the file has now (none: nothing), the new one. */
export interface SettingChange {
  path: string;
  from?: string;
  to: string;
}

/** A problem in a settings table: where it is and what's wrong. */
export interface SettingsProblem {
  /** The dotted path, e.g. `runs.tools`. */
  path: string;
  /** A key that isn't a setting: the keys it could have been. */
  known?: string[];
  what: string;
}

function isTable(value: unknown): value is SettingsTable {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The settings file's keys: those at the top, and each table's own. */
export function settingsKeys(): { top: string[]; tables: Record<string, string[]> } {
  const top: string[] = [];
  const tables: Record<string, string[]> = {};
  for (const [key, entry] of Object.entries(SettingsFileSchema.entries)) {
    const wrapped = (entry as { wrapped?: { type?: string; entries?: Record<string, unknown> } })
      .wrapped;
    if (wrapped?.type === 'object' && wrapped.entries) tables[key] = Object.keys(wrapped.entries);
    else top.push(key);
  }
  return { top, tables };
}

/** The values of a table that aren't tables themselves, each with its path. */
function leaves(table: SettingsTable, prefix: string[] = []): { path: string[]; value: unknown }[] {
  const out: { path: string[]; value: unknown }[] = [];
  for (const [key, value] of Object.entries(table)) {
    if (isTable(value)) out.push(...leaves(value, [...prefix, key]));
    else out.push({ path: [...prefix, key], value });
  }
  return out;
}

function valueAt(table: SettingsTable, path: readonly string[]): unknown {
  let node: unknown = table;
  for (const key of path) {
    if (!isTable(node)) return undefined;
    node = node[key];
  }
  return node;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function show(value: unknown): string {
  return formatTomlValue(value as TomlEditValue);
}

/** What's wrong with a settings table: a key that isn't a setting, or a value of the wrong type. */
export function settingsProblems(table: SettingsTable): SettingsProblem[] {
  const { top, tables } = settingsKeys();
  const all = [...top, ...Object.keys(tables)];
  const out: SettingsProblem[] = [];
  for (const [key, value] of Object.entries(table)) {
    const inner = tables[key];
    if (inner === undefined && !top.includes(key)) {
      out.push({ path: key, known: all, what: `\`${key}\` isn't a setting` });
    } else if (inner !== undefined && isTable(value)) {
      for (const sub of Object.keys(value)) {
        if (!inner.includes(sub)) {
          out.push({
            path: `${key}.${sub}`,
            known: inner,
            what: `\`${sub}\` isn't a key of [${key}]`,
          });
        }
      }
    } else if (inner !== undefined) {
      out.push({ path: key, what: `\`${key}\` must be a table` });
    }
  }
  if (out.length > 0) return out;
  return schemaProblems(table);
}

/** What the settings schema finds wrong in `table`, leaving keys it doesn't know alone. */
function schemaProblems(table: SettingsTable): SettingsProblem[] {
  const result = v.safeParse(SettingsFileSchema, table);
  if (result.success) return [];
  return result.issues.map((issue) => ({
    path: (issue.path ?? []).map((item) => String(item.key)).join('.'),
    what: issue.message,
  }));
}

/**
 * Merges `incoming` into the settings file's `current` text: only the keys in `incoming` are set,
 * by editing their lines. Returns the new text, what changed, and what the merged result gets
 * wrong with the schema (nothing, when it's valid).
 */
export function mergeSettings(
  current: string,
  incoming: SettingsTable,
): { text: string; changes: SettingChange[]; problems: SettingsProblem[]; same: boolean } {
  const before = parseToml(current, 'the settings file');
  let text = current;
  const changes: SettingChange[] = [];
  for (const { path, value } of leaves(incoming)) {
    const now = valueAt(before, path);
    if (same(now, value)) continue;
    text = setTomlValue(text, path, value as TomlEditValue, 'the settings file');
    changes.push({
      path: path.join('.'),
      ...(now === undefined ? {} : { from: show(now) }),
      to: show(value),
    });
  }
  const merged = parseToml(text, 'the settings file');
  // The incoming keys were checked; keys of your own already in the file are left alone.
  const problems = schemaProblems(merged);
  // Same when the values in force are, so a key left at its default isn't a change.
  const alike =
    problems.length === 0 &&
    same(settingsFrom(v.parse(SettingsFileSchema, merged)), currentSettings(before));
  return { text, changes, problems, same: alike };
}

function currentSettings(table: SettingsTable): ReturnType<typeof settingsFrom> {
  const result = v.safeParse(SettingsFileSchema, table);
  return result.success ? settingsFrom(result.output) : DEFAULT_SETTINGS;
}

/**
 * The keys of a settings file whose value in force differs from the defaults, as a table in the
 * file's own shape. A key the app doesn't read is left out.
 */
export function settingsDifferingFromDefaults(table: SettingsTable): SettingsTable {
  const out: SettingsTable = {};
  for (const { path, value } of leaves(table)) {
    const one: SettingsTable = {};
    let node = one;
    path.forEach((key, at) => {
      if (at === path.length - 1) node[key] = value;
      else {
        const next: SettingsTable = {};
        node[key] = next;
        node = next;
      }
    });
    const result = v.safeParse(SettingsFileSchema, one);
    if (!result.success || same(settingsFrom(result.output), DEFAULT_SETTINGS)) continue;
    let target = out;
    path.forEach((key, at) => {
      if (at === path.length - 1) target[key] = value;
      else {
        const existing = target[key];
        const next = isTable(existing) ? existing : {};
        target[key] = next;
        target = next;
      }
    });
  }
  return out;
}
