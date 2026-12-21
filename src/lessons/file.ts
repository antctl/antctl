// A lesson's file (ADR-0005 point 4, FR-02.04; P09 point 0.1): one Markdown file with TOML front
// matter between `+++` lines, written by the harness: `persons/<name>/memory/<date>-<slug>.md`, or
// `persons/<name>/projects/<project>/memory/<date>-<slug>.md` for a per-project lesson. Reading
// one never throws: a header that doesn't parse is a problem with its file and line, and the file
// still counts as plain text.
import { existsSync } from 'node:fs';
import path from 'node:path';
import * as v from 'valibot';
import { AGENT_FOLDERS } from '../agents/files.js';
import { FileError } from '../files/file-error.js';
import { parseMarkdown } from '../files/markdown.js';
import { formatTomlValue } from '../files/toml-edit.js';

/** A lesson's review state (FR-02.04): `unreviewed` until you keep, edit or promote it. */
export const LESSON_STATUSES = ['unreviewed', 'reviewed'] as const;
export type LessonStatus = (typeof LESSON_STATUSES)[number];

/** The origins a lesson's header may name (ADR-0018): the ledger's values. */
export const LESSON_ORIGINS = ['you', 'local', 'outside', 'agent', 'core', 'external'] as const;
export type LessonOrigin = (typeof LESSON_ORIGINS)[number];

/** The folder a person's lessons go in, in its own folder or its folder for one project. */
export const MEMORY_FOLDER = 'memory';

/** The longest slug (point 0.1). */
export const MAX_SLUG = 50;

const text = v.string();
const name = v.pipe(v.string(), v.minLength(1));

/** The front matter's schema; a header with other keys still parses (a later version's). */
export const LessonHeaderSchema = v.object({
  id: v.pipe(
    v.string(),
    v.regex(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'must be a UUIDv7'),
  ),
  title: name,
  status: v.picklist(LESSON_STATUSES),
  person: name,
  task: text,
  run: text,
  date: v.date(),
  origin: v.picklist(LESSON_ORIGINS),
  project: v.optional(name),
  shared_by: v.optional(name),
  promoted_by: v.optional(name),
  moved_from: v.optional(name),
});

export type LessonHeader = v.InferOutput<typeof LessonHeaderSchema>;

/** The header keys in the order they're written. */
const ORDER: readonly (keyof LessonHeader)[] = [
  'id',
  'title',
  'status',
  'person',
  'task',
  'run',
  'date',
  'origin',
  'project',
  'shared_by',
  'promoted_by',
  'moved_from',
];

/**
 * A file read as a lesson: its header and body; plain text (with no header, or one holding no
 * lesson keys, such as your knowledge file's `project` tag alone); or a header that's broken: it
 * doesn't parse, is YAML, or holds lesson keys that don't check.
 */
export type ParsedLesson =
  | { kind: 'lesson'; header: LessonHeader; body: string }
  | { kind: 'plain'; body: string }
  | { kind: 'broken'; problem: string; line: number | undefined; body: string };

/** The keys that make a header a lesson's. */
const LESSON_KEYS = ['id', 'title', 'status', 'person', 'task', 'run', 'date', 'origin'];

/** `text` as a lesson file (`file` names it in a problem). Never throws. */
export function parseLesson(text: string, file: string): ParsedLesson {
  const normal = text.replace(/\r\n/g, '\n');
  try {
    const raw = parseMarkdown(normal, file);
    if (raw.data === undefined || !LESSON_KEYS.some((key) => key in raw.data!)) {
      return { kind: 'plain', body: normal };
    }
    const parsed = parseMarkdown(normal, file, LessonHeaderSchema);
    return { kind: 'lesson', header: parsed.data!, body: parsed.body };
  } catch (error) {
    if (error instanceof FileError) {
      return { kind: 'broken', problem: error.message, line: error.line, body: normal };
    }
    return {
      kind: 'broken',
      problem: `${file}: ${error instanceof Error ? error.message : String(error)}`,
      line: undefined,
      body: normal,
    };
  }
}

/** A date as the header writes it: UTC, to the second. */
export function lessonDate(date: Date): string {
  return `${date.toISOString().slice(0, 19)}Z`;
}

/** The lesson file's text: its front matter in a fixed order, then its body. */
export function formatLesson(header: LessonHeader, body: string): string {
  const lines = ['+++'];
  for (const key of ORDER) {
    const value = header[key];
    if (value === undefined) continue;
    lines.push(`${key} = ${value instanceof Date ? lessonDate(value) : formatTomlValue(value)}`);
  }
  lines.push('+++', '');
  const trimmed = body.replace(/\r\n/g, '\n').trim();
  return `${lines.join('\n')}${trimmed}\n`;
}

/** A title as a file-name slug: lowercase ASCII letters, digits and "-", at most 50 characters. */
export function slugOf(title: string): string {
  const slug = title
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG)
    .replace(/-+$/g, '');
  return slug === '' ? 'lesson' : slug;
}

/** Where a person's lessons go (forward slashes, from your colony): its memory, or one project's. */
export function memoryFolder(person: string, project?: string): string {
  const root = `${AGENT_FOLDERS.person}/${person}`;
  return project === undefined
    ? `${root}/${MEMORY_FOLDER}`
    : `${root}/projects/${project}/${MEMORY_FOLDER}`;
}

/**
 * A free file name in `folder` (from your colony `home`) for a lesson written on `date` with
 * `title`: `<date>-<slug>.md`, with `-2`, `-3`… when it's taken (point 0.1).
 */
export function lessonFile(home: string, folder: string, date: Date, title: string): string {
  const base = `${date.toISOString().slice(0, 10)}-${slugOf(title)}`;
  for (let n = 1; ; n += 1) {
    const file = `${folder}/${base}${n === 1 ? '' : `-${n}`}.md`;
    if (!existsSync(path.join(home, ...file.split('/')))) return file;
  }
}

/** True when `relative` (forward slashes, from your colony) is a lesson path: under a memory folder. */
export function isMemoryPath(relative: string): boolean {
  const parts = relative.split('/');
  if (parts[0] !== AGENT_FOLDERS.person || parts.length < 4) return false;
  if (parts[2] === MEMORY_FOLDER) return true;
  return parts[2] === 'projects' && parts[4] === MEMORY_FOLDER && parts.length >= 6;
}
