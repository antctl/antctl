import type { KnownTool } from './types.js';

export const pi: KnownTool = {
  name: 'pi',
  label: 'Pi',
  program: 'pi',
  version: '1.12.0',
  read: '2026-12-29',
  docs: 'https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/cli.md',
  adapter: {
    companyOpen:
      'It depends on the provider you set up in Pi: fill in the company that gets your text.',
    models: [
      { id: 'default', tier: 'mid' },
      { id: 'sonnet', tier: 'mid', vendor: 'anthropic' },
    ],
    dontAsk: ['--approve'],
    session: 'chosen',
    printsAtEnd: true,
    login: 'log in with `{{program}} auth login <provider>`',
    install:
      'install Pi (npm install -g --ignore-scripts @earendil-works/pi-coding-agent), so that `{{program}}` runs in your terminal',
    notes: [
      'The prompt goes in on stdin. -p only prints the answer and exits: it takes no value here, and',
      'a word after it that is no flag would be taken for a prompt.',
      '--session-id opens the session with that id, or makes it: every turn is the same command.',
      "Pi never asks before it uses a tool. --approve only trusts the folder's own files.",
      'Which models work, and their names, depends on your provider.',
    ],
    code: {
      turnArgs: String.raw`// The arguments of one turn; the prompt is written to the input of the program. A later turn
// is the same command: --session-id goes on in the session when it exists.
function turnArgs({ model, prompt, session, dontAsk }) {
  const args = ['-p', '--session-id', session, ...dontAsk];
  if (model !== 'default') args.push('--model', model);
  return { args, stdin: prompt };
}`,
    },
  },
};
