// The command side of changing one person or process (FR-14.22 to FR-14.24, P39): runs the change
// through the fleet's checks, as the caller, and prints what changed and the files written.
import { changePart, type PartChanged, type PartOf } from '../agents/change-part.js';
import type { FleetEnv } from '../fleets/apply.js';
import { readLanes } from '../lanes/lanes-file.js';
import type { Ledger } from '../ledger/ledger.js';
import { confirmChange } from './confirm.js';
import type { Context } from './context.js';
import { guardedLoader, redactionNotices, withLedger } from './open.js';
import { toolProgramNames } from './tools.js';

/** The fleet's checks, as the caller, writing what passes. */
export async function partEnv(ctx: Context, ledger: Ledger): Promise<FleetEnv> {
  const { file: lanes } = await readLanes(ctx.home.dir);
  return {
    home: ctx.home.dir,
    lanes,
    loader: guardedLoader(ctx, ledger),
    ledger,
    record: true,
    confirm: async (change, command, about) =>
      confirmChange(
        {
          io: ctx.io,
          ledger,
          home: ctx.home.dir,
          toolPrograms: await toolProgramNames(ctx, ledger),
        },
        { change, command, about },
      ),
  };
}

/** Changes `kind` `name` and prints the result; `done` is the line for a change. */
export async function runPartChange<K extends 'person' | 'process'>(
  ctx: Context,
  kind: K,
  name: string,
  command: string,
  change: (value: PartOf<K>) => void,
): Promise<PartChanged> {
  const result = await withLedger(
    ctx,
    async (ledger) => changePart(await partEnv(ctx, ledger), kind, name, command, change),
    { record: true, snapshot: true, poke: true },
  );
  const wrote = result.applied?.wrote ?? [];
  if (ctx.json) {
    ctx.io.stdout(`${JSON.stringify({ [kind]: name, changes: result.changes, wrote })}\n`);
  } else {
    const lines =
      result.changes.length === 0
        ? [`${kind} ${name} is already so; nothing changed`]
        : [
            `changed ${kind} ${name}:`,
            ...result.changes.map((one) => `  ${one}`),
            ...wrote.map((file) => `  wrote ${file}`),
          ];
    ctx.io.stdout(lines.map((line) => `${line}\n`).join(''));
  }
  for (const line of redactionNotices(result.applied?.recorded ?? [])) ctx.io.stderr(`${line}\n`);
  return result;
}
