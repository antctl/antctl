// What Qwen Code's docs say it takes and prints, for scripts/check-known-tools.mjs.

/** Accepted flags, and how many values each takes. `--mine` stands for an owner's own flag. */
export const flags = {
  '--output-format': 1,
  '--yolo': 0,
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
export const named = 'qwen3-coder-plus';

/**
 * The turns expected for `model`: `first` and `later` with the adapter's own flags, `own` and
 * `none` are first turns with the owner's flags `['--mine']` and `[]`.
 */
export function turns({ model, session, first, later }) {
  const chosen = model === 'default' ? [] : ['--model', model];
  const turn = (ownOrDefault, stdin, resumed = []) => ({
    args: ['--output-format', 'json', ...ownOrDefault, ...chosen, ...resumed],
    stdin,
    env: {},
    files: [],
  });
  const dontAsk = ['--yolo'];
  return {
    first: turn(dontAsk, first),
    later: turn(dontAsk, later, ['--resume', session]),
    own: turn(['--mine'], first),
    none: turn([], first),
  };
}

/** The documented list of `--output-format json`. */
export const answer = (text, session) =>
  JSON.stringify([
    { type: 'system', subtype: 'session_start', uuid: '1', session_id: session },
    {
      type: 'assistant',
      uuid: '2',
      session_id: session,
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    },
    {
      type: 'result',
      subtype: 'success',
      uuid: '3',
      session_id: session,
      is_error: false,
      terminal_reason: 'completed',
      result: text,
    },
  ]) + '\n';

// The docs give the truncation message and say it is in a result with is_error, but show no such
// object: the field that holds it is our guess.
export const failure = {
  stdout:
    JSON.stringify([
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        error: { message: 'Response truncated due to token limits.' },
      },
    ]) + '\n',
  stderr: '',
  code: 1,
  message: 'Response truncated due to token limits',
};

// The docs show no logged out output: a plausible line.
export const loggedOut = {
  stdout: '',
  stderr: 'Error: missing API key.\n',
  code: 1,
  message: 'missing API key',
};
