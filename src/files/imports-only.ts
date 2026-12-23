// Whether an instruction file only points at others. Pure.

/**
 * The paths a file imports, when every non-blank line of it is an `@<path>` import (relative to its
 * own folder); undefined when it says anything else, or nothing.
 */
export function importsOnly(text: string): string[] | undefined {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  if (lines.length === 0 || !lines.every((line) => /^@\S/.test(line))) return undefined;
  return lines.map((line) => line.slice(1));
}
