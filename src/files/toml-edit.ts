// Changes settings the harness owns by editing their lines, never by re-serializing the file, so
// your comments and layout survive (ADR-0005).
import { FileError } from './file-error.js';
import { readTextFile } from './text.js';
import { parseToml } from './toml.js';
import { pathKey, scanTomlLines, type KeyPath } from './toml-lines.js';
import { writeTextFile } from './write.js';

export type TomlScalar = string | number | bigint | boolean | Date;
export type TomlEditValue = TomlScalar | readonly TomlScalar[];

export function formatTomlValue(value: TomlEditValue): string {
  if (Array.isArray(value)) return `[${value.map((item) => formatTomlValue(item)).join(', ')}]`;
  if (value instanceof Date) return value.toISOString();
  switch (typeof value) {
    case 'string':
      // JSON string escapes are valid TOML; DEL is the one control character JSON leaves raw.
      return JSON.stringify(value).replace(/\u007f/g, '\\u007f');
    case 'number':
      if (Number.isNaN(value)) return 'nan';
      if (!Number.isFinite(value)) return value > 0 ? 'inf' : '-inf';
      return String(value);
    default:
      return String(value);
  }
}

function formatKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function valueAt(table: unknown, path: KeyPath): unknown {
  return path.reduce<unknown>(
    (node, key) => (node as Record<string | number, unknown> | undefined)?.[key],
    table,
  );
}

/**
 * Sets one key in TOML text and returns the new text. An existing `key = value` line is replaced
 * in place, keeping its trailing comment; a missing key is added at the end of its table, or in a
 * new table at the end of the file.
 */
export function setTomlValue(
  text: string,
  path: KeyPath,
  value: TomlEditValue,
  file = 'TOML text',
): string {
  parseToml(text, file);
  const keyName = path.join('.');
  const scan = scanTomlLines(text);
  const lines = text.split('\n');

  for (let len = path.length - 1; len > 0; len--) {
    const parent = scan.entries.get(pathKey(path.slice(0, len)));
    if (parent?.kind === 'value') {
      throw new FileError(
        file,
        "can't change this key in place: it's inside an inline table or array",
        {
          line: parent.line,
          key: keyName,
        },
      );
    }
  }

  const entry = scan.entries.get(pathKey(path));
  const formatted = formatTomlValue(value);
  if (entry?.kind === 'value') {
    const last = lines[entry.endLine - 1] ?? '';
    let comment = '';
    if (entry.commentStart >= 0) {
      const gap = /\s*$/.exec(last.slice(0, entry.commentStart))?.[0] || ' ';
      comment = gap + last.slice(entry.commentStart);
    }
    lines.splice(
      entry.line - 1,
      entry.endLine - entry.line + 1,
      `${entry.indent}${entry.keyText} = ${formatted}${comment}`,
    );
  } else if (entry) {
    throw new FileError(file, "can't set a table to a single value", {
      line: entry.line,
      key: keyName,
    });
  } else {
    const tablePath = path.slice(0, -1);
    const newLine = `${formatKey(String(path.at(-1)))} = ${formatted}`;
    const table = scan.tables.get(pathKey(tablePath));
    // Text ending in a newline splits into a last empty element; additions go before it.
    const end = lines.at(-1) === '' ? lines.length - 1 : lines.length;
    if (table && table.lastLine > 0) {
      lines.splice(table.lastLine, 0, newLine);
    } else if (table) {
      // A root table with no keys yet: before the first [header], or at the end.
      const at = scan.firstHeaderLine ? scan.firstHeaderLine - 1 : end;
      lines.splice(at, 0, ...(scan.firstHeaderLine ? [newLine, ''] : [newLine]));
    } else if (
      scan.entries.has(pathKey(tablePath)) ||
      tablePath.some((k) => typeof k === 'number')
    ) {
      throw new FileError(file, "can't add this key: its table isn't a [header] in the file", {
        key: keyName,
      });
    } else {
      const header = `[${tablePath.map((k) => formatKey(String(k))).join('.')}]`;
      const gap = end > 0 && lines[end - 1] !== '' ? [''] : [];
      lines.splice(end, 0, ...gap, header, newLine);
    }
  }

  let result = lines.join('\n');
  if (!result.endsWith('\n')) result += '\n';
  // The scanner is simple; the parser has the last word on whether the edit did what it should.
  const written = valueAt(parseToml(result, file), path);
  if (written === undefined || formatTomlValue(written as TomlEditValue) !== formatted) {
    throw new Error(`editing ${keyName} in ${file} didn't produce the expected value`);
  }
  return result;
}

/**
 * Removes one key's `key = value` line (all its lines, for a value spanning several) from TOML
 * text and returns the new text; a key that isn't there leaves the text as it is.
 */
export function removeTomlValue(text: string, path: KeyPath, file = 'TOML text'): string {
  parseToml(text, file);
  const entry = scanTomlLines(text).entries.get(pathKey(path));
  if (!entry) return text;
  if (entry.kind !== 'value') {
    throw new FileError(file, "can't remove a table this way", {
      line: entry.line,
      key: path.join('.'),
    });
  }
  const lines = text.split('\n');
  lines.splice(entry.line - 1, entry.endLine - entry.line + 1);
  const result = lines.join('\n');
  if (valueAt(parseToml(result, file), path) !== undefined) {
    throw new Error(`removing ${path.join('.')} from ${file} didn't remove it`);
  }
  return result;
}

/** Sets keys in a TOML file by editing their lines (`null` removes one), then writes it safely. */
export async function editTomlFile(
  file: string,
  edits: readonly { path: KeyPath; value: TomlEditValue | null }[],
): Promise<void> {
  let text = await readTextFile(file);
  for (const edit of edits) {
    text =
      edit.value === null
        ? removeTomlValue(text, edit.path, file)
        : setTomlValue(text, edit.path, edit.value, file);
  }
  await writeTextFile(file, text);
}
