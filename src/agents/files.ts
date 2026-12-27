// An agent's folder and its settings file (DESIGN A2, FR-01.01, FR-01.02, FR-01.07; ADR-0005 §5;
// P05 point 0.5): where persons, processes and projects live, and the schemas `person.toml` and
// `process.toml` load against. The `[grants]`, `[limits]` and `as_person` in them are readable
// copies the harness writes (ADR-0009, ADR-0012); what holds is in the ledger, so the loader only
// checks that they're tables and strings.
import { OwnSetupSchema } from '../own/value.js';
import path from 'node:path';
import * as v from 'valibot';
import { TOOL_LEVELS } from '../adapters/contract.js';
import { FileError } from '../files/file-error.js';
import { parseToml, validateToml, type TomlTable } from '../files/toml.js';
import { scanTomlLines } from '../files/toml-lines.js';
import { EFFORTS } from '../lanes/effort.js';
import { TIERS } from '../lanes/lanes-file.js';
import type { AgentKind } from './names.js';

/** The folders persons and processes live in; `_retired/` inside each holds retired ones. */
export const AGENT_FOLDERS: Readonly<Record<AgentKind, string>> = {
  person: 'persons',
  process: 'processes',
};

/** Each kind's settings file. */
export const SETTINGS_FILES: Readonly<Record<AgentKind, string>> = {
  person: 'person.toml',
  process: 'process.toml',
};

/** The folder retired agents move to, inside their kind's folder (FR-14.10, FR-14.12). */
export const RETIRED_FOLDER = '_retired';

/** What a person's folder holds besides `person.toml` (FR-01.01): files, then folders. */
export const PERSON_FILES = ['person.md', 'rules.md'] as const;
export const PERSON_FOLDERS = ['knowledge', 'memory', 'procedures', 'projects'] as const;

/** What a person's folder for one project holds (FR-01.05). */
export const PERSON_PROJECT_FILES = ['rules.md'] as const;
export const PERSON_PROJECT_FOLDERS = ['knowledge', 'memory'] as const;

/** The folder of your flows in your colony. */
export const FLOWS_FOLDER = 'flows';

/** A process's flow (FR-01.07). */
export const PROCESS_FLOW = 'process.md';

/** The project folder's default shape (FR-15.06). */
export const PROJECT_FILE = 'project.toml';
export const PROJECT_FILES = [PROJECT_FILE, 'setup.toml', 'rules.md'] as const;
export const PROJECT_FOLDERS = ['knowledge', 'mods', 'docs'] as const;

/** The tiers a process may name instead of a lane (`unconfirmed` lanes get named work only). */
export const PROCESS_TIERS = TIERS.filter((tier) => tier !== 'unconfirmed');

/** The modes of a process (FR-01.08). */
export const PROCESS_MODES = ['once', 'ongoing'] as const;

/** `report_to`'s value for you. */
export const REPORT_TO_YOU = 'you';

/** A process's scope when it isn't one project. */
export const GLOBAL_SCOPE = 'global';

/** Your colony's folder for an agent. */
export function agentDir(home: string, kind: AgentKind, name: string): string {
  return path.join(home, AGENT_FOLDERS[kind], name);
}

/** An agent's settings file, as file history names it (forward slashes, from your colony). */
export function settingsPath(kind: AgentKind, name: string): string {
  return `${AGENT_FOLDERS[kind]}/${name}/${SETTINGS_FILES[kind]}`;
}

/** A project's folder in your colony (FR-15.06). */
export function projectDir(home: string, name: string): string {
  return path.join(home, 'team', 'projects', name);
}

/** A project's `project.toml`, as file history names it. */
export function projectSettingsPath(name: string): string {
  return `team/projects/${name}/${PROJECT_FILE}`;
}

const laneName = v.pipe(
  v.string(),
  v.regex(/^[^\s/]+\/\S+$/, 'must be a lane name from lanes.toml, e.g. claude-code/sonnet'),
);
const nameList = v.array(v.pipe(v.string(), v.minLength(1, "can't be empty")));
const table = v.record(v.string(), v.unknown());
/** A value handed to a check as it is (P05 point 0.5): text, a number, true or false, or a list. */
/** Minutes without action before an agent counts as quiet (FR-11.23), overriding the default. */
const quietMinutes = v.optional(v.pipe(v.number(), v.minValue(0.001, 'must be more than 0')));
const plain = v.union(
  [v.string(), v.number(), v.boolean(), v.array(v.union([v.string(), v.number(), v.boolean()]))],
  'must be plain text, a number, true or false, or a list of them',
);

/** What takes over when its model can't be used: models, a group or `"none"`; unset, any equal one. */
const fallback = v.optional(
  v.union([v.string(), v.array(v.string())], 'must be a list of models, a group or "none"'),
);

/** The effort of its runs when nothing nearer names one (P69); antctl.toml's `[runs] effort` when left out. */
const effort = v.optional(v.picklist(EFFORTS, `must be one of ${EFFORTS.join(', ')}`));

const PersonSchema = v.object({
  default_lane: laneName,
  effort,
  fallback_lanes: v.optional(v.array(laneName), []),
  fallback,
  /** `false` keeps its work with its own company's models; antctl.toml's when left out. */
  fallback_any_vendor: v.optional(v.boolean()),
  /** Its runs may go on for money once a plan is used up; the project's or antctl.toml's when left out. */
  paid_use: v.optional(v.boolean()),
  /** What of your agent tools' setup its runs get; the project's or antctl.toml's when left out. */
  own_setup: v.optional(OwnSetupSchema),
  abilities: v.optional(nameList, []),
  /** The tool level of its runs (P22); antctl.toml's `[runs] tools` when left out. */
  tools: v.optional(v.picklist(TOOL_LEVELS, `must be one of ${TOOL_LEVELS.join(', ')}`)),
  /** Works in every project, not only its `projects/` folders (DESIGN A2); false when left out. */
  everywhere: v.optional(v.boolean()),
  quiet_minutes: quietMinutes,
  grants: v.optional(table),
  limits: v.optional(table),
});

const SkipIfSchema = v.union(
  [
    v.pipe(v.string(), v.minLength(1, "can't be empty")),
    v.pipe(
      v.objectWithRest({ check: v.pipe(v.string(), v.minLength(1, "can't be empty")) }, plain),
    ),
  ],
  "must name a check, or be a table with the check's name in `check`",
);

const ProcessSchema = v.object({
  mode: v.optional(v.picklist(PROCESS_MODES, `must be one of ${PROCESS_MODES.join(', ')}`), 'once'),
  report_to: v.optional(v.pipe(v.string(), v.minLength(1, "can't be empty"))),
  lane: v.optional(laneName),
  tier: v.optional(v.string()),
  effort,
  fallback,
  /** Its runs may go on for money once a plan is used up (`paid_use`). */
  paid_use: v.optional(v.boolean()),
  /** What of your agent tools' setup its runs get (`own_setup`). */
  own_setup: v.optional(OwnSetupSchema),
  abilities: v.optional(nameList, []),
  scope: v.optional(v.pipe(v.string(), v.minLength(1, "can't be empty")), GLOBAL_SCOPE),
  skip_if: v.optional(SkipIfSchema),
  when: v.optional(
    v.object({
      schedule: v.optional(v.string()),
      events: v.optional(nameList),
      messages: v.optional(v.boolean()),
    }),
  ),
  as_person: v.optional(v.string()),
  quiet_minutes: quietMinutes,
  grants: v.optional(table),
  limits: v.optional(table),
});

export type PersonSettings = v.InferOutput<typeof PersonSchema>;
export type ProcessSettings = v.InferOutput<typeof ProcessSchema>;

const SCHEMAS = { person: PersonSchema, process: ProcessSchema } as const;

/** Refuses a key the schema doesn't know, naming its line (ADR-0005). */
function refuseUnknown(
  data: TomlTable,
  schema: { entries: object },
  text: string,
  file: string,
  nested: Record<string, { entries: object }> = {},
): void {
  const lines = scanTomlLines(text);
  const known = new Set(Object.keys(schema.entries));
  for (const key of Object.keys(data)) {
    if (!known.has(key)) {
      throw new FileError(file, `isn't a key of ${path.basename(file)}`, {
        line: lines.lineOf([key]),
        key,
      });
    }
    const inner = nested[key];
    const value = data[key];
    if (inner && typeof value === 'object' && value !== null && !Array.isArray(value)) {
      for (const innerKey of Object.keys(value)) {
        if (!(innerKey in inner.entries)) {
          throw new FileError(file, `isn't a key of [${key}]`, {
            line: lines.lineOf([key, innerKey]),
            key: `${key}.${innerKey}`,
          });
        }
      }
    }
  }
}

/** Checks `person.toml` text; throws a FileError naming the file, line and key of a problem. */
export function parsePersonToml(text: string, file: string): PersonSettings {
  const data = parseToml(text, file);
  refuseUnknown(data, PersonSchema, text, file);
  return validateToml(SCHEMAS.person, data, text, file);
}

/** Checks `process.toml` text; throws a FileError naming the file, line and key of a problem. */
export function parseProcessToml(text: string, file: string): ProcessSettings {
  const data = parseToml(text, file);
  const when = ProcessSchema.entries.when.wrapped;
  refuseUnknown(data, ProcessSchema, text, file, { when });
  return validateToml(SCHEMAS.process, data, text, file);
}

/** The check a `skip_if` names, and the values handed to it. */
export function skipIfCheck(
  skipIf: ProcessSettings['skip_if'],
): { check: string; args: Record<string, unknown> } | undefined {
  if (skipIf === undefined) return undefined;
  if (typeof skipIf === 'string') return { check: skipIf, args: {} };
  const { check, ...args } = skipIf;
  return { check, args };
}
