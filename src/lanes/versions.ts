// The version of a model, read from the name its tool gives it. antctl itself names none.

/**
 * A model's family and version from its id alone: the first run of numbers of up to three digits
 * is the version, dates are left out, and a provider's prefix stays with the family.
 */
export function familyOf(model: string): { family: string; version: number[] } {
  const slash = model.lastIndexOf('/');
  const prefix = model.slice(0, slash + 1);
  const words = model
    .slice(slash + 1)
    .toLowerCase()
    .replace(/\d{4}-\d{2}-\d{2}|(?<!\d)\d{8}(?!\d)/g, '')
    .split('-')
    .filter((word) => word !== '');
  const number = /^\d{1,3}(\.\d+)*$/;
  const from = words.findIndex((word) => number.test(word));
  let to = from;
  while (from >= 0 && to < words.length && number.test(words[to]!)) to++;
  return {
    family: prefix + (from < 0 ? words : [...words.slice(0, from), ...words.slice(to)]).join('-'),
    version: from < 0 ? [] : words.slice(from, to).join('.').split('.').map(Number),
  };
}

export function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const by = (a[i] ?? 0) - (b[i] ?? 0);
    if (by !== 0) return by;
  }
  return 0;
}

/** What a `*` stands for in a name: its version, and the date behind it. */
export interface Stamp {
  version: number[];
  /** Eight digits; none for a name without a date, which its tool keeps at the newest. */
  date?: string;
}

export function stampOf(text: string): Stamp {
  const date = /(?<!\d)(\d{4})-?(\d{2})-?(\d{2})(?!\d)/.exec(text);
  const rest = date ? text.replace(date[0], '') : text;
  return {
    version: (rest.match(/\d+/g) ?? []).map(Number),
    ...(date ? { date: date.slice(1).join('') } : {}),
  };
}

/** By version; of the same one, a name without a date is the newest, then the later date. */
export function compareStamps(a: Stamp, b: Stamp): number {
  return (
    compareVersions(a.version, b.version) || (a.date ?? '9').localeCompare(b.date ?? '9', 'en')
  );
}
