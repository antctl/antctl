// What a run of a person or process loads at the start and what it opens on demand, with sizes, for
// `person show` and `process show`. It builds the start-up context a run would get, with an empty
// brief and nothing recorded, and reports its parts instead of its text. Nothing here calls a model.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { indexEntries } from '../abilities/index.js';
import { table } from '../cli/status.js';
import { UsageError } from '../errors.js';
import { projectFolder } from '../history/project.js';
import { readLanes } from '../lanes/lanes-file.js';
import type { Ledger } from '../ledger/ledger.js';
import { layerLabel, type PartsLoader } from '../mods/loader.js';
import { COMMAND } from '../name.js';
import {
  buildContext,
  CHARS_PER_TOKEN,
  declaredInstructionFiles,
  LAYERS,
  type AuthorClass,
  type ContextRequest,
  type Layer,
} from './build.js';
import { repoOfFolder } from './repo.js';

export interface ShownRules {
  /** Null without a project. */
  project: string | null;
  loaded: {
    layer: Layer;
    layerName: string;
    path: string;
    author: AuthorClass;
    chars: number;
    tokens: number;
  }[];
  total: { chars: number; tokens: number };
  onDemand: {
    procedures: { path: string; author: AuthorClass; firstLine: string; chars: number }[];
    /** `from`: where the ability comes from, e.g. built in. */
    abilities: { name: string; from: string; path: string; chars: number }[];
  };
  leftOut: { path: string; why: string }[];
}

export interface ShownAgent {
  kind: 'person' | 'process';
  name: string;
  /** Its own abilities. */
  abilities: readonly string[];
}

const tokensOf = (chars: number): number => Math.ceil(chars / CHARS_PER_TOKEN);

/** A file's size in characters, counted as a context counts it; 0 when it can't be read. */
function sizeOf(file: string): number {
  try {
    return readFileSync(file, 'utf8').replace(/\r\n/g, '\n').length;
  } catch {
    return 0;
  }
}

/** Refused unless there is a project of that name. */
export async function assertProject(ledger: Ledger, project: string): Promise<void> {
  if (await ledger.project(project)) return;
  throw new UsageError(`there's no project ${project}`, {
    fix: `see the projects with \`${COMMAND} project list\``,
  });
}

/** The lane an agent always runs on, when it names one that `lanes.toml` has. */
export async function fixedLane(
  home: string,
  name: string | undefined,
): Promise<ContextRequest['lane']> {
  if (name === undefined) return undefined;
  const lane = (await readLanes(home)).file.lanes[name];
  return lane ? { name, vendor: lane.vendor } : undefined;
}

/** The rules that reach a run of `agent`, in `project` and on `lane` when given. Writes nothing. */
export async function shownRules(
  ledger: Ledger,
  loader: PartsLoader,
  home: string,
  agent: ShownAgent,
  project?: string,
  lane?: ContextRequest['lane'],
): Promise<ShownRules> {
  const folder = project === undefined ? undefined : await projectFolder(ledger, project);
  const parts = await loader.effective('ability', project);
  const context = await buildContext(ledger, {
    home,
    agent: { kind: agent.kind, name: agent.name },
    ...(project === undefined ? {} : { project }),
    brief: '',
    ...(lane ? { lane } : {}),
    ...(folder === undefined ? {} : { repo: repoOfFolder(folder) }),
    instructionFiles: await declaredInstructionFiles(loader),
    abilities: { parts, own: agent.abilities },
    record: false,
  });
  const loaded = context.files.map((file) => ({
    layer: file.layer,
    layerName: LAYERS[file.layer],
    path: file.path,
    author: file.author,
    chars: file.chars,
    tokens: tokensOf(file.chars),
  }));
  const chars = loaded.reduce((sum, file) => sum + file.chars, 0);
  const leftOut = context.leftOut.map((one) => ({ path: one.path, why: one.why }));
  if (project !== undefined && folder === undefined) {
    leftOut.push({ path: "the repo's own files", why: `the folder of ${project} isn't there` });
  }
  const procedures: ShownRules['onDemand']['procedures'] = [];
  for (const flow of context.flows) {
    procedures.push({
      path: flow.path,
      author: (await ledger.fileAuthor(flow.path))?.text ?? 'yours',
      firstLine: flow.firstLine,
      chars: sizeOf(path.join(home, ...flow.path.split('/'))),
    });
  }
  return {
    project: project ?? null,
    loaded,
    total: { chars, tokens: tokensOf(chars) },
    onDemand: {
      procedures,
      abilities: indexEntries(parts, agent.abilities)
        .filter((entry) => entry.own)
        .map((entry) => ({
          name: entry.name,
          from: layerLabel(parts.get(entry.name)!.part.layer),
          path: entry.text,
          chars: sizeOf(entry.text),
        })),
    },
    leftOut,
  };
}

/** The author classes as the owner reads them. */
const AUTHOR: Readonly<Record<AuthorClass, string>> = {
  yours: 'yours',
  learned: 'learned',
  repo: "the repo's",
};

/** Indented rows of two texts and a size, the sizes right-aligned; `(none)` without rows. */
function sizedRows(rows: [string, string, number][]): string[] {
  if (rows.length === 0) return ['  (none)'];
  const sizes = rows.map(([, , chars]) => chars.toLocaleString('en-US'));
  const width = Math.max(...sizes.map((size) => size.length));
  return table(
    rows.map(([first, second], at) => [first, second, `${sizes[at]!.padStart(width)} characters`]),
  ).map((line) => `  ${line}`);
}

/** The widest line the lists aim at, a plain terminal's. */
const WIDTH = 80;

/** What an agent opens when it needs it: a procedure's first line only as far as it fits. */
function onDemandRows({ procedures, abilities }: ShownRules['onDemand']): string[] {
  const rows = sizedRows([
    ...procedures.map((one): [string, string, number] => [one.path, AUTHOR[one.author], one.chars]),
    ...abilities.map((one): [string, string, number] => [
      `ability ${one.name}`,
      one.from,
      one.chars,
    ]),
  ]);
  return rows.map((row, at) => {
    const about = procedures[at]?.firstLine.replace(/^#+\s*/, '') ?? '';
    const room = WIDTH - row.length - 2;
    if (about === '' || room < 10) return row;
    return `${row}  ${about.length > room ? `${about.slice(0, room - 1).trimEnd()}…` : about}`;
  });
}

/** The lists as terminal lines. */
export function shownRulesLines(shown: ShownRules): string[] {
  const { total, onDemand } = shown;
  return [
    `loaded at the start${shown.project === null ? '' : ` in ${shown.project}`}:`,
    ...sizedRows(
      shown.loaded.map((file) => [
        file.author === 'repo' ? `the repo's ${file.path}` : file.path,
        AUTHOR[file.author],
        file.chars,
      ]),
    ),
    `  total: ${total.chars.toLocaleString('en-US')} characters, about ${total.tokens.toLocaleString('en-US')} tokens`,
    'on demand:',
    ...onDemandRows(onDemand),
    ...(shown.leftOut.length === 0
      ? []
      : ['left out:', ...shown.leftOut.map((one) => `  ${one.path}: ${one.why}`)]),
  ];
}
