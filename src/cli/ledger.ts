import { Option } from 'commander';
import { AppError, RefusedError, UsageError } from '../errors.js';
import { findChanges } from '../history/recorder.js';
import { LEDGER_DIR } from '../home/home.js';
import { LEASES, type ChainProblem, type ChainReport, type Ledger } from '../ledger/ledger.js';
import { COMMAND, LEDGER_FILE, PRODUCT_NAME } from '../name.js';
import type { CommandSpec } from './context.js';
import { VIEW_COMMANDS } from './ledger-views.js';
import { withLedger } from './open.js';
import { withReadLedger } from './read-ledger.js';

/** Rows shown when no `--limit` is given (may change). */
export const DEFAULT_LIMIT = 100;

const UNITS_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

/** `--since`: an ISO-8601 date or time, or a span back from now such as `30m`, `2h`, `7d`. */
export function parseSince(value: string, now: number = Date.now()): string {
  const span = /^(\d+)([mhd])$/.exec(value.trim());
  if (span) return new Date(now - Number(span[1]) * UNITS_MS[span[2]!]!).toISOString();
  if (/^\d{4}-\d{2}-\d{2}/.test(value.trim())) {
    const time = Date.parse(value.trim());
    if (Number.isFinite(time)) return new Date(time).toISOString();
  }
  throw new UsageError(`bad --since value "${value}"`, {
    fix: 'give a date or time such as 2026-12-09 or 2026-12-09T14:00Z, or a span such as 30m, 2h, 7d',
  });
}

function parseLimit(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new UsageError(`bad --limit value "${value}"`, { fix: 'give a whole number' });
  }
  return Number(value);
}

export { formatRow, localTime } from './rows.js';
import { formatRow, localTime } from './rows.js';

const lines = (out: string[]): string => out.map((line) => `${line}\n`).join('');

/** A row as people see it: `#12`, with its machine when it's another machine's chain (may change). */
function rowName(ledger: Ledger, machine: string, seq: number): string {
  return machine === ledger.machine ? `#${seq}` : `#${seq} of machine ${machine.slice(0, 8)}`;
}

/** One break, in words (FR-12.14). */
export function describeProblem(ledger: Ledger, problem: ChainProblem): string {
  const name = rowName(ledger, problem.machine, problem.seq);
  const what =
    problem.type === undefined ? '' : ` (${problem.type}, ${localTime(problem.at ?? '')})`;
  switch (problem.kind) {
    case 'missing':
      return problem.through !== undefined && problem.through > problem.seq
        ? `rows ${name} to #${problem.through} are missing: they were deleted`
        : `row ${name} is missing: it was deleted`;
    case 'changed':
      return `row ${name}${what} was changed: its content doesn't match its checksum`;
    case 'link':
      return `row ${name}${what} doesn't follow from the row before it: a checksum was changed`;
  }
}

function chainLine(ledger: Ledger, chain: ChainReport): string {
  const prefix = chain.machine === ledger.machine ? '' : `machine ${chain.machine.slice(0, 8)}: `;
  return chain.from === 'checkpoint'
    ? `${prefix}checked ${chain.checked} new rows after checkpoint #${chain.anchor} (${chain.rows} rows in all)`
    : `${prefix}checked all ${chain.checked} rows`;
}

// `antctl ledger verify` (P01 phase 6; FR-12.14, ADR-0028).
const verifyCommand: CommandSpec = {
  name: 'verify',
  summary: 'check the checksum chain from the last checkpoint, and write a new checkpoint',
  needsHome: true,
  configure(command) {
    command.option('--full', 'check the whole chain, not only the rows after the last checkpoint');
  },
  async run(ctx, _args, options) {
    await withLedger(ctx, async (ledger) => {
      const result = await ledger.verify({ full: options.full === true });
      const out: string[] = [];
      for (const chain of result.chains) {
        if (chain.fellBack) out.push(`${chain.fellBack}; checked the whole chain`);
        out.push(chainLine(ledger, chain));
        for (const accepted of chain.accepted) {
          out.push(`accepted by re-anchor #${accepted.by}: ${describeProblem(ledger, accepted)}`);
        }
        for (const problem of chain.problems) out.push(describeProblem(ledger, problem));
      }
      if (result.chains.length === 0) out.push('the ledger has no history rows yet');
      if (result.checkpoint) out.push(`wrote checkpoint #${result.checkpoint.seq}`);
      if (result.ok) out.push('chain ok');
      ctx.io.stdout(lines(out));
      if (result.firstBad) {
        throw new AppError(
          `the checksum chain is broken: ${describeProblem(ledger, result.firstBad)}`,
          {
            fix: `look at it with \`${COMMAND} ledger\`; to accept the ledger as it is now, run \`${COMMAND} ledger reanchor --reason "<why>"\``,
          },
        );
      }
    });
  },
};

/** The reason recorded when `--reason` isn't given (may change). */
export const NO_REASON = 'no reason given';

// `antctl ledger reanchor` (P01 phase 6; FR-12.16, ADR-0028). No confirmation.
const reanchorCommand: CommandSpec = {
  name: 'reanchor',
  yours: true,
  summary: 'accept the ledger as it is now as a new start for the checksum chain',
  needsHome: true,
  configure(command) {
    command.option('--reason <why>', 'why you accept it; recorded with the re-anchor');
  },
  async run(ctx, _args, options) {
    const given = typeof options.reason === 'string' ? options.reason.trim() : '';
    await withLedger(ctx, async (ledger) => {
      const { row, accepted } = await ledger.reanchor(given === '' ? NO_REASON : given);
      const out = [`re-anchored the checksum chain at row #${row.seq}`];
      if (accepted.length === 0) out.push('the chain had no breaks');
      for (const problem of accepted) out.push(`accepted: ${describeProblem(ledger, problem)}`);
      ctx.io.stdout(lines(out));
    });
  },
};

// `antctl ledger scrub <row>` (P01 phase 6; FR-12.15, ADR-0028). No confirmation.
const scrubCommand: CommandSpec = {
  name: 'scrub',
  yours: true,
  summary: "blank a row's content, such as a leaked secret, here and in every snapshot",
  needsHome: true,
  configure(command) {
    command.argument('<row>', 'the row: its number such as #12, or its ID');
  },
  async run(ctx, args) {
    await withLedger(ctx, async (ledger) => {
      const result = await ledger.scrub(String(args[0]));
      const fields = result.blanked.length > 0 ? ` (${result.blanked.join(', ')})` : '';
      const out = [
        `scrubbed row #${result.target.seq} (${result.target.type}): blanked its text${fields}, kept its checksum and what state is rebuilt from; the scrub is row #${result.row.seq}`,
      ];
      if (result.blobs.length > 0) out.push('blanked the file version or output it held too');
      out.push(
        result.snapshots.length === 0
          ? 'no snapshot held it'
          : `scrubbed it in ${result.snapshots.length} snapshot(s): ${result.snapshots.join(', ')}`,
      );
      if (!result.walCleared) {
        out.push(
          `note: another process has the ledger open, so the old content may stay in ${LEDGER_FILE}-wal until it closes`,
        );
      }
      if (!result.vacuumed) {
        out.push(
          `note: another process held the ledger, so it wasn't vacuumed: pages freed before the scrub may still hold old copies of the text`,
        );
      }
      if (result.snapshotsNotVacuumed.length > 0) {
        out.push(
          `note: another process held the snapshot(s) ${result.snapshotsNotVacuumed.join(', ')}, so they weren't vacuumed: pages freed before may still hold old copies of the text`,
        );
      }
      ctx.io.stdout(lines(out));
    });
  },
};

// `antctl ledger snapshot` (P01 phase 7; FR-12.24, ADR-0028). The daemon takes them later.
const snapshotCommand: CommandSpec = {
  name: 'snapshot',
  summary: "take today's snapshot of the ledger now, into ledger/backups/",
  needsHome: true,
  async run(ctx) {
    await withLedger(
      ctx,
      async (ledger) => {
        const keep = (await ctx.settings()).ledger.snapshots;
        const result = await ledger.snapshot({ replace: true, keep });
        const out = [`took the snapshot ${LEDGER_DIR}/backups/${result.name}`];
        if (result.removed.length > 0)
          out.push(`removed older snapshots: ${result.removed.join(', ')}`);
        ctx.io.stdout(lines(out));
      },
      { snapshot: false },
    );
  },
};

// `antctl ledger restore <date>` (P01 phase 7, P04 phase 10; FR-12.26, ADR-0029). The leases it
// takes are the rule for when it's safe: no other restore and no recording of file history in
// progress; and the ledger refuses it while a run is running. Every cache is rebuilt from the
// restored history and every run token ends. Other processes may keep the ledger open: the
// snapshot is copied in inside one write transaction, so they wait for it like for any write and
// then read the restored rows (may change: the daemon, once it exists, joins the leases checked
// here).
const restoreCommand: CommandSpec = {
  name: 'restore',
  yours: true,
  summary: 'restore a snapshot of the ledger, keeping the current one beside it',
  needsHome: true,
  configure(command) {
    command.argument(
      '<date>',
      'the snapshot: its date such as 2026-12-08, or a name in ledger/backups',
    );
  },
  async run(ctx, args) {
    await withLedger(
      ctx,
      async (ledger) => {
        // Yours only (FR-12.28), before any lease is taken.
        ledger.onlyYou('ledger restore');
        const held: string[] = [];
        try {
          for (const name of [LEASES.restore, LEASES.fileHistory]) {
            const taken = await ledger.takeLease(name);
            if (!taken.taken) {
              throw new RefusedError(
                `another process (pid ${taken.lease.holder.pid}) holds the ${name} lease, so restoring now isn't safe`,
                { fix: 'wait for it to finish, or stop it, then try again' },
              );
            }
            held.push(name);
          }
          const result = await ledger.restore(String(args[0]));
          const latest = await ledger.fileLatest();
          const { changes } = await findChanges(ctx.home.dir, latest);
          const out = [
            `restored the snapshot ${result.snapshot}: ${result.rows} history rows`,
            `kept the ledger it replaced as ${LEDGER_DIR}/backups/${result.replaced}`,
            ...(result.kept > 0
              ? [
                  `kept ${result.kept} limit, grant and registry row(s) written since the snapshot, so the current limits and grants hold`,
                ]
              : []),
            `wrote the restored row #${result.row.seq} and re-anchored the checksum chain at #${result.reanchored.row.seq}`,
          ];
          if (changes.length === 0) {
            out.push('no file in your colony changed since the snapshot');
          } else {
            out.push(
              `files changed since the snapshot (the next command that reads your colony records them as changed outside ${PRODUCT_NAME}):`,
            );
            for (const change of changes) {
              const kind =
                change.hash === null
                  ? 'deleted'
                  : latest.get(change.path)?.hash
                    ? 'changed'
                    : 'created';
              out.push(`  ${kind}  ${change.path}`);
            }
          }
          ctx.io.stdout(lines(out));
        } finally {
          for (const name of held.reverse()) await ledger.releaseLease(name);
        }
      },
      { snapshot: false },
    );
  },
};

// `antctl ledger rebuild` (P04 phases 1 and 8; ADR-0022 point 3, ADR-0030, FR-08.08): rebuilds
// the caches (lane states, tasks, runs, run tokens, reports, usage, pools, agents, projects,
// worktrees and lessons) from history, which is the truth.
const rebuildCommand: CommandSpec = {
  name: 'rebuild',
  summary: 'rebuild the caches (lanes, tasks, runs, reports, usage, pools, lessons) from history',
  needsHome: true,
  async run(ctx) {
    await withLedger(ctx, async (ledger) => {
      await ledger.rebuild();
      ctx.io.stdout(
        'rebuilt lane states, tasks, runs, run tokens, reports, usage, pools, agents, projects, worktrees and lessons from history\n',
      );
    });
  },
};

// Lists history rows (P01 phase 4; FR-12.06, ADR-0028); the chain's subcommands are phase 6's.
export const ledgerCommand: CommandSpec = {
  name: 'ledger',
  // Only reads: a console view may read from it (ADR-0033 point 2).
  reads: true,
  summary: 'list history rows; show, list and feed give its views',
  needsHome: true,
  configure(command) {
    command
      .option('--type <type>', 'only rows of this event type, e.g. goal.created')
      .option('--actor <actor>', 'only rows by this actor, e.g. local')
      .option('--since <time>', 'only rows from this time on: a date or time, or 30m, 2h, 7d')
      .addOption(
        new Option('--limit <n>', 'show at most the latest n rows').default(String(DEFAULT_LIMIT)),
      );
  },
  subcommands: [
    verifyCommand,
    reanchorCommand,
    scrubCommand,
    snapshotCommand,
    restoreCommand,
    rebuildCommand,
    ...VIEW_COMMANDS,
  ],
  async run(ctx, _args, options) {
    const filter = {
      type: options.type as string | undefined,
      actor: options.actor as string | undefined,
      since: options.since === undefined ? undefined : parseSince(String(options.since)),
      limit: parseLimit(String(options.limit)),
    };
    await withReadLedger(ctx, async (ledger) => {
      const rows = await ledger.history(filter);
      if (ctx.json) {
        ctx.io.stdout(`${JSON.stringify(rows)}\n`);
      } else if (rows.length === 0) {
        ctx.io.stdout('no history rows\n');
      } else {
        ctx.io.stdout(lines(rows.map(formatRow)));
      }
    });
  },
};
