// `antctl decide <id> "<answer>" [--why]`: the older name of `antctl answer`, kept working for two
// releases and no longer taught or listed (P88 question a). It answers the same way (`answer.ts`).
import { answerById } from './answer.js';
import type { CommandSpec } from './context.js';

export const decideCommand: CommandSpec = {
  name: 'decide',
  hidden: true,
  summary: 'the older name of answer',
  needsHome: true,
  configure(command) {
    command
      .argument('<id>', "the request's id (6 or more of its last characters)")
      .argument('<answer>', 'the answer')
      .option('--why <text>', 'why, recorded with the answer');
  },
  async run(ctx, args, options) {
    await answerById(ctx, String(args[0]), String(args[1]), {
      up: false,
      why: typeof options.why === 'string' ? options.why : undefined,
      note: undefined,
      as: 'decide',
    });
  },
};
