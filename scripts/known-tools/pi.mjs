// What Pi's docs say it takes and prints, for scripts/check-known-tools.mjs.

/** Accepted flags, and how many values each takes. `--mine` stands for an owner's own flag. */
export const flags = {
  '-p': 0,
  '--session-id': 1,
  '--approve': 0,
  '--model': 1,
  '--mine': 0,
};

/** Words before the flags. */
export const subcommand = [];

/** The flags whose value is the session's id. */
export const sessionFlags = ['--session-id'];

/** 'stdin', or { flag } for a flag whose value is the prompt's file. */
export const promptFrom = 'stdin';

/** The named model of the expected turns, beside `default`. */
export const named = 'sonnet';

/**
 * The turns expected for `model`: `first` and `later` with the adapter's own flags, `own` and
 * `none` are first turns with the owner's flags `['--mine']` and `[]`.
 */
export function turns({ model, session, first, later }) {
  const chosen = model === 'default' ? [] : ['--model', model];
  const turn = (own, stdin) => ({
    args: ['-p', '--session-id', session, ...own, ...chosen],
    stdin,
    env: {},
    files: [],
  });
  const dontAsk = ['--approve'];
  return {
    first: turn(dontAsk, first),
    later: turn(dontAsk, later),
    own: turn(['--mine'], first),
    none: turn([], first),
  };
}

/** The documented stdout of a turn that answers `text`: the answer alone. */
export const answer = (text) => `${text}\n`;

// The docs show no failure output: a plausible line on stderr.
export const failure = {
  stdout: '',
  stderr: 'Error: the model is not available\n',
  code: 1,
  message: 'the model is not available',
};

// The docs show no logged-out output: a plausible line on stderr.
export const loggedOut = {
  stdout: '',
  stderr: 'Error: No API key found for the provider\n',
  code: 1,
  message: 'No API key found',
};
