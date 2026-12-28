// What GitHub Copilot CLI's docs say it takes and prints, for scripts/check-known-tools.mjs.

/** Accepted flags, and how many values each takes. `--mine` stands for an owner's own flag. */
export const flags = {
  '--allow-all': 0,
  '--no-ask-user': 0,
  '-s': 0,
  '--session-id': 1,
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
export const named = 'claude-haiku-5.5';

/**
 * The turns expected for `model`: `first` and `later` with the adapter's own flags, `own` and
 * `none` are first turns with the owner's flags `['--mine']` and `[]`.
 */
export function turns({ model, session, first, later }) {
  const chosen = model === 'default' ? [] : ['--model', model];
  const turn = (flagsFirst, stdin) => ({
    args: [...flagsFirst, '-s', '--session-id', session, ...chosen],
    stdin,
    env: {},
    files: [],
  });
  const dontAsk = ['--allow-all', '--no-ask-user'];
  return {
    first: turn(dontAsk, first),
    later: turn(dontAsk, later),
    own: turn(['--mine'], first),
    none: turn([], first),
  };
}

/** The documented stdout of a turn that answers `text`: with -s, the answer alone. */
export const answer = (text) => `${text}\n`;

export const failure = {
  stdout: '',
  stderr: 'Error: the model is not available\n',
  code: 1,
  message: 'the model is not available',
};

export const loggedOut = {
  stdout: '',
  stderr: 'Error: No authentication information found.\n',
  code: 1,
  message: 'No authentication information found',
};
