// Just enough semver for a manifest's range of app versions it works with (ADR-0005): `*`,
// `1.2.3`, comparisons (`>=1.2.0 <2`), `^1.2`, `~1.2.3`, and alternatives joined by `||`.
// Pre-release tags are compared as plain text after the numbers (may change).

type Version = [number, number, number, string];

const VERSION = /^v?(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?$/;

interface Partial {
  parts: (number | undefined)[];
  pre: string;
}

function parsePartial(text: string): Partial | undefined {
  const match = VERSION.exec(text);
  if (!match) return undefined;
  const num = (part: string | undefined): number | undefined =>
    part === undefined || /^[xX*]$/.test(part) ? undefined : Number(part);
  return { parts: [num(match[1]), num(match[2]), num(match[3])], pre: match[4] ?? '' };
}

/** A full version such as `1.2.3` or `1.2.3-beta.1`; undefined when it isn't one. */
export function parseVersion(text: string): Version | undefined {
  const partial = parsePartial(text.trim());
  if (!partial || partial.parts.some((part) => part === undefined)) return undefined;
  const [major, minor, patch] = partial.parts as number[];
  return [major!, minor!, patch!, partial.pre];
}

function compare(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) {
    const diff = (a[i] as number) - (b[i] as number);
    if (diff !== 0) return diff;
  }
  // A version without a pre-release tag is newer than the same one with one.
  if (a[3] === b[3]) return 0;
  if (a[3] === '') return 1;
  if (b[3] === '') return -1;
  return a[3] < b[3] ? -1 : 1;
}

type Test = (version: Version) => boolean;

const fill = (partial: Partial): Version => [
  partial.parts[0] ?? 0,
  partial.parts[1] ?? 0,
  partial.parts[2] ?? 0,
  partial.pre,
];

/** The tests for one comparator such as `>=1.2`, `^1.2.3` or `1.x`. */
function comparator(text: string): Test | undefined {
  const match = /^(\^|~|>=|<=|>|<|=)?\s*(.+)$/.exec(text);
  if (!match) return undefined;
  const op = match[1] ?? '';
  if (match[2] === '*' || /^[xX]$/.test(match[2]!)) return op === '' ? () => true : undefined;
  const partial = parsePartial(match[2]!);
  if (!partial || partial.parts[0] === undefined) return undefined;
  const low = fill(partial);
  const known = partial.parts.filter((part) => part !== undefined).length;
  const [major, minor] = [low[0], low[1]];
  const below =
    (high: Version): Test =>
    (v) =>
      compare(v, low) >= 0 && compare(v, high) < 0;
  switch (op) {
    case '>=':
      return (v) => compare(v, low) >= 0;
    case '>':
      return (v) => compare(v, low) > 0;
    case '<=':
      return (v) => compare(v, low) <= 0;
    case '<':
      return (v) => compare(v, low) < 0;
    case '^':
      if (major > 0 || known === 1) return below([major + 1, 0, 0, '']);
      if (minor > 0 || known === 2) return below([0, minor + 1, 0, '']);
      return below([0, 0, low[2] + 1, '']);
    case '~':
      return known === 1 ? below([major + 1, 0, 0, '']) : below([major, minor + 1, 0, '']);
    default:
      // `1` is 1.x.x, `1.2` is 1.2.x, `1.2.3` is exactly that.
      if (known === 1) return below([major + 1, 0, 0, '']);
      if (known === 2) return below([major, minor + 1, 0, '']);
      return (v) => compare(v, low) === 0;
  }
}

/** A range as a test of versions; undefined when the range can't be read. */
export function parseRange(range: string): Test | undefined {
  const alternatives = range.split('||').map((alt) => alt.trim());
  const tests: Test[][] = [];
  for (const alt of alternatives) {
    if (alt === '') return undefined;
    // `>= 1.2` is one comparator: join an operator to the version after it.
    const words = alt.replace(/(\^|~|>=|<=|>|<|=)\s+/g, '$1').split(/\s+/);
    const all: Test[] = [];
    for (const word of words) {
      const test = comparator(word);
      if (!test) return undefined;
      all.push(test);
    }
    tests.push(all);
  }
  return (version) => tests.some((all) => all.every((test) => test(version)));
}

/** True when `version` is inside `range`. */
export function satisfies(version: string, range: string): boolean {
  const parsed = parseVersion(version);
  const test = parseRange(range);
  return parsed !== undefined && test !== undefined && test(parsed);
}
