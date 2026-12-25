// Where a flow's text comes from for the `flow` commands and `create flow` (P24 points 6 to 9): a
// name in your colony's `flows/` folder, a file, or stdin; the persons, processes and lanes the
// checker knows; and the example flows the app ships.
import { setupPath } from '../files/setup-path.js';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  agentDir,
  parsePersonToml,
  parseProcessToml,
  SETTINGS_FILES,
  settingsPath,
} from '../agents/files.js';
import { FLOWS_FOLDER } from '../agents/files.js';
import { badName } from '../agents/names.js';
import { APP_DIR } from '../app.js';
import type { Context } from '../cli/context.js';
import { EXAMPLES_DIR } from '../example/index.js';
import { AppError, UsageError } from '../errors.js';
import { readTextFile } from '../files/text.js';
import { readLanes } from '../lanes/lanes-file.js';
import type { Ledger } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import type { Known } from './check.js';
import type { Finding } from './schema.js';
import type { FlowForm } from './script/header.js';

/** The folder of your flows in your colony. */
export { FLOWS_FOLDER };

/** A flow's file in your colony, relative with forward slashes: steps in `.toml`, a script in `.js` (P74). */
export function flowRel(name: string, form: FlowForm = 'steps'): string {
  return `${FLOWS_FOLDER}/${name}.${form === 'script' ? 'js' : 'toml'}`;
}

/** A flow's file in your colony: the one that is there, else where one of steps would be. */
export function flowFile(home: string, name: string): string {
  const script = path.join(home, FLOWS_FOLDER, `${name}.js`);
  return existsSync(script) ? script : path.join(home, FLOWS_FOLDER, `${name}.toml`);
}

/** A flow name, or a usage error saying why it can't be one. */
export function flowName(name: string): string {
  const bad = badName(name);
  if (bad !== undefined) {
    throw new UsageError(`"${name}" can't be a flow's name: ${bad}`, {
      fix: 'use lowercase letters, digits and "-", e.g. nightly-check',
    });
  }
  return name;
}

/** A flow's text and where it came from, for messages. */
export interface FlowSource {
  source: string;
  /** The file's path, `-` for stdin, or `flows/<name>.toml`. */
  origin: string;
  /** The flow's name when it was named, else the file's. */
  name: string;
}

/** The text of `-f <file>`: a file, or stdin for `-`. */
export async function readFileOrStdin(ctx: Context, file: string): Promise<FlowSource> {
  if (file === '-') {
    if (!ctx.io.readAll) throw new UsageError("this command can't read stdin here");
    return { source: await ctx.io.readAll(), origin: '-', name: 'stdin' };
  }
  const abs = setupPath(ctx, file, '-f');
  return {
    source: await readTextFile(abs),
    origin: file,
    name: path.basename(file).replace(/\.(toml|js)$/, ''),
  };
}

/** The flow a command was asked about: `<name>` in your colony, or `-f <file|->`. */
export async function readFlowSource(
  ctx: Context,
  name: string | undefined,
  file: string | undefined,
): Promise<FlowSource> {
  if (name !== undefined && file !== undefined) {
    throw new UsageError('give a flow name or -f <file>, not both', {
      fix: `e.g. \`${COMMAND} flow check nightly-check\` or \`${COMMAND} flow check -f nightly.toml\``,
    });
  }
  if (file !== undefined) return readFileOrStdin(ctx, file);
  if (name === undefined) {
    throw new UsageError('say which flow', {
      fix: `give its name (\`${COMMAND} flow list\` shows them) or \`-f <file>\`, \`-f -\` for stdin`,
    });
  }
  flowName(name);
  const target = flowFile(ctx.home.dir, name);
  if (!existsSync(target)) {
    throw new UsageError(`there's no flow named "${name}" in your colony`, {
      fix: `see yours with \`${COMMAND} flow list\`, or check a file with \`-f <file>\``,
    });
  }
  return {
    source: await readTextFile(target),
    origin: flowRel(name, target.endsWith('.js') ? 'script' : 'steps'),
    name,
  };
}

/** The persons, processes and lanes the checker looks actors up in. */
export async function knownActors(ctx: Context, ledger: Ledger): Promise<Known> {
  const { file } = await readLanes(ctx.home.dir);
  const agents = (await ledger.agents()).filter((agent) => agent.retiredAt === null);
  return {
    persons: agents.filter((agent) => agent.kind === 'person').map((agent) => agent.name),
    processes: agents.filter((agent) => agent.kind === 'process').map((agent) => agent.name),
    // A lane by its full name or a short form that names it alone (P50).
    lanes: [
      ...Object.keys(file.lanes),
      ...Object.entries(file.lanes)
        .map(([name, lane]) => name.slice(lane.tool.length + 1))
        .filter((short) => short.includes('/') && !(short in file.lanes)),
    ],
  };
}

/**
 * Each current person's and process's own lane, by name: `default_lane` in its `person.toml`, `lane`
 * in its `process.toml` (P19 point 13). An agent whose settings can't be read, or with no lane, isn't in it.
 */
export async function agentLanes(ctx: Context, ledger: Ledger): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const agent of await ledger.agents()) {
    if (agent.retiredAt !== null) continue;
    const file = path.join(
      agentDir(ctx.home.dir, agent.kind, agent.name),
      SETTINGS_FILES[agent.kind],
    );
    if (!existsSync(file)) continue;
    try {
      const text = await readTextFile(file);
      const rel = settingsPath(agent.kind, agent.name);
      const lane =
        agent.kind === 'person'
          ? parsePersonToml(text, rel).default_lane
          : parseProcessToml(text, rel).lane;
      if (lane !== undefined) out.set(agent.name, lane);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
    }
  }
  return out;
}

/** One example flow the app ships. */
export interface ExampleFlow {
  name: string;
  path: string;
  /** The file's first comment line, when it has one. */
  description: string;
}

/**
 * The folder of example flows: the build's copy in `dist/examples`, else the source tree's
 * `examples/flows` (running from `src/`).
 */
export function exampleFlowsDir(ctx?: Context): string {
  const built = path.join(ctx?.io.examplesDir ?? EXAMPLES_DIR, FLOWS_FOLDER);
  return existsSync(built) ? built : path.join(APP_DIR, 'examples', FLOWS_FOLDER);
}

/** The example flows, by name. */
export function exampleFlows(ctx?: Context): ExampleFlow[] {
  const dir = exampleFlowsDir(ctx);
  let files: string[];
  try {
    files = readdirSync(dir).filter((file) => /\.(toml|js)$/.test(file));
  } catch {
    return [];
  }
  return files.sort().map((file) => {
    const full = path.join(dir, file);
    let description = '';
    try {
      const first = readFileSync(full, 'utf8').split('\n')[0] ?? '';
      if (first.startsWith('#')) description = first.replace(/^#\s*/, '');
      if (first.startsWith('//')) description = first.replace(/^\/\/\s*(for:\s*)?/, '');
    } catch {
      // An unreadable example is listed without a description.
    }
    return { name: file.replace(/\.(toml|js)$/, ''), path: full, description };
  });
}

/** A finding as two lines: where and what, then the fix. */
export function findingLines(findings: readonly Finding[]): string[] {
  return findings.flatMap((finding) => {
    const where = [
      finding.line === undefined ? undefined : `line ${finding.line}`,
      finding.step === undefined ? undefined : `step ${finding.step}`,
      finding.key === undefined ? undefined : `key ${finding.key}`,
    ].filter((part) => part !== undefined);
    return [
      `${finding.level}${where.length > 0 ? ` (${where.join(', ')})` : ''}: ${finding.what}`,
      `  fix: ${finding.fix}`,
    ];
  });
}

/** "2 errors, 1 warning". */
export function countsText(counts: { errors: number; warnings: number }): string {
  const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;
  return `${plural(counts.errors, 'error')}, ${plural(counts.warnings, 'warning')}`;
}
