// `antctl tree [--folder <path>]` (P38 point 1): the work of one folder as a tree: the sessions,
// the agents under each as recorded (who started whom), each one's state, the questions climbing the
// tree, what waits for a decision and what happened. `--json` is what the screen reads; without it,
// a plain indented tree. The folder defaults to the current one and matches the way a folder's work
// is found everywhere (the folder, or one holding it or inside it).
import path from 'node:path';
import { tokensText } from '../scorecard/tokens.js';
import { buildTree } from '../tree/build.js';
import { treeText } from '../ui/tree-text.js';
import type { CommandSpec, Context } from './context.js';
import { withReadLedger } from './read-ledger.js';

async function run(ctx: Context, folder: string | undefined): Promise<void> {
  const data = await withReadLedger(ctx, (ledger) =>
    buildTree(ledger, {
      home: ctx.home.dir,

      folder: path.resolve(ctx.io.cwd, folder ?? '.'),
    }),
  );
  ctx.io.stdout(
    ctx.json
      ? `${JSON.stringify(data, null, 2)}\n`
      : `${treeText(data, (count) => `${tokensText(count)} tokens`).join('\n')}\n`,
  );
}

export const treeCommand: CommandSpec = {
  name: 'tree',
  summary: "show a folder's work as a tree: who started whom, their states and questions",
  needsHome: true,
  reads: true,
  sameForAll: true,
  configure(command) {
    command.option('--folder <path>', 'the folder to show (default: the current one)');
  },
  async run(ctx, _args, options) {
    await run(ctx, typeof options.folder === 'string' ? options.folder : undefined);
  },
};
