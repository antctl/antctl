// Doctor's knowledge check (ADR-0008 point 8, ADR-0005's risk; P09 points 0.8 and 0.11): knowledge
// files whose header doesn't parse, which load as plain text, and each person whose latest
// start-up context passes the soft limit, with its biggest files; the files that load whole and are
// long, and rules that count as learned (P58). Measure, don't trim: nothing is
// cut or changed.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { CHARS_PER_TOKEN } from '../context/build.js';
import type { Ledger } from '../ledger/ledger.js';
import { malformedFiles } from '../lessons/scan.js';
import { COMMAND, SETTINGS_FILE } from '../name.js';
import type { Finding } from './doctor.js';

/** How many of a person's biggest files the warning names. */
const BIGGEST = 3;

const number = (n: number): string => n.toLocaleString('en-US');

/** A person's latest context: its size, and its files by size, biggest first. */
export interface PersonContext {
  person: string;
  run: string;
  at: string;
  tokens: number;
  chars: number;
  files: { path: string; chars: number }[];
}

/** The latest start-up context of each current person that has one (P09 point 0.11). */
export async function personContexts(ledger: Ledger, home: string): Promise<PersonContext[]> {
  const out: PersonContext[] = [];
  for (const agent of await ledger.agents()) {
    if (agent.kind !== 'person' || agent.retiredAt !== null) continue;
    const latest = await ledger.latestContext(agent.ref);
    if (!latest) continue;
    const files = latest.files.map((file) => {
      let chars = file.chars;
      if (chars === undefined && file.from === 'folder') {
        try {
          chars = statSync(path.join(home, ...file.path.split('/'))).size;
        } catch {
          chars = 0;
        }
      }
      return { path: file.path, chars: chars ?? 0 };
    });
    out.push({
      person: agent.name,
      run: latest.run,
      at: latest.at,
      tokens: latest.size.tokens,
      chars: latest.size.chars,
      files: files.sort((a, b) => b.chars - a.chars || (a.path < b.path ? -1 : 1)),
    });
  }
  return out;
}

/** A note for each person whose old flows/ folder holds .md files (P24 point 14). */
export function oldProcedureFolders(home: string): Finding[] {
  const persons = path.join(home, 'persons');
  let names: string[];
  try {
    names = readdirSync(persons).sort();
  } catch {
    return [];
  }
  const findings: Finding[] = [];
  for (const name of names) {
    let files: string[];
    try {
      files = readdirSync(path.join(persons, name, 'flows'), { recursive: true, encoding: 'utf8' });
    } catch {
      continue;
    }
    if (!files.some((file) => file.endsWith('.md'))) continue;
    findings.push({
      check: 'procedures',
      level: 'info',
      message: `persons/${name}/flows/ holds procedures: move it to persons/${name}/procedures/`,
    });
  }
  return findings;
}

/** The files of your colony that load whole: every `rules.md`, `person.md` and `process.md`. */
function wholeFiles(home: string): string[] {
  const names = (dir: string): string[] => {
    try {
      return readdirSync(path.join(home, ...dir.split('/')), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `${dir}/${entry.name}`);
    } catch {
      return [];
    }
  };
  const persons = names('persons');
  return [
    'team/rules.md',
    ...names('team/projects').map((dir) => `${dir}/rules.md`),
    ...persons.flatMap((dir) => [
      `${dir}/person.md`,
      `${dir}/rules.md`,
      ...names(`${dir}/projects`).map((project) => `${project}/rules.md`),
    ]),
    ...names('processes').map((dir) => `${dir}/process.md`),
  ].filter((file) => existsSync(path.join(home, ...file.split('/'))));
}

/** The files that load whole and are long, and the rules that count as learned though they're rules. */
async function checkRules(ledger: Ledger, home: string, long: number): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const file of wholeFiles(home)) {
    const text = readFileSync(path.join(home, ...file.split('/')), 'utf8');
    const tokens = Math.ceil(text.length / CHARS_PER_TOKEN);
    if (tokens > long) {
      findings.push({
        check: 'knowledge',
        level: 'warning',
        message: `${file} is about ${number(tokens)} tokens, and every agent it is for loads all of it at each start`,
        fix: `keep the rules and move explanations to a file in the knowledge/ folder beside it, which agents open when they need it; the limit is [context] long_file_tokens in ${SETTINGS_FILE} (${number(long)})`,
      });
    }
    if (!file.endsWith('/rules.md') || text.trim() === '') continue;
    if ((await ledger.fileAuthor(file))?.text !== 'learned') continue;
    findings.push({
      check: 'knowledge',
      level: 'info',
      message: `${file} counts as learned, since an agent was working when it was last changed: your own text wins over it`,
      fix: `if the rules are yours, change them with \`${COMMAND} rule\`, or save the file again while no agent runs`,
    });
  }
  return findings;
}

/** The findings: malformed knowledge files, contexts and files that are too long, learned rules. */
export async function checkKnowledge(
  ledger: Ledger,
  home: string,
  limits: { softLimitTokens: number; longFileTokens: number },
): Promise<Finding[]> {
  const { softLimitTokens } = limits;
  const findings: Finding[] = await checkRules(ledger, home, limits.longFileTokens);
  for (const file of malformedFiles(home)) {
    findings.push({
      check: 'knowledge',
      level: 'warning',
      message: `${file.problem}: it's loaded as plain text, so its header doesn't count`,
      fix: `write it again with \`${COMMAND} lesson add\`, which writes the header for you (TOML between +++ lines)`,
    });
  }
  const over = (await personContexts(ledger, home)).filter((one) => one.tokens > softLimitTokens);
  for (const one of over) {
    const biggest = one.files
      .slice(0, BIGGEST)
      .map(
        (file) => `${file.path} (about ${number(Math.ceil(file.chars / CHARS_PER_TOKEN))} tokens)`,
      );
    findings.push({
      check: 'knowledge',
      level: 'warning',
      message: `person ${one.person}'s start-up context is about ${number(one.tokens)} tokens, past the soft limit of ${number(softLimitTokens)}${biggest.length > 0 ? `; its biggest files: ${biggest.join(', ')}` : ''}`,
      fix: `nothing is cut: review its lessons (\`${COMMAND} review\`) or move what it doesn't need; the limit is [context] soft_limit_tokens in ${SETTINGS_FILE}`,
    });
  }
  findings.push(...oldProcedureFolders(home));
  if (!findings.some((one) => one.level === 'warning')) {
    findings.push({
      check: 'knowledge',
      level: 'ok',
      message: `every knowledge file's header parses, and nothing agents load at the start is too long`,
    });
  }
  return findings;
}
