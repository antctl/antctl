// What Grok Build's docs say it takes and prints, for scripts/check-known-tools.mjs.

/** Accepted flags, and how many values each takes. `--mine` stands for an owner's own flag. */
export const flags = {
  '--prompt-file': 1,
  '--output-format': 1,
  '--no-auto-update': 0,
  '--session-id': 1,
  '--resume': 1,
  '--always-approve': 0,
  '--model': 1,
  '--mine': 0,
};

/** Words before the flags. */
export const subcommand = [];

/** The flags whose value is the session's id. */
export const sessionFlags = ['--session-id', '--resume'];

/** 'stdin', or { flag } for a flag whose value is the prompt's file. */
export const promptFrom = { flag: '--prompt-file' };

/** The named model of the expected turns, beside `default`. */
export const named = 'grok-4.6';

/**
 * The turns expected for `model`: `first` and `later` with the adapter's own flags, `own` and
 * `none` are first turns with the owner's flags `['--mine']` and `[]`.
 */
export function turns({ model, session, dir, first, later }) {
  const chosen = model === 'default' ? [] : ['--model', model];
  const turn = (flag, own, content) => ({
    args: [
      '--prompt-file',
      `${dir}/prompt.txt`,
      '--output-format',
      'json',
      '--no-auto-update',
      flag,
      session,
      ...own,
      ...chosen,
    ],
    stdin: '',
    env: {},
    files: [{ path: 'prompt.txt', content }],
  });
  const dontAsk = ['--always-approve'];
  return {
    first: turn('--session-id', dontAsk, first),
    later: turn('--resume', dontAsk, later),
    own: turn('--session-id', ['--mine'], first),
    none: turn('--session-id', [], first),
  };
}

/** The documented stdout of a turn that answers `text`, with --output-format json. */
export const answer = (text, session) => {
  const result = { text, stopReason: 'end_turn', sessionId: session, requestId: 'xyz789' };
  return `${JSON.stringify(result, null, 2)}\n`;
};

export const failure = {
  stdout: `{"type":"error","message":"Couldn't start session: ..."}\n`,
  stderr: '',
  code: 1,
  message: "Couldn't start session: ...",
};

// The docs show no logged-out output: their error object with a plausible message.
export const loggedOut = {
  stdout: '{"type":"error","message":"Authentication required"}\n',
  stderr: '',
  code: 1,
  message: 'Authentication required',
};
