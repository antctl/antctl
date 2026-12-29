// `antctl fire <process>` (FR-11.33; P12 point 0.7): fires a process now, without its `skip_if`,
// as one firing of its own (a `process.fired` row naming who fired it, and its task under the
// process's goal). Anyone may fire; it's refused with exit code 3, and recorded, while the process
// is paused or a firing of it is running or waiting to start. It pokes the daemon, which starts the
// task; with the daemon off the task waits in the ledger.
import { fireOnCommand } from '../daemon/fire.js';
import { COMMAND } from '../name.js';
import { coreCaller } from './caller.js';
import type { CommandSpec } from './context.js';
import { withHost } from './host.js';
import { shortId } from './ids.js';
import { guardedLoader, withLedger } from './open.js';

export const fireCommand: CommandSpec = {
  name: 'fire',
  summary: 'fire a process now, without its skip_if (refused while a firing of it runs)',
  needsHome: true,
  configure(command) {
    command
      .argument('<process>', 'the process, e.g. inbox-triage')
      .addHelpText('after', `\nExample:\n  ${COMMAND} fire inbox-triage`);
  },
  async run(ctx, args) {
    const name = String(args[0]);
    const settings = await ctx.settings();
    const line = await withLedger(
      ctx,
      (ledger) =>
        // A command's firing runs no check, so the host never starts (it starts on a first call).
        withHost(
          ctx,
          async (host) => {
            const fired = await fireOnCommand(
              {
                ledger: ledger.as(coreCaller()),
                home: ctx.home.dir,
                loader: guardedLoader(ctx, ledger),
                host,
                settings,
                log: () => undefined,
              },
              ledger,
              name,
            );
            const daemon = await ledger.daemon();
            const up = daemon !== undefined && (await ledger.holderAlive(daemon.holder));
            return `fired process ${name}: task ${shortId(fired.task)}${fired.lane ? ` on ${fired.lane}` : ''}; ${up ? 'the background helper starts it' : `it starts once the background helper runs (\`${COMMAND} daemon --detach\`)`}`;
          },
          settings,
        ),
      { poke: true },
    );
    ctx.io.stdout(`${line}\n`);
  },
};
