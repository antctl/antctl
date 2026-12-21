import type * as v from 'valibot';
import { AppError } from '../errors.js';
import { loadTomlFile } from './toml.js';

export interface Loaded<T> {
  /** The file's value now, or the last valid one when it's broken (undefined if never valid). */
  value: T | undefined;
  /** What's wrong with the file now, if anything. */
  error: AppError | undefined;
}

/**
 * Keeps the last valid version of a file in use: an invalid file is never half-applied; the error
 * is returned next to the last value that loaded (ADR-0005).
 */
export class LastValid<T> {
  private last: { value: T } | undefined;

  constructor(private readonly load: () => Promise<T>) {}

  async read(): Promise<Loaded<T>> {
    try {
      const value = await this.load();
      this.last = { value };
      return { value, error: undefined };
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      return { value: this.last?.value, error };
    }
  }
}

/** A TOML file read through a schema, keeping its last valid version. */
export function tomlFile<S extends v.GenericSchema>(
  file: string,
  schema: S,
): LastValid<v.InferOutput<S>> {
  return new LastValid(() => loadTomlFile(file, schema));
}
