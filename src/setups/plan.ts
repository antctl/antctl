// A ready setup as it would be made from a folder, with your models and answers: the fleet filled
// in and planned, what is still missing and why it can't be made. An open blank stands in the plan
// as `<name>`, an empty slot is shown as `<no model>`. Planning writes nothing.
import { createHash } from 'node:crypto';
import { projectName } from '../agents/create.js';
import { addProject } from '../agents/project.js';
import { UsageError } from '../errors.js';
import {
  applyFleet,
  planFleet,
  type FleetApplied,
  type FleetEnv,
  type FleetPlan,
} from '../fleets/apply.js';
import type { FleetFile, FleetFinding } from '../fleets/file.js';
import { parseFlowValue } from '../flows/parse.js';
import type { Lane } from '../lanes/lanes-file.js';
import type { PickFacts } from '../lanes/pick.js';
import type { Ledger } from '../ledger/ledger.js';
import { projectOfFolder } from '../sync/proposals.js';
import { fillSetup, partNames, usesProject, type PartNames } from './fill.js';
import { setupFit } from './fit.js';
import { planWords } from './pick.js';
import type { Setup } from './read.js';
import { folderWithin } from '../files/folders.js';

/** What an empty slot holds in the planned fleet: a lane's shape, which settings files accept. */
const NO_LANE = 'none/no-model';
const NO_MODEL = '<no model>';
const NO_PROJECT = '<project>';

/** What you chose: a model per slot, an answer per blank, a new name per part. */
export interface SetupValues {
  models: Record<string, string>;
  blanks: Record<string, string>;
  names: Record<string, string>;
}

/** The `--model`, `--set` and `--name` options of a call, each split at its first `=`. */
export function setupOptions(options: Readonly<Record<string, unknown>>): SetupValues {
  const pairs = (option: string, shape: string): Record<string, string> => {
    const given = (options[option] as string[] | undefined) ?? [];
    return Object.fromEntries(
      given.map((pair) => {
        const at = pair.indexOf('=');
        if (at < 1) {
          throw new UsageError(`--${option} ${pair} isn't ${shape}`, {
            fix: `write --${option} ${shape}`,
          });
        }
        return [pair.slice(0, at), pair.slice(at + 1)];
      }),
    );
  };
  return {
    models: pairs('model', '<slot>=<model>'),
    blanks: pairs('set', '<blank>=<text>'),
    names: pairs('name', '<part>=<name>'),
  };
}

/** Where a setup is looked at from. */
export interface SetupPlace {
  folder: string;
  /** Your colony and the folder colonies live in: neither is a project's folder. */
  home: string;
  nest: string;
  git: boolean;
  facts: PickFacts;
}

/** The folder's project: the one it has, or the one to add; none in your colony's own folders. */
export async function projectHere(
  ledger: Ledger,
  place: Pick<SetupPlace, 'folder' | 'home' | 'nest'>,
): Promise<{ name: string; add: boolean } | undefined> {
  const projects = await ledger.projects();
  const found = projectOfFolder(projects, place.folder);
  if (found !== undefined) return { name: found, add: false };
  if (folderWithin(place.folder, place.home) || folderWithin(place.folder, place.nest)) {
    return undefined;
  }
  const taken = new Set(projects.map((one) => one.name));
  return { name: projectName(place.folder, taken), add: true };
}

/** Whether a setup can be made from here now: `setupFit`, and a project's folder when it needs one. */
export async function fitHere(
  ledger: Ledger,
  setup: Setup,
  place: SetupPlace,
  models: Record<string, string> = {},
): Promise<{
  fits: boolean;
  missing: string[];
  fixes: string[];
  models: Record<string, string>;
  project?: { name: string; add: boolean };
}> {
  const fit = setupFit(setup, place.facts, place.git, models);
  if (!usesProject(setup)) return fit;
  const project = await projectHere(ledger, place);
  if (project) return { ...fit, project };
  return {
    ...fit,
    fits: false,
    missing: [...fit.missing, "needs a project's folder"],
    fixes: [...fit.fixes, "this is your colony's own folder: go to a project's folder"],
  };
}

export interface SetupProblem {
  what: string;
  fix: string;
}

/** An error or warning of the plan, in the section it is about. */
export interface SetupFinding extends SetupProblem {
  level: 'error' | 'warning';
  section: string;
}

export interface SetupStep {
  id: string;
  /** Who takes it: a model, a person, a process or `you`; absent for a command or a flow. */
  who?: string;
  what: string;
}

export interface SetupPart {
  kind: 'person' | 'process' | 'flow';
  name: string;
  who?: string;
  what?: string;
  steps?: SetupStep[];
}

export interface SetupPlan {
  setup: Setup;
  project?: { name: string; add: boolean };
  missing: string[];
  /** Blanks with no answer and no default. */
  open: { name: string; ask: string }[];
  /** Blanks that take their default. */
  defaults: { name: string; value: string }[];
  models: Record<string, string>;
  /** How full the plan of each filled slot's model is, in words. */
  planUse: Record<string, string>;
  fleet: FleetFile;
  parts: SetupPart[];
  start: string;
  plan: FleetPlan;
  findings: SetupFinding[];
  /** Why it can't be made, all of it; empty when it can. */
  problems: SetupProblem[];
  /** The hash of its fleet file as shipped. */
  hash: string;
}

type Table = Record<string, unknown>;

function holds(value: unknown, standIns: readonly string[]): boolean {
  if (typeof value === 'string') return standIns.some((one) => value.includes(one));
  if (typeof value !== 'object' || value === null) return false;
  return Object.values(value).some((one) => holds(one, standIns));
}

const camel = (key: string): string =>
  key.replace(/[_-]([a-z])/g, (_, letter: string) => letter.toUpperCase());

/** The table a finding is about: a person's or process's values, a flow's or one of its steps'. */
function tableOf(finding: FleetFinding, fleet: FleetFile): Table | undefined {
  const flow = fleet.flows.find((one) => one.section === finding.section);
  const part = [...fleet.persons, ...fleet.processes].find(
    (one) => one.section === finding.section,
  );
  if (!flow) return part?.value as Table | undefined;
  if (finding.step === undefined) return flow.table;
  return parseFlowValue(flow.table, flow.section).steps.find((one) => one.id === finding.step)?.raw;
}

function holdsExactly(value: unknown, text: string): boolean {
  if (typeof value !== 'object' || value === null) return value === text;
  return Object.values(value).some((one) => holdsExactly(one, text));
}

/** The blank whose answer a finding is about: the one that stands whole in the finding's key. */
function blankOf(
  finding: FleetFinding,
  fleet: FleetFile,
  blanks: Readonly<Record<string, string>>,
): string | undefined {
  const { key } = finding;
  if (key === undefined) return undefined;
  const value = tableOf(finding, fleet)?.[key];
  return Object.keys(blanks).find((name) => holdsExactly(value, blanks[name]!));
}

/** The finding without what comes only from a stand-in; undefined when nothing is left of it. */
function withoutStandIns(
  finding: FleetFinding,
  fleet: FleetFile,
  standIns: readonly string[],
): FleetFinding | undefined {
  if (standIns.length === 0) return finding;
  const table = tableOf(finding, fleet);
  const filled = (key: string): boolean => holds(table?.[key] ?? table?.[camel(key)], standIns);
  if (finding.key !== undefined && filled(finding.key)) return undefined;
  // A person's or process's problems come joined, each naming its option.
  const left = finding.what.split('; ').filter((one) => {
    const option = /^--([a-z-]+)/.exec(one)?.[1];
    return !holds(one, standIns) && !(option !== undefined && filled(option));
  });
  return left.length === 0 ? undefined : { ...finding, what: left.join('; ') };
}

/** The plan's findings, and each part that is there already, with the `--name` that gets by. */
function findingsOf(
  plan: FleetPlan,
  fleet: FleetFile,
  standIns: readonly string[],
  blanks: Readonly<Record<string, string>>,
  original: (kind: string, name: string) => string | undefined,
): SetupFinding[] {
  const renameIt = (part: string): string => `--name ${part}=<name>`;
  const out: SetupFinding[] = [];
  for (const one of plan.findings) {
    const finding = withoutStandIns(one, fleet, standIns);
    if (!finding) continue;
    const [kind, name] = finding.section.split(' ');
    const part = name === undefined ? undefined : original(kind!, name);
    // Its row is there and its folder isn't: another call is making it now, or its folder is gone.
    if (part !== undefined && /retire it/.test(finding.fix)) {
      out.push({
        level: 'error',
        section: finding.section,
        what: `there's a ${kind} named "${name}" already`,
        fix: renameIt(part),
      });
      continue;
    }
    const aboutName = finding.key === 'name' || /pick another|another name/.test(finding.fix);
    // An answer that doesn't do is given again with its option; the file isn't yours to write.
    const blank = finding.level === 'error' ? blankOf(finding, fleet, blanks) : undefined;
    let { fix } = finding;
    if (blank !== undefined) fix = `give another answer: --set ${blank}="..."`;
    else if (part !== undefined && aboutName) fix = `${fix}: ${renameIt(part)}`;
    out.push({ level: finding.level, section: finding.section, what: finding.what, fix });
  }
  for (const one of plan.parts) {
    if (one.action === 'add') continue;
    out.push({
      level: 'error',
      section: `${one.kind} ${one.name}`,
      what: `there's a ${one.kind} named "${one.name}" already, and a setup changes nothing you have`,
      fix: renameIt(original(one.kind, one.name) ?? one.name),
    });
  }
  return out;
}

const shown = (who: string): string => (who === NO_LANE ? NO_MODEL : who);

/** What the setup makes, each part with who does what. */
function partsOf(setup: Setup, fleet: FleetFile, marked: FleetFile): SetupPart[] {
  const slots = setup.setup.models;
  /** What the slot that stands here is for. */
  const does = (marker: unknown): string => {
    const slot = typeof marker === 'string' ? /^stand-in\/model-(.+)$/.exec(marker)?.[1] : null;
    return slot ? (slots[slot]?.for ?? '') : '';
  };
  const out: SetupPart[] = [];
  for (const [at, { value }] of fleet.persons.entries()) {
    out.push({
      kind: 'person',
      name: value.name,
      who: shown(value.lane),
      what: does(marked.persons[at]?.value.lane),
    });
  }
  for (const [at, { value }] of fleet.processes.entries()) {
    const starts = [
      value.schedule,
      ...(value.events ?? []),
      value.messages ? 'messages' : undefined,
    ]
      .filter((one) => one !== undefined)
      .join(', ');
    const who = value.lane ?? value.tier;
    out.push({
      kind: 'process',
      name: value.name,
      ...(who === undefined ? {} : { who: shown(who) }),
      what: [does(marked.processes[at]?.value.lane), starts === '' ? '' : `starts on ${starts}`]
        .filter((one) => one !== '')
        .join(', '),
    });
  }
  for (const [at, flow] of fleet.flows.entries()) {
    const markers = parseFlowValue(marked.flows[at]!.table, flow.section).steps;
    const steps = parseFlowValue(flow.table, flow.section).steps.map((step, i): SetupStep => {
      const { who, cmd } = step.raw;
      if (typeof cmd === 'string') return { id: step.id, what: `runs ${cmd}` };
      if (typeof who === 'string') {
        return { id: step.id, who: shown(who), what: does(markers[i]?.raw['who']) };
      }
      return { id: step.id, what: `runs flow ${String(step.raw['flow'])}` };
    });
    out.push({ kind: 'flow', name: flow.name, steps });
  }
  return out;
}

/**
 * What each blank holds: your answer, else its default, else `<name>`, which leaves it open. An
 * answer to a blank the setup hasn't is refused with the ones there are.
 */
export function answersOf(
  setup: Setup,
  given: Record<string, string>,
): Pick<SetupPlan, 'open' | 'defaults'> & { blanks: Record<string, string> } {
  const declared = Object.keys(setup.setup.blanks);
  for (const name of Object.keys(given)) {
    if (declared.includes(name)) continue;
    throw new UsageError(`there's no blank named "${name}"`, {
      fix: declared.length === 0 ? 'it asks nothing' : `its blanks: ${declared.join(', ')}`,
    });
  }
  const open: SetupPlan['open'] = [];
  const defaults: SetupPlan['defaults'] = [];
  const blanks: Record<string, string> = {};
  for (const [name, blank] of Object.entries(setup.setup.blanks)) {
    const answer = Object.hasOwn(given, name) ? given[name]! : undefined;
    // Only spaces is no answer: a test command of spaces would pass without testing.
    if (answer !== undefined && answer.trim() !== '') blanks[name] = answer;
    else if (answer === undefined && blank.default !== undefined) {
      blanks[name] = blank.default;
      defaults.push({ name, value: blank.default });
    } else {
      blanks[name] = `<${name}>`;
      open.push({ name, ask: blank.ask });
    }
  }
  return { open, defaults, blanks };
}

/**
 * The setup as `values` would make it from `place`. `env.lanes` are your lanes; an unknown slot,
 * blank or part is refused with the ones there are.
 */
export async function planSetup(
  env: FleetEnv,
  setup: Setup,
  values: SetupValues,
  place: SetupPlace,
): Promise<SetupPlan> {
  const { open, defaults, blanks } = answersOf(setup, values.blanks);
  const fit = await fitHere(env.ledger, setup, place, values.models);
  const slots = Object.keys(setup.setup.models);
  const models = Object.fromEntries(slots.map((slot) => [slot, fit.models[slot] ?? NO_LANE]));
  const project = fit.project?.name ?? NO_PROJECT;
  const filling = { blanks, project, names: values.names };
  const { fleet, start } = fillSetup(setup, { ...filling, models });
  const marked = fillSetup(setup, {
    ...filling,
    models: Object.fromEntries(slots.map((slot) => [slot, `stand-in/model-${slot}`])),
  }).fleet;

  // An empty slot is said as what is missing, so its stand-in is a lane to the plan.
  const lanes = {
    ...env.lanes,
    lanes: { ...env.lanes.lanes, [NO_LANE]: {} as Lane },
  };
  const adding = fit.project === undefined || fit.project.add ? project : undefined;
  const plan = await planFleet(
    { ...env, lanes, ...(adding === undefined ? {} : { addingProject: adding }) },
    fleet,
  );

  const before = partNames(setup);
  const after = partNames(setup, values.names);
  const original = (kind: string, name: string): string | undefined => {
    const list: Record<string, keyof PartNames> = {
      person: 'persons',
      process: 'processes',
      flow: 'flows',
    };
    const key = list[kind];
    return key === undefined ? undefined : before[key][after[key].indexOf(name)];
  };
  const findings = findingsOf(
    plan,
    fleet,
    open.map((one) => `<${one.name}>`),
    blanks,
    original,
  );

  const problems: SetupProblem[] = fit.missing.map((what, at) => ({ what, fix: fit.fixes[at]! }));
  for (const one of open) {
    problems.push({
      what: `there's no answer for ${one.name}: ${one.ask}`,
      fix: `--set ${one.name}="..."`,
    });
  }
  for (const one of findings) {
    if (one.level === 'error') {
      problems.push({ what: `${one.section}: ${one.what}`, fix: one.fix });
    }
  }
  return {
    setup,
    ...(fit.project ? { project: fit.project } : {}),
    missing: fit.missing,
    open,
    defaults,
    models: fit.models,
    planUse: Object.fromEntries(
      Object.entries(fit.models).map(([slot, lane]) => [slot, planWords(place.facts, lane)]),
    ),
    fleet,
    parts: partsOf(setup, fleet, marked),
    start,
    plan,
    findings,
    problems,
    hash: createHash('sha256').update(setup.source).digest('hex'),
  };
}

/**
 * Makes a planned setup that has no problem: the folder's project first, when the setup needs one
 * that isn't there, then its parts, each recorded as coming from this setup.
 */
export async function makeSetup(
  env: FleetEnv,
  planned: SetupPlan,
  folder: string,
): Promise<{ applied: FleetApplied; added?: string }> {
  const add = planned.project?.add ? planned.project.name : undefined;
  if (add !== undefined) await addProject(env.ledger, env.home, add, folder, folder);
  const applied = await applyFleet(env, planned.plan, {
    from: `${planned.setup.fullName}@${planned.setup.version}`,
    hash: planned.hash,
  });
  return { applied, ...(add === undefined ? {} : { added: add }) };
}
