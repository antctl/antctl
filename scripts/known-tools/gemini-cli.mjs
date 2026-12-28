// What Gemini CLI's docs say it takes and prints, for scripts/check-known-tools.mjs.

/** Accepted flags, and how many values each takes. `--mine` stands for an owner's own flag. */
export const flags = {
  '-o': 1,
  '--approval-mode': 1,
  '--skip-trust': 0,
  '--resume': 1,
  '--model': 1,
  '--mine': 0,
};

/** Words before the flags. */
export const subcommand = [];

/** The flags whose value is the session's id. */
export const sessionFlags = ['--resume'];

/** The prompt goes in on stdin. */
export const promptFrom = 'stdin';

/** The named model of the expected turns, beside `default`. */
export const named = 'flash-lite';

/**
 * The turns expected for `model`: `first` and `later` with the adapter's own flags, `own` and
 * `none` are first turns with the owner's flags `['--mine']` and `[]`.
 */
export function turns({ model, session, first, later }) {
  const chosen = model === 'default' ? [] : ['--model', model];
  const turn = (ownOrDefault, stdin, resumed = []) => ({
    args: ['-o', 'stream-json', ...ownOrDefault, ...chosen, ...resumed],
    stdin,
    env: {},
    files: [],
  });
  const dontAsk = ['--approval-mode=yolo', '--skip-trust'];
  return {
    first: turn(dontAsk, first),
    later: turn(dontAsk, later, ['--resume', session]),
    own: turn(['--mine'], first),
    none: turn([], first),
  };
}

const lines = (events) => events.map((event) => JSON.stringify(event) + '\n').join('');
const timestamp = '2026-01-01T00:00:00.000Z';

/** The documented events of `-o stream-json`, as the docs' types shape them. */
export const answer = (text, session) =>
  lines([
    { type: 'init', timestamp, session_id: session, model: 'auto' },
    { type: 'message', timestamp, role: 'user', content: 'The task.' },
    { type: 'message', timestamp, role: 'assistant', content: text.slice(0, 1), delta: true },
    { type: 'message', timestamp, role: 'assistant', content: text.slice(1), delta: true },
    { type: 'result', timestamp, status: 'success' },
  ]);

// The docs show no example output: a result shaped as the docs' types say.
export const failure = {
  stdout: lines([
    {
      type: 'result',
      timestamp,
      status: 'error',
      error: { type: 'ApiError', message: 'the model is not available' },
    },
  ]),
  stderr: '',
  code: 1,
  message: 'the model is not available',
};

// Plausible: the docs show none for a missing login.
export const loggedOut = {
  stdout: '',
  stderr: 'Error: authentication failed.\n',
  code: 1,
  message: 'authentication failed',
};
