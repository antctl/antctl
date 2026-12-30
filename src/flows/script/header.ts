// What a flow script says about itself (P74): `// key: value` lines before its first line of code.
// `for` (what it does), `fits` (when it belongs), `important`, `projects`, `lead` (who decides when
// its plan turns out wrong), `may change` (whether agents may change it), `at once`, `starts` (a
// schedule) and `input`. And its check: the text is compiled, never run. Pure.
import vm from 'node:vm';
import { scheduleProblem } from '../../agents/schedule.js';
import { nearest } from '../../files/nearest.js';
import { actorProblem, NO_MODULE, NO_OPTION, type Known } from '../check.js';
import type { Finding } from '../schema.js';
import { readSpan } from '../../units.js';
import { OPTIONS } from './calls.js';
import { writtenIn } from './static.js';

/** The longest `wait`, as the script's own process holds it. */
const YEAR_MS = 366 * 24 * 60 * 60_000;

export interface ScriptHeader {
  for?: string;
  fits?: string;
  important?: boolean;
  projects?: string[];
  lead?: string;
  mayChange?: boolean;
  atOnce?: number;
  starts?: { schedule: string; project?: string };
  input?: string;
}

/** What a flow is written as: steps in a TOML file, or a script. */
export type FlowForm = 'steps' | 'script';

/**
 * Whether a flow's text is a script: a TOML flow has a `[[step]]` table or starts with `key = …`,
 * which no script does.
 */
export function formOf(source: string): FlowForm {
  if (/^\s*\[\[step\]\]/m.test(source)) return 'steps';
  for (const line of source.split(/\r?\n/)) {
    const text = line.trim();
    if (text === '' || text.startsWith('#')) continue;
    if (/^[\w.-]+\s*=\s*(?!=|>)/.test(text)) return 'steps';
    return 'script';
  }
  return 'steps';
}

/** A script's text without its comments and plain strings, for a look at what it uses. */
export const codeOf = (source: string): string =>
  source.replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g, "''").replace(/^\s*\/\/.*$/gm, '');

const yes = (value: string): boolean => !/^(no|false|off)$/i.test(value.trim());

/** The lines of a script's header, each `// key: value`. */
export function headerOf(source: string): { header: ScriptHeader; findings: Finding[] } {
  const header: ScriptHeader = {};
  const findings: Finding[] = [];
  const lines = source.replace(/^\ufeff/, '').split(/\r?\n/);
  for (const [at, line] of lines.entries()) {
    const text = line.trim();
    if (text === '') continue;
    if (!text.startsWith('//')) break;
    const match = /^\/\/\s*([a-z][a-z _-]*?)\s*(?::\s*(.*))?$/i.exec(text);
    if (match === null) continue;
    const key = match[1]!.toLowerCase().replace(/[ _]+/g, '-');
    const value = (match[2] ?? '').trim();
    const bad = (what: string, fix: string): void => {
      findings.push({ level: 'error', line: at + 1, key, what, fix });
    };
    switch (key) {
      case 'for':
      case 'fits':
      case 'lead':
      case 'input':
        if (value !== '') header[key] = value;
        break;
      case 'important':
        header.important = yes(value);
        break;
      case 'may-change':
        header.mayChange = yes(value);
        break;
      case 'project':
      case 'projects':
        header.projects = value
          .split(',')
          .map((one) => one.trim())
          .filter((one) => one !== '');
        break;
      case 'at-once': {
        const number = Number(value);
        if (Number.isInteger(number) && number >= 0) header.atOnce = number;
        else bad(`at once is "${value}"`, 'give a whole number, 0 for no limit');
        break;
      }
      case 'starts': {
        // `0 7 * * 1-5` or `0 7 * * 1-5 in shop`.
        const parts = /^(.*?)(?:\s+in\s+([\w.-]+))?$/.exec(value)!;
        const schedule = parts[1]!.trim();
        const problem = scheduleProblem(schedule);
        if (problem !== undefined) {
          bad(
            `starts is "${schedule}", which isn't a schedule: ${problem}`,
            'e.g. `// starts: 0 7 * * 1-5 in shop`: minute, hour, day, month, weekday, then the project',
          );
        }
        header.starts = {
          schedule: parts[1]!.trim(),
          ...(parts[2] === undefined ? {} : { project: parts[2] }),
        };
        break;
      }
      default:
        break;
    }
  }
  return { header, findings };
}

/** What to say to a script that asks for a module. */
const HAS_ALREADY =
  'a script has everything it can use already (agent, open, cmd, ask, wait, part, merge, all, first)';

/** Why a script can't be run, with its line: it is compiled as the replay does, never run. */
export function scriptProblem(source: string, file: string): Finding | undefined {
  try {
    new vm.Script(`(async () => {${source}\n})()`, { filename: file });
    return undefined;
  } catch (error) {
    const { message, stack } = error as Error;
    const at = new RegExp(`^${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:(\\d+)`, 'm').exec(
      stack ?? '',
    );
    const module = /^\s*(import|export)\s/m.exec(source);
    return {
      level: 'error',
      ...(at === null ? {} : { line: Number(at[1]) }),
      what: message,
      fix:
        module === null
          ? 'fix the script; it is plain JavaScript, with await wherever you like'
          : `take the ${module[1]} line out: ${HAS_ALREADY}`,
    };
  }
}

/**
 * What a script's calls say that can't work: a model or an option that isn't there, and a module it
 * asks for. Names are only looked at when `known` says what there is.
 */
function callFindings(source: string, known: Known | undefined): Finding[] {
  const written = writtenIn(source);
  if (written === undefined) {
    return [
      {
        level: 'warning',
        what: "its names and options weren't checked: the script is over 32 kB, or can't be read for certain",
        fix: 'make it shorter or plainer, e.g. move work into parts, to have them checked',
      },
    ];
  }
  const out: Finding[] = [];
  for (const { name, line } of known === undefined ? [] : written.names) {
    const found = actorProblem(name, known!);
    if (found === undefined) continue;
    // `you` is who a step of a file may name; a script asks with a call of its own.
    const fix = name === 'you' ? "to ask the owner, use ask('…')" : found.fix;
    out.push({ ...found, line, key: 'who', fix });
  }
  for (const { call, key, line } of written.options) {
    const allowed = OPTIONS[call]!;
    if (allowed.includes(key)) continue;
    const close = nearest(key, allowed);
    const takes = `it takes ${allowed.join(', ')}`;
    out.push({
      level: 'error',
      line,
      key: 'option',
      what: `${call} ${NO_OPTION} "${key}"`,
      fix: close === undefined ? takes : `did you mean \`${close}\`? ${takes}`,
    });
  }
  for (const { name, line } of written.modules) {
    out.push({
      level: 'error',
      line,
      key: 'module',
      what: `${NO_MODULE}${name}\``,
      fix: `take it out: ${HAS_ALREADY}`,
    });
  }
  if (written.workedOut !== undefined) {
    out.push({
      level: 'warning',
      line: written.workedOut,
      key: 'who',
      what: "a `who` is worked out while the script runs: such names can't be checked before",
      fix: 'write the name itself, or a `const`, to have it checked',
    });
  }
  return out;
}

const LEAD_LINE = /^\s*\/\/\s*lead\s*:\s*(.*?)\s*$/i;

/**
 * The check of a script: its header, whether it compiles, whether it asks for anything, and what
 * its calls say. In order of line.
 */
export function checkScript(source: string, file: string, known?: Known): Finding[] {
  const { header, findings } = headerOf(source);
  const lead =
    known === undefined || header.lead === undefined ? undefined : actorProblem(header.lead, known);
  if (lead !== undefined) {
    // The last such line is the one that counts.
    const line = source
      .split('\n')
      .findLastIndex((one) => LEAD_LINE.exec(one)?.[1] === header.lead);
    findings.push({ ...lead, key: 'lead', ...(line < 0 ? {} : { line: line + 1 }) });
  }
  const problem = scriptProblem(source, file);
  if (problem !== undefined) findings.push(problem);
  else {
    if (!/\b(agent|open|cmd|ask|wait|part|merge)\s*\(/.test(source)) {
      findings.push({
        level: 'warning',
        what: 'the script starts nothing',
        fix: "e.g. return agent('…', { who: 'claude-code/haiku' })",
      });
    }
    findings.push(...callFindings(source, known));
  }
  // A warning, not an error: the same words can stand in a prompt.
  // Each line stays where it was, so a finding's line is the script's.
  const code = source.replace(/^[^\S\n]*\/\/.*$/gm, '');
  for (const match of code.matchAll(/\bwait\(\s*(['"])([^'"\n]*)\1\s*[,)]/g)) {
    const time = match[2]!;
    const ms = readSpan(time);
    if (ms !== undefined && ms <= YEAR_MS) continue;
    findings.push({
      level: 'warning',
      line: code.slice(0, match.index).split('\n').length,
      what:
        ms === undefined
          ? `wait('${time}') has no time it can wait for`
          : `wait('${time}') is longer than a year, the most it can wait`,
      fix: "write it like '30s', '20m', '2h', '1d', '1w' or '500ms'",
    });
  }
  return findings.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
}
