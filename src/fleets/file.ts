// Reads a fleet file (P24 point 11): one TOML file with a name, `[[person]]`, `[[process]]`,
// `[[flow]]` (with `[[flow.step]]`) and `[settings]` sections. The values come from the TOML
// parser, the lines from a light scan of the source, so every finding says which section and line
// it's about and how to fix it. Nothing here touches your colony.
import { parse, TomlError } from 'smol-toml';
import { TOOL_LEVELS, type ToolLevel } from '../adapters/contract.js';
import { PROCESS_MODES } from '../agents/files.js';
import { nearest } from '../files/nearest.js';
import { EFFORTS, isEffort, type Effort } from '../lanes/effort.js';
import { scanFlowLines, type LineSource } from '../flows/parse.js';
import type { Finding } from '../flows/schema.js';
import type { SettingsTable } from '../settings/fleet.js';

/** A problem found in a fleet file, with the section it's in. */
export interface FleetFinding extends Finding {
  /** `file`, `person coder`, `process nightly`, `flow plan-build-review`, `settings`... */
  section: string;
}

type Table = Record<string, unknown>;

export interface FleetPerson {
  name: string;
  lane: string;
  /** Its own effort (P69); null takes it away, which only `person set --no-effort` asks for. */
  effort?: Effort | null;
  fallbacks?: string[];
  /** A group, `"none"` or models; null takes it away, which only `person set` asks for. */
  fallback?: string | string[] | null;
  abilities?: string[];
  projects?: string[];
  everywhere?: boolean;
  limits?: Table;
  tools?: ToolLevel;
  /** `person.md`. */
  text?: string;
  /** `rules.md`. */
  rules?: string;
}

export interface FleetProcess {
  name: string;
  reportTo: string;
  mode?: string;
  schedule?: string;
  events?: string[];
  messages?: boolean;
  lane?: string;
  tier?: string;
  fallback?: string | string[] | null;
  /** Its own effort (P69); null takes it away, which only `process set --no-effort` asks for. */
  effort?: Effort | null;
  abilities?: string[];
  scope?: string;
  skipIf?: string;
  skipArgs?: Table;
  limits?: Table;
  credentials?: string[];
  sites?: string[];
  as?: string;
  /** `process.md`. */
  text?: string;
}

/** One section of a fleet file with its place in the source. */
export interface FleetPart<T> {
  value: T;
  /** The section's words for findings: `person coder`. */
  section: string;
  /** The line of its header. */
  line?: number;
  /** The line of a key (a dotted path for a key of a sub-table), else the header's. */
  lineOf: (key?: string) => number | undefined;
}

export interface FleetFlow {
  name: string;
  /** The flow as its file holds it: its keys and `step`. */
  table: Table;
  section: string;
  line?: number;
  /** The flow's lines, for `parseFlowValue`. */
  lines: LineSource;
}

export interface FleetFile {
  /** Where it was read from, for messages. */
  origin: string;
  name?: string;
  persons: FleetPart<FleetPerson>[];
  processes: FleetPart<FleetProcess>[];
  flows: FleetFlow[];
  settings?: FleetPart<SettingsTable>;
  /** Everything wrong with the file itself; none when it reads cleanly. */
  findings: FleetFinding[];
}

const KEY_PATTERN = /^\s*("[^"]*"|'[^']*'|[A-Za-z0-9_-]+)\s*(?:\.|=)/;
const HEADER_PATTERN = /^\s*(\[\[?)\s*([^\]]*?)\s*\]\]?\s*(?:#.*)?$/;

interface Block {
  header: number;
  keys: Map<string, number>;
}

interface Scan {
  keys: Map<string, number>;
  person: Block[];
  process: Block[];
  rule: number[];
  settings?: Block;
}

function bareKey(text: string): string {
  return text.startsWith('"') || text.startsWith("'") ? text.slice(1, -1) : text;
}

/** The lines of the file's top keys, its person and process blocks, its rules and its settings. */
function scanFleetLines(source: string): Scan {
  const scan: Scan = { keys: new Map(), person: [], process: [], rule: [] };
  let block: Block | undefined;
  let prefix = '';
  let top = true;
  let multiline: string | undefined;
  const lines = source.split(/\r?\n/);
  for (let at = 0; at < lines.length; at += 1) {
    const text = lines[at] ?? '';
    const number = at + 1;
    if (multiline !== undefined) {
      if (text.includes(multiline)) multiline = undefined;
      continue;
    }
    const header = HEADER_PATTERN.exec(text);
    if (header !== null) {
      top = false;
      const parts = (header[2] ?? '').split('.').map((part) => bareKey(part.trim()));
      const [table, ...rest] = parts;
      prefix = rest.join('.');
      block = undefined;
      if (header[1] === '[[' && rest.length === 0 && (table === 'person' || table === 'process')) {
        block = { header: number, keys: new Map() };
        scan[table].push(block);
      } else if (header[1] === '[[' && rest.length === 0 && table === 'rule') {
        scan.rule.push(number);
      } else if (header[1] === '[' && table === 'settings') {
        if (scan.settings === undefined) scan.settings = { header: number, keys: new Map() };
        block = scan.settings;
        if (prefix !== '' && !block.keys.has(prefix)) block.keys.set(prefix, number);
      } else if (header[1] === '[' && (table === 'person' || table === 'process')) {
        block = scan[table][scan[table].length - 1];
        if (block !== undefined && !block.keys.has(prefix)) block.keys.set(prefix, number);
      }
      continue;
    }
    const match = KEY_PATTERN.exec(text);
    if (match === null) continue;
    const key = bareKey(match[1] ?? '');
    const target = top ? scan.keys : block?.keys;
    const path = top || prefix === '' ? key : `${prefix}.${key}`;
    if (target !== undefined && !target.has(path)) target.set(path, number);
    for (const quote of ['"""', "'''"]) {
      const first = text.indexOf(quote);
      if (first !== -1 && text.indexOf(quote, first + 3) === -1) multiline = quote;
    }
  }
  return scan;
}

type Kind = 'string' | 'strings' | 'string or strings' | 'boolean' | 'table';

/** The keys of a person section, with the type each takes and its name in `FleetPerson`. */
const PERSON_KEYS: Record<string, [Kind, string]> = {
  name: ['string', 'name'],
  lane: ['string', 'lane'],
  effort: ['string', 'effort'],
  fallbacks: ['strings', 'fallbacks'],
  fallback: ['string or strings', 'fallback'],
  abilities: ['strings', 'abilities'],
  projects: ['strings', 'projects'],
  everywhere: ['boolean', 'everywhere'],
  limits: ['table', 'limits'],
  tools: ['string', 'tools'],
  text: ['string', 'text'],
  rules: ['string', 'rules'],
};

/** The keys of a process section: `create process`'s options, plus its text. */
const PROCESS_KEYS: Record<string, [Kind, string]> = {
  name: ['string', 'name'],
  report_to: ['string', 'reportTo'],
  mode: ['string', 'mode'],
  schedule: ['string', 'schedule'],
  events: ['strings', 'events'],
  messages: ['boolean', 'messages'],
  lane: ['string', 'lane'],
  tier: ['string', 'tier'],
  fallback: ['string or strings', 'fallback'],
  effort: ['string', 'effort'],
  abilities: ['strings', 'abilities'],
  scope: ['string', 'scope'],
  skip_if: ['string', 'skipIf'],
  skip_args: ['table', 'skipArgs'],
  limits: ['table', 'limits'],
  credentials: ['strings', 'credentials'],
  sites: ['strings', 'sites'],
  as: ['string', 'as'],
  text: ['string', 'text'],
};

/** The keys a person or process section may have, for `fleet` help and fixes. */
export const FLEET_KEYS = {
  top: ['name', 'person', 'process', 'flow', 'settings'],
  person: Object.keys(PERSON_KEYS),
  process: Object.keys(PROCESS_KEYS),
};

function isTable(value: unknown): value is Table {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function matches(kind: Kind, value: unknown): boolean {
  switch (kind) {
    case 'string':
      return typeof value === 'string';
    case 'strings':
      return Array.isArray(value) && value.every((item) => typeof item === 'string');
    case 'string or strings':
      return typeof value === 'string' || matches('strings', value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'table':
      return isTable(value);
  }
}

const KIND_WORDS: Record<Kind, string> = {
  string: 'text',
  strings: 'a list of text',
  'string or strings': 'text or a list of text',
  boolean: 'true or false',
  table: 'a table',
};

/** Reads one `[[person]]` or `[[process]]` table against its key table. */
function readEntry(
  value: unknown,
  keys: Record<string, [Kind, string]>,
  at: Block | undefined,
  section: string,
  findings: FleetFinding[],
): Table {
  const out: Table = {};
  const table = isTable(value) ? value : {};
  const line = (key: string): number | undefined => at?.keys.get(key) ?? at?.header;
  const known = Object.keys(keys);
  for (const [key, raw] of Object.entries(table)) {
    const def = keys[key];
    if (def === undefined) {
      const close = nearest(key, known);
      findings.push({
        section,
        level: 'error',
        ...(line(key) === undefined ? {} : { line: line(key)! }),
        key,
        what: `\`${key}\` isn't a key of a ${section.split(' ')[0]}`,
        fix: close === undefined ? `use one of ${known.join(', ')}` : `did you mean \`${close}\`?`,
      });
      continue;
    }
    if (!matches(def[0], raw)) {
      findings.push({
        section,
        level: 'error',
        ...(line(key) === undefined ? {} : { line: line(key)! }),
        key,
        what: `\`${key}\` must be ${KIND_WORDS[def[0]]}`,
        fix: `write \`${key}\` as ${KIND_WORDS[def[0]]}`,
      });
      continue;
    }
    out[def[1]] = raw;
  }
  return out;
}

/** What a section lacks, as findings. */
function need(
  findings: FleetFinding[],
  section: string,
  line: number | undefined,
  has: boolean,
  key: string,
  fix: string,
): void {
  if (has) return;
  findings.push({
    section,
    level: 'error',
    ...(line === undefined ? {} : { line }),
    key,
    what: `\`${key}\` is missing`,
    fix,
  });
}

/** A finding for an `effort` that is no level. */
function checkEffortLevel(
  findings: FleetFinding[],
  section: string,
  line: number | undefined,
  value: unknown,
): void {
  if (value === undefined || isEffort(value)) return;
  findings.push({
    section,
    level: 'error',
    ...(line === undefined ? {} : { line }),
    key: 'effort',
    what: `\`effort\` must be one of ${EFFORTS.join(', ')}`,
    fix: `use one of ${EFFORTS.join(', ')}`,
  });
}

/** Parses a fleet file's text; a TOML syntax error comes back as a finding with its line. */
export function parseFleet(source: string, origin: string): FleetFile {
  const file: FleetFile = { origin, persons: [], processes: [], flows: [], findings: [] };
  const findings = file.findings;
  let value: Table;
  try {
    value = parse(source);
  } catch (error) {
    if (!(error instanceof TomlError)) throw error;
    const detail = (error.message.split('\n')[0] ?? '').replace(/^Invalid TOML document: /, '');
    findings.push({
      section: 'file',
      level: 'error',
      line: error.line,
      what: `the file isn't valid TOML: ${detail}`,
      fix: `fix the syntax at line ${error.line}, column ${error.column}`,
    });
    return file;
  }
  const scan = scanFleetLines(source);

  for (const key of Object.keys(value)) {
    if (!FLEET_KEYS.top.includes(key) && key !== 'rule') {
      const close = nearest(key, FLEET_KEYS.top);
      findings.push({
        section: 'file',
        level: 'error',
        ...(scan.keys.get(key) === undefined ? {} : { line: scan.keys.get(key)! }),
        key,
        what: `\`${key}\` isn't a key of a fleet file`,
        fix:
          close === undefined
            ? `use one of ${FLEET_KEYS.top.join(', ')}`
            : `did you mean \`${close}\`?`,
      });
    }
  }
  if (value['name'] !== undefined) {
    if (typeof value['name'] === 'string') file.name = value['name'];
    else {
      findings.push({
        section: 'file',
        level: 'error',
        ...(scan.keys.get('name') === undefined ? {} : { line: scan.keys.get('name')! }),
        key: 'name',
        what: "the fleet's `name` must be text",
        fix: 'write it as `name = "my-fleet"`',
      });
    }
  }
  const rules = value['rule'];
  if (rules !== undefined) {
    const count = Array.isArray(rules) ? rules.length : 1;
    for (let at = 0; at < count; at += 1) {
      const line = scan.rule[at];
      findings.push({
        section: 'rule',
        level: 'error',
        ...(line === undefined ? {} : { line }),
        what: 'rules come with a later version',
        fix: 'remove the `[[rule]]` section',
      });
    }
  }

  const sections = (name: string): unknown[] => {
    const raw = value[name];
    if (raw === undefined) return [];
    if (Array.isArray(raw)) return raw;
    findings.push({
      section: 'file',
      level: 'error',
      what: `\`${name}\` must be a list of sections`,
      fix: `write each as its own \`[[${name}]]\` header`,
    });
    return [];
  };
  const seen = new Map<string, string>();
  const claim = (section: string, name: string, line: number | undefined): void => {
    const earlier = seen.get(name);
    if (earlier !== undefined) {
      findings.push({
        section,
        level: 'error',
        ...(line === undefined ? {} : { line }),
        key: 'name',
        what: `the name "${name}" is used twice (also by ${earlier})`,
        fix: 'persons and processes share one namespace; give each its own name',
      });
    } else seen.set(name, section);
  };

  sections('person').forEach((raw, index) => {
    const at = scan.person[index];
    const name = isTable(raw) && typeof raw['name'] === 'string' ? raw['name'] : `#${index + 1}`;
    const section = `person ${name}`;
    const entry = readEntry(raw, PERSON_KEYS, at, section, findings) as unknown as FleetPerson;
    const lineOf = (key?: string): number | undefined =>
      key === undefined ? at?.header : (at?.keys.get(key) ?? at?.header);
    need(findings, section, at?.header, typeof entry.name === 'string', 'name', 'give it a name');
    need(
      findings,
      section,
      at?.header,
      typeof entry.lane === 'string',
      'lane',
      'give its lane, e.g. `lane = "claude-code/sonnet"`',
    );
    checkEffortLevel(findings, section, lineOf('effort'), entry.effort);
    if (entry.tools !== undefined && !(TOOL_LEVELS as readonly string[]).includes(entry.tools)) {
      findings.push({
        section,
        level: 'error',
        ...(lineOf('tools') === undefined ? {} : { line: lineOf('tools')! }),
        key: 'tools',
        what: `\`tools\` must be one of ${TOOL_LEVELS.join(', ')}`,
        fix: `use one of ${TOOL_LEVELS.join(', ')}`,
      });
    }
    if (typeof entry.name === 'string') claim(section, entry.name, lineOf('name'));
    file.persons.push({ value: entry, section, ...(at ? { line: at.header } : {}), lineOf });
  });

  sections('process').forEach((raw, index) => {
    const at = scan.process[index];
    const name = isTable(raw) && typeof raw['name'] === 'string' ? raw['name'] : `#${index + 1}`;
    const section = `process ${name}`;
    const entry = readEntry(raw, PROCESS_KEYS, at, section, findings) as unknown as FleetProcess;
    const lineOf = (key?: string): number | undefined =>
      key === undefined ? at?.header : (at?.keys.get(key) ?? at?.header);
    need(findings, section, at?.header, typeof entry.name === 'string', 'name', 'give it a name');
    need(
      findings,
      section,
      at?.header,
      typeof entry.reportTo === 'string',
      'report_to',
      'say who gets its reports: `report_to = "you"` or a person',
    );
    need(
      findings,
      section,
      at?.header,
      typeof entry.text === 'string' && entry.text.trim() !== '',
      'text',
      "write its flow (process.md) as `text = '''...'''`",
    );
    checkEffortLevel(findings, section, lineOf('effort'), entry.effort);
    if (entry.mode !== undefined && !(PROCESS_MODES as readonly string[]).includes(entry.mode)) {
      findings.push({
        section,
        level: 'error',
        ...(lineOf('mode') === undefined ? {} : { line: lineOf('mode')! }),
        key: 'mode',
        what: `\`mode\` must be one of ${PROCESS_MODES.join(', ')}`,
        fix: `use one of ${PROCESS_MODES.join(', ')}`,
      });
    }
    if (typeof entry.name === 'string') claim(section, entry.name, lineOf('name'));
    file.processes.push({ value: entry, section, ...(at ? { line: at.header } : {}), lineOf });
  });

  const flows = sections('flow');
  flows.forEach((raw, index) => {
    const table = isTable(raw) ? raw : {};
    const lines = scanFlowLines(source, { flowTable: 'flow', flowIndex: index });
    const name = typeof table['name'] === 'string' ? table['name'] : undefined;
    const section = `flow ${name ?? `#${index + 1}`}`;
    const line = lines.lineOf('flow');
    if (name === undefined) {
      findings.push({
        section,
        level: 'error',
        ...(line === undefined ? {} : { line }),
        key: 'name',
        what: "a flow in a fleet file needs its `name`: it's the flow file's name",
        fix: 'add `name = "my-flow"`',
      });
      return;
    }
    file.flows.push({ name, table, section, ...(line === undefined ? {} : { line }), lines });
  });

  if (value['settings'] !== undefined) {
    const raw = value['settings'];
    if (isTable(raw)) {
      const at = scan.settings;
      file.settings = {
        value: raw,
        section: 'settings',
        ...(at ? { line: at.header } : {}),
        lineOf: (key) => (key === undefined ? at?.header : (at?.keys.get(key) ?? at?.header)),
      };
    } else {
      findings.push({
        section: 'settings',
        level: 'error',
        what: '`settings` must be a table',
        fix: "write it as `[settings]`, with the settings file's tables under it",
      });
    }
  }
  return file;
}
