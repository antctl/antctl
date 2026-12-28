import { EVENTS_IN, TEXT_OF } from './json.js';
import type { KnownTool } from './types.js';

export const geminiCli: KnownTool = {
  name: 'gemini-cli',
  label: 'Gemini CLI',
  program: 'gemini',
  version: '0.74.1',
  read: '2026-12-29',
  docs: 'https://geminicli.com/docs/cli/headless/',
  adapter: {
    company: 'google',
    models: [
      { id: 'default', tier: 'mid' },
      { id: 'flash-lite', tier: 'cheap', vendor: 'google' },
      { id: 'flash', tier: 'mid', vendor: 'google' },
      { id: 'pro', tier: 'strong', vendor: 'google' },
    ],
    dontAsk: ['--approval-mode=yolo', '--skip-trust'],
    session: 'printed',
    printsAtEnd: false,
    login: 'start `{{program}}` once and log in there, with a company licence or a paid API key',
    install:
      'install Gemini CLI (npm install -g @google/gemini-cli), so that `{{program}}` runs in your terminal',
    notes: [
      'This CLI is now for company licences and paid API keys. Others use Antigravity, which comes with',
      '{{command}}.',
    ],
    code: {
      helpers: EVENTS_IN + TEXT_OF,
      turnArgs: String.raw`// The arguments of one turn; the prompt is written to the input of the program. --resume goes on
// in a session.
function turnArgs({ model, prompt, session, dontAsk }) {
  const args = ['-o', 'stream-json', ...dontAsk];
  if (model !== 'default') args.push('--model', model);
  if (session) args.push('--resume', session);
  return { args, stdin: prompt };
}`,
      answerIn: String.raw`function answerIn(stdout) {
  // The assistant's message comes in chunks; the user's own message is printed too.
  return eventsIn(stdout)
    .filter((one) => one.type === 'message' && one.role === 'assistant')
    .map((one) => (typeof one.content === 'string' ? one.content : ''))
    .join('')
    .trim();
}`,
      sessionIn: String.raw`function sessionIn(stdout) {
  const id = eventsIn(stdout).find((one) => one.type === 'init')?.session_id;
  return typeof id === 'string' && id ? id : undefined;
}`,
      errorIn: String.raw`function errorIn({ stdout, code }) {
  const events = eventsIn(stdout);
  const result = events.findLast((one) => one.type === 'result');
  // An error event alone is only a warning: it gives the reason when the run failed.
  const warned = textOf(events.findLast((one) => one.type === 'error')?.message);
  if (result?.status === 'error') {
    return textOf(result.error) ?? warned ?? 'it reported an error';
  }
  return code === 0 ? undefined : warned;
}`,
    },
  },
};
