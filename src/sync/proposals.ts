// A sync's proposals (FR-14.16, ADR-0034 points 9 and 10): what the analyzer hands you as one
// request. Each one is the `antctl` command that makes it (argv), or a short unified diff to one of
// the colony's own files with the hash of the file it was made from; each lists what it came from.
// `decide <id> all|none|1,3` runs the accepted ones as you, in order: the project, then persons,
// processes, settings and diffs. A diff applies only while the file's hash is still its own.
import path from 'node:path';
import * as v from 'valibot';
import { COMMAND } from '../name.js';

/** The purpose of a proposals request, on its `request.raised` row. */
export const SYNC_PROPOSALS = 'sync-proposals';

/** What a proposal is about, in the order accepted ones are made. */
export const PROPOSAL_KINDS = ['project', 'person', 'process', 'setting', 'diff'] as const;
export type ProposalKind = (typeof PROPOSAL_KINDS)[number];

/** Commands a proposal may not run: they ask, open a terminal, or answer for you. */
const NOT_PROPOSED = new Set(['daemon', 'decide', 'report', 'request', 'sync', 'ui']);

const text = v.pipe(v.string(), v.trim(), v.minLength(1, "can't be empty"));

export const ProposalSchema = v.pipe(
  v.object({
    kind: v.picklist(PROPOSAL_KINDS, `must be one of ${PROPOSAL_KINDS.join(', ')}`),
    title: text,
    /** Where it came from: session ids, file paths, commit ids. */
    from: v.pipe(v.array(text), v.minLength(1, 'names what it came from')),
    /** The command that makes it, after `antctl`. */
    argv: v.optional(v.pipe(v.array(v.string()), v.minLength(1))),
    /** A change to an existing file of the colony: its path from the colony's folder. */
    file: v.optional(text),
    /** The file's sha-256 (hex) it was made from; filled in when the request is raised. */
    hash: v.optional(v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/, 'is a sha-256 in hex'))),
    /** The unified diff (`@@ -a,b +c,d @@` hunks). */
    diff: v.optional(text),
  }),
  v.check(
    (one) =>
      one.kind === 'diff'
        ? one.file !== undefined && one.diff !== undefined && one.argv === undefined
        : one.argv !== undefined && one.diff === undefined,
    'a diff has `file` and `diff`; every other proposal has `argv`',
  ),
  v.check(
    (one) => one.argv === undefined || !NOT_PROPOSED.has(one.argv[0] ?? ''),
    `a proposal's command can't be one of ${[...NOT_PROPOSED].join(', ')}`,
  ),
);
export type Proposal = v.InferOutput<typeof ProposalSchema>;

export const ProposalsSchema = v.pipe(
  v.array(ProposalSchema),
  v.minLength(1, 'holds at least one proposal'),
  v.maxLength(50, 'holds at most 50 proposals'),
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

/** The request's question: what it is, then each proposal numbered, then how to answer. */
export function proposalsQuestion(question: string, proposals: readonly Proposal[]): string {
  const lines = proposals.map((one, i) => {
    const what =
      one.kind === 'diff'
        ? `change ${one.file}`
        : `\`${COMMAND} ${one.argv!.map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg)).join(' ')}\``;
    return `${i + 1}. [${one.kind}] ${one.title}: ${what} (from ${one.from.join(', ')})`;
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
