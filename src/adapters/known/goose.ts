import type { KnownTool } from './types.js';

export const goose: KnownTool = {
  name: 'goose',
  label: 'Goose',
  program: 'goose',
  version: '1.64.0',
  read: '2026-12-29',
  docs: 'https://goose-docs.ai/docs/guides/goose-cli-commands',
  adapter: {
    companyOpen:
      'It depends on the provider you set up in Goose: fill in the company that gets your text.',
    models: [
      { id: 'default', tier: 'mid' },
      { id: 'claude-4-sonnet', tier: 'mid', vendor: 'anthropic' },
    ],
    dontAsk: [],
    session: 'chosen',
    printsAtEnd: true,
    login: 'set up a provider with `{{program}} configure`',
    install:
      'install Goose (see https://goose-docs.ai/docs/getting-started/installation), so that `{{program}}` runs in your terminal',
    notes: [
      'The prompt goes in on stdin (-i -). --quiet prints only the answer.',
      '--name starts a session named by our id; with --resume it goes on.',
      'Goose has no "don\'t ask" flag, only the variable GOOSE_MODE=auto, which is set for each turn',
      'unless you chose flags of your own, also none.',
      'The list of flags is empty, so the check says "none in its adapter". To turn the variable off,',
      "so that Goose's own setting holds: {{command}} lane flags goose --none",
      'Which models work, and their names, depends on your provider.',
    ],
    code: {
      turnArgs: String.raw`// The arguments of one turn; the prompt is written to the input of the program.
function turnArgs({ model, prompt, session, resume, dontAsk, ownFlags }) {
  const args = ['run', '-i', '-', '--quiet'];
  if (resume) args.push('--resume');
  args.push('--name', session);
  if (model !== 'default') args.push('--model', model);
  args.push(...dontAsk);
  // With flags of your own (also none), GOOSE_MODE is left to Goose's own setting.
  return { args, stdin: prompt, ...(ownFlags ? {} : { env: { GOOSE_MODE: 'auto' } }) };
}`,
    },
  },
};
