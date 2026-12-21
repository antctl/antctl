/** Exit codes of every `antctl` command (may change). */
export const EXIT = {
  ok: 0,
  failed: 1,
  usage: 2,
  /** A rule said no. */
  refused: 3,
  /** Stopped with Ctrl+C or SIGTERM (128 + SIGINT, as shells report it). */
  interrupted: 130,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/**
 * An error meant for people: `message` says what's wrong, `fix` how to fix it. The CLI prints
 * both on one line and exits with `exitCode`.
 */
export class AppError extends Error {
  readonly exitCode: ExitCode;
  readonly fix: string | undefined;

  constructor(
    message: string,
    options: { fix?: string; exitCode?: ExitCode; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'AppError';
    this.fix = options.fix;
    this.exitCode = options.exitCode ?? EXIT.failed;
  }
}

export class UsageError extends AppError {
  constructor(message: string, options: { fix?: string } = {}) {
    super(message, { ...options, exitCode: EXIT.usage });
    this.name = 'UsageError';
  }
}

export class RefusedError extends AppError {
  constructor(message: string, options: { fix?: string } = {}) {
    super(message, { ...options, exitCode: EXIT.refused });
    this.name = 'RefusedError';
  }
}

/**
 * An exit with `exitCode` and nothing more to say: the command has printed its result already
 * (`wait`'s outcome), so no error line follows.
 */
export class QuietExit extends AppError {
  constructor(exitCode: ExitCode) {
    super('', { exitCode });
    this.name = 'QuietExit';
  }
}

/** The one line printed for an error: what's wrong, then how to fix it. */
export function errorLine(error: unknown): string {
  const what = error instanceof Error ? error.message : String(error);
  const fix = error instanceof AppError ? error.fix : undefined;
  const line = fix ? `${what}; ${fix}` : what;
  return `error: ${line.replace(/\s*\n\s*/g, ' ').trim()}`;
}
