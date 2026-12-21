// The files of the knowledge layers (FR-02.01; P09 point 0.8 and phase 2): every file a start-up
// context may load as knowledge or a lesson, and the ones whose header doesn't parse, which load
// as plain text and which `doctor` names (ADR-0005's risk: YAML front matter out of habit).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { AGENT_FOLDERS, RETIRED_FOLDER } from '../agents/files.js';
import { asText } from '../history/recorder.js';
import { parseLesson } from './file.js';

/** Every file under `dir` (from your colony `home`, forward slashes); dot-files are skipped. */
function filesUnder(home: string, dir: string): string[] {
  const out: string[] = [];
  const walk = (folder: string): void => {
    let entries;
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const abs = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) out.push(path.relative(home, abs).split(path.sep).join('/'));
    }
  };
  walk(path.join(home, ...dir.split('/')));
  return out.sort();
}

/** The folders in `dir` (from your colony), by name; ones starting with `_` or `.` are skipped. */
function foldersIn(home: string, dir: string): string[] {
  try {
    return readdirSync(path.join(home, ...dir.split('/')), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !/^[_.]/.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Every file in the knowledge layers of current persons and the team: each person's `knowledge/`,
 * `memory/` and per-project folders, `team/knowledge/` and each project's `knowledge/`.
 */
export function knowledgeFiles(home: string): string[] {
  const out: string[] = [];
  const persons = AGENT_FOLDERS.person;
  for (const person of foldersIn(home, persons)) {
    if (person === RETIRED_FOLDER) continue;
    const root = `${persons}/${person}`;
    out.push(...filesUnder(home, `${root}/knowledge`), ...filesUnder(home, `${root}/memory`));
    for (const project of foldersIn(home, `${root}/projects`)) {
      out.push(...filesUnder(home, `${root}/projects/${project}`));
    }
  }
  out.push(...filesUnder(home, 'team/knowledge'));
  for (const project of foldersIn(home, 'team/projects')) {
    out.push(...filesUnder(home, `team/projects/${project}/knowledge`));
  }
  return out;
}

/**
 * One folder of a knowledge layer (DESIGN A2 "Learning"): the start-up context's layer it loads in
 * (1 the person, 2 team knowledge, 3 the project, 4 the person in the project), whose and which
 * project's it is, and its files.
 */
export interface KnowledgeFolder {
  layer: 1 | 2 | 3 | 4;
  /** From your colony, forward slashes, e.g. `persons/ana/memory`. */
  folder: string;
  person: string | null;
  project: string | null;
  files: string[];
}

/**
 * The knowledge layers' folders that are there, in load order (ADR-0008 point 1): each current
 * person's `knowledge/` then `memory/` (layer 1), `team/knowledge/` (2), each project's
 * `knowledge/` (3), then each person's per-project folders (4). The same files `knowledgeFiles`
 * lists.
 */
export function knowledgeFolders(home: string): KnowledgeFolder[] {
  const there = (folder: string): boolean => {
    try {
      return statSync(path.join(home, ...folder.split('/'))).isDirectory();
    } catch {
      return false;
    }
  };
  const out: KnowledgeFolder[] = [];
  const add = (
    layer: KnowledgeFolder['layer'],
    folder: string,
    person: string | null,
    project: string | null,
  ): void => {
    if (there(folder))
      out.push({ layer, folder, person, project, files: filesUnder(home, folder) });
  };
  const root = AGENT_FOLDERS.person;
  const persons = foldersIn(home, root).filter((person) => person !== RETIRED_FOLDER);
  for (const person of persons) {
    add(1, `${root}/${person}/knowledge`, person, null);
    add(1, `${root}/${person}/memory`, person, null);
  }
  add(2, 'team/knowledge', null, null);
  for (const project of foldersIn(home, 'team/projects')) {
    add(3, `team/projects/${project}/knowledge`, null, project);
  }
  for (const person of persons) {
    for (const project of foldersIn(home, `${root}/${person}/projects`)) {
      add(4, `${root}/${person}/projects/${project}`, person, project);
    }
  }
  return out;
}

/** A knowledge file whose header doesn't parse. */
export interface MalformedFile {
  path: string;
  problem: string;
  line: number | undefined;
}

/** The knowledge files with a header that doesn't parse (YAML included), by path. */
export function malformedFiles(home: string): MalformedFile[] {
  const out: MalformedFile[] = [];
  for (const file of knowledgeFiles(home)) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(path.join(home, ...file.split('/')));
    } catch {
      continue;
    }
    const text = asText(bytes);
    if (text === null) continue;
    const parsed = parseLesson(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text, file);
    if (parsed.kind === 'broken') {
      out.push({ path: file, problem: parsed.problem, line: parsed.line });
    }
  }
  return out;
}
