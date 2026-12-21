// `antctl ui [folder]`, and `antctl` with no subcommand in a terminal (P38 point 6; FR-17; DESIGN
// A10): opens the UI, which shows one folder's agents, the selected agent's terminal and the
// history. Loaded only then, so every other command starts without the renderer.
import { existsSync } from 'node:fs';
import { COMMAND, ENV_PREFIX, PRODUCT_NAME } from '../name.js';
import { foundSession } from '../sessions/outside.js';
import type { CommandSpec, Context } from './context.js';

/** Set to 1, the UI loads its files one by one instead of the bundle (for measuring and as an escape hatch). */
export const UI_UNBUNDLED_ENV = `${ENV_PREFIX}UI_UNBUNDLED`;

type UiModule = typeof import('../ui/open.js');

/**
 * The UI's code: the one bundled file (dist/ui/bundle.js, ADR-0037) when it's next to the built
 * files, which reads one file instead of about a hundred; otherwise the file-for-file module, as
 * when running from src/ (tests). The bundle's URL is a variable so tsc doesn't look for a
 * src/ui/bundle.ts.
 */
async function loadUi(env: NodeJS.ProcessEnv): Promise<UiModule> {
  const bundle = new URL('../ui/bundle.js', import.meta.url);
  if (env[UI_UNBUNDLED_ENV] !== '1' && existsSync(bundle)) {
    return (await import(bundle.href)) as UiModule;
  }
  return import('../ui/open.js');
}

/**
 * The session the UI is opened from (P46 point 4): the one antctl named with `--session`, else the
 * calling agent session when the command is run by hand inside one; none from a plain shell.
 */
async function viewerOf(ctx: Context, named: string | undefined): Promise<string | undefined> {
  if (named !== undefined && named !== '') return named;
  try {
    if (foundSession(ctx.io.env, process.ppid).tool === 'shell') return undefined;
    const { withLedger } = await import('./open.js');
    const { callingSession } = await import('./session.js');
    return await withLedger(
      ctx,
      async (ledger) => (await callingSession(ctx, ledger))?.session.id,
      {
        snapshot: false,
      },
    );
  } catch {
    return undefined;
  }
}

export const uiCommand: CommandSpec = {
  name: 'ui',
  yours: true,
  terminal: { kind: 'holds', hint: 'this is the UI' },
  summary: `open the UI (also \`${COMMAND}\` alone in a terminal): the agents under your sessions, the selected one's terminal and the history`,
  needsHome: true,
  configure(command) {
    command
      .argument('[folder]', 'the folder to show (default: the current one)')
      .option(
        '--session <id>',
        `the session this UI is opened from, marked (this session); set when ${PRODUCT_NAME} opens the UI`,
      );
  },
  async run(ctx, args, options) {
    const { openUi } = await loadUi(ctx.io.env);
    const folder = typeof args[0] === 'string' && args[0] !== '' ? args[0] : undefined;
    const session = await viewerOf(
      ctx,
      typeof options.session === 'string' ? options.session : undefined,
    );
    await openUi(ctx, {
      ...(folder === undefined ? {} : { folder }),
      ...(session === undefined ? {} : { session }),
    });
  },
};
