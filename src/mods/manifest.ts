// The manifest every addable part carries, schema version 1 (ADR-0005, FR-04.12): common fields
// for every kind, plus the kind's own section. It's written together with the modification host's
// message interface, which has the same version (ADR-0010).
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import * as v from 'valibot';
import { FileError } from '../files/file-error.js';
import { readTextFile } from '../files/text.js';
import { parseToml, validateToml } from '../files/toml.js';
import { scanTomlLines } from '../files/toml-lines.js';
import { COMMAND } from '../name.js';
import { DECLARED_TYPES, parseDeclared, type DeclaredType, type Tighter } from '../limits/keys.js';
import { KINDS, manifestFile, type Kind } from './kinds.js';
import { parseRange, parseVersion } from './semver.js';

/** The manifest schema version this app reads (ADR-0005). */
export const MANIFEST_SCHEMA = 1;

/** Part names: lowercase words joined by dashes, like folder names (may change). */
export const PART_NAME = /^[a-z0-9][a-z0-9-]*$/;

const partName = v.pipe(
  v.string(),
  v.regex(PART_NAME, 'must be lowercase letters, digits and dashes, e.g. my-adapter'),
);

const loose = v.looseObject({});

/** An example's name, `<pack>/<name>` inside a pack (ADR-0031 point 2). */
export const EXAMPLE_NAME = /^[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9-]*)?$/;

/** An event type a step after events handles, `*` matching any run of characters (P11 point 0.13). */
export const HOOK_PATTERN = /^[a-z0-9*][a-z0-9*_.-]*$/;

const nonEmpty = v.pipe(v.string(), v.minLength(1, "can't be empty"));

/** A credential's name, as `credentials.toml` and grants take it (ADR-0012). */
const credentialName = v.pipe(
  v.string(),
  v.regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "must be a credential's name, e.g. deploy-token"),
);

/** An ability's needs (ADR-0005 point 3, P08 point 0.2). */
const NeedsSchema = v.strictObject({
  server: v.optional(
    v.strictObject({
      command: v.pipe(v.array(nonEmpty), v.minLength(1, 'must name the program to start')),
      env: v.optional(
        v.record(
          v.pipe(v.string(), v.regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'must be a variable name')),
          v.string(),
        ),
      ),
    }),
  ),
  programs: v.optional(
    v.array(v.pipe(v.string(), v.regex(/^[A-Za-z0-9._-]+$/, 'must be a plain program name'))),
  ),
  browser: v.optional(v.boolean()),
  // Playwright MCP's extra capabilities the browser turns on, e.g. vision, pdf (ADR-0016 point 2).
  browser_caps: v.optional(
    v.array(v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]*$/, 'must be a capability, e.g. vision'))),
  ),
  web: v.optional(v.boolean()),
  credentials: v.optional(v.array(credentialName)),
  required_credentials: v.optional(v.array(credentialName)),
  abilities: v.optional(v.array(partName)),
});

/** One limitable setting an ability declares (`[limits.<key>]`, ADR-0009 §2). */
const LimitDeclSchema = v.strictObject({
  type: v.picklist(DECLARED_TYPES, `must be one of ${DECLARED_TYPES.join(', ')}`),
  tighter: v.optional(v.picklist(['lower', 'higher', 'false', 'true'])),
  default: v.optional(v.unknown()),
  help: v.pipe(v.string(), v.minLength(1, 'must say in one line what it limits')),
});

/** Each kind's own section(s), and what must be in them. */
const KIND_SECTIONS: Readonly<Record<Kind, Record<string, v.GenericSchema>>> = {
  ability: {
    needs: NeedsSchema,
    adapters: v.record(v.string(), loose),
    limits: v.record(
      v.pipe(v.string(), v.regex(/^[a-z][a-z0-9_]*$/, 'must be lowercase, e.g. max_rows')),
      LimitDeclSchema,
    ),
  },
  // The adapter section names the agent tool it describes, for people (ADR-0005), and the repo
  // instruction files its tool reads (ADR-0008 point 2, P05 point 0.16).
  adapter: {
    adapter: v.looseObject({
      tool: v.pipe(v.string(), v.minLength(1, "must name the agent tool, e.g. 'Claude Code'")),
      instruction_files: v.optional(
        v.array(
          v.pipe(
            v.string(),
            v.regex(/^[^\\/]+$/, 'must be file names, e.g. AGENTS.md, with no folder'),
          ),
        ),
      ),
      skips_instruction_files: v.optional(v.boolean()),
      // False when the tool's own web tools can't be turned off (ADR-0017, P08 point 0.4).
      skips_web_tools: v.optional(v.boolean()),
      // Who runs its models (a company, or "{provider}"), and providers that go by another
      // company's name (`lanes/run-by.ts`).
      runs_models: v.optional(v.pipe(v.string(), v.minLength(1, 'must name a company'))),
      providers: v.optional(v.record(v.string(), v.string())),
      // How to log the tool in, in words, said when a run finds it logged out.
      login: v.optional(v.string()),
      // A regular expression a line of a turn's output matches when the run is on paid use.
      paid_marker: v.optional(v.string()),
    }),
  },
  trigger: { trigger: loose },
  command: { command: loose },
  // An output type of reports (FR-10.10, ADR-0025, P08 point 0.18).
  'output-type': {
    'output-type': v.strictObject({
      value: v.optional(v.picklist(['text', 'url'], 'must be text or url')),
      outcome: v.optional(v.boolean()),
      example: v.pipe(v.string(), v.minLength(1, 'must show one entry, e.g. "file notes.md"')),
      // A regular expression a value must match, e.g. a review's `<sha> approve`.
      pattern: v.optional(
        v.pipe(
          v.string(),
          v.check((text) => {
            try {
              new RegExp(text, 'u');
              return true;
            } catch {
              return false;
            }
          }, 'must be a regular expression, e.g. "^[0-9a-f]{7,40} (approve|changes-requested)$"'),
        ),
      ),
    }),
  },
  // A step after events (ADR-0011, FR-04.18, P11 point 0.13): the event types it handles, as
  // patterns (`goal.done`, `task.*`), and any settings of its own, handed to it with each event.
  hook: {
    hook: v.looseObject({
      events: v.pipe(
        v.array(
          v.pipe(
            v.string(),
            v.regex(HOOK_PATTERN, 'must be an event type or a pattern, e.g. goal.done or task.*'),
          ),
        ),
        v.minLength(1, 'must name at least one event type, e.g. goal.done'),
      ),
    }),
  },
  'front-door': { 'front-door': loose },
  check: { check: loose },
};

const COMMON = v.object({
  schema: v.literal(
    MANIFEST_SCHEMA,
    `must be ${MANIFEST_SCHEMA}: this app reads manifest schema ${MANIFEST_SCHEMA}`,
  ),
  name: partName,
  kind: v.picklist(KINDS, `must be one of ${KINDS.join(', ')}`),
  version: v.pipe(
    v.string(),
    v.check((text) => parseVersion(text) !== undefined, 'must be a version such as 1.0.0'),
  ),
  description: v.pipe(v.string(), v.minLength(1, 'must say in one line what the part does')),
  [COMMAND]: v.pipe(
    v.string(),
    v.check((text) => parseRange(text) !== undefined, 'must be a version range such as >=0.1.0'),
  ),
  entry: v.optional(v.pipe(v.string(), v.minLength(1))),
  scope: v.optional(v.picklist(['global', 'project'])),
  overrides: v.optional(partName),
  // No kind merges onto a built-in any more; a part naming `replace` is refused.
  replace: v.optional(v.boolean()),
  call_timeout_seconds: v.optional(v.pipe(v.number(), v.minValue(0.001))),
  adds: v.optional(v.array(v.object({ kind: v.picklist(KINDS), name: partName }))),
  events: v.optional(v.array(loose)),
  // A part an example brings says where it comes from, and keeps it when copied (ADR-0031 §4).
  example: v.optional(
    v.pipe(v.string(), v.regex(EXAMPLE_NAME, 'must name an example, e.g. core/rich-inbox')),
  ),
  example_version: v.optional(
    v.pipe(
      v.string(),
      v.check((text) => parseVersion(text) !== undefined, 'must be a version such as 1.0.0'),
    ),
  ),
});

export type CommonManifest = v.InferOutput<typeof COMMON>;

/** A part's manifest as the loader uses it. */
export interface Manifest {
  name: string;
  kind: Kind;
  version: string;
  description: string;
  /** The range of app versions it works with. */
  supports: string;
  /** Absolute path of the module the modification host loads, if the part has code. */
  entry?: string;
  scope?: 'global' | 'project';
  overrides?: string;
  /** Refused for every kind: an override always replaces a built-in whole. */
  replace?: boolean;
  /** A longer call timeout the part asks for, in ms. */
  callTimeoutMs?: number;
  adds: { kind: Kind; name: string }[];
  /** The event types it registers (`events`' `type`s), global names like `adds` (FR-16.07). */
  events: string[];
  /** The example it was copied from, and that example's version (ADR-0031 point 4). */
  example?: string;
  exampleVersion?: string;
  /** The kind's own section(s), as written. */
  sections: Record<string, unknown>;
  /** The manifest file. */
  file: string;
}

/** Kinds whose parts must have code for the modification host. */
const NEEDS_ENTRY: ReadonlySet<Kind> = new Set(['adapter', 'hook']);

/** Kinds whose own section must be there. */
const NEEDS_SECTION: ReadonlySet<Kind> = new Set(['adapter', 'output-type', 'hook']);

/** An ability's full text, beside its manifest (ADR-0005 point 3). */
export const ABILITY_TEXT = 'ability.md';

/** The placeholders a tool server's command and variables may hold (P08 point 0.2). */
export const PLACEHOLDERS = ['node', 'app', 'task_folder', 'browser_profile'] as const;

/** Every `${…}` in `text`, by what's inside the braces. */
export function placeholdersIn(text: string): string[] {
  return [...text.matchAll(/\$\{([^}]*)\}/g)].map((match) => match[1]!);
}

/** Why `placeholder` can't be in a tool server's command, or undefined. */
function placeholderProblem(placeholder: string, limits: object): string | undefined {
  const limit = /^limit\.(.+)$/.exec(placeholder);
  if (limit) {
    return Object.hasOwn(limits, limit[1]!)
      ? undefined
      : `\${${placeholder}} names no key in [limits]`;
  }
  if ((PLACEHOLDERS as readonly string[]).includes(placeholder)) return undefined;
  const known = [...PLACEHOLDERS.map((name) => `\${${name}}`), '${limit.<key>}'].join(', ');
  return `\${${placeholder}} isn't a placeholder: use one of ${known}`;
}

/**
 * Checks what the schema can't: each declared limit's `tighter` and `default` against its type,
 * and the tool server's placeholders (a `${limit.<key>}` must name a declared key).
 */
function checkAbility(
  table: Record<string, unknown>,
  name: string,
  problem: (at: string[], detail: string) => FileError,
): void {
  const limits = (table.limits ?? {}) as Record<string, Record<string, unknown>>;
  for (const [key, decl] of Object.entries(limits)) {
    const type = decl.type as DeclaredType;
    const tighter = decl.tighter as Tighter | undefined;
    const allowed =
      type === 'bool' ? ['false', 'true'] : type === 'list' ? [] : ['lower', 'higher'];
    if (tighter !== undefined && !allowed.includes(tighter)) {
      throw problem(
        ['limits', key, 'tighter'],
        allowed.length === 0
          ? 'a list has no tighter: a shorter list is always tighter'
          : `must be ${allowed.join(' or ')} for a ${type}`,
      );
    }
    if (decl.default !== undefined) {
      try {
        parseDeclared({ ability: name, key, type, tighter, help: String(decl.help) }, decl.default);
      } catch (error) {
        throw problem(['limits', key, 'default'], (error as Error).message);
      }
    }
  }
  const needs = table.needs as
    { server?: { command: string[]; env?: Record<string, string> } } | undefined;
  const server = needs?.server;
  if (!server) return;
  const texts: [string[], string][] = [
    ...server.command.map((text, i): [string[], string] => [
      ['needs', 'server', 'command', String(i)],
      text,
    ]),
    ...Object.entries(server.env ?? {}).map(([key, text]): [string[], string] => [
      ['needs', 'server', 'env', key],
      text,
    ]),
  ];
  for (const [at, text] of texts) {
    for (const placeholder of placeholdersIn(text)) {
      const why = placeholderProblem(placeholder, limits);
      if (why) throw problem(at, why);
    }
  }
}

/** Checks a manifest's text for the part folder `dir` of kind `kind`. Throws a FileError on a problem. */
export function parseManifest(text: string, file: string, kind: Kind, dir: string): Manifest {
  const table = parseToml(text, file);
  const common = validateToml(COMMON, table, text, file);
  const lines = scanTomlLines(text);
  const problem = (key: string, detail: string): FileError =>
    new FileError(file, detail, { line: lines.lineOf([key]), key });

  if (common.kind !== kind) {
    throw problem('kind', `is "${common.kind}", but the part is in the ${kind} folder`);
  }
  const folder = path.basename(dir);
  if (common.name !== folder) {
    throw problem(
      'name',
      `is "${common.name}", but the part's folder is "${folder}": they must match`,
    );
  }
  const sections = KIND_SECTIONS[kind];
  const known = new Set([...Object.keys(COMMON.entries), ...Object.keys(sections)]);
  for (const key of Object.keys(table)) {
    if (!known.has(key)) throw problem(key, `isn't a manifest key for a ${kind}`);
  }
  for (const [key, schema] of Object.entries(sections)) {
    if (table[key] === undefined) {
      if (NEEDS_SECTION.has(kind)) throw problem(key, `a ${kind} needs its [${key}] section`);
      continue;
    }
    validateToml(v.object({ [key]: schema }), { [key]: table[key] }, text, file);
  }

  if (common.replace !== undefined) {
    throw problem('replace', `a ${kind} always replaces a built-in of its name whole`);
  }

  let entry: string | undefined;
  if (common.entry !== undefined) {
    entry = path.resolve(dir, common.entry);
    const inside = path.relative(dir, entry);
    if (inside.startsWith('..') || path.isAbsolute(inside)) {
      throw problem('entry', "must be a file inside the part's folder");
    }
    if (!existsSync(entry) || !statSync(entry).isFile()) {
      throw problem('entry', `names ${common.entry}, which isn't there`);
    }
  } else if (NEEDS_ENTRY.has(kind)) {
    throw problem('entry', `a ${kind} needs code: name its module in entry`);
  }
  if (kind === 'ability') {
    checkAbility(
      table,
      common.name,
      (at, detail) => new FileError(file, detail, { line: lines.lineOf(at), key: at.join('.') }),
    );
    // An ability's full text is required: the short index points at it (P08 point 0.2).
    const fullText = path.join(dir, ABILITY_TEXT);
    if (!existsSync(fullText) || !statSync(fullText).isFile()) {
      throw new FileError(file, `the ability has no ${ABILITY_TEXT}`, {
        fix: `write its full text in ${ABILITY_TEXT} beside ${manifestFile(kind)}`,
      });
    }
  }

  const manifest: Manifest = {
    name: common.name,
    kind,
    version: common.version,
    description: common.description,
    supports: common[COMMAND],
    adds: common.adds ?? [],
    events: (common.events ?? []).flatMap((event) => {
      const type = (event as { type?: unknown }).type;
      return typeof type === 'string' ? [type] : [];
    }),
    sections: Object.fromEntries(
      Object.keys(sections)
        .filter((key) => table[key] !== undefined)
        .map((key) => [key, table[key]]),
    ),
    file,
  };
  if (entry !== undefined) manifest.entry = entry;
  if (common.scope !== undefined) manifest.scope = common.scope;
  if (common.overrides !== undefined) manifest.overrides = common.overrides;
  if (common.replace !== undefined) manifest.replace = common.replace;
  if (common.example !== undefined) manifest.example = common.example;
  if (common.example_version !== undefined) manifest.exampleVersion = common.example_version;
  if (common.call_timeout_seconds !== undefined) {
    manifest.callTimeoutMs = Math.round(common.call_timeout_seconds * 1000);
  }
  return manifest;
}

/** Reads and checks the manifest of the part folder `dir`. Throws a FileError on a problem. */
export async function readManifest(dir: string, kind: Kind): Promise<Manifest> {
  const file = path.join(dir, manifestFile(kind));
  if (!existsSync(file)) {
    throw new FileError(file, `the part has no manifest`, {
      fix: `add ${manifestFile(kind)} (ADR-0005), or remove the folder`,
    });
  }
  return parseManifest(await readTextFile(file), file, kind, dir);
}

/** What an adapter's manifest says about a repo's instruction files (FR-01.14, FR-08.25). */
export interface InstructionFiles {
  /** The file names its tool reads from a repo, e.g. AGENTS.md. */
  names: string[];
  /** False when its start arguments can't turn the tool's own loading of them off. */
  skipped: boolean;
}

export function instructionFilesOf(manifest: Manifest): InstructionFiles {
  const section = (manifest.sections.adapter ?? {}) as {
    instruction_files?: string[];
    skips_instruction_files?: boolean;
  };
  return {
    names: [...(section.instruction_files ?? [])],
    skipped: section.skips_instruction_files ?? true,
  };
}

/**
 * Whether an adapter's tool can turn its own web tools off (ADR-0017, P08 point 0.4): its
 * manifest's `skips_web_tools = false` says it can't, and every run on its lanes then counts as
 * having read outside content (ADR-0018).
 */
export function webToolsOff(manifest: Manifest): boolean {
  const section = (manifest.sections.adapter ?? {}) as { skips_web_tools?: boolean };
  return section.skips_web_tools !== false;
}
