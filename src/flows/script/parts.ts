// The parts a project has (P74): flows and steps of flows that say what they do (`for`) and when they
// belong (`fits`), so a flow or an agent can take them in. Read from the colony's flows; a flow with
// neither line is no part. Nothing here says when to use one: that is `fits`, in its owner's words.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { FLOWS_FOLDER } from '../../agents/files.js';
import { COMMAND } from '../../name.js';
import { parseFlow } from '../parse.js';
import { headerOf } from './header.js';

export interface FlowPart {
  /** `build-a-plan`, or `build-a-plan/app-check` for one step of it. */
  name: string;
  for: string;
  fits: string;
  /** May be left out only with a reason. */
  important: boolean;
  /** What the step takes, by name. */
  gets: string[];
}

const words = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((one): one is string => typeof one === 'string') : [];

/** The files of the colony's flows, by name; a script wins over nothing, two of one name can't be. */
export function flowFiles(home: string): { name: string; file: string; form: 'steps' | 'script' }[] {
  const folder = path.join(home, FLOWS_FOLDER);
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((file) => /\.(toml|js)$/.test(file) && !file.startsWith('.'))
    .sort()
    .map((file) => ({
      name: file.replace(/\.(toml|js)$/, ''),
      file: path.join(folder, file),
      form: file.endsWith('.js') ? ('script' as const) : ('steps' as const),
    }));
}

/** The parts of a project: its flows' and those that name no project. */
export function partsFor(home: string, project: string | null): FlowPart[] {
  const out: FlowPart[] = [];
  const here = (projects: readonly string[]): boolean =>
    projects.length === 0 || (project !== null && projects.includes(project));
  for (const { name, file, form } of flowFiles(home)) {
    let source: string;
    try {
      source = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const add = (part: string, raw: Record<string, unknown>, gets: string[]): void => {
      const [does, fits] = [words(raw['for']), words(raw['fits'])];
      if (does === '' && fits === '') return;
      out.push({ name: part, for: does, fits, important: raw['important'] === true, gets });
    };
    if (form === 'script') {
      const { header } = headerOf(source);
      if (here(header.projects ?? [])) {
        add(name, { ...header }, /\binput\b/.test(source) ? ['input'] : []);
      }
      continue;
    }
    const parsed = parseFlow(source, path.basename(file));
    if (parsed.syntax !== undefined || !here(strings(parsed.flow['projects']))) continue;
    add(name, parsed.flow, ['input']);
    for (const step of parsed.steps) {
      add(`${name}/${step.id}`, step.raw, strings(step.raw['gets']));
    }
  }
  return out;
}

/** One part on a line: `- name (important): what it does. Belongs when: …`. */
export function partLine(part: FlowPart): string {
  const said = [
    part.for === '' ? '' : part.for.replace(/\.?$/, '.'),
    part.fits === '' ? '' : `Belongs: ${part.fits.replace(/\.?$/, '.')}`,
  ].filter((one) => one !== '');
  return `- ${part.name}${part.important ? ' (important)' : ''}: ${said.join(' ')}`;
}

/** The most parts whose lines go into every brief: past it, the list is longer than the job. */
const MOST = 20;

/** What an agent with a job is told of the parts of its project; nothing when there are none. */
export function partsSection(parts: readonly FlowPart[], shell: boolean): string[] {
  if (parts.length === 0) return [];
  // The important ones first; the rest by how little they take to read.
  const sorted = [...parts].sort(
    (a, b) =>
      Number(b.important) - Number(a.important) || partLine(a).length - partLine(b).length,
  );
  const shown = sorted.slice(0, MOST);
  const important = shown.some((one) => one.important);
  return [
    'Ready ways of working the owner made for this project. Whether this job needs one is yours to judge, at the end by what you really changed:',
    ...shown.map(partLine),
    ...(sorted.length > shown.length
      ? [`- and ${sorted.length - shown.length} more: \`${COMMAND} flow parts\``]
      : []),
    shell
      ? `Run one: \`${COMMAND} flow start <name> --input "<what it needs to know>"\`, then \`${COMMAND} flow wait <run>\`.`
      : "You can't run one with the tools you have; say in your report which one belongs.",
    ...(important
      ? [
          'For each one marked important that you left out, add a line to your report\'s SUMMARY: `left out <name>: <why it isn\'t needed>`.',
        ]
      : []),
  ];
}
