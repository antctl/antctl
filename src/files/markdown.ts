// Markdown with TOML front matter between `+++` lines, for lessons and anything else that needs a
// header (ADR-0005).
import { stringify } from 'smol-toml';
import type * as v from 'valibot';
import { FileError } from './file-error.js';
import { readTextFile } from './text.js';
import { parseToml, validateToml, type TomlTable } from './toml.js';
import { writeTextFile } from './write.js';

const FENCE = '+++';

export interface MarkdownFile<T = TomlTable> {
  /** The front matter, or undefined when the file has none. */
  data: T | undefined;
  body: string;
}

interface Split {
  frontMatter: string | undefined;
  body: string;
}

function split(text: string, file: string): Split {
  const lines = text.split('\n');
  const first = lines[0]?.trimEnd();
  if (first === '---') {
    throw new FileError(file, 'the front matter is YAML (between --- lines)', {
      line: 1,
      fix: `write it as TOML between ${FENCE} lines`,
    });
  }
  if (first !== FENCE) return { frontMatter: undefined, body: text };
  const close = lines.findIndex((line, i) => i > 0 && line.trimEnd() === FENCE);
  if (close < 0) {
    throw new FileError(file, `the front matter opened on line 1 has no closing ${FENCE} line`, {
      line: 1,
    });
  }
  return {
    frontMatter: lines.slice(1, close).join('\n'),
    body: lines.slice(close + 1).join('\n'),
  };
}

/** Splits Markdown text into front matter and body, checking the front matter against a schema. */
export function parseMarkdown<S extends v.GenericSchema = v.GenericSchema<TomlTable>>(
  text: string,
  file: string,
  schema?: S,
): MarkdownFile<v.InferOutput<S>> {
  const { frontMatter, body } = split(text, file);
  if (frontMatter === undefined) return { data: undefined, body };
  // Front matter starts on line 2 of the file.
  const data = parseToml(frontMatter, file, 1);
  return {
    data: schema ? validateToml(schema, data, frontMatter, file, 1) : data,
    body,
  };
}

export function formatMarkdown(data: TomlTable | undefined, body: string): string {
  if (data === undefined) return body;
  const toml = stringify(data).trimEnd();
  return `${FENCE}\n${toml ? `${toml}\n` : ''}${FENCE}\n${body}`;
}

export async function readMarkdownFile<S extends v.GenericSchema = v.GenericSchema<TomlTable>>(
  file: string,
  schema?: S,
): Promise<MarkdownFile<v.InferOutput<S>>> {
  return parseMarkdown(await readTextFile(file), file, schema);
}

export async function writeMarkdownFile(
  file: string,
  data: TomlTable | undefined,
  body: string,
): Promise<void> {
  await writeTextFile(file, formatMarkdown(data, body));
}
