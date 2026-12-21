// Finding a lesson on the command line and moving its file (FR-02.07, FR-02.10; P09 points 0.1, 0.6
// and 0.7): a lesson is named by the end of its id or by its file's path; a share or a promotion
// writes it at its new place, keeping its file name (with `-2`, `-3`… when that's taken) and its
// header with the moved-by fields added. The caller deletes the old file once the ledger has the
// move.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { AppError } from '../errors.js';
import { writeTextFile } from '../files/write.js';
import type { Ledger, LessonRow } from '../ledger/ledger.js';
import { asText } from '../history/recorder.js';
import { COMMAND } from '../name.js';
import { resolveId } from '../cli/ids.js';
import { formatLesson, parseLesson, type LessonHeader, type ParsedLesson } from './file.js';

/** `text` as a path from your colony (forward slashes), or undefined when it's outside it. */
export function folderPath(home: string, cwd: string, text: string): string | undefined {
  const abs = path.resolve(cwd, text);
  const relative = path.relative(home, abs);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return undefined;
  return relative.split(path.sep).join('/');
}

/** True when `text` names a file rather than the end of an id. */
export function looksLikePath(text: string): boolean {
  return /[/\\]/.test(text) || text.endsWith('.md');
}

/** The lesson `text` names: the end of its id (6 or more characters) or its file's path. */
export async function resolveLesson(
  ledger: Ledger,
  home: string,
  cwd: string,
  text: string,
): Promise<LessonRow> {
  if (looksLikePath(text)) {
    const file = folderPath(home, cwd, text);
    const lesson = file === undefined ? undefined : await ledger.lessonAt(file);
    if (!lesson) {
      throw new AppError(`there's no lesson at ${text}`, {
        fix: `\`${COMMAND} review\` lists the lessons`,
      });
    }
    return lesson;
  }
  const lesson = await ledger.lesson(await resolveId(ledger, 'lesson', text));
  if (!lesson || lesson.goneAt !== null) {
    throw new AppError(`lesson ${text}'s file is gone`, {
      fix: `\`${COMMAND} history\` shows what became of it`,
    });
  }
  return lesson;
}

/** A file's text in your colony, read as a lesson; undefined when it's gone or isn't text. */
export function readLessonFile(
  home: string,
  file: string,
): { text: string; parsed: ParsedLesson } | undefined {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path.join(home, ...file.split('/')));
  } catch {
    return undefined;
  }
  const raw = asText(bytes);
  if (raw === null) return undefined;
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  return { text, parsed: parseLesson(text, file) };
}

/** A free path for `name` in `folder` (from your colony): the name, else with `-2`, `-3`…. */
export function freePath(home: string, folder: string, name: string): string {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 1; ; n += 1) {
    const file = `${folder}/${stem}${n === 1 ? '' : `-${n}`}${ext}`;
    if (!existsSync(path.join(home, ...file.split('/')))) return file;
  }
}

/**
 * Writes `from`'s file into `folder` (forward slashes, from your colony) under a free name; a
 * lesson's header gets `change` applied, any other file is copied as it is. Returns the new path;
 * the old file stays until the caller deletes it.
 */
export async function writeMoved(
  home: string,
  from: string,
  folder: string,
  change: (header: LessonHeader) => LessonHeader,
): Promise<string> {
  const read = readLessonFile(home, from);
  if (!read) throw new AppError(`${from} can't be read as text`);
  mkdirSync(path.join(home, ...folder.split('/')), { recursive: true });
  const to = freePath(home, folder, path.posix.basename(from));
  const text =
    read.parsed.kind === 'lesson'
      ? formatLesson(change(read.parsed.header), read.parsed.body)
      : read.text;
  await writeTextFile(path.join(home, ...to.split('/')), text);
  return to;
}
