// Opening the UI (P38 point 6; DESIGN A10; FR-17; ADR-0033, ADR-0037): `antctl ui [folder]`, and
// `antctl` alone in a terminal. It shows one folder's work: the agent tree, the selected agent's
// terminal (watch only) and the history, read in this process from the ledger, as you. Closing it
// stops nothing. With no terminal it refuses. Loaded only when the UI opens (bundled in one file for
// a fast start, P28), so other commands don't load the renderer.
import path from 'node:path';
import type { Context } from '../cli/context.js';
import { UsageError } from '../errors.js';
import { COMMAND } from '../name.js';
import { keepStartTimes } from '../proc/start-time.js';
import { startUi } from './app.js';
import { copyText } from './clipboard.js';
import { askBackground } from './background.js';
import { colorDepth, setColorDepth, setLight } from './color.js';
import { hiddenStore } from './hidden.js';
import { startHerdrStatus } from './herdr-status.js';
import { UiMouse } from './mouse.js';
import { noteUiOpen } from './presence.js';
import { openSource } from './source.js';
import { startUiTitle } from './title.js';

/** How long the UI keeps a process's start time: about one refresh. */
const START_TIMES_MS = 30_000;

/** Opens the UI for `folder` (default: the current folder) in your terminal until `q`. */
export async function openUi(
  ctx: Context,
  options: { folder?: string; session?: string } = {},
): Promise<void> {
  const terminal = ctx.io.isTerminal === true ? ctx.io.terminal : undefined;
  if (!terminal) {
    throw new UsageError('the UI needs a terminal', {
      fix: `run \`${COMMAND} ui\` in a terminal; \`${COMMAND} --help\` lists the commands`,
    });
  }
  const folder = path.resolve(ctx.io.cwd, options.folder ?? '.');
  const settings = await ctx.settings();
  // Each read asks whether processes are alive; their start times are kept a little while.
  keepStartTimes(START_TIMES_MS);
  const output = terminal.output as unknown as NodeJS.WriteStream;
  const input = terminal.input as unknown as NodeJS.ReadStream;
  setColorDepth(colorDepth(ctx.io.env, output));
  const depth = colorDepth(ctx.io.env, output);
  const mouse = new UiMouse(input, output);
  // Asked before anything else reads your terminal; with no colours there is nothing to choose.
  const { colors } = settings.ui;
  setLight(
    depth !== 'none' &&
      (colors === 'light' ||
        (colors === 'auto' && (await askBackground(input, output, mouse)) === 'light')),
  );
  const source = await openSource(ctx, folder, options.session).catch((error: unknown) => {
    input.setRawMode?.(false);
    mouse.dispose();
    throw error;
  });
  // Drags too: the UI selects text by itself (P64).
  mouse.set({ tracking: 'drag', focus: false });
  const herdr = startHerdrStatus({ env: ctx.io.env, write: (text) => void output.write(text) });
  // The UI's own title counts the project's open sessions (P46 point 5).
  const title = startUiTitle({ write: (text) => void output.write(text) });
  const noteClosed = noteUiOpen(ctx.home.dir, folder);
  try {
    const shell = startUi(
      {
        source,
        folder,
        depth,
        mouse,
        refreshMs: settings.ui.refreshMs,
        onData: (data) => {
          herdr.report(data);
          title.report(data);
        },
        hidden: hiddenStore(ctx.home.dir, folder),
        copy: (text) => copyText(text, (codes) => void output.write(codes), ctx.io.env),
      },
      { stdin: input, stdout: output },
    );
    await shell.instance.waitUntilExit();
  } finally {
    herdr.stop();
    title.stop();
    noteClosed();
    mouse.dispose();
    await source.close();
  }
  ctx.io.stdout(`── UI closed: the agents keep running; \`${COMMAND} ui\` opens it again\n`);
}
