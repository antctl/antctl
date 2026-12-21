// `antctl review [--person <p>] [--project <p>] [--origin external] [--json]` and its actions,
// yours only: `review keep|edit|drop|promote <lesson>` (FR-02.06, FR-02.10, FR-03.23; P09 point 0.7
// and phase 4). The listing is open to anyone, a run's filtered by its lane's vendor; each action
// is recorded in the ledger and in file history, as you.
import { setupPath } from '../files/setup-path.js';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { UsageError } from '../errors.js';
import { readTextFile } from '../files/text.js';
import {
  reviewAction,
  reviewListing,
  reviewTarget,
  type PromoteTo,
  type ReviewListing,
  type ReviewTarget,
} from '../lessons/review.js';
import { COMMAND } from '../name.js';
import { resolveProgram } from '../proc/resolve.js';
import type { CommandSpec, Context } from './context.js';
import { shortId } from './ids.js';
import { table } from './status.js';
import { LAYERS } from '../context/build.js';
import { redactionNotices, withLedger } from './open.js';
import { withReadLedger } from './read-ledger.js';

/** The listing as lines. */
function listingLines(listing: ReviewListing): string[] {
  const lines: string[] = [];
  for (const group of listing.groups) {
    lines.push(`${group.person === 'team' ? 'the team' : group.person}:`);
    for (const entry of group.entries) {
      const tags = [
        entry.project ? `project ${entry.project}` : '',
        entry.origin === 'external' ? 'from outside content' : '',
        entry.proposal ? `proposed (request ${shortId(entry.proposal)})` : '',
      ].filter(Boolean);
      const what =
        entry.kind === 'lesson'
          ? `${entry.id ? shortId(entry.id) : '-'}  "${entry.title}"${entry.date ? `, ${entry.date.slice(0, 10)}` : ''}`
          : `no header (${entry.problem})`;
      lines.push(`  ${what}${tags.length > 0 ? ` [${tags.join(', ')}]` : ''}`, `    ${entry.path}`);
    }
  }
  if (listing.proposals.length > 0) {
    lines.push('proposals to you:');
    for (const proposal of listing.proposals) {
      lines.push(
        `  request ${shortId(proposal.request)}: ${proposal.person}'s lesson ${shortId(proposal.lesson)}, ${proposal.path}`,
        `    answer: ${COMMAND} decide ${shortId(proposal.request)} share|keep|drop`,
      );
    }
  }
  if (lines.length === 0) lines.push('no lesson waits for review');
  else {
    lines.push(
      `act on one: ${COMMAND} review keep|edit|drop <lesson>, or ${COMMAND} review promote <lesson> --to knowledge|team|project <p>`,
    );
  }
  if (listing.hidden > 0) {
    lines.push(`${listing.hidden} hidden: their project doesn't allow this run's vendor`);
  }
  return [...lines, ...layerLines(listing.layers)];
}

/** The knowledge layers in load order, each with its counts (P12 point 0.7). */
function layerLines(layers: ReviewListing['layers']): string[] {
  if (layers.length === 0) return [];
  return [
    'knowledge layers, in load order:',
    ...table([
      ['layer', 'folder', 'files', 'lessons', 'unreviewed'],
      ...layers.map((one) => [
        `${one.layer} ${LAYERS[one.layer]}`,
        one.folder,
        String(one.files),
        String(one.lessons),
        String(one.unreviewed),
      ]),
    ]).map((line) => `  ${line}`),
  ];
}

async function list(ctx: Context, options: Record<string, unknown>): Promise<void> {
  const origin = options.origin;
  if (origin !== undefined && origin !== 'external') {
    throw new UsageError(`--origin takes external, not "${String(origin)}"`);
  }
  const listing = await withReadLedger(ctx, (ledger) =>
    reviewListing(ledger, ctx.home.dir, {
      person: typeof options.person === 'string' ? options.person : undefined,
      project: typeof options.project === 'string' ? options.project : undefined,
      origin: origin === 'external' ? 'external' : undefined,
    }),
  );
  if (ctx.json) {
    ctx.io.stdout(`${JSON.stringify(listing, null, 2)}\n`);
    return;
  }
  ctx.io.stdout(
    listingLines(listing)
      .map((line) => `${line}\n`)
      .join(''),
  );
}

/** An editor setting split into words; double quotes keep spaces (e.g. a program's path). */
export function editorWords(text: string): string[] {
  return [...text.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]!);
}

/** Opens `$VISUAL` or `$EDITOR` on a copy of the target's file in your terminal; its new text. */
function editInTerminal(ctx: Context, target: ReviewTarget): string {
  const editor = ctx.io.env.VISUAL || ctx.io.env.EDITOR;
  if (!ctx.io.isTerminal || !editor) {
    throw new UsageError('give the new text with --file <file.md>', {
      fix: 'or run it in your terminal with $VISUAL or $EDITOR set',
    });
  }
  const dir = mkdtempSync(path.join(tmpdir(), 'review-'));
  const copy = path.join(dir, path.posix.basename(target.path));
  try {
    writeFileSync(copy, target.text);
    // Never a shell (ADR-0003): the editor's program is found as any program is, then its words.
    const [command, ...words] = editorWords(editor);
    const program =
      command === undefined
        ? undefined
        : path.isAbsolute(command)
          ? { program: command, prefix: [] }
          : resolveProgram({ command }, ctx.io.env);
    if (!program) throw new UsageError(`can't find the editor "${command ?? editor}"`);
    const result = spawnSync(program.program, [...program.prefix, ...words, copy], {
      stdio: 'inherit',
      env: ctx.io.env,
    });
    if (result.status !== 0) {
      throw new UsageError(
        `the editor exited with ${result.status ?? result.signal}: nothing changed`,
      );
    }
    return readFileSync(copy, 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs one action on the lesson `text` names, as the caller. */
async function act(
  ctx: Context,
  text: string,
  name: string,
  build: (target: ReviewTarget) => Promise<Parameters<typeof reviewAction>[3]>,
): Promise<void> {
  const done = await withLedger(ctx, async (ledger) => {
    const target = await reviewTarget(ledger, ctx.home.dir, ctx.io.cwd, text);
    ledger.onlyYou(`review ${name}`);
    return reviewAction(ledger, ctx.home.dir, target, await build(target));
  });
  const line =
    done.action === 'promote'
      ? `promoted ${done.path} to ${done.moved}; it's reviewed, and your text now`
      : done.action === 'drop'
        ? `dropped ${done.path}; \`${COMMAND} history ${done.path}\` can undo it`
        : `${done.action === 'keep' ? 'kept' : 'edited'} ${done.path}; it's reviewed, and your text now`;
  ctx.io.stdout(`${line}\n`);
  for (const notice of redactionNotices(done.recorded)) ctx.io.stderr(`${notice}\n`);
}

const LESSON_ARG = "the end of the lesson's id (6 or more characters), or its file";

const keepCommand: CommandSpec = {
  name: 'keep',
  yours: true,
  summary: 'keep a lesson as it is: it becomes reviewed, and your text',
  needsHome: true,
  configure(command) {
    command.argument('<lesson>', LESSON_ARG);
  },
  run: (ctx, args) => act(ctx, String(args[0]), 'keep', () => Promise.resolve({ action: 'keep' })),
};

const editCommand: CommandSpec = {
  name: 'edit',
  yours: true,
  // Without --file it opens your editor, in your terminal.
  terminal: (_args, options) => (options.file === undefined ? { kind: 'prompt' } : undefined),
  summary: 'change a lesson (from --file, or in your editor): it becomes reviewed',
  needsHome: true,
  configure(command) {
    command
      .argument('<lesson>', LESSON_ARG)
      .option('--file <file.md>', 'its new text; a lesson keeps its header unless you give one');
  },
  run: (ctx, args, options) =>
    act(ctx, String(args[0]), 'edit', async (target) => ({
      action: 'edit',
      text:
        typeof options.file === 'string'
          ? await readTextFile(setupPath(ctx, options.file, `${COMMAND} review edit --file`))
          : editInTerminal(ctx, target),
    })),
};

const dropCommand: CommandSpec = {
  name: 'drop',
  yours: true,
  summary: 'delete a lesson (file history keeps it)',
  needsHome: true,
  configure(command) {
    command.argument('<lesson>', LESSON_ARG).option('--why <text>', 'why, recorded with it');
  },
  run: (ctx, args, options) =>
    act(ctx, String(args[0]), 'drop', () =>
      Promise.resolve({
        action: 'drop',
        why: typeof options.why === 'string' ? options.why : undefined,
      }),
    ),
};

const promoteCommand: CommandSpec = {
  name: 'promote',
  yours: true,
  summary: "move a lesson into the person's knowledge, the team's, or a project's",
  needsHome: true,
  configure(command) {
    command
      .argument('<lesson>', LESSON_ARG)
      .argument('[project]', 'the project, with --to project')
      .requiredOption('--to <layer>', 'knowledge, team or project');
  },
  run(ctx, args, options) {
    const layer = String(options.to);
    const project = typeof args[1] === 'string' ? args[1] : undefined;
    let to: PromoteTo;
    if (layer === 'knowledge' || layer === 'team') to = { layer };
    else if (layer === 'project' && project !== undefined) to = { layer, project };
    else {
      throw new UsageError(`--to takes knowledge, team or project <p>, not "${layer}"`, {
        fix: `e.g. \`${COMMAND} review promote <lesson> --to project <name>\``,
      });
    }
    if (layer !== 'project' && project !== undefined) {
      throw new UsageError(`"${project}" goes with --to project only`);
    }
    return act(ctx, String(args[0]), 'promote', () => Promise.resolve({ action: 'promote', to }));
  },
};

export const reviewCommand: CommandSpec = {
  name: 'review',
  // Only reads: a console view may read from it (ADR-0033 point 2).
  reads: true,
  summary: 'list unreviewed lessons by person; keep, edit, drop or promote one (you only)',
  needsHome: true,
  subcommands: [keepCommand, editCommand, dropCommand, promoteCommand],
  configure(command) {
    command
      .option('--person <name>', "one person's lessons")
      .option('--project <name>', 'lessons tagged with this project')
      .option('--origin <origin>', 'external: lessons from runs that read outside content');
  },
  run: (ctx, _args, options) => list(ctx, options),
};
