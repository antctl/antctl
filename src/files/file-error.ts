import { AppError } from '../errors.js';

/** A problem in one of antctl's files, naming the file and, when known, the line and key. */
export class FileError extends AppError {
  readonly file: string;
  readonly line: number | undefined;
  readonly key: string | undefined;
  /** The problem itself, without the file, line and key. */
  readonly detail: string;

  constructor(
    file: string,
    detail: string,
    options: { line?: number | undefined; key?: string | undefined; fix?: string } = {},
  ) {
    const where = [
      file,
      options.line ? `line ${options.line}` : '',
      options.key ? `key ${options.key}` : '',
    ]
      .filter(Boolean)
      .join(', ');
    super(`${where}: ${detail}`, options.fix ? { fix: options.fix } : {});
    this.name = 'FileError';
    this.file = file;
    this.line = options.line;
    this.key = options.key;
    this.detail = detail;
  }
}
