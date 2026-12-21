// A project's setup recipe (ADR-0013 §5–7, FR-06.06, FR-06.07, FR-06.09, FR-06.10, FR-07.09; P08
// point 0.9): `team/projects/<project>/setup.toml`, read only from the project's folder in yours,
// never from a worktree or the repo, so a branch can't change its own setup. `setup` is the
// command the agent runs first (the brief's `Setup` part names it); `[[deps]]` the shared
// dependency stores (`store_env`, or a tool the `dependency-stores` ability's table names) and the
// folders shared per lockfile (`folder` with its `lockfile`); `[[copy]]` the local files copied in
// for agents granted them; `build_output` the build output folders; `[servers]` the variables that
// turn background build servers off and the command that stops them when a run ends. A recipe that
// doesn't parse is left out, with a line saying so for the agent to fix.
import { existsSync } from 'node:fs';
import path from 'node:path';
import * as v from 'valibot';
import { projectDir } from '../agents/files.js';
import { AppError } from '../errors.js';
import { readTextFile } from '../files/text.js';
import { parseToml, validateToml } from '../files/toml.js';
import { CREDENTIAL_NAME } from '../grants/credentials.js';
import type { PartsLoader } from '../mods/loader.js';

/** The recipe's file in a project's folder. */
export const RECIPE_FILE = 'setup.toml';

const text = v.pipe(v.string(), v.minLength(1, "can't be empty"));

/** A path inside the worktree: relative, forward or back slashes, never above it. */
const inside = v.pipe(
  text,
  v.check(
    (value) =>
      !path.isAbsolute(value) && !/^[A-Za-z]:/.test(value) && !value.split(/[\\/]/).includes('..'),
    'must be a path inside the worktree, with no ".."',
  ),
);

const envName = v.pipe(
  v.string(),
  v.regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'must be an environment variable name'),
);

const DepSchema = v.pipe(
  v.strictObject({
    tool: v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9._-]*$/, "must be a tool's name, e.g. pnpm")),
    store_env: v.optional(envName),
    folder: v.optional(inside),
    lockfile: v.optional(inside),
  }),
  v.check(
    (dep) => dep.store_env === undefined || dep.folder === undefined,
    'a dependency has a store (store_env) or a shared folder (folder), not both',
  ),
  v.check(
    (dep) => dep.folder === undefined || dep.lockfile !== undefined,
    'a shared folder needs its lockfile',
  ),
);

const RecipeSchema = v.strictObject({
  setup: v.optional(
    v.pipe(v.array(text), v.minLength(1, 'setup is a command: a program and its arguments')),
  ),
  deps: v.optional(v.array(DepSchema)),
  copy: v.optional(
    v.array(
      v.strictObject({
        from: v.optional(text),
        to: inside,
        credential: v.pipe(v.string(), v.regex(CREDENTIAL_NAME, "must be a credential's name")),
      }),
    ),
  ),
  build_output: v.optional(v.array(inside)),
  servers: v.optional(
    v.strictObject({
      env: v.optional(v.record(envName, v.string())),
      stop: v.optional(
        v.pipe(v.array(text), v.minLength(1, 'stop is a command: a program and its arguments')),
      ),
    }),
  ),
});

export type Recipe = v.InferOutput<typeof RecipeSchema>;
export type Dep = v.InferOutput<typeof DepSchema>;

/** A project's recipe: none, one that parsed, or why it didn't (the file, line and key). */
export type ReadRecipe =
  { recipe: Recipe; file: string } | { problem: string; file: string } | undefined;

/** The recipe file's path in your colony, forward slashes, for messages. */
export function recipePath(project: string): string {
  return `team/projects/${project}/${RECIPE_FILE}`;
}

/** Reads `project`'s recipe from its folder in yours (never from a worktree). */
export async function readRecipe(home: string, project: string): Promise<ReadRecipe> {
  const file = path.join(projectDir(home, project), RECIPE_FILE);
  if (!existsSync(file)) return undefined;
  try {
    const content = await readTextFile(file);
    return { recipe: validateToml(RecipeSchema, parseToml(content, file), content, file), file };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return { problem: error.message, file };
  }
}

/** An argument array as one command line, for a person to read: arguments with spaces quoted. */
export function commandLine(argv: readonly string[]): string {
  return argv.map((arg) => (/[\s"]/.test(arg) ? JSON.stringify(arg) : arg)).join(' ');
}

/**
 * The brief's `Setup` part for a task in `project` (P08 point 0.9): the command the recipe says to
 * run first, or that the recipe doesn't parse; none when there's no recipe or no `setup` in it.
 */
export async function setupPart(home: string, project: string | null): Promise<string | undefined> {
  if (project === null) return undefined;
  const read = await readRecipe(home, project);
  if (read === undefined) return undefined;
  if ('problem' in read) {
    return `The project's setup recipe (${recipePath(project)}) doesn't parse, so it was left out: ${read.problem}. Find the steps as you work, and fix the recipe.`;
  }
  if (!read.recipe.setup) return undefined;
  return `Run \`${commandLine(read.recipe.setup)}\` in your worktree before anything else (the project's setup recipe, ${recipePath(project)}). If it turns out wrong, fix the recipe.`;
}

/**
 * The common tools' store variables (ADR-0013 §5), from the \`dependency-stores\` ability's editable
 * \`stores.toml\` (\`[stores]\`, a tool's name to its variable), as the loader sees it for \`project\`.
 */
export async function storeTable(
  loader: PartsLoader,
  project: string | undefined,
): Promise<Map<string, string>> {
  const part = (await loader.effective('ability', project)).get('dependency-stores')?.part;
  if (!part) return new Map();
  const file = path.join(part.dir, 'stores.toml');
  if (!existsSync(file)) return new Map();
  try {
    const content = await readTextFile(file);
    const data = validateToml(
      v.strictObject({ stores: v.record(v.string(), envName) }),
      parseToml(content, file),
      content,
      file,
    );
    return new Map(Object.entries(data.stores));
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return new Map();
  }
}
