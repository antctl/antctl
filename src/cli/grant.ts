import type { Command } from 'commander';
import {
  giveGrant,
  revokeGrant,
  type GrantChanged,
  type GrantRequestIn,
} from '../grants/change.js';
import { GRANT_KINDS } from '../grants/grants.js';
import type { CommandSpec, Context } from './context.js';
import { redactionNotices, withLedger } from './open.js';

/** Runs one give or take-back and prints what changed. */
async function run(ctx: Context, request: GrantRequestIn, giving: boolean): Promise<void> {
  const changed: GrantChanged = await withLedger(
    ctx,
    (ledger) => (giving ? giveGrant : revokeGrant)({ ledger, home: ctx.home.dir }, request),
    // A hand edit made before this change is recorded, with any mismatch, first.
    { record: true },
  );
  const what = `${request.kind} ${request.name}`;
  if (changed.same) {
    ctx.io.stdout(
      giving
        ? `${changed.agent} holds ${what} already: nothing to give\n`
        : `${changed.agent} doesn't hold ${what}: nothing to take back\n`,
    );
    return;
  }
  const lines = [
    giving
      ? `gave ${what} to ${changed.agent} (row #${changed.rows[0]!.seq})`
      : `took ${what} back from ${changed.agent} (row #${changed.rows[0]!.seq})`,
    ...changed.ended.map((id) => `  ended run ${id}, which held it: revoked`),
  ];
  ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
  for (const line of redactionNotices(changed.recorded)) ctx.io.stderr(`${line}\n`);
}

function configure(command: Command): void {
  command
    .argument('<agent>', 'a person or process')
    .argument('<kind>', GRANT_KINDS.join(', '))
    .argument('<name>', "a credential's name, a site's host, or a person");
}

const args = (values: unknown[]): GrantRequestIn => ({
  agent: String(values[0]),
  kind: String(values[1]),
  name: String(values[2]),
});

// `antctl grant <agent> credential <name>|site <site>|as <person>` (P05 phase 5; FR-03.18,
// FR-03.19, FR-05.12, FR-07.05, FR-01.09): by you or a holder; running as a person by you, that
// person or its creator, and only to a process. Nobody grants itself anything.
export const grantCommand: CommandSpec = {
  name: 'grant',
  summary: 'give a person or process a credential, a site, or a person to run as',
  needsHome: true,
  configure,
  async run(ctx, values) {
    await run(ctx, args(values), true);
  },
};

// `antctl revoke <agent> credential <name>|site <site>|as <person>` (P05 phase 5; FR-03.20,
// FR-07.12): by whoever gave it, or you; the runs that hold it end `revoked`.
export const revokeCommand: CommandSpec = {
  name: 'revoke',
  summary: 'take a grant back; the runs that hold it end',
  needsHome: true,
  configure,
  async run(ctx, values) {
    await run(ctx, args(values), false);
  },
};
