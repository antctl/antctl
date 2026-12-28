import { EVENTS_IN, TEXT_OF } from './json.js';
import type { KnownTool } from './types.js';

export const grokBuild: KnownTool = {
  name: 'grok-build',
  label: 'Grok Build',
  program: 'grok',
  version: '1.0.121',
  read: '2026-12-29',
  docs: 'https://docs.x.ai/build/cli/headless-scripting',
  adapter: {
    company: 'xai',
    models: [
      { id: 'default', tier: 'mid' },
      { id: 'grok-4.6', tier: 'mid', vendor: 'xai' },
    ],
    dontAsk: ['--always-approve'],
    session: 'chosen',
    printsAtEnd: true,
    login: 'log in with `{{program}} login`, or set XAI_API_KEY',
    install:
      'install Grok Build (see https://docs.x.ai/build/overview), so that `{{program}}` runs in your terminal',
    notes: [
      "Grok doesn't read stdin: the prompt is written to prompt.txt in the task's folder.",
      '--session-id starts a session with our UUID, --resume goes on in it.',
      'It prints one JSON object: the answer is its text; a failure is {"type":"error"}.',
    ],
    code: {
      helpers: String.raw`${EVENTS_IN.trim()}
${TEXT_OF.trimEnd()}

// The same, also when lines of plain text come before the JSON.
function printedIn(stdout) {
  const all = eventsIn(stdout);
  return all.length > 0 ? all : eventsIn(stdout.slice(stdout.search(/^\{/m)));
}`,
      turnArgs: String.raw`// The arguments of one turn, and the file the prompt is written to before it.
function turnArgs({ model, prompt, session, resume, dontAsk, dir }) {
  // The full path: the program starts in another folder.
  const args = ['--prompt-file', dir + '/prompt.txt', '--output-format', 'json'];
  args.push('--no-auto-update', resume ? '--resume' : '--session-id', session, ...dontAsk);
  if (model !== 'default') args.push('--model', model);
  return { args, stdin: '', files: [{ path: 'prompt.txt', content: prompt }] };
}`,
      answerIn: String.raw`// The answer: the text of the object it printed.
function answerIn(stdout) {
  const found = printedIn(stdout).findLast((one) => typeof one.text === 'string');
  return found ? found.text.trim() : '';
}`,
      errorIn: String.raw`// Its own error, also when the exit code is 0.
function errorIn({ stdout }) {
  const error = printedIn(stdout).find((one) => one.type === 'error');
  return error && (textOf(error.message) ?? 'it reported an error');
}`,
    },
  },
};
