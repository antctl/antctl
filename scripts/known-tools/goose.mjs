// What Goose's docs say it takes and prints, for scripts/check-known-tools.mjs.

/** Accepted flags, and how many values each takes. `--mine` stands for an owner's own flag. */
export const flags = {
  '-i': 1,
  '--quiet': 0,
  '--resume': 0,
  '--name': 1,
  '--model': 1,
  '--mine': 0,
};

/** Words before the flags. */
export const subcommand = ['run'];

/** The flags whose value is the session's id. */
export const sessionFlags = ['--name'];

/** 'stdin', or { flag } for a flag whose value is the prompt's file. */
export const promptFrom = 'stdin';

/** The named model of the expected turns, beside `default`. */
export const named = 'claude-4-sonnet';

/**
 * The turns expected for `model`: `first` and `later` with the adapter's own flags, `own` and
 * `none` are first turns with the owner's flags `['--mine']` and `[]`.
 */
export function turns({ model, session, first, later }) {
  const chosen = model === 'default' ? [] : ['--model', model];
  const turn = (resume, own, stdin, env) => ({
    args: ['run', '-i', '-', '--quiet', ...resume, '--name', session, ...chosen, ...own],
    stdin,
    env,
    files: [],
  });
  // No "don't ask" flag, only this variable; an owner's own flags turn it off.
  const auto = { GOOSE_MODE: 'auto' };
  return {
    first: turn([], [], first, auto),
    later: turn(['--resume'], [], later, auto),
    own: turn([], ['--mine'], first, {}),
    none: turn([], [], first, {}),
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
  stderr: 'Error: Authentication failed for the provider\n',
  code: 1,
  message: 'Authentication failed',
};
