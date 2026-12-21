import { parse, TomlError } from 'smol-toml';
import * as v from 'valibot';
import { FileError } from './file-error.js';
import { readTextFile } from './text.js';
import { scanTomlLines } from './toml-lines.js';

export type TomlTable = Record<string, unknown>;

/**
 * Parses TOML 1.0 text (ADR-0005). `lineOffset` is added to error lines when the text is part of a
 * bigger file, such as Markdown front matter.
 */
export function parseToml(text: string, file: string, lineOffset = 0): TomlTable {
  try {
    return parse(text);
  } catch (error) {
    if (!(error instanceof TomlError)) throw error;
    const detail = (error.message.split('\n')[0] ?? '').replace(/^Invalid TOML document: /, '');
    throw new FileError(file, detail, {
      line: error.line + lineOffset,
      key: scanTomlLines(text).keyAtLine(error.line),
    });
  }
}

/** Checks parsed TOML against a schema; the error names the file, line and key of the first problem. */
export function validateToml<S extends v.GenericSchema>(
  schema: S,
  data: unknown,
  text: string,
  file: string,
  lineOffset = 0,
): v.InferOutput<S> {
  const result = v.safeParse(schema, data);
  if (result.success) return result.output;
  const [first, ...rest] = result.issues;
  const path = (first.path ?? []).map((item) => item.key as string | number);
  const line = scanTomlLines(text).lineOf(path);
  const more = rest.length === 0 ? '' : ` (and ${rest.length} more)`;
  throw new FileError(file, `${first.message}${more}`, {
    line: line === undefined ? undefined : line + lineOffset,
    key: path.length > 0 ? path.join('.') : undefined,
  });
}

/** Reads, parses and validates one TOML file. */
export async function loadTomlFile<S extends v.GenericSchema>(
  file: string,
  schema: S,
): Promise<v.InferOutput<S>> {
  const text = await readTextFile(file);
  return validateToml(schema, parseToml(text, file), text, file);
}
