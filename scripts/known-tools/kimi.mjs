// What Kimi Code's docs say it takes and prints, for scripts/check-known-tools.mjs.

/** Accepted flags, and how many values each takes. `--mine` stands for an owner's own flag. */
export const flags = {
  '-p': 0,
  '--stdin': 0,
  '--output-format': 1,
  '-S': 1,
  '--model': 1,
  '--mine': 0,
};

/** Words before the flags. */
export const subcommand = [];

/** The flags whose value is the session's id. */
export const sessionFlags = ['-S'];

/** The prompt goes in on stdin. */
export const promptFrom = 'stdin';

/** The named model of the expected turns, beside `default`. */
export const named = 'kimi-code/kimi-for-coding';

/**
 * The turns expected for `model`: `first` and `later` with the adapter's own flags, `own` and
 * `none` are first turns with the owner's flags `['--mine']` and `[]`.
 */
export function turns({ model, session, first, later }) {
  const chosen = model === 'default' ? [] : ['--model', model];
  const turn = (ownOrDefault, stdin, resumed = []) => ({
    args: [
      '-p',
      '--stdin',
      '--output-format',
      'stream-json',
      ...ownOrDefault,
      ...chosen,
      ...resumed,
    ],
    stdin,
    env: {},
    files: [],
  });
  const dontAsk = [];
  return {
    first: turn(dontAsk, first),
    later: turn(dontAsk, later, ['-S', session]),
    own: turn(['--mine'], first),
    none: turn([], first),
  };
}

/** The documented lines of `--output-format stream-json`: the reply, then the resume hint. */
export const answer = (text, session) =>
  [
    { role: 'assistant', content: text },
    { role: 'meta', type: 'session.resume_hint', session_id: session },
  ]
    .map((line) => JSON.stringify(line) + '\n')
    .join('');

// The docs show no failure output (exit code 1, errors on stderr): a plausible line.
export const failure = {
  stdout: '',
  stderr: 'error: the model is not available\n',
  code: 1,
  message: 'the model is not available',
};

// Plausible too: the docs show none for a missing login.
export const loggedOut = {
  stdout: '',
  stderr: 'error: not logged in. Run kimi login.\n',
  code: 1,
  message: 'not logged in',
};
