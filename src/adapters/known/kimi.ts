import { EVENTS_IN, TEXT_OF } from './json.js';
import type { KnownTool } from './types.js';

export const kimi: KnownTool = {
  name: 'kimi',
  label: 'Kimi Code',
  program: 'kimi',
  version: '2.11.1',
  read: '2026-12-29',
  docs: 'https://moonshotai.github.io/kimi-code/en/reference/kimi-command',
  adapter: {
    company: 'moonshot',
    models: [
      { id: 'default', tier: 'mid' },
      { id: 'kimi-code/kimi-for-coding', tier: 'mid', vendor: 'moonshot' },
    ],
    dontAsk: [],
    session: 'printed',
    printsAtEnd: true,
    login: 'log in with `{{program}} login`',
    install:
      'install Kimi Code (npm install -g @moonshot-ai/kimi-code), so that `{{program}}` runs in your terminal',
    notes: [
      'The prompt goes in on stdin (-p --stdin). -p never asks before it acts and refuses --yolo, so there',
      'are no "don\'t ask" flags; deny rules in Kimi\'s own config still apply.',
    ],
    code: {
      helpers: EVENTS_IN + TEXT_OF,
      turnArgs: String.raw`// The arguments of one turn; the prompt is written to the input of the program. -S goes on in a
// session.
function turnArgs({ model, prompt, session, dontAsk }) {
  const args = ['-p', '--stdin', '--output-format', 'stream-json', ...dontAsk];
  if (model !== 'default') args.push('--model', model);
  if (session) args.push('-S', session);
  return { args, stdin: prompt };
}`,
      answerIn: String.raw`function answerIn(stdout) {
  // The last thing the assistant said, leaving out lines that call a tool.
  const last = eventsIn(stdout).findLast(
    (one) =>
      one.role === 'assistant' &&
      !one.tool_calls &&
      typeof one.content === 'string' &&
      one.content.trim(),
  );
  return last ? last.content.trim() : '';
}`,
      sessionIn: String.raw`function sessionIn(stdout) {
  const id = eventsIn(stdout).findLast((one) => one.type === 'session.resume_hint')?.session_id;
  return typeof id === 'string' && id ? id : undefined;
}`,
      errorIn: String.raw`function errorIn({ stdout }) {
  const error = eventsIn(stdout).findLast((one) => one.type === 'error');
  if (!error) return undefined;
  return textOf(error.error) ?? textOf(error.message) ?? 'it reported an error';
}`,
    },
  },
};
