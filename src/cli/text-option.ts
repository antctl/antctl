// Text given on the command line (FR-14.21, P39): `--about "<text>"`, or `-` to read it from stdin, so
// a part's content never has to be written to a file first. Only one option of a command may read
// stdin.
import { UsageError } from '../errors.js';
import type { Context } from './context.js';

/** The text of each option given, `-` read from stdin; the option names are for messages. */
export async function textOptions<K extends string>(
  ctx: Context,
  given: Readonly<Partial<Record<K, unknown>>>,
  names: Readonly<Record<K, string>>,
): Promise<Partial<Record<K, string>>> {
  const out: Partial<Record<K, string>> = {};
  const fromStdin = (Object.keys(names) as K[]).filter((key) => given[key] === '-');
  if (fromStdin.length > 1) {
    throw new UsageError(
      `only one option can read stdin, not ${fromStdin.map((key) => names[key]).join(' and ')}`,
      { fix: 'give the others as text' },
    );
  }
  for (const key of Object.keys(names) as K[]) {
    const value = given[key];
    if (typeof value !== 'string') continue;
    if (value !== '-') {
      out[key] = value;
      continue;
    }
    if (!ctx.io.readAll) throw new UsageError("this command can't read stdin here");
    out[key] = await ctx.io.readAll();
  }
  return out;
}

/** Text as a file holds it: LF line ends and one final newline. */
export function asFileText(text: string): string {
  const lf = text.replace(/\r\n/g, '\n');
  return lf.endsWith('\n') ? lf : `${lf}\n`;
}

/** The `--note` given; none when it is left out or empty. */
export function noteOf(options: Record<string, unknown>): string | undefined {
  const note = typeof options.note === 'string' ? options.note.trim() : '';
  return note === '' ? undefined : note;
}
