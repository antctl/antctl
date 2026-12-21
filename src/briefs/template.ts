// The brief template (FR-10.01–FR-10.04, ADR-0025; P06 point 0.7): `brief.md` at the root of your
// folder, whose `##` headings are a brief's parts, in order, and whose comments are left out. A
// project adds parts after the template's with `mods/brief.md` in its folder, only for its tasks;
// a project part's own text is what it says unless the assigner fills it.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { projectDir } from '../agents/files.js';
import { AppError } from '../errors.js';
import { FileError } from '../files/file-error.js';
import { readTextFile } from '../files/text.js';
import { COMMAND } from '../name.js';

/** The template's file in your colony. */
export const BRIEF_FILE = 'brief.md';

/** One part of a brief: its heading, and the text under it with comments left out. */
export interface BriefPart {
  name: string;
  text: string;
}

/** Text without its `<!-- … -->` comments. */
export function withoutComments(text: string): string {
  return text.replace(/<!--[\s\S]*?(-->|$)/g, '');
}

/**
 * The `##` sections of Markdown text, in order, each with the text under it (comments left out,
 * trimmed); what comes before the first is left out.
 */
export function sections(text: string): BriefPart[] {
  const parts: BriefPart[] = [];
  let current: { name: string; lines: string[] } | undefined;
  const flush = (): void => {
    if (current) parts.push({ name: current.name, text: current.lines.join('\n').trim() });
  };
  for (const line of withoutComments(text).replace(/\r\n/g, '\n').split('\n')) {
    const heading = /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading && !line.startsWith('###')) {
      flush();
      current = { name: heading[1]!, lines: [] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  flush();
  return parts;
}

/** The template's parts from its text; a template with no `##` heading is a problem. */
export function parseTemplate(text: string, file: string): BriefPart[] {
  const parts = sections(text);
  if (parts.length === 0) {
    throw new FileError(file, 'it has no `##` headings, so a brief would have no parts', {
      fix: `give each part a \`## <name>\` heading (Why, Task, Done when, Inputs, Limits, Outputs), or delete it and run \`${COMMAND} init\` to write the default`,
    });
  }
  return parts;
}

/** Reads your colony's template; a missing one is a problem with the fix. */
export async function readTemplate(home: string): Promise<BriefPart[]> {
  const file = path.join(home, BRIEF_FILE);
  if (!existsSync(file)) {
    throw new AppError(`there's no ${BRIEF_FILE} in ${home}, so no brief can be written`, {
      fix: `run \`${COMMAND} init\` to write the default`,
    });
  }
  return parseTemplate(await readTextFile(file), file);
}

/** What's wrong with your colony's template, or undefined when it's usable (for `doctor`). */
export async function templateProblem(home: string): Promise<AppError | undefined> {
  try {
    await readTemplate(home);
    return undefined;
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
}

/** The parts project `project` adds (its `mods/brief.md`), none when it has no such file. */
export async function projectParts(home: string, project: string | null): Promise<BriefPart[]> {
  if (project === null) return [];
  const file = path.join(projectDir(home, project), 'mods', BRIEF_FILE);
  if (!existsSync(file)) return [];
  return sections(await readTextFile(file));
}
