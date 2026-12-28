// What Mistral Vibe's docs say it takes and prints, for scripts/check-known-tools.mjs.

/** Accepted flags, and how many values each takes. `--mine` stands for an owner's own flag. */
export const flags = {
  '-p': 0,
  '--session-id': 1,
  '--resume': 1,
  '--auto-approve': 0,
  '--trust': 0,
  '--model': 1,
  '--mine': 0,
};

/** Words before the flags. */
export const subcommand = [];

/** The flags whose value is the session's id. */
export const sessionFlags = ['--session-id', '--resume'];

/** 'stdin', or { flag } for a flag whose value is the prompt's file. */
export const promptFrom = 'stdin';

/** The named model of the expected turns, beside `default`. */
export const named = 'mistral-large';

/**
 * The turns expected for `model`: `first` and `later` with the adapter's own flags, `own` and
 * `none` are first turns with the owner's flags `['--mine']` and `[]`.
 */
export function turns({ model, session, first, later }) {
  const chosen = model === 'default' ? [] : ['--model', model];
  const turn = (flag, own, stdin, extra) => ({
    args: ['-p', flag, session, ...own, ...extra],
    stdin,
    env: {},
    files: [],
  });
  const dontAsk = ['--auto-approve', '--trust'];
  return {
    first: turn('--session-id', dontAsk, first, chosen),
    later: turn('--resume', dontAsk, later, []),
    own: turn('--session-id', ['--mine'], first, chosen),
    none: turn('--session-id', [], first, chosen),
  };
}

/** The documented stdout of a turn that answers `text`: the answer alone. */
export const answer = (text) => `${text}\n`;

// Exit code 2 is the documented one for a failed run; the line itself is a plausible one.
export const failure = {
  stdout: '',
  stderr: 'Error: the model API request failed\n',
  code: 2,
  message: 'the model API request failed',
};

// The docs show no logged-out output: a plausible line on stderr.
export const loggedOut = {
  stdout: '',
  stderr: 'Error: Missing API key for the mistral provider\n',
  code: 1,
  message: 'Missing API key',
};
