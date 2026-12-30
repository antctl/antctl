// `fleet apply` (P24 point 12): a fleet file's persons, processes, flows and settings, all of them
// or none. `planFleet` checks everything and compares it with what's there, writing nothing;
// `applyFleet` writes a plan that has no error: the files to a staging folder, the new persons' and
// processes' rows in one ledger write, then the staged files into place, recorded in file history.
// Nothing that isn't in the file is removed.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parse, stringify } from 'smol-toml';
import { declareLoadedKeys } from '../abilities/load.js';
import { levelOfTools } from '../adapters/contract.js';
import {
  NO_COPIES,
  checkPerson,
  checkProcess,
  fillPerson,
  fillProcess,
  personToml,
  preparePerson,
  prepareProcess,
  processToml,
  recordStart,
  type CreateEnv,
  type PersonSpec,
  type PreparedPerson,
  type PreparedProcess,
  type ProcessSpec,
} from '../agents/create.js';
import { effortAboveLimit } from '../agents/effort.js';
import {
  AGENT_FOLDERS,
  PROCESS_FLOW,
  SETTINGS_FILES,
  agentDir,
  parsePersonToml,
  parseProcessToml,
  skipIfCheck,
} from '../agents/files.js';
import { addPersonProject, personPlaces, setPersonEverywhere } from '../agents/person-projects.js';
import { badName } from '../agents/names.js';
import { AppError, RefusedError } from '../errors.js';
import { markedLines, readTextFile, visibleText } from '../files/text.js';
import { removeTomlValue, setTomlValue, type TomlEditValue } from '../files/toml-edit.js';
import { renameWithRetry, writeTextFile } from '../files/write.js';
import { nearest } from '../files/nearest.js';
import { checkFlow, summary, unknownModels, type Finding, type Known } from '../flows/check.js';
import { parseFlowValue } from '../flows/parse.js';
import { checkScript } from '../flows/script/header.js';
import { flowVersionHash } from '../flows/version.js';
import { holds } from '../grants/grants.js';
import { writeRecorded } from '../history/recorder.js';
import type { Effort } from '../lanes/effort.js';
import { heldLimits } from '../limits/check-data.js';
import { changeLimit, checkKey, limitFromText, type ChangeDeps } from '../limits/change.js';
import { limitText, sameLimit } from '../limits/keys.js';
import { currentLimits } from '../limits/limits.js';
import type { RecordedFile } from '../ledger/ledger.js';
import { COMMAND, SETTINGS_FILE } from '../name.js';
import { mergeSettings, settingsProblems } from '../settings/fleet.js';
import type { FleetFile, FleetFinding, FleetPart, FleetPerson, FleetProcess } from './file.js';

/** The folders fleets and flows are kept in, in your colony. */
export const FLOWS_FOLDER = 'flows';
export const FLEETS_FOLDER = 'fleets';

/** Where the staged files wait: inside a folder file history leaves out, on the same disk. */
const STAGE_PREFIX = '.fleet-stage-';

/** What a fleet apply checks against and asks of you. */
export interface FleetEnv extends CreateEnv {
  /** Asks for your typed confirmation when a limit is loosened (ADR-0009 §8). */
  confirm: ChangeDeps['confirm'];
}

export type PartKind = 'person' | 'process' | 'flow' | 'settings';

/** One part of the fleet: what applying does to it. */
export interface PlanPart {
  kind: PartKind;
  name: string;
  action: 'add' | 'change' | 'same';
  /** What changes, in words; empty for `add` and `same`. */
  changes: string[];
}

/** A step to look at before a flow runs: a command, or a step with a shell or every tool. */
export interface ListedStep {
  section: string;
  step: string;
  line?: number;
  /** `tools-shell` is for what can do harm only: the plan's own words and fields leave it out. */
  what: 'cmd' | 'tools-full' | 'tools-shell';
  /** The command, or `tools = "full"` / `tools = "shell"`. */
  text: string;
}

interface StagedFile {
  /** From your colony, forward slashes. */
  rel: string;
  text: string;
}

interface Work {
  persons: PreparedPerson[];
  processes: PreparedProcess[];
  files: StagedFile[];
  limits: { name: string; key: string; value: unknown; text: string }[];
  projects: { person: string; add: string[]; everywhere?: boolean }[];
}

export interface FleetPlan {
  origin: string;
  name?: string;
  parts: PlanPart[];
  findings: FleetFinding[];
  listed: ListedStep[];
  errors: number;
  warnings: number;
  /** What `applyFleet` writes. */
  work: Work;
}

type Table = Record<string, unknown>;

function lf(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, at) => item === b[at]);
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && [...a].sort().join('\u0000') === [...b].sort().join('\u0000');
}

/** A value as JSON with its keys in order, to compare two parsed TOML values. */
function canon(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const table = value as Table;
    return `{${Object.keys(table)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canon(table[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function listText(items: readonly string[]): string {
  return `[${items.join(', ')}]`;
}

/** Reads a file in your colony as text, or undefined when it isn't there. */
async function readOptional(file: string): Promise<string | undefined> {
  return existsSync(file) ? lf(await readTextFile(file)) : undefined;
}

/** Collects findings against a section, with the line of a key. */
class Findings {
  constructor(readonly all: FleetFinding[]) {}

  add(
    level: 'error' | 'warning',
    part: { section: string; lineOf: (key?: string) => number | undefined },
    key: string | undefined,
    what: string,
    fix: string,
  ): void {
    const line = part.lineOf(key);
    this.all.push({
      section: part.section,
      level,
      ...(line === undefined ? {} : { line }),
      ...(key === undefined ? {} : { key }),
      what,
      fix,
    });
  }

  /** An error an operation threw, as a finding. */
  caught(
    part: { section: string; lineOf: (key?: string) => number | undefined },
    key: string | undefined,
    error: unknown,
  ): void {
    if (!(error instanceof AppError)) throw error;
    this.add('error', part, key, error.message, error.fix ?? 'fix it and apply again');
  }
}

/** Edits `text` with each `[path, value]`; the problem a bad edit has is thrown. */
function edited(text: string, edits: readonly [string[], TomlEditValue][], file: string): string {
  let out = text;
  for (const [key, value] of edits) out = setTomlValue(out, key, value, file);
  return out;
}

/** A limit table's entries that differ from what `ref` holds now, or a finding for a bad one. */
async function limitChanges(
  env: FleetEnv,
  part: FleetPart<{ limits?: Table }>,
  name: string,
  ref: string,
  found: Findings,
  work: Work,
): Promise<string[]> {
  const asked = part.value.limits ?? {};
  const changes: string[] = [];
  if (Object.keys(asked).length === 0) return changes;
  const current = await currentLimits(env.ledger, ref);
  for (const [key, raw] of Object.entries(asked)) {
    try {
      checkKey(key, 'agent');
      const next = limitFromText(key, raw);
      const held = current.get(key);
      if (held !== undefined && sameLimit(key, held.value, next)) continue;
      changes.push(
        `limit ${key}: ${held ? limitText(key, held.value) : 'none'} -> ${limitText(key, next)}`,
      );
      work.limits.push({ name, key, value: raw, text: limitText(key, next) });
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      found.add(
        'error',
        part,
        `limits.${key}`,
        error.message,
        error.fix ?? 'use a limit key and value',
      );
    }
  }
  return changes;
}

/**
 * What changes about an agent's own effort, or undefined for nothing; null takes it away. One above
 * its `max_effort`, as it is after this apply, is a finding: none of its runs would start.
 */
async function effortChange(
  env: FleetEnv,
  part: FleetPart<{ effort?: Effort | null; limits?: Table }>,
  ref: string,
  now: Effort | undefined,
  found: Findings,
): Promise<{ value: Effort | null; change: string } | undefined> {
  const { effort: wanted, limits } = part.value;
  if (wanted === undefined || (wanted ?? undefined) === now) return undefined;
  if (wanted !== null) {
    const asked = limits?.['max_effort'];
    const held = (await heldLimits(env.ledger, ref)).filter(
      (limit) => asked === undefined || limit.on !== ref,
    );
    const why = effortAboveLimit(wanted, [...held, { key: 'max_effort', value: asked }]);
    if (why) {
      found.add(
        'error',
        part,
        'effort',
        why,
        `use a lower effort, or raise the limit: \`${COMMAND} limit set ${ref.slice(ref.indexOf(':') + 1)} max_effort ${wanted}\``,
      );
    }
  }
  return { value: wanted, change: `effort ${now ?? '(default)'} -> ${wanted ?? '(default)'}` };
}

/** A `fallback` as a change says it. */
const said = (value: string | readonly string[] | null | undefined): string =>
  value === null || value === undefined ? '(nothing)' : [value].flat().join(', ');

function personSpec(p: FleetPerson): PersonSpec {
  return {
    name: p.name,
    lane: p.lane,
    fallbacks: p.fallbacks ?? [],
    ...(p.fallback ? { fallback: p.fallback } : {}),
    abilities: p.abilities ?? [],
    projects: p.projects ?? [],
    everywhere: p.everywhere === true,
    ...(p.effort ? { effort: p.effort } : {}),
    ...(p.tools === undefined ? {} : { tools: p.tools }),
    limits: p.limits ?? {},
    texts: {
      ...(p.text === undefined ? {} : { 'person.md': p.text }),
      ...(p.rules === undefined ? {} : { 'rules.md': p.rules }),
    },
  };
}

function processSpec(p: FleetProcess): ProcessSpec {
  return {
    name: p.name,
    reportTo: p.reportTo,
    ...(p.mode === undefined ? {} : { mode: p.mode as 'once' }),
    ...(p.schedule === undefined ? {} : { schedule: p.schedule }),
    events: p.events ?? [],
    messages: p.messages === true,
    ...(p.lane === undefined ? {} : { lane: p.lane }),
    ...(p.tier === undefined ? {} : { tier: p.tier }),
    ...(p.effort ? { effort: p.effort } : {}),
    ...(p.fallback ? { fallback: p.fallback } : {}),
    abilities: p.abilities ?? [],
    ...(p.scope === undefined ? {} : { scope: p.scope }),
    ...(p.skipIf === undefined ? {} : { skipIf: p.skipIf }),
    skipArgs: p.skipArgs ?? {},
    limits: p.limits ?? {},
    grants: {
      credentials: p.credentials ?? [],
      sites: p.sites ?? [],
      ...(p.as === undefined ? {} : { as: p.as }),
    },
    ...(p.text === undefined ? {} : { text: p.text }),
  };
}

/** The reason a name can't be created: used by a retired agent, or by the other kind. */
async function nameRefusal(
  env: FleetEnv,
  kind: 'person' | 'process',
  name: string,
): Promise<{ what: string; fix: string } | undefined> {
  const bad = badName(name);
  if (bad) return { what: `can't name a ${kind} "${name}": ${bad}`, fix: 'pick another name' };
  const used = await env.ledger.agent(name);
  if (used === undefined) return undefined;
  if (used.retiredAt !== null) {
    return {
      what: `the name "${name}" was used by the ${used.kind} created ${used.createdAt.slice(0, 10)}, since retired`,
      fix: 'a retired name is never used again; pick another',
    };
  }
  if (used.kind !== kind) {
    return {
      what: `"${name}" is a ${used.kind} already, not a ${kind}`,
      fix: 'persons and processes share one namespace; pick another name',
    };
  }
  return undefined;
}

async function planPerson(
  env: FleetEnv,
  part: FleetPart<FleetPerson>,
  found: Findings,
  work: Work,
): Promise<PlanPart | undefined> {
  const p = part.value;
  if (typeof p.name !== 'string' || typeof p.lane !== 'string') return undefined;
  const refusal = await nameRefusal(env, 'person', p.name);
  if (refusal) {
    found.add('error', part, 'name', refusal.what, refusal.fix);
    return undefined;
  }
  const row = await env.ledger.agent(p.name);
  if (row === undefined) {
    if ((p.projects ?? []).length === 0 && p.everywhere !== true) {
      found.add(
        'error',
        part,
        undefined,
        `${p.name} works nowhere: it has no projects and isn't everywhere`,
        'give `projects = ["<project>"]` or `everywhere = true`',
      );
      return undefined;
    }
    try {
      work.persons.push(await preparePerson(env, personSpec(p)));
    } catch (error) {
      found.caught(part, undefined, error);
      return undefined;
    }
    return { kind: 'person', name: p.name, action: 'add', changes: [] };
  }

  const dir = agentDir(env.home, 'person', p.name);
  const tomlFile = path.join(dir, SETTINGS_FILES.person);
  const rel = `${AGENT_FOLDERS.person}/${p.name}`;
  const text = await readOptional(tomlFile);
  if (text === undefined) {
    found.add(
      'error',
      part,
      undefined,
      `${p.name}'s ${SETTINGS_FILES.person} isn't in ${rel}`,
      'restore its folder, or retire it and use another name',
    );
    return undefined;
  }
  let settings;
  try {
    settings = parsePersonToml(text, tomlFile);
  } catch (error) {
    found.caught(part, undefined, error);
    return undefined;
  }
  const changes: string[] = [];
  const edits: [string[], TomlEditValue][] = [];
  if (p.lane !== settings.default_lane) {
    edits.push([['default_lane'], p.lane]);
    changes.push(`lane ${settings.default_lane} -> ${p.lane}`);
  }
  const effort = await effortChange(env, part, row.ref, settings.effort, found);
  if (effort) {
    if (effort.value !== null) edits.push([['effort'], effort.value]);
    changes.push(effort.change);
  }
  if (p.fallbacks !== undefined && !sameList(p.fallbacks, settings.fallback_lanes)) {
    edits.push([['fallback_lanes'], p.fallbacks]);
    changes.push(`fallbacks ${listText(settings.fallback_lanes)} -> ${listText(p.fallbacks)}`);
  }
  const before = JSON.stringify(settings.fallback ?? null);
  const fallbackChange = p.fallback !== undefined && JSON.stringify(p.fallback) !== before;
  if (fallbackChange) {
    if (p.fallback !== null) edits.push([['fallback'], p.fallback!]);
    changes.push(`fallback ${said(settings.fallback)} -> ${said(p.fallback)}`);
  }
  if (p.abilities !== undefined && !sameSet(p.abilities, settings.abilities)) {
    edits.push([['abilities'], p.abilities]);
    changes.push(`abilities ${listText(settings.abilities)} -> ${listText(p.abilities)}`);
  }
  if (p.tools !== undefined && p.tools !== settings.tools) {
    edits.push([['tools'], p.tools]);
    changes.push(`tools ${settings.tools ?? '(default)'} -> ${p.tools}`);
  }
  const places = await personPlaces(env.home, p.name);
  const addProjects = (p.projects ?? []).filter((project) => !places.projects.includes(project));
  if (addProjects.length > 0) changes.push(`works in ${addProjects.join(', ')} too`);
  const everywhereNow = p.everywhere !== undefined && p.everywhere !== places.everywhere;
  if (everywhereNow) changes.push(`everywhere ${places.everywhere} -> ${p.everywhere}`);
  if (p.everywhere === false && places.projects.length + addProjects.length === 0) {
    found.add(
      'error',
      part,
      'everywhere',
      `${p.name} has no project, so it works everywhere`,
      'give `projects = [...]`, or remove `everywhere = false`',
    );
  }
  if (edits.length > 0 || addProjects.length > 0) {
    try {
      await checkPerson(
        env,
        {
          name: p.name,
          lane: p.lane,
          fallbacks: p.fallbacks ?? settings.fallback_lanes,
          abilities: p.abilities ?? settings.abilities,
          projects: addProjects,
        },
        undefined,
      );
    } catch (error) {
      found.caught(part, 'lane', error);
    }
  }
  if (edits.length > 0 || effort || fallbackChange) {
    try {
      let next = edited(text, edits, tomlFile);
      if (effort?.value === null) next = removeTomlValue(next, ['effort'], tomlFile);
      if (fallbackChange && p.fallback === null) {
        next = removeTomlValue(next, ['fallback'], tomlFile);
      }
      parsePersonToml(next, tomlFile);
      work.files.push({ rel: `${rel}/${SETTINGS_FILES.person}`, text: next });
    } catch (error) {
      found.caught(part, undefined, error);
    }
  }
  for (const [key, file, label] of [
    ['text', 'person.md', 'person.md'],
    ['rules', 'rules.md', 'rules.md'],
  ] as const) {
    const wanted = p[key];
    if (wanted === undefined) continue;
    const now = (await readOptional(path.join(dir, file))) ?? '';
    if (lf(wanted) === now) continue;
    work.files.push({ rel: `${rel}/${file}`, text: wanted });
    changes.push(`${label} changes`);
  }
  changes.push(...(await limitChanges(env, part, p.name, row.ref, found, work)));
  if (addProjects.length > 0 || everywhereNow) {
    work.projects.push({
      person: p.name,
      add: addProjects,
      ...(everywhereNow ? { everywhere: p.everywhere! } : {}),
    });
  }
  return {
    kind: 'person',
    name: p.name,
    action: changes.length === 0 ? 'same' : 'change',
    changes,
  };
}

async function planProcess(
  env: FleetEnv,
  part: FleetPart<FleetProcess>,
  found: Findings,
  work: Work,
): Promise<PlanPart | undefined> {
  const p = part.value;
  if (typeof p.name !== 'string' || typeof p.reportTo !== 'string') return undefined;
  const refusal = await nameRefusal(env, 'process', p.name);
  if (refusal) {
    found.add('error', part, 'name', refusal.what, refusal.fix);
    return undefined;
  }
  const row = await env.ledger.agent(p.name);
  if (row === undefined) {
    if (typeof p.text !== 'string') return undefined;
    try {
      work.processes.push(await prepareProcess(env, processSpec(p)));
    } catch (error) {
      found.caught(part, undefined, error);
      return undefined;
    }
    return { kind: 'process', name: p.name, action: 'add', changes: [] };
  }

  const dir = agentDir(env.home, 'process', p.name);
  const tomlFile = path.join(dir, SETTINGS_FILES.process);
  const rel = `${AGENT_FOLDERS.process}/${p.name}`;
  const text = await readOptional(tomlFile);
  if (text === undefined) {
    found.add(
      'error',
      part,
      undefined,
      `${p.name}'s ${SETTINGS_FILES.process} isn't in ${rel}`,
      'restore its folder, or retire it and use another name',
    );
    return undefined;
  }
  let settings;
  try {
    settings = parseProcessToml(text, tomlFile);
  } catch (error) {
    found.caught(part, undefined, error);
    return undefined;
  }
  const changes: string[] = [];
  const edits: [string[], TomlEditValue][] = [];
  const set = (key: string[], value: TomlEditValue, change: string): void => {
    edits.push([key, value]);
    changes.push(change);
  };
  if (p.mode !== undefined && p.mode !== settings.mode) {
    set(['mode'], p.mode, `mode ${settings.mode} -> ${p.mode}`);
  }
  if (p.reportTo !== settings.report_to) {
    set(['report_to'], p.reportTo, `report_to ${settings.report_to ?? '(none)'} -> ${p.reportTo}`);
  }
  if (p.schedule !== undefined && p.schedule !== settings.when?.schedule) {
    set(
      ['when', 'schedule'],
      p.schedule,
      `schedule ${settings.when?.schedule ?? '(none)'} -> ${p.schedule}`,
    );
  }
  if (p.events !== undefined && !sameSet(p.events, settings.when?.events ?? [])) {
    set(
      ['when', 'events'],
      p.events,
      `events ${listText(settings.when?.events ?? [])} -> ${listText(p.events)}`,
    );
  }
  if (p.messages !== undefined && p.messages !== (settings.when?.messages ?? false)) {
    set(
      ['when', 'messages'],
      p.messages,
      `messages ${settings.when?.messages ?? false} -> ${p.messages}`,
    );
  }
  if (p.lane !== undefined && p.lane !== settings.lane) {
    set(['lane'], p.lane, `lane ${settings.lane ?? settings.tier ?? '(none)'} -> ${p.lane}`);
  }
  if (p.tier !== undefined && p.tier !== settings.tier) {
    set(['tier'], p.tier, `tier ${settings.tier ?? settings.lane ?? '(none)'} -> ${p.tier}`);
  }
  const effort = await effortChange(env, part, row.ref, settings.effort, found);
  if (effort) {
    if (effort.value !== null) edits.push([['effort'], effort.value]);
    changes.push(effort.change);
  }
  const before = JSON.stringify(settings.fallback ?? null);
  const fallbackChange = p.fallback !== undefined && JSON.stringify(p.fallback) !== before;
  if (fallbackChange) {
    if (p.fallback !== null) edits.push([['fallback'], p.fallback!]);
    changes.push(`fallback ${said(settings.fallback)} -> ${said(p.fallback)}`);
  }
  if (p.abilities !== undefined && !sameSet(p.abilities, settings.abilities)) {
    set(
      ['abilities'],
      p.abilities,
      `abilities ${listText(settings.abilities)} -> ${listText(p.abilities)}`,
    );
  }
  if (p.scope !== undefined && p.scope !== settings.scope) {
    set(['scope'], p.scope, `scope ${settings.scope} -> ${p.scope}`);
  }
  if (p.skipIf !== undefined || p.skipArgs !== undefined) {
    const now = skipIfCheck(settings.skip_if);
    const alike =
      now !== undefined && now.check === p.skipIf && canon(now.args) === canon(p.skipArgs ?? {});
    if (!alike && p.skipIf !== undefined) {
      if (Object.keys(p.skipArgs ?? {}).length > 0 || Object.keys(now?.args ?? {}).length > 0) {
        found.add(
          'error',
          part,
          'skip_if',
          "changing a `skip_if` that has values isn't done by a fleet apply",
          `edit ${rel}/${SETTINGS_FILES.process} by hand, or leave \`skip_if\` out of the file`,
        );
      } else {
        set(['skip_if'], p.skipIf, `skip_if ${now?.check ?? '(none)'} -> ${p.skipIf}`);
      }
    }
  }
  if (p.credentials !== undefined || p.sites !== undefined || p.as !== undefined) {
    const holding = await holds(env.ledger, row.ref);
    const have = (kind: string): string[] =>
      holding.own.filter((grant) => grant.kind === kind).map((grant) => grant.name);
    if (
      (p.credentials !== undefined && !sameSet(p.credentials, have('credential'))) ||
      (p.sites !== undefined && !sameSet(p.sites, have('site'))) ||
      (p.as !== undefined && p.as !== holding.as?.name)
    ) {
      found.add(
        'warning',
        part,
        'credentials',
        `${p.name} already exists, and its credentials, sites and \`as\` differ from the file`,
        `a fleet apply doesn't change grants of an existing process: use \`${COMMAND} grant\` and \`${COMMAND} revoke\``,
      );
    }
  }
  if (edits.length > 0 || effort || fallbackChange) {
    try {
      const merged = { ...settings };
      const spec: ProcessSpec = {
        name: p.name,
        reportTo: p.reportTo,
        mode: (p.mode ?? merged.mode) as 'once',
        ...((p.schedule ?? merged.when?.schedule) === undefined
          ? {}
          : { schedule: (p.schedule ?? merged.when?.schedule)! }),
        events: p.events ?? merged.when?.events ?? [],
        messages: p.messages ?? merged.when?.messages ?? false,
        ...(p.tier !== undefined
          ? { tier: p.tier }
          : p.lane !== undefined
            ? { lane: p.lane }
            : merged.lane !== undefined
              ? { lane: merged.lane }
              : merged.tier !== undefined
                ? { tier: merged.tier }
                : {}),
        abilities: p.abilities ?? merged.abilities,
        scope: p.scope ?? merged.scope,
        ...((p.skipIf ?? skipIfCheck(merged.skip_if)?.check) === undefined
          ? {}
          : { skipIf: (p.skipIf ?? skipIfCheck(merged.skip_if)?.check)! }),
        skipArgs:
          p.skipIf === undefined ? (skipIfCheck(merged.skip_if)?.args ?? {}) : (p.skipArgs ?? {}),
        text: p.text ?? 'kept',
      };
      await checkProcess(env, spec);
      let next = edited(text, edits, tomlFile);
      // Naming a lane takes the tier out and the other way round, since a process has one of them.
      if (p.lane !== undefined && settings.tier !== undefined) {
        next = removeTomlValue(next, ['tier'], tomlFile);
      }
      if (p.tier !== undefined && settings.lane !== undefined) {
        next = removeTomlValue(next, ['lane'], tomlFile);
      }
      if (effort?.value === null) next = removeTomlValue(next, ['effort'], tomlFile);
      if (fallbackChange && p.fallback === null) {
        next = removeTomlValue(next, ['fallback'], tomlFile);
      }
      parseProcessToml(next, tomlFile);
      work.files.push({ rel: `${rel}/${SETTINGS_FILES.process}`, text: next });
    } catch (error) {
      found.caught(part, undefined, error);
    }
  }
  if (p.text !== undefined) {
    const now = (await readOptional(path.join(dir, PROCESS_FLOW))) ?? '';
    if (lf(p.text) !== now) {
      work.files.push({ rel: `${rel}/${PROCESS_FLOW}`, text: p.text });
      changes.push(`${PROCESS_FLOW} changes`);
    }
  }
  changes.push(...(await limitChanges(env, part, p.name, row.ref, found, work)));
  return {
    kind: 'process',
    name: p.name,
    action: changes.length === 0 ? 'same' : 'change',
    changes,
  };
}

/** A flow file's values without its `name` key: a flow is named by its file, whatever the key says. */
function flowValue(table: Table): Table {
  const rest = { ...table };
  delete rest['name'];
  return rest;
}

/** A shared fleet may name a model you don't have, so here that is only a warning. */
function asShared(findings: Finding[]): Finding[] {
  const models = unknownModels(findings);
  return findings.map((one) => (models.includes(one) ? { ...one, level: 'warning' } : one));
}

async function planFlows(
  env: FleetEnv,
  file: FleetFile,
  found: Findings,
  work: Work,
  listed: ListedStep[],
): Promise<PlanPart[]> {
  const parts: PlanPart[] = [];
  const agents = (await env.ledger.agents()).filter((agent) => agent.retiredAt === null);
  const known: Known = {
    persons: [
      ...new Set([
        ...agents.filter((a) => a.kind === 'person').map((a) => a.name),
        ...file.persons.map((part) => part.value.name).filter((n) => typeof n === 'string'),
      ]),
    ],
    processes: [
      ...new Set([
        ...agents.filter((a) => a.kind === 'process').map((a) => a.name),
        ...file.processes.map((part) => part.value.name).filter((n) => typeof n === 'string'),
      ]),
    ],
    lanes: Object.keys(env.lanes.lanes),
  };
  const seen = new Set<string>();
  for (const flow of file.flows) {
    const part = { section: flow.section, lineOf: () => flow.line };
    const bad = badName(flow.name);
    if (bad) {
      found.add(
        'error',
        { ...part, lineOf: (key) => flow.lines.lineOf('flow', key) },
        'name',
        `can't name a flow "${flow.name}": ${bad}`,
        'pick another name',
      );
      continue;
    }
    if (seen.has(flow.name)) {
      found.add(
        'error',
        part,
        'name',
        `the flow name "${flow.name}" is used twice`,
        'give each flow its own name',
      );
      continue;
    }
    seen.add(flow.name);
    const script = flow.table['script'];
    if (script !== undefined) {
      if (typeof script !== 'string' || flow.table['step'] !== undefined) {
        found.add(
          'error',
          part,
          'script',
          'a flow is either a script, as text, or has steps',
          "keep one: `script = '''…'''`, or [[flow.step]]",
        );
        continue;
      }
      for (const finding of asShared(checkScript(script, `${flow.name}.js`, known)))
        found.all.push({ ...finding, section: flow.section });
      // What it runs is only known while it runs, so all of it is to be looked at.
      listed.push({ section: flow.section, step: 'script', what: 'cmd', text: script });
      const at = `${FLOWS_FOLDER}/${flow.name}.js`;
      const now = await readOptional(path.join(env.home, ...at.split('/')));
      const steps = await readOptional(path.join(env.home, FLOWS_FOLDER, `${flow.name}.toml`));
      if (steps !== undefined) {
        found.add(
          'error',
          part,
          'script',
          `the colony has a flow ${flow.name} made of steps already`,
          'give this one another name',
        );
        continue;
      }
      const same = now?.trimEnd() === script.trimEnd();
      if (!same) work.files.push({ rel: at, text: script });
      parts.push({
        kind: 'flow',
        name: flow.name,
        action: now === undefined ? 'add' : same ? 'same' : 'change',
        changes: now === undefined || same ? [] : ['another script'],
      });
      continue;
    }
    if (existsSync(path.join(env.home, FLOWS_FOLDER, `${flow.name}.js`))) {
      found.add(
        'error',
        part,
        'name',
        `the colony has a flow ${flow.name} written as a script already`,
        'give this one another name',
      );
      continue;
    }
    const parsed = parseFlowValue(flow.table, `${file.origin} (${flow.section})`, flow.lines);
    for (const finding of asShared(checkFlow(parsed, known)))
      found.all.push({ ...finding, section: flow.section });
    for (const step of parsed.steps) {
      const line = parsed.lineOf(step.index);
      if (typeof step.raw['cmd'] === 'string') {
        listed.push({
          section: flow.section,
          step: step.id,
          ...(line === undefined ? {} : { line }),
          what: 'cmd',
          text: step.raw['cmd'],
        });
      }
      const tools = levelOfTools(step.raw['tools']);
      if (tools === 'full' || tools === 'shell') {
        listed.push({
          section: flow.section,
          step: step.id,
          ...(line === undefined ? {} : { line }),
          what: `tools-${tools}`,
          text: `tools = "${tools}"`,
        });
      }
    }
    const rel = `${FLOWS_FOLDER}/${flow.name}.toml`;
    const existing = await readOptional(path.join(env.home, ...rel.split('/')));
    let action: PlanPart['action'] = 'add';
    const changes: string[] = [];
    if (existing !== undefined) {
      let now: Table = {};
      try {
        now = parse(existing);
      } catch {
        // A flow file that doesn't read is replaced.
      }
      action = canon(flowValue(now)) === canon(flowValue(flow.table)) ? 'same' : 'change';
      if (action === 'change') {
        const steps = (value: Table): number =>
          Array.isArray(value['step']) ? value['step'].length : 0;
        changes.push(`${steps(now)} step(s) -> ${steps(flow.table)} step(s), and other keys`);
      }
    }
    if (action !== 'same') work.files.push({ rel, text: stringify(flow.table) });
    parts.push({ kind: 'flow', name: flow.name, action, changes });
  }
  return parts;
}

async function planSettings(
  env: FleetEnv,
  file: FleetFile,
  found: Findings,
  work: Work,
): Promise<PlanPart | undefined> {
  const part = file.settings;
  if (part === undefined) return undefined;
  const problems = settingsProblems(part.value);
  for (const problem of problems) {
    const close =
      problem.known === undefined
        ? undefined
        : nearest(problem.path.split('.').pop() ?? '', problem.known);
    found.add(
      'error',
      part,
      problem.path,
      problem.what,
      close === undefined ? 'see the settings file for its keys' : `did you mean \`${close}\`?`,
    );
  }
  if (problems.length > 0) return undefined;
  const target = path.join(env.home, SETTINGS_FILE);
  const current = (await readOptional(target)) ?? '';
  let merged;
  try {
    merged = mergeSettings(current, part.value);
  } catch (error) {
    found.caught(part, undefined, error);
    return undefined;
  }
  for (const problem of merged.problems) {
    found.add(
      'error',
      part,
      problem.path,
      `the merged ${SETTINGS_FILE} isn't valid: ${problem.path} ${problem.what}`,
      'fix the value',
    );
  }
  if (merged.problems.length > 0) return undefined;
  if (merged.same) return { kind: 'settings', name: SETTINGS_FILE, action: 'same', changes: [] };
  work.files.push({ rel: SETTINGS_FILE, text: merged.text });
  return {
    kind: 'settings',
    name: SETTINGS_FILE,
    action: 'change',
    changes: merged.changes.map((one) => `${one.path} ${one.from ?? '(default)'} -> ${one.to}`),
  };
}

/**
 * Checks a fleet file and compares it with your colony: what each part does (add, change or
 * same), the cmd and full-tools steps to look at, and every finding. Writes nothing.
 */
export async function planFleet(env: FleetEnv, file: FleetFile): Promise<FleetPlan> {
  const all: FleetFinding[] = [...file.findings];
  const found = new Findings(all);
  const work: Work = { persons: [], processes: [], files: [], limits: [], projects: [] };
  const listed: ListedStep[] = [];
  const parts: PlanPart[] = [];
  await declareLoadedKeys(env.loader);
  for (const part of file.persons) {
    const planned = await planPerson(env, part, found, work);
    if (planned) parts.push(planned);
  }
  // A process may report to or run as a person this fleet adds.
  const adding = new Set(work.persons.map((one) => one.spec.name));
  const processEnv: FleetEnv = { ...env, adding };
  for (const part of file.processes) {
    const planned = await planProcess(processEnv, part, found, work);
    if (planned) parts.push(planned);
  }
  parts.push(...(await planFlows(env, file, found, work, listed)));
  const settings = await planSettings(env, file, found, work);
  if (settings) parts.push(settings);
  const counts = summary(all);
  return {
    origin: file.origin,
    ...(file.name === undefined ? {} : { name: file.name }),
    parts,
    findings: all,
    listed,
    errors: counts.errors,
    warnings: counts.warnings,
    work,
  };
}

/** What `applyFleet` did. */
export interface FleetApplied {
  added: string[];
  changed: string[];
  same: string[];
  /** Files written, from your colony. */
  wrote: string[];
  /** Limits changed, as `<name> <key>`. */
  limits: string[];
  recorded: RecordedFile[];
}

/** Puts the files moved so far back, and removes what the apply made new. */
function putBack(
  home: string,
  moved: readonly { abs: string; before: Buffer | undefined }[],
  made: readonly string[],
): void {
  for (const one of [...moved].reverse()) {
    try {
      if (one.before === undefined) rmSync(one.abs, { force: true });
      else writeFileSync(one.abs, one.before);
    } catch {
      // Keep putting the others back.
    }
  }
  for (const rel of made)
    rmSync(path.join(home, ...rel.split('/')), { recursive: true, force: true });
}

/**
 * Writes a plan with no error (P24 point 12): everything is staged first, the new rows go in one
 * ledger write, then the staged files move into place and are recorded in file history. When a
 * move fails, the files moved so far are put back, and the message says the rows stand. `copied`
 * is where the parts came from: recorded with every new person, process and flow version.
 */
export async function applyFleet(
  env: FleetEnv,
  plan: FleetPlan,
  copied?: { from: string; hash: string },
): Promise<FleetApplied> {
  if (plan.errors > 0) {
    throw new RefusedError(`${plan.errors} error(s) in the fleet: nothing was written`, {
      fix: `fix them and apply again; \`${COMMAND} fleet apply -f <file> --dry-run\` lists them`,
    });
  }
  const { work } = plan;
  const stage = path.join(env.home, 'runs', `${STAGE_PREFIX}${randomBytes(4).toString('hex')}`);
  const rowsFor = [
    ...work.persons.map((one) => ({ kind: 'person' as const, spec: one.spec, prepared: one })),
    ...work.processes.map((one) => ({ kind: 'process' as const, spec: one.spec, prepared: one })),
  ];
  const names = rowsFor.map((one) => `${one.kind} ${one.spec.name}`);
  const staged: string[] = [];
  const folders: string[] = [];
  const stagedAt = (rel: string): string => path.join(stage, ...rel.split('/'));
  const result: FleetApplied = {
    added: plan.parts
      .filter((part) => part.action === 'add')
      .map((part) => `${part.kind} ${part.name}`),
    changed: plan.parts
      .filter((part) => part.action === 'change')
      .map((part) => `${part.kind} ${part.name}`),
    same: plan.parts
      .filter((part) => part.action === 'same')
      .map((part) => `${part.kind} ${part.name}`),
    wrote: [],
    limits: [],
    recorded: [],
  };
  let rowsWritten = false;
  const moved: { abs: string; before: Buffer | undefined }[] = [];
  const made: string[] = [];
  try {
    mkdirSync(stage, { recursive: true });
    for (const file of work.files) {
      await writeTextFile(stagedAt(file.rel), file.text);
      staged.push(file.rel);
    }
    // Each new agent's files, with empty readable copies for now; the real ones follow its rows.
    for (const one of rowsFor) {
      const rel = `${AGENT_FOLDERS[one.kind]}/${one.spec.name}`;
      const wrote: string[] = [];
      if (one.prepared.kind === 'person') {
        await fillPerson(one.prepared, stage, rel, wrote, folders, NO_COPIES);
      } else await fillProcess(one.prepared, stage, rel, wrote, NO_COPIES);
      staged.push(...wrote);
      made.push(rel);
    }
    if (rowsFor.length > 0) {
      const rows = await env.ledger.addAgents(
        rowsFor.map((one) => {
          const source = copied ?? one.prepared.copied;
          return {
            kind: one.kind,
            name: one.spec.name,
            ...(source ? { copied: { from: source.from, hash: source.hash } } : {}),
          };
        }),
      );
      rowsWritten = true;
      for (const [at, one] of rowsFor.entries()) {
        const lines = await recordStart(env, rows[at]!, one.prepared.starting, one.prepared.grants);
        const rel = `${AGENT_FOLDERS[one.kind]}/${one.spec.name}/${SETTINGS_FILES[one.kind]}`;
        const text =
          one.prepared.kind === 'person'
            ? personToml(one.prepared.spec, lines)
            : processToml(one.prepared.spec, lines);
        await writeTextFile(stagedAt(rel), text);
      }
    }
    result.recorded = await writeRecorded(env.ledger, env.home, async () => {
      try {
        for (const folder of folders)
          mkdirSync(path.join(env.home, ...folder.split('/')), { recursive: true });
        for (const rel of staged) {
          const abs = path.join(env.home, ...rel.split('/'));
          const before = existsSync(abs) ? readFileSync(abs) : undefined;
          mkdirSync(path.dirname(abs), { recursive: true });
          await renameWithRetry(stagedAt(rel), abs);
          moved.push({ abs, before });
        }
      } catch (error) {
        putBack(env.home, moved, made);
        throw error;
      }
      return staged;
    });
    result.wrote = staged;
  } catch (error) {
    if (!rowsWritten) throw error;
    const why = error instanceof Error ? error.message : String(error);
    throw new AppError(
      `the fleet wasn't written completely: ${why}. The files moved so far were put back, but the ledger rows stand for ${names.join(', ')}`,
      {
        fix: `retire them with \`${COMMAND} retire <name>\` and apply again under other names`,
        cause: error,
      },
    );
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }

  // What the ledger holds apart from files: projects, everywhere and limits of existing parts.
  try {
    if (copied) await recordFlowsFrom(env, plan, copied.from);
    for (const one of work.projects) {
      for (const project of one.add)
        await addPersonProject(env.ledger, env.home, one.person, project);
      if (one.everywhere !== undefined) {
        await setPersonEverywhere(env.ledger, env.home, one.person, one.everywhere);
      }
    }
    for (const one of work.limits) {
      const changed = await changeLimit(
        { ledger: env.ledger, home: env.home, confirm: env.confirm },
        { name: one.name, key: one.key, value: one.value, text: one.text },
      );
      if (changed.same !== true) result.limits.push(`${one.name} ${one.key}`);
      result.recorded.push(...changed.recorded);
    }
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    throw new AppError(
      `the fleet's files and rows are written, but a project or limit change stopped: ${why}`,
      {
        fix: 'nothing is rolled back; fix the cause and apply the file again, which changes only what differs',
        cause: error,
      },
    );
  }
  return result;
}

/** Records each new flow's version, as its file now holds it, with where it came from. */
async function recordFlowsFrom(env: FleetEnv, plan: FleetPlan, from: string): Promise<void> {
  for (const part of plan.parts) {
    if (part.kind !== 'flow' || part.action !== 'add') continue;
    const file = plan.work.files.find((one) =>
      [`${FLOWS_FOLDER}/${part.name}.toml`, `${FLOWS_FOLDER}/${part.name}.js`].includes(one.rel),
    );
    if (!file) continue;
    await env.ledger.recordFlowVersion(
      part.name,
      flowVersionHash(file.text),
      file.text,
      true,
      from,
    );
  }
}

/** The plan in words: each part, the steps to look at, then every finding with its fix. */
export function planLines(plan: FleetPlan): string[] {
  const out: string[] = [];
  out.push(`fleet ${plan.name ?? '(unnamed)'}, from ${plan.origin}:`);
  const word = { add: 'add   ', change: 'change', same: 'same  ' } as const;
  for (const part of plan.parts) {
    out.push(`  ${word[part.action]} ${part.kind} ${part.name}`);
    for (const change of part.changes) out.push(`           ${change}`);
  }
  if (plan.parts.length === 0) out.push('  (no parts)');
  const cmds = plan.listed.filter((one) => one.what === 'cmd');
  const full = plan.listed.filter((one) => one.what === 'tools-full');
  const where = (one: ListedStep): string =>
    `${one.section}, step ${one.step}${one.line === undefined ? '' : `, line ${one.line}`}`;
  if (cmds.length > 0) {
    out.push('', 'steps that run a command (listed, never blocked):');
    for (const one of cmds) {
      const lines = markedLines(one.text);
      if (lines.length === 1) out.push(`  ${where(one)}: ${one.text.trimEnd()}`);
      else out.push(`  ${where(one)}:`, ...lines.map((line) => `    ${line}`));
    }
  }
  if (full.length > 0) {
    out.push('', "steps with all the tool's own tools (listed, never blocked):");
    for (const one of full) out.push(`  ${where(one)}`);
  }
  const bySection = new Map<string, FleetFinding[]>();
  for (const finding of plan.findings) {
    const list = bySection.get(finding.section) ?? [];
    list.push(finding);
    bySection.set(finding.section, list);
  }
  if (bySection.size > 0) {
    out.push('');
    for (const [section, list] of bySection) {
      out.push(`${section}:`);
      for (const finding of list) {
        const at = [
          finding.line === undefined ? undefined : `line ${finding.line}`,
          finding.step === undefined ? undefined : `step ${finding.step}`,
          finding.key === undefined ? undefined : `key ${finding.key}`,
        ]
          .filter((one) => one !== undefined)
          .join(', ');
        out.push(`  ${finding.level}${at === '' ? '' : ` (${at})`}: ${finding.what}`);
        out.push(`    fix: ${finding.fix}`);
      }
    }
  }
  out.push(
    '',
    plan.errors === 0
      ? `no errors${plan.warnings > 0 ? `, ${plan.warnings} warning(s)` : ''}: it can be applied`
      : `${plan.errors} error(s)${plan.warnings > 0 ? `, ${plan.warnings} warning(s)` : ''}: nothing would be written`,
  );
  // The names, values and commands are the file's: none may hide or move what the preview shows.
  return out.map(visibleText);
}

/** The plan as fields, for `--json`. */
export function planJson(plan: FleetPlan): Record<string, unknown> {
  return {
    name: plan.name ?? null,
    origin: plan.origin,
    parts: plan.parts,
    steps: plan.listed.filter((one) => one.what !== 'tools-shell'),
    findings: plan.findings,
    errors: plan.errors,
    warnings: plan.warnings,
  };
}
