import type { KnownTool } from './types.js';

export const copilot: KnownTool = {
  name: 'copilot',
  label: 'GitHub Copilot CLI',
  program: 'copilot',
  version: '1.0.129',
  read: '2026-12-29',
  docs: 'https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference',
  adapter: {
    company: 'github',
    models: [
      { id: 'default', tier: 'mid' },
      { id: 'claude-haiku-5.5', tier: 'cheap', vendor: 'anthropic' },
      { id: 'gpt-5.3-codex', tier: 'mid', vendor: 'openai' },
      { id: 'claude-opus-5.5', tier: 'strong', vendor: 'anthropic' },
    ],
    dontAsk: ['--allow-all', '--no-ask-user'],
    session: 'chosen',
    printsAtEnd: true,
    login: 'log in with `{{program}} login`',
    install:
      'install GitHub Copilot CLI (npm install -g @github/copilot), so that `{{program}}` runs in your terminal',
    notes: [
      'The prompt goes in on stdin, with no -p. -s prints only the answer, as plain text.',
      '--session-id with a new UUID starts that session; with the same one it goes on.',
    ],
    code: {
      turnArgs: String.raw`// The arguments of one turn; the prompt is written to the input of the program. The first turn and
// a later one are the same: --session-id makes the session or goes on in it.
function turnArgs({ model, prompt, session, dontAsk }) {
  const args = [...dontAsk, '-s'];
  if (session) args.push('--session-id', session);
  if (model !== 'default') args.push('--model', model);
  return { args, stdin: prompt };
}`,
    },
  },
};
