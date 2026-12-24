// The placeholders a ready setup's texts hold: `{{model:<slot>}}`, `{{blank:<name>}}` and
// `{{project}}` in its fleet file, `{{name:<part>}}` in how it is started. Pure, with no imports.

export type Placeholder =
  { kind: 'model' | 'blank' | 'name'; of: string } | { kind: 'project' } | { kind: 'unknown' };

const PATTERN = /\{\{([^{}\r\n]*)\}\}/g;

function read(inside: string): Placeholder {
  if (inside === 'project') return { kind: 'project' };
  const match = /^(model|blank|name):([^\s:]+)$/.exec(inside);
  if (match === null) return { kind: 'unknown' };
  return { kind: match[1] as 'model' | 'blank' | 'name', of: match[2]! };
}

/** Every placeholder in `text`, in order, with the line it is on. */
export function placeholders(text: string): (Placeholder & { text: string; line: number })[] {
  return [...text.matchAll(PATTERN)].map((match) => ({
    ...read(match[1]!),
    text: match[0],
    line: text.slice(0, match.index).split('\n').length,
  }));
}

/** `text` with each placeholder replaced, in one pass: what goes in is never read again. */
export function replacePlaceholders(
  text: string,
  value: (placeholder: Placeholder, written: string, at: number) => string,
): string {
  let at = 0;
  return text.replace(PATTERN, (written: string, inside: string) =>
    value(read(inside), written, at++),
  );
}
