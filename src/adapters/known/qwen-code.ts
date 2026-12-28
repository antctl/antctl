import { EVENTS_IN, TEXT_OF } from './json.js';
import type { KnownTool } from './types.js';

export const qwenCode: KnownTool = {
  name: 'qwen-code',
  label: 'Qwen Code',
  program: 'qwen',
  version: '0.33.1',
  read: '2026-12-29',
  docs: 'https://qwenlm.github.io/qwen-code-docs/en/users/features/headless',
  adapter: {
    company: 'alibaba',
    models: [
      { id: 'default', tier: 'mid' },
      { id: 'qwen3-coder-plus', tier: 'mid', vendor: 'alibaba' },
    ],
    dontAsk: ['--yolo'],
    session: 'printed',
    printsAtEnd: true,
    login: 'start `{{program}}` once and log in there',
    install:
      'install Qwen Code (npm install -g @qwen-code/qwen-code), so that `{{program}}` runs in your terminal',
    notes: [
      'The prompt goes in on stdin, with no -p. --output-format json prints a list of messages at the end.',
      '--yolo does not turn on a sandbox: tools run with your own rights.',
    ],
    code: {
      helpers:
        EVENTS_IN +
        TEXT_OF +
        String.raw`
// The run's result is the last one; an earlier one can be a subagent's. Lines of plain text
// before the list are skipped.
function resultIn(stdout) {
  const starts = [0, ...[...stdout.matchAll(/^\[/gm)].map((found) => found.index)];
  for (const start of starts) {
    const result = eventsIn(stdout.slice(start)).findLast((one) => one.type === 'result');
    if (result) return result;
  }
  return undefined;
}`,
      turnArgs: String.raw`// The arguments of one turn; the prompt is written to the input of the program. --resume goes on
// in a session.
function turnArgs({ model, prompt, session, dontAsk }) {
  const args = ['--output-format', 'json', ...dontAsk];
  if (model !== 'default') args.push('--model', model);
  if (session) args.push('--resume', session);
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
      errorIn: String.raw`function errorIn({ stdout, stderr, code }) {
  const result = resultIn(stdout);
  const failed = result?.is_error === true;
  if (!failed && code === 0) return undefined;
  const said = failed ? (textOf(result.error) ?? textOf(result.result)) : undefined;
  if (said) return said;
  // The reason is on stderr too: its last line, but not the warning that --yolo has no sandbox.
  const lines = stderr.split('\n').map((one) => one.trim()).filter(Boolean);
  const reason = lines.filter((one) => !(/yolo/i.test(one) && /sandbox/i.test(one))).pop();
  // Without a result, what it printed as plain text is looked at by parseTurn.
  return reason ?? textOf(result?.subtype) ?? (failed ? 'it gave no reason' : undefined);
}`,
    },
  },
};
