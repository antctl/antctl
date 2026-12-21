// Which projects a person works in (DESIGN A2 "A person belongs to its project", A9; P17):
// `antctl person add-project|remove-project <name> <project>` adds or removes its
// `projects/<project>/` folder, and `antctl person everywhere <name> on|off` sets `everywhere` in its
// `person.toml`. By you, the person's creator, the person itself or a process running as it;
// anyone else is refused (exit 3) and recorded. Each change is written through file history and
// recorded in the ledger with who made it.
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { AppError, RefusedError, UsageError } from '../errors.js';
import { editTomlFile } from '../files/toml-edit.js';
import { holds } from '../grants/grants.js';
import { writeRecorded } from '../history/recorder.js';
import type { Ledger, RecordedFile } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { writeTextFile } from '../files/write.js';
import {
  AGENT_FOLDERS,
  PERSON_PROJECT_FILES,
  PERSON_PROJECT_FOLDERS,
  SETTINGS_FILES,
  agentDir,
  parsePersonToml,
  settingsPath,
} from './files.js';
import { readTextFile } from '../files/text.js';

/** The ledger rows of these changes. */
export const PERSON_EVENTS = {
  projectAdded: 'person.project_added',
  projectRemoved: 'person.project_removed',
  everywhere: 'person.everywhere',
} as const;

export interface PersonChange {
  person: string;
  /** What it works in now. */
  projects: string[];
  everywhere: boolean;
  /** Files written or removed, from your colony; none when nothing changed. */
  changed: string[];
  recorded: RecordedFile[];
  /** Why nothing changed, when it already was so. */
  already?: string;
}

/** A person's projects: the folders under its `projects/`. */
export function projectsOf(dir: string): string[] {
  try {
    return readdirSync(path.join(dir, 'projects'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/** Every file under `dir`, forward slashes, prefixed with `rel`. */
function filesUnder(dir: string, rel: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const at = `${rel}/${entry.name}`;
    if (entry.isDirectory()) out.push(...filesUnder(path.join(dir, entry.name), at));
    else if (entry.isFile()) out.push(at);
  }
  return out;
}

/** A current person the caller may change, with its folder and `everywhere`; else refused. */
async function changeable(
  ledger: Ledger,
  home: string,
  name: string,
  command: string,
): Promise<{ dir: string; everywhere: boolean | undefined }> {
  const row = await ledger.agent(name);
  if (!row || row.kind !== 'person') throw new AppError(`there's no person ${name}`);
  if (row.retiredAt !== null) throw new RefusedError(`person ${name} is retired`);
  const caller = ledger.callerRef();
  const self = `person:${name}`;
  // A process running as the person (its `as` grant) acts as it (FR-01.09).
  const runsAs =
    caller?.startsWith('process:') === true ? (await holds(ledger, caller)).as?.name : undefined;
  if (caller !== 'you' && caller !== self && caller !== row.creator && runsAs !== name) {
    const why = `only you, ${name}'s creator (${row.creator}), ${name} itself or a process running as it can change its projects, not ${caller ?? 'this caller'}`;
    await ledger.recordCommandRefusal({ command, why });
    throw new RefusedError(why);
  }
  const dir = agentDir(home, 'person', name);
  const file = path.join(dir, SETTINGS_FILES.person);
  const settings = parsePersonToml(await readTextFile(file), file);
  return { dir, everywhere: settings.everywhere };
}

/** Hires `name` into `project`: its `projects/<project>/` folder. */
export async function addPersonProject(
  ledger: Ledger,
  home: string,
  name: string,
  project: string,
): Promise<PersonChange> {
  const { dir, everywhere } = await changeable(
    ledger,
    home,
    name,
    `person add-project ${name} ${project}`,
  );
  if (!(await ledger.project(project))) {
    throw new UsageError(`there's no project "${project}"`, {
      fix: `add it with \`${COMMAND} project add ${project} <folder>\``,
    });
  }
  const before = projectsOf(dir);
  const result = (changed: string[], recorded: RecordedFile[], already?: string): PersonChange => ({
    person: name,
    projects: projectsOf(dir),
    // A person with no project folder works everywhere until it says otherwise (P17).
    everywhere: everywhere === true || (everywhere === undefined && before.length === 0),
    changed,
    recorded,
    ...(already ? { already } : {}),
  });
  if (before.includes(project)) return result([], [], `${name} works in ${project} already`);
  const rel = `${AGENT_FOLDERS.person}/${name}/projects/${project}`;
  const changed: string[] = [];
  const recorded = await writeRecorded(ledger, home, async () => {
    for (const sub of PERSON_PROJECT_FOLDERS) {
      mkdirSync(path.join(dir, 'projects', project, sub), { recursive: true });
    }
    for (const file of PERSON_PROJECT_FILES) {
      const abs = path.join(dir, 'projects', project, file);
      if (existsSync(abs)) continue;
      await writeTextFile(abs, '');
      changed.push(`${rel}/${file}`);
    }
    // One that had no project worked everywhere: it keeps doing so until it's turned off.
    if (everywhere === undefined && before.length === 0) {
      await editTomlFile(path.join(dir, SETTINGS_FILES.person), [
        { path: ['everywhere'], value: true },
      ]);
      changed.push(settingsPath('person', name));
    }
    return changed;
  });
  await ledger.append({
    type: PERSON_EVENTS.projectAdded,
    body: { person: name, project },
    project,
  });
  return result(changed, recorded);
}

/** Takes `name` out of `project`: its `projects/<project>/` folder is removed (kept in history). */
export async function removePersonProject(
  ledger: Ledger,
  home: string,
  name: string,
  project: string,
): Promise<PersonChange> {
  const { dir, everywhere } = await changeable(
    ledger,
    home,
    name,
    `person remove-project ${name} ${project}`,
  );
  const before = projectsOf(dir);
  if (!before.includes(project)) {
    return {
      person: name,
      projects: before,
      everywhere: everywhere === true || before.length === 0,
      changed: [],
      recorded: [],
      already: `${name} doesn't work in ${project}`,
    };
  }
  if (before.length === 1 && everywhere !== true) {
    throw new RefusedError(`${project} is ${name}'s only project`, {
      fix: `hire it into another first (\`${COMMAND} person add-project ${name} <project>\`), or \`${COMMAND} person everywhere ${name} on\``,
    });
  }
  const folder = path.join(dir, 'projects', project);
  const files = filesUnder(folder, `${AGENT_FOLDERS.person}/${name}/projects/${project}`);
  const recorded = await writeRecorded(ledger, home, async () => {
    rmSync(folder, { recursive: true, force: true });
    return files;
  });
  await ledger.append({
    type: PERSON_EVENTS.projectRemoved,
    body: { person: name, project },
    project,
  });
  return {
    person: name,
    projects: projectsOf(dir),
    everywhere: everywhere === true,
    changed: files,
    recorded,
  };
}

/** Sets whether `name` works in every project: `everywhere` in its `person.toml`. */
export async function setPersonEverywhere(
  ledger: Ledger,
  home: string,
  name: string,
  on: boolean,
): Promise<PersonChange> {
  const { dir, everywhere } = await changeable(
    ledger,
    home,
    name,
    `person everywhere ${name} ${on ? 'on' : 'off'}`,
  );
  const projects = projectsOf(dir);
  if (!on && projects.length === 0) {
    throw new RefusedError(`${name} has no project, so it works everywhere`, {
      fix: `hire it into one first: \`${COMMAND} person add-project ${name} <project>\``,
    });
  }
  if (everywhere === on) {
    return {
      person: name,
      projects,
      everywhere: on,
      changed: [],
      recorded: [],
      already: `${name}'s everywhere is ${on ? 'on' : 'off'} already`,
    };
  }
  const file = settingsPath('person', name);
  const recorded = await writeRecorded(ledger, home, async () => {
    await editTomlFile(path.join(dir, SETTINGS_FILES.person), [
      { path: ['everywhere'], value: on },
    ]);
    return [file];
  });
  await ledger.append({ type: PERSON_EVENTS.everywhere, body: { person: name, everywhere: on } });
  return { person: name, projects, everywhere: on, changed: [file], recorded };
}

/** Where a person works, read from its folder: its projects, and whether it works everywhere. */
export async function personPlaces(
  home: string,
  name: string,
): Promise<{ projects: string[]; everywhere: boolean }> {
  const dir = agentDir(home, 'person', name);
  const projects = projectsOf(dir);
  let everywhere: boolean | undefined;
  try {
    const file = path.join(dir, SETTINGS_FILES.person);
    everywhere = parsePersonToml(await readTextFile(file), file).everywhere;
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
  }
  return { projects, everywhere: everywhere === true || projects.length === 0 };
}
