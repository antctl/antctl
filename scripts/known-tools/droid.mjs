// What Factory Droid's docs say it takes and prints, for scripts/check-known-tools.mjs.

/** Accepted flags, and how many values each takes. `--mine` stands for an owner's own flag. */
export const flags = {
  '-o': 1,
  '--skip-permissions-unsafe': 0,
  '-s': 1,
  '--model': 1,
  '--mine': 0,
};

/** Words before the flags. */
export const subcommand = ['exec'];

/** The flags whose value is the session's id. */
export const sessionFlags = ['-s'];

/** The prompt goes in on stdin. */
export const promptFrom = 'stdin';

/** The named model of the expected turns, beside `default`. */
export const named = 'claude-opus-5-6';

/**
 * The turns expected for `model`: `first` and `later` with the adapter's own flags, `own` and
 * `none` are first turns with the owner's flags `['--mine']` and `[]`.
 */
export function turns({ model, session, first, later }) {
  const chosen = model === 'default' ? [] : ['--model', model];
  const turn = (ownOrDefault, stdin, resumed = []) => ({
    args: ['exec', '-o', 'json', ...ownOrDefault, ...chosen, ...resumed],
    stdin,
    env: {},
    files: [],
  });
  const dontAsk = ['--skip-permissions-unsafe'];
  return {
    first: turn(dontAsk, first),
    later: turn(dontAsk, later, ['-s', session]),
    own: turn(['--mine'], first),
    none: turn([], first),
  };
}

/** The documented result object of `-o json`, on one line. */
export const answer = (text, session) =>
  JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    duration_ms: 5657,
    num_turns: 1,
    result: text,
    session_id: session,
    usage: { input_tokens: 4, output_tokens: 18 },
  }) + '\n';

// The docs show no failure output (only "prints an error to stderr, and exits non-zero"): a
// plausible line.
export const failure = {
  stdout: '',
  stderr: 'Error: the model is not available\n',
  code: 1,
  message: 'the model is not available',
};

// Plausible too: the docs show none for a missing key.
export const loggedOut = {
  stdout: '',
  stderr: 'Error: missing API key. Set FACTORY_API_KEY.\n',
  code: 1,
  message: 'missing API key',
};
