// The keys a settings file has that nothing reads (P58): a misspelled one is dropped by the schema
// without a word, so its setting never holds. Found by walking the file's table beside its schema,
// each with its line and the nearest right name. Pure.
import type * as v from 'valibot';
import { nearest } from '../flows/check.js';
import { scanTomlLines } from './toml-lines.js';
import type { TomlTable } from './toml.js';

export interface UnknownKey {
  /** The key with its tables, e.g. `runs.turn_minuts`. */
  key: string;
  line: number | undefined;
  /** The right name it is nearest to, if one is near. */
  near: string | undefined;
}

/** What the walk reads of a schema: an object's keys, and what wraps or holds another schema. */
interface Shape {
  type: string;
  entries?: Record<string, Shape>;
  wrapped?: Shape;
  item?: Shape;
  value?: Shape;
}

/** Every key of `table` that `schema` has no place for; `text` is the file's own text. */
export function unknownKeys(schema: v.GenericSchema, table: TomlTable, text: string): UnknownKey[] {
  const lines = scanTomlLines(text);
  const out: UnknownKey[] = [];
  const walk = (shape: Shape, value: unknown, path: (string | number)[]): void => {
    if (shape.wrapped) return walk(shape.wrapped, value, path);
    if (Array.isArray(value)) {
      if (shape.item) value.forEach((one, at) => walk(shape.item!, one, [...path, at]));
      return;
    }
    if (typeof value !== 'object' || value === null) return;
    for (const [key, inner] of Object.entries(value)) {
      const at = [...path, key];
      if (shape.type === 'record') walk(shape.value!, inner, at);
      // Any other shape without named keys (e.g. a date) takes what it gets.
      if (!shape.entries) continue;
      const known = shape.entries[key];
      if (known) walk(known, inner, at);
      else {
        const near = nearest(key, Object.keys(shape.entries));
        out.push({ key: at.join('.'), line: lines.lineOf(at), near });
      }
    }
  };
  walk(schema as unknown as Shape, table, []);
  return out;
}

/** An unknown key in a sentence: `antctl.toml line 12: …`. */
export function unknownKeyText(file: string, one: UnknownKey): string {
  const where = one.line === undefined ? file : `${file}, line ${one.line}`;
  return `${where}: \`${one.key}\` is no setting, so it changes nothing`;
}
