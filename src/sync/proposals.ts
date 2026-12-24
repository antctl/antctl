// A sync's proposals (FR-14.16, ADR-0034 points 9 and 10): what the analyzer hands you as one
// request. Each one is the `antctl` command that makes it (argv), or a short unified diff to one of
// the colony's own files with the hash of the file it was made from; each lists what it came from.
// A flow or a ready setup also says what was seen, what it does, who does it and what a run uses.
// `decide <id> all|none|1,3` runs the accepted ones as you, in order: the project, then persons,
// processes, setups, flows, settings and diffs. A diff applies only while the file's hash is still
// its own.
import path from 'node:path';
import * as v from 'valibot';
import { COMMAND } from '../name.js';

/** The purpose of a proposals request, on its `request.raised` row. */
export const SYNC_PROPOSALS = 'sync-proposals';

/** What a proposal is about, in the order accepted ones are made. */
export const PROPOSAL_KINDS = [
  'project',
  'person',
  'process',
  'setup',
  'flow',
  'setting',
  'diff',
] as const;
export type ProposalKind = (typeof PROPOSAL_KINDS)[number];

/** Commands a proposal may not run: they ask, open a terminal, or answer for you. */
const NOT_PROPOSED = new Set(['daemon', 'decide', 'report', 'request', 'sync', 'ui']);

const text = v.pipe(v.string(), v.trim(), v.minLength(1, "can't be empty"));

/** Global options that take no value; `--colony` takes one. */
const GLOBAL_FLAGS = new Set(['--', '--safe', '--json', '--debug']);

/** A command's words without the global options, which may stand anywhere in it. */
function commandWords(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!;
    if (word === '--colony') i++;
    else if (!GLOBAL_FLAGS.has(word) && !word.startsWith('--colony=')) out.push(word);
  }
  return out;
}

function makesFlow(argv: readonly string[]): boolean {
  const [first, second] = commandWords(argv);
  return first === 'create' && second === 'flow';
}

/**
 * A flow proposal's command, `create flow <name> -f <file>` (or `--file <file>`, `--file=<file>`)
 * and nothing else: its name, its file, and the command with another path for the file. Undefined
 * for any other command, or with stdin as the file.
 */
export function flowCommandOf(
  argv: readonly string[],
): { name: string; file: string; withFile: (file: string) => string[] } | undefined {
  const [create, flow, name, option, value] = argv;
  if (create !== 'create' || flow !== 'flow' || !name || name.startsWith('-')) return undefined;
  const joined = argv.length === 4 && option?.startsWith('--file=') === true;
  if (!joined && !(argv.length === 5 && (option === '-f' || option === '--file'))) return undefined;
  const file = joined ? option!.slice('--file='.length) : value!;
  if (file === '' || file === '-') return undefined;
  const withFile = (other: string): string[] =>
    joined ? [create, flow, name, `--file=${other}`] : [create, flow, name, option!, other];
  return { name, file, withFile };
}

function usesSetup(argv: readonly string[]): boolean {
  const [first, ...rest] = commandWords(argv);
  return first === 'setups' && rest.includes('use');
}

/**
 * A setup proposal's command, `setups use <name>` with only `--model`, `--set` and `--name`
 * (also `--set=…`), each a `<key>=<value>`: its name and its options as the command takes them.
 * Undefined for any other command.
 */
export function setupCommandOf(
  argv: readonly string[],
): { name: string; options: Record<'model' | 'set' | 'name', string[]> } | undefined {
  const [setups, use, name, ...rest] = argv;
  if (setups !== 'setups' || use !== 'use' || !name || name.startsWith('-')) return undefined;
  const options: Record<'model' | 'set' | 'name', string[]> = { model: [], set: [], name: [] };
  for (let i = 0; i < rest.length; i++) {
    const match = /^--(model|set|name)(?:=([\s\S]*))?$/.exec(rest[i]!);
    if (!match) return undefined;
    const pair = match[2] ?? rest[++i];
    if (pair === undefined || !/^[^=-][^=]*=/.test(pair)) return undefined;
    options[match[1] as 'model' | 'set' | 'name'].push(pair);
  }
  return { name, options };
}

/** What a flow or a setup is about, shown under its proposal. */
const AboutSchema = v.object({
  /** What was seen, and how often. */
  seen: text,
  /** What the flow does. */
  does: text,
  /** Who does each step. */
  who: text,
  /** About how much a run uses. */
  cost: text,
});

export const ProposalSchema = v.pipe(
  v.object({
    kind: v.picklist(PROPOSAL_KINDS, `must be one of ${PROPOSAL_KINDS.join(', ')}`),
    title: text,
    /** Where it came from: session ids, file paths, commit ids. */
    from: v.pipe(v.array(text), v.minLength(1, 'names what it came from')),
    /** The command that makes it, after `antctl`. */
    argv: v.optional(v.pipe(v.array(v.string()), v.minLength(1))),
    /** What the owner is told about it; a flow and a setup need it. */
    about: v.optional(AboutSchema),
    /** A change to an existing file of the colony: its path from the colony's folder. */
    file: v.optional(text),
    /** The file's sha-256 (hex) it was made from; filled in when the request is raised. */
    hash: v.optional(v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/, 'is a sha-256 in hex'))),
    /** The unified diff (`@@ -a,b +c,d @@` hunks). */
    diff: v.optional(text),
    /** The folder a setup is made for; filled in when the request is raised. */
    folder: v.optional(text),
  }),
  v.check(
    (one) =>
      one.kind === 'diff'
        ? one.file !== undefined && one.diff !== undefined && one.argv === undefined
        : one.argv !== undefined && one.diff === undefined,
    'a diff has `file` and `diff`; every other proposal has `argv`',
  ),
  v.check(
    (one) => one.argv === undefined || !NOT_PROPOSED.has(commandWords(one.argv)[0] ?? ''),
    `a proposal's command can't be one of ${[...NOT_PROPOSED].join(', ')}`,
  ),
  v.check(
    (one) => one.kind === 'flow' || one.argv === undefined || !makesFlow(one.argv),
    'only a proposal of kind `flow` may run `create flow`',
  ),
  v.check(
    (one) => one.kind !== 'flow' || flowCommandOf(one.argv ?? []) !== undefined,
    "a flow's `argv` is exactly `create flow <name> -f <file>` (or `--file`) and nothing after it, with a file, not `-`",
  ),
  v.check(
    (one) => one.kind !== 'flow' || one.about !== undefined,
    'a flow has `about`: { seen, does, who, cost }',
  ),
  v.check(
    (one) => one.kind === 'setup' || one.argv === undefined || !usesSetup(one.argv),
    'only a proposal of kind `setup` may run `setups use`',
  ),
  v.check(
    (one) => one.kind !== 'setup' || setupCommandOf(one.argv ?? []) !== undefined,
    "a setup's `argv` is exactly `setups use <name>` followed only by `--model <slot=model>`, `--set <blank=text>` and `--name <part=name>`",
  ),
  v.check(
    (one) => one.kind !== 'setup' || one.about !== undefined,
    'a setup has `about`: { seen, does, who, cost }',
  ),
  v.check((one) => one.kind === 'setup' || one.folder === undefined, 'only a setup has a `folder`'),
);
export type Proposal = v.InferOutput<typeof ProposalSchema>;

export const ProposalsSchema = v.pipe(
  v.array(ProposalSchema),
  v.minLength(1, 'holds at least one proposal'),
  v.maxLength(50, 'holds at most 50 proposals'),
  v.check(
    (list) => list.filter((one) => one.kind === 'flow' || one.kind === 'setup').length <= 3,
    'holds at most 3 flows and setups together',
  ),
  v.check((list) => {
    const names = list
      .filter((one) => one.kind === 'flow')
      .map((one) => flowCommandOf(one.argv ?? [])?.name);
    return new Set(names).size === names.length;
  }, 'names the same flow twice'),
);

/** Checks `value` as a list of proposals; throws with what's wrong. */
export function parseProposals(value: unknown): Proposal[] {
  const list =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as { proposals?: unknown }).proposals
      : value;
  const result = v.safeParse(ProposalsSchema, list);
  if (result.success) return result.output;
  const issue = result.issues[0];
  const where = issue.path?.map((step) => String(step.key)).join('.') ?? '';
  throw new Error(`proposals${where ? `.${where}` : ''} ${issue.message}`);
}

/** A colony file a diff may change: inside the colony, not its ledger or its file history. */
export function colonyFile(home: string, file: string): string | undefined {
  const relative = file.replace(/\\/g, '/').replace(/^\.\//, '');
  if (path.isAbsolute(relative) || relative.split('/').includes('..')) return undefined;
  const first = relative.split('/')[0];
  if (first === 'ledger' || first === 'history' || first === '.git') return undefined;
  return path.join(home, ...relative.split('/'));
}

/**
 * A word as typed in a shell: Windows paths keep their backslashes, so it isn't escaped as JSON.
 * Double quotes work in bash, PowerShell and cmd; single quotes where those would change it.
 */
export function shellWord(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
  // A line break stays one line of the question.
  if (/[\r\n]/.test(arg)) return JSON.stringify(arg);
  if (!/["$`]|\\\\|\\$/.test(arg)) return `"${arg}"`;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** The request's question: what it is, then each proposal numbered, then how to answer. */
export function proposalsQuestion(question: string, proposals: readonly Proposal[]): string {
  const lines = proposals.flatMap((one, i) => {
    const what =
      one.kind === 'diff'
        ? `change ${one.file}`
        : `\`${COMMAND} ${one.argv!.map(shellWord).join(' ')}\``;
    const about = Object.entries(one.about ?? {}).map(
      ([key, value]) => `   ${key}: ${value.replace(/\s+/g, ' ')}`,
    );
    return [
      `${i + 1}. [${one.kind}] ${one.title}: ${what} (from ${one.from.join(', ')})`,
      ...about,
    ];
  });
  return [
    question.trim(),
    '',
    ...lines,
    '',
    `Answer all, none, or the numbers to make (e.g. 1,3): \`${COMMAND} decide <id> all\`.`,
  ].join('\n');
}

/** `all`, `none` or numbers (`1,3 4`) as the 0-based indexes accepted; throws on anything else. */
export function acceptedIndexes(answer: string, count: number): number[] {
  const said = answer.trim().toLowerCase();
  if (said === 'all') return [...Array(count).keys()];
  if (said === 'none') return [];
  const parts = said.split(/[\s,]+/).filter((part) => part !== '');
  const picked = new Set<number>();
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 1 || n > count) {
      throw new Error(`"${part}" isn't one of the proposals (1-${count})`);
    }
    picked.add(n - 1);
  }
  if (picked.size === 0) throw new Error('answer all, none, or the numbers (e.g. 1,3)');
  return [...picked].sort((a, b) => a - b);
}

/** The accepted ones in the order they're made: by kind, then as numbered. */
export function makingOrder(proposals: readonly Proposal[], accepted: readonly number[]): number[] {
  return [...accepted].sort(
    (a, b) =>
      PROPOSAL_KINDS.indexOf(proposals[a]!.kind) - PROPOSAL_KINDS.indexOf(proposals[b]!.kind) ||
      a - b,
  );
}

/**
 * `text` with a unified diff applied, hunk by hunk at the lines it names; undefined when a line it
 * keeps or removes isn't there (the diff no longer fits the file).
 */
export function applyDiff(text: string, diff: string): string | undefined {
  const lines = text === '' ? [] : text.split('\n');
  const endsWithNewline = text.endsWith('\n');
  if (endsWithNewline) lines.pop();
  const out: string[] = [];
  let at = 0;
  let hunks = 0;
  const diffLines = diff.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < diffLines.length; i++) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(diffLines[i]!);
    if (!header) continue;
    hunks++;
    const oldStart = Number(header[1]);
    const oldCount = header[2] === undefined ? 1 : Number(header[2]);
    const start = oldCount === 0 ? oldStart : oldStart - 1;
    if (start < at || start > lines.length) return undefined;
    out.push(...lines.slice(at, start));
    at = start;
    for (i++; i < diffLines.length && !diffLines[i]!.startsWith('@@'); i++) {
      const line = diffLines[i]!;
      if (line.startsWith('\\')) continue;
      const op = line[0];
      const body = line.slice(1);
      if (op === ' ' || op === '-') {
        if (lines[at] !== body) return undefined;
        if (op === ' ') out.push(body);
        at++;
      } else if (op === '+') {
        out.push(body);
      } else if (line === '' && i === diffLines.length - 1) {
        break;
      } else if (line === '') {
        // An empty context line some tools write without its space.
        if (lines[at] !== '') return undefined;
        out.push('');
        at++;
      }
    }
    i--;
  }
  if (hunks === 0) return undefined;
  out.push(...lines.slice(at));
  return out.join('\n') + ((endsWithNewline || text === '') && out.length > 0 ? '\n' : '');
}

/** True when `inner` is the folder `outer` or inside it (without case on Windows). */
export function folderWithin(inner: string, outer: string): boolean {
  const key = (folder: string): string => {
    const resolved = path.resolve(folder);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const rel = path.relative(key(outer), key(inner));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** The project of a folder: the one whose folder is it or holds it, the innermost first. */
export function projectOfFolder(
  projects: readonly { name: string; path: string | null }[],
  folder: string,
): string | undefined {
  return projects
    .filter((one) => one.path !== null && folderWithin(folder, one.path))
    .sort((a, b) => b.path!.length - a.path!.length)[0]?.name;
}

/**
 * A proposal's command with the sync's project added (P16 phase 7): a person proposed by a
 * folder's sync is hired into that folder's project, so it shows as the folder's.
 */
export function inProject(argv: readonly string[], project: string | undefined): string[] {
  const out = [...argv];
  if (project === undefined || out[0] !== 'create' || out[1] !== 'person') return out;
  const named = out.some((word, at) => word === '--project' && out[at + 1] === project);
  return named ? out : [...out, '--project', project];
}
