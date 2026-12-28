import type { KnownTool } from './types.js';

export const vibe: KnownTool = {
  name: 'vibe',
  label: 'Mistral Vibe',
  program: 'vibe',
  version: '3.2.9',
  read: '2026-12-29',
  docs: 'https://docs.mistral.ai/vibe/code/cli/work-with-cli',
  adapter: {
    company: 'mistral',
    models: [{ id: 'default', tier: 'mid' }],
    dontAsk: ['--auto-approve', '--trust'],
    session: 'chosen',
    printsAtEnd: true,
    login: 'set your Mistral API key with `{{program}} --setup`',
    install:
      'install Mistral Vibe (uv tool install --python 3.14 mistral-vibe), so that `{{program}}` runs in your terminal',
    notes: [
      'The prompt goes in on stdin: -p with no text reads it, so a flag always follows -p.',
      '--session-id starts a session with our UUID, --resume goes on in it.',
      "--trust trusts the folder's own settings for this run only. --model takes a model alias of",
      "your Vibe settings, and only for a new session: a later turn keeps the session's model.",
    ],
    code: {
      turnArgs: String.raw`// The arguments of one turn; the prompt is written to the input of the program.
function turnArgs({ model, prompt, session, resume, dontAsk }) {
  const args = ['-p', resume ? '--resume' : '--session-id', session, ...dontAsk];
  // --model is only for a new session.
  if (!resume && model !== 'default') args.push('--model', model);
  return { args, stdin: prompt };
}`,
    },
  },
};
