// `fleet save` (P24 point 13): your colony's persons, processes, flows and the settings that differ
// from the defaults, as one fleet file that `fleet apply` reads back as all `same`, plus the list of
// what a file can't hold.
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { parse, stringify } from 'smol-toml';
import {
  PROCESS_FLOW,
  SETTINGS_FILES,
  agentDir,
  parsePersonToml,
  parseProcessToml,
  skipIfCheck,
} from '../agents/files.js';
import { badName } from '../agents/names.js';
import { personPlaces } from '../agents/person-projects.js';
import { UsageError } from '../errors.js';
import { readTextFile } from '../files/text.js';
import { formatTomlValue, type TomlEditValue } from '../files/toml-edit.js';
import { writeTextFile } from '../files/write.js';
import { writeRecorded } from '../history/recorder.js';
import { limitToml, tomlKey } from '../limits/keys.js';
import { currentLimits } from '../limits/limits.js';
import type { LanesFile } from '../lanes/lanes-file.js';
import type { Ledger, RecordedFile } from '../ledger/ledger.js';
import { SETTINGS_FILE } from '../name.js';
import { settingsDifferingFromDefaults } from '../settings/fleet.js';
import { commonLane, machineOnly, readyToShare } from './share.js';
import { FLEETS_FOLDER, FLOWS_FOLDER } from './apply.js';

export interface SaveEnv {
  home: string;
  /** As the verified caller. */
  ledger: Ledger;
  /** To post it somewhere (P55): what others can't use or shouldn't see is left out. */
  share?: { lanes: LanesFile } | undefined;
}

export interface SavedFleet {
  /** The file's text. */
  text: string;
  /** What the file holds, in counts. */
  counts: { persons: number; processes: number; flows: number; settings: number };
  /** What a fleet file can't hold, each a line. */
  left: string[];
  /** Why a part was left out, when it couldn't be read. */
  skipped: string[];
  /** For one to share: what to read before posting it. */
  read?: string[];
}

type Table = Record<string, unknown>;

/** A text value as TOML: a multi-line literal string when it can be, else a quoted one. */
function textValue(text: string): string {
  const plain =
    !text.includes("'''") &&
    !text.includes('\r') &&
    // eslint-disable-next-line no-control-regex -- control characters are what a literal string can't hold
    !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(text);
  return plain ? `'''\n${text}'''` : formatTomlValue(text);
}

function valueLine(key: string, value: unknown): string {
  return `${tomlKey(key)} = ${formatTomlValue(value as TomlEditValue)}`;
}

function lf(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

async function readOptional(file: string): Promise<string> {
  return existsSync(file) ? lf(await readTextFile(file)) : '';
}

/** True when a folder holds any file. */
function hasFiles(dir: string): boolean {
  if (!existsSync(dir)) return false;
  return readdirSync(dir, { withFileTypes: true }).some(
    (entry) => entry.isFile() || (entry.isDirectory() && hasFiles(path.join(dir, entry.name))),
  );
}

/** A flow table as `[[flow]]` lines: its own keys, then its tables as `[flow.<table>]`. */
function flowLines(table: Table): string[] {
  const lines = ['[[flow]]'];
  for (const line of stringify(table).split('\n')) {
    const header = /^(\[\[?)([^\]]+)(\]\]?)$/.exec(line);
    lines.push(header ? `${header[1]}flow.${header[2]}${header[3]}` : line);
  }
  while (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Reads the colony into a fleet file's text. */
export async function buildFleet(env: SaveEnv, name: string): Promise<SavedFleet> {
  const agents = (await env.ledger.agents()).filter((agent) => agent.retiredAt === null);
  const out: string[] = [];
  const skipped: string[] = [];
  const left: string[] = [];
  const lanes = new Set<string>();
  const projects = new Set<string>();
  const counts = { persons: 0, processes: 0, flows: 0, settings: 0 };
  const withContent: string[] = [];
  const { share } = env;
  const replaced: string[] = [];
  /** The model to write for `name`: one others have, in a fleet to share. */
  const laneFor = (name: string, who: string): string => {
    if (!share || !machineOnly(share.lanes, name)) return name;
    const other = commonLane(share.lanes, name);
    if (other === undefined) return name;
    replaced.push(`${who} runs on ${name}, which only this computer has: the file says ${other}`);
    return other;
  };

  const limitsOf = async (ref: string): Promise<string[]> => {
    const own = [...(await currentLimits(env.ledger, ref)).values()].filter(
      (entry) => entry.setter === 'you' && entry.inheritedFrom === undefined,
    );
    return own.map((entry) => `${tomlKey(entry.key)} = ${limitToml(entry.key, entry.value)}`);
  };

  for (const agent of agents.filter((one) => one.kind === 'person')) {
    const dir = agentDir(env.home, 'person', agent.name);
    const file = path.join(dir, SETTINGS_FILES.person);
    try {
      const settings = parsePersonToml(await readTextFile(file), file);
      const places = await personPlaces(env.home, agent.name);
      const lane = laneFor(settings.default_lane, agent.name);
      const fallbacks = share
        ? settings.fallback_lanes.filter((one) => !machineOnly(share.lanes, one))
        : settings.fallback_lanes;
      const lines = ['[[person]]', valueLine('name', agent.name), valueLine('lane', lane)];
      for (const one of [lane, ...fallbacks]) lanes.add(one);
      if (settings.effort !== undefined) lines.push(valueLine('effort', settings.effort));
      if (fallbacks.length > 0) lines.push(valueLine('fallbacks', fallbacks));
      if (settings.fallback !== undefined) lines.push(valueLine('fallback', settings.fallback));
      if (settings.abilities.length > 0) lines.push(valueLine('abilities', settings.abilities));
      for (const project of places.projects) projects.add(project);
      if (places.projects.length > 0 && !share) {
        lines.push(valueLine('projects', places.projects));
      }
      // Without its projects it would work nowhere.
      lines.push(valueLine('everywhere', share !== undefined || places.everywhere));
      if (settings.tools !== undefined) lines.push(valueLine('tools', settings.tools));
      const text = await readOptional(path.join(dir, 'person.md'));
      const rules = await readOptional(path.join(dir, 'rules.md'));
      if (text !== '') lines.push(`text = ${textValue(text)}`);
      if (rules !== '') lines.push(`rules = ${textValue(rules)}`);
      const limits = await limitsOf(agent.ref);
      if (limits.length > 0) lines.push('', '[person.limits]', ...limits);
      out.push(lines.join('\n'));
      counts.persons += 1;
      if (
        ['knowledge', 'memory', 'procedures'].some((folder) => hasFiles(path.join(dir, folder)))
      ) {
        withContent.push(agent.name);
      }
    } catch (error) {
      skipped.push(
        `person ${agent.name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  for (const agent of agents.filter((one) => one.kind === 'process')) {
    const dir = agentDir(env.home, 'process', agent.name);
    const file = path.join(dir, SETTINGS_FILES.process);
    try {
      const settings = parseProcessToml(await readTextFile(file), file);
      const lines = ['[[process]]', valueLine('name', agent.name)];
      if (settings.report_to !== undefined) lines.push(valueLine('report_to', settings.report_to));
      lines.push(valueLine('mode', settings.mode));
      if (settings.when?.schedule !== undefined)
        lines.push(valueLine('schedule', settings.when.schedule));
      if (settings.when?.events !== undefined && settings.when.events.length > 0) {
        lines.push(valueLine('events', settings.when.events));
      }
      if (settings.when?.messages === true) lines.push(valueLine('messages', true));
      if (settings.lane !== undefined) {
        const lane = laneFor(settings.lane, agent.name);
        lines.push(valueLine('lane', lane));
        lanes.add(lane);
      }
      if (settings.tier !== undefined) lines.push(valueLine('tier', settings.tier));
      if (settings.effort !== undefined) lines.push(valueLine('effort', settings.effort));
      if (settings.fallback !== undefined) lines.push(valueLine('fallback', settings.fallback));
      if (settings.abilities.length > 0) lines.push(valueLine('abilities', settings.abilities));
      lines.push(valueLine('scope', share ? 'global' : settings.scope));
      if (settings.scope !== 'global') projects.add(settings.scope);
      const skip = skipIfCheck(settings.skip_if);
      if (skip !== undefined) lines.push(valueLine('skip_if', skip.check));
      const text = await readOptional(path.join(dir, PROCESS_FLOW));
      if (text !== '') lines.push(`text = ${textValue(text)}`);
      if (skip !== undefined && Object.keys(skip.args).length > 0) {
        lines.push(
          '',
          '[process.skip_args]',
          ...Object.entries(skip.args).map(([key, value]) => valueLine(key, value)),
        );
      }
      const limits = await limitsOf(agent.ref);
      if (limits.length > 0) lines.push('', '[process.limits]', ...limits);
      out.push(lines.join('\n'));
      counts.processes += 1;
    } catch (error) {
      skipped.push(
        `process ${agent.name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const flowsDir = path.join(env.home, FLOWS_FOLDER);
  if (existsSync(flowsDir)) {
    const files = readdirSync(flowsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(toml|js)$/.test(entry.name))
      .map((entry) => entry.name)
      .sort();
    for (const fileName of files) {
      const flow = fileName.replace(/\.(toml|js)$/, '');
      try {
        // One written as a script goes in whole, its models named for the other computer when shared.
        if (fileName.endsWith('.js')) {
          const text = await readTextFile(path.join(flowsDir, fileName));
          const script =
            share === undefined
              ? text
              : text
                  .replace(/^(\/\/\s*starts:.*?)\s+in\s+[\w.-]+\s*$/gim, '$1')
                  .replace(/(['"`])([\w.-]+\/[^'"`\s]+)\1/g, (all, quote: string, lane: string) =>
                    share.lanes.lanes[lane]
                      ? `${quote}${String(laneFor(lane, `flow ${flow}`))}${quote}`
                      : all,
                  );
          out.push(
            ['[[flow]]', `name = ${formatTomlValue(flow)}`, `script = ${textValue(script)}`].join(
              '\n',
            ),
          );
          counts.flows += 1;
          continue;
        }
        const table = parse(await readTextFile(path.join(flowsDir, fileName))) as Table;
        // Named by its file, as `fleet apply` writes it back, whatever its own `name` says.
        const rest = { ...table };
        delete rest.name;
        if (share && typeof rest.when === 'object' && rest.when !== null) {
          const when = { ...(rest.when as Table) };
          if (typeof when.project === 'string') projects.add(when.project);
          delete when.project;
          rest.when = when;
        }
        if (share && Array.isArray(rest.step)) {
          const swap = (value: unknown): unknown =>
            Array.isArray(value)
              ? value.map(swap)
              : typeof value === 'string' && share.lanes.lanes[value]
                ? laneFor(value, `flow ${flow}`)
                : value;
          rest.step = (rest.step as Table[]).map((step) =>
            Object.fromEntries(
              Object.entries(step).map(([key, value]) => [
                key,
                key === 'who' || key === 'lane' ? swap(value) : value,
              ]),
            ),
          );
        }
        out.push(flowLines({ name: flow, ...rest }).join('\n'));
        counts.flows += 1;
      } catch (error) {
        skipped.push(`flow ${flow}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  const settingsFile = path.join(env.home, SETTINGS_FILE);
  if (share) {
    if (existsSync(settingsFile)) left.push('your settings');
  } else if (existsSync(settingsFile)) {
    try {
      const differing = settingsDifferingFromDefaults(parse(await readTextFile(settingsFile)));
      if (Object.keys(differing).length > 0) {
        const lines = stringify({ settings: differing }).split('\n');
        while (lines[lines.length - 1] === '') lines.pop();
        out.push(lines.join('\n'));
        counts.settings = 1;
      }
    } catch (error) {
      skipped.push(`settings: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  left.push('credential values, and which credentials and sites each person and process holds');
  if (lanes.size > 0) {
    left.push(
      `the lanes (${[...lanes].sort().join(', ')}): lanes.toml is this machine's, so check they exist where the file is applied`,
    );
  }
  if (share) left.push(...replaced);
  if (projects.size > 0 && !share) {
    left.push(
      `the projects' folders (${[...projects].sort().join(', ')}): add each project on the other machine first`,
    );
  }
  if (withContent.length > 0) {
    left.push(`knowledge/, memory/ and procedures/ of ${withContent.join(', ')}`);
  } else {
    left.push("each person's knowledge/, memory/ and procedures/");
  }

  const head = [
    `# Fleet ${name}, saved from this colony. Apply it with \`fleet apply -f <this file>\`.`,
    '# Not captured:',
    ...left.map((line) => `#   ${line}`),
    '',
    valueLine('name', name),
  ];
  const text = `${[head.join('\n'), ...out].join('\n\n')}\n`;
  if (!share) return { text, counts, left, skipped };
  const known = await env.ledger.projects();
  const ready = readyToShare(text, {
    projects: known.map((one) => one.name),
    folders: known.map((one) => one.path).filter((one) => one !== null),
    hidden: env.ledger.hiddenValues(),
  });
  return { text: ready.text, counts, left, skipped, read: ready.read };
}

export interface SaveResult extends SavedFleet {
  /** Where it was written: from your colony when it's inside it, else the path given. */
  file: string;
  recorded: RecordedFile[];
}

/**
 * Writes `fleets/<name>.toml` (recorded in file history), or `out` when given: recorded too when it
 * is inside your colony.
 */
export async function saveFleet(env: SaveEnv, name: string, out?: string): Promise<SaveResult> {
  const bad = badName(name);
  if (bad)
    throw new UsageError(`can't name a fleet "${name}": ${bad}`, { fix: 'pick another name' });
  const saved = await buildFleet(env, name);
  const target = path.resolve(out ?? path.join(env.home, FLEETS_FOLDER, `${name}.toml`));
  const rel = path.relative(env.home, target).split(path.sep).join('/');
  const inside = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  let recorded: RecordedFile[] = [];
  if (inside) {
    recorded = await writeRecorded(env.ledger, env.home, async () => {
      await writeTextFile(target, saved.text);
      return [rel];
    });
  } else {
    await writeTextFile(target, saved.text);
  }
  return { ...saved, file: inside ? rel : target, recorded };
}
