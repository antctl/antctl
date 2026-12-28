import { EVENTS_IN, TEXT_OF } from './json.js';
import type { KnownTool } from './types.js';

export const droid: KnownTool = {
  name: 'droid',
  label: 'Factory Droid',
  program: 'droid',
  version: '1.42.0',
  read: '2026-12-29',
  docs: 'https://docs.factory.ai/droid-exec/overview',
  adapter: {
    company: 'factory',
    models: [
      { id: 'default', tier: 'mid' },
      { id: 'claude-opus-5-6', tier: 'strong', vendor: 'anthropic' },
      { id: 'gpt-6.2-sol', tier: 'mid', vendor: 'openai' },
    ],
    dontAsk: ['--skip-permissions-unsafe'],
    session: 'printed',
    printsAtEnd: true,
    login:
      'set the environment variable FACTORY_API_KEY to a key from https://app.factory.ai/settings/api-keys',
    install:
      'install Factory Droid (npm install -g droid), so that `{{program}}` runs in your terminal',
    notes: [
      '`{{program}} exec` runs one turn, with the prompt on stdin. -o json prints one result object at the end.',
      "Droid's docs: --skip-permissions-unsafe is for throwaway environments. It skips all permission prompts.",
    ],
    code: {
      helpers:
        EVENTS_IN +
        TEXT_OF +
        String.raw`
const resultIn = (stdout) => eventsIn(stdout).findLast((one) => one.type === 'result');`,
      turnArgs: String.raw`// The arguments of one turn; the prompt is written to the input of the program. -s goes on in a
// session.
function turnArgs({ model, prompt, session, dontAsk }) {
  const args = ['exec', '-o', 'json', ...dontAsk];
  if (model !== 'default') args.push('--model', model);
  if (session) args.push('-s', session);
  return { args, stdin: prompt };
}`,
      answerIn: String.raw`function answerIn(stdout) {
  const result = resultIn(stdout)?.result;
  return typeof result === 'string' ? result.trim() : '';
}`,
      sessionIn: String.raw`function sessionIn(stdout) {
  const id = resultIn(stdout)?.session_id;
  return typeof id === 'string' && id ? id : undefined;
}`,
      errorIn: String.raw`function errorIn({ stdout }) {
  const last = eventsIn(stdout).findLast((one) => one.type === 'result' || one.type === 'error');
  if (!last || (last.type === 'result' && last.is_error !== true)) return undefined;
  return (
    textOf(last.result) ?? textOf(last.error) ?? textOf(last.message) ?? 'it reported an error'
  );
}`,
    },
  },
};
