// Checks a ready setup: its placeholders, that its fleet file names no model and changes no
// settings, and everything the fleet and flow checkers say, warnings too. Pure.
import { parse } from 'smol-toml';
import type { SetupTable } from '../example/manifest.js';
import { formatTomlValue } from '../files/toml-edit.js';
import { parseFleet, type FleetFile, type FleetFinding } from '../fleets/file.js';
import { checkFlow, type Known } from '../flows/check.js';
import { parseFlowValue } from '../flows/parse.js';
import { placeholders, replacePlaceholders } from './placeholders.js';

const WHERE = 'files/fleet.toml';

/** What a model slot is filled with while checking: a lane's shape, never a real one. */
const slotStandIn = (slot: string): string => `stand-in/model-${slot}`;

/** Every text value anywhere in a parsed TOML value. */
function texts(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (typeof value === 'object' && value !== null) {
    for (const item of Object.values(value)) texts(item, out);
  }
  return out;
}

/**
 * The placeholders that don't stand where a whole value goes: each is filled with its own
 * stand-in, which must come back as one whole text value.
 */
function misplaced(source: string): { text: string; line: number }[] {
  const found = placeholders(source);
  const standIn = (at: number): string => `stand-in-${at}-value`;
  const filled = replacePlaceholders(source, (_, __, at) => formatTomlValue(standIn(at)));
  let values: string[];
  try {
    values = texts(parse(filled));
  } catch (error) {
    // Inside quotes the stand-in's own quotes break the file, on that line.
    const line = (error as { line?: number }).line;
    return found.filter((one) => one.line === line);
  }
  return found.filter((_, at) => values.filter((value) => value === standIn(at)).length !== 1);
}

/** The values in the fleet that name a model themselves instead of holding a slot. */
function modelsNamed(fleet: FleetFile, slots: ReadonlySet<string>): [string, string, string][] {
  const out: [string, string, string][] = [];
  const look = (section: string, key: string, value: unknown): void => {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (typeof item === 'string' && item.includes('/') && !slots.has(item)) {
        out.push([section, key, item]);
      }
    }
  };
  for (const part of fleet.persons) {
    look(part.section, 'lane', part.value.lane);
    look(part.section, 'fallbacks', part.value.fallbacks);
  }
  for (const part of fleet.processes) look(part.section, 'lane', part.value.lane);
  for (const flow of fleet.flows) {
    for (const step of parseFlowValue(flow.table, WHERE).steps) {
      const who = step.raw['who'];
      const pick = typeof who === 'object' && who !== null && 'pick' in who ? who.pick : who;
      const section = `${flow.section}, step ${step.id}`;
      look(section, 'who', pick);
      look(section, 'lane', step.raw['lane']);
      look(section, 'fallbacks', step.raw['fallbacks']);
    }
  }
  return out;
}

/** Whether the fleet checker couldn't read the file at all. */
function isSyntax(finding: FleetFinding): boolean {
  return finding.what.startsWith("the file isn't valid TOML");
}

/** The problems with a setup, each saying what to change; none when it is fine. */
export function checkSetup(name: string, setup: SetupTable, source: string): string[] {
  const problems: string[] = [];
  const add = (where: string, what: string): void => {
    problems.push(`${name}: ${where}: ${what}`);
  };

  const used = { model: new Set<string>(), blank: new Set<string>() };
  for (const one of placeholders(source)) {
    if (one.kind === 'model' || one.kind === 'blank') used[one.kind].add(one.of);
    else if (one.kind !== 'project') {
      add(
        `${WHERE}:${one.line}`,
        `unknown placeholder ${one.text}; use {{model:<slot>}}, {{blank:<name>}} or {{project}}, or remove it`,
      );
    }
  }
  for (const [kind, table, declared] of [
    ['model', 'models', setup.models],
    ['blank', 'blanks', setup.blanks],
  ] as const) {
    for (const one of used[kind]) {
      if (Object.hasOwn(declared, one)) continue;
      add(WHERE, `{{${kind}:${one}}} isn't declared; add [setup.${table}.${one}] or remove it`);
    }
    for (const one of Object.keys(declared)) {
      if (used[kind].has(one)) continue;
      add(
        `[setup.${table}.${one}]`,
        `nothing uses it; put {{${kind}:${one}}} in ${WHERE} or remove the table`,
      );
    }
  }

  const earlier: string[] = [];
  for (const [slot, model] of Object.entries(setup.models)) {
    const other = model.other_vendor_than;
    if (other !== undefined) {
      if (!earlier.includes(other)) {
        add(
          `[setup.models.${slot}]`,
          `other_vendor_than = "${other}" isn't an earlier slot; name one declared above it, or remove the line`,
        );
      }
      if ((setup.needs.vendors ?? 1) < 2) {
        add(
          `[setup.models.${slot}]`,
          'it needs another vendor; set needs = { vendors = 2 } in [setup], or remove other_vendor_than',
        );
      }
    }
    earlier.push(slot);
  }

  const wrong = misplaced(source);
  for (const one of wrong) {
    add(
      `${WHERE}:${one.line}`,
      `${one.text} must stand where a whole value goes, not inside quotes, a ''' text or a comment: write \`key = ${one.text}\``,
    );
  }

  // A blank's default is what it holds when nobody answers, and a schedule is checked as one.
  const blank = (of: string): string =>
    (Object.hasOwn(setup.blanks, of) ? setup.blanks[of]!.default : undefined) ?? 'stand-in';
  const filled = replacePlaceholders(source, (placeholder) => {
    if (placeholder.kind === 'model') return formatTomlValue(slotStandIn(placeholder.of));
    return formatTomlValue(placeholder.kind === 'blank' ? blank(placeholder.of) : 'stand-in');
  });
  const fleet = parseFleet(filled, name);
  const lanes = [...new Set([...used.model, ...Object.keys(setup.models)])].map(slotStandIn);
  /** A checker's words with each model stand-in written as its placeholder again. */
  const words = (text: string): string =>
    text.replace(/stand-in\/model-([a-z0-9-]+)/g, '{{model:$1}}');
  for (const finding of fleet.findings) {
    // A misplaced placeholder is what breaks the file then, and is said already.
    if (wrong.length > 0 && isSyntax(finding)) continue;
    const line = finding.line === undefined ? '' : `:${finding.line}`;
    add(`${WHERE}${line}`, words(`${finding.section}: ${finding.what}; ${finding.fix}`));
  }
  if (fleet.findings.some(isSyntax)) return problems;

  for (const [section, key, value] of modelsNamed(fleet, new Set(lanes))) {
    add(
      WHERE,
      `${section}: \`${key}\` names the model ${value}; declare a slot in [setup.models] and write {{model:<slot>}}`,
    );
  }
  if (fleet.settings !== undefined) {
    add(WHERE, "a setup doesn't change your settings; remove [settings]");
  }

  const parts = [
    ...fleet.persons.map((part) => ({ kind: 'person', name: part.value.name })),
    ...fleet.processes.map((part) => ({ kind: 'process', name: part.value.name })),
    ...fleet.flows.map((flow) => ({ kind: 'flow', name: flow.name })),
  ];
  if (parts.length === 0) {
    add(WHERE, 'it makes nothing; add a [[person]], [[process]] or [[flow]]');
  }
  const taken = new Map<string, string>();
  for (const part of parts) {
    const first = taken.get(part.name);
    // Two persons or processes of one name are the fleet checker's finding already.
    if (first !== undefined && (part.kind === 'flow' || first === 'flow')) {
      add(WHERE, `the ${first} and the ${part.kind} are both named "${part.name}"; rename one`);
    }
    if (first === undefined) taken.set(part.name, part.kind);
  }

  for (const one of placeholders(setup.note ?? '')) {
    add('[setup] note', `${one.text} isn't filled in here; remove it`);
  }
  for (const one of placeholders(setup.start)) {
    if (one.kind !== 'name') {
      add('[setup] start', `unknown placeholder ${one.text}; only {{name:<part>}} works here`);
    } else if (taken.size > 0 && !taken.has(one.of)) {
      add('[setup] start', `${one.text} names no part; use one of ${[...taken.keys()].join(', ')}`);
    }
  }

  const known: Known = {
    persons: fleet.persons.map((part) => part.value.name),
    processes: fleet.processes.map((part) => part.value.name),
    lanes,
  };
  for (const flow of fleet.flows) {
    for (const finding of checkFlow(parseFlowValue(flow.table, name, flow.lines), known)) {
      const line = finding.line === undefined ? '' : `:${finding.line}`;
      const step = finding.step === undefined ? '' : `, step ${finding.step}`;
      add(`${WHERE}${line}`, words(`${flow.section}${step}: ${finding.what}; ${finding.fix}`));
    }
  }
  return problems;
}
