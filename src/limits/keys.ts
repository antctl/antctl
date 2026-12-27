// The limit keys (DESIGN A2 "Limits", FR-03.02, FR-03.03, ADR-0009 §2; P05 point 0.7): each key's
// value, how two values compare, and what a creation gets of it. Empty means no limit, so a key
// left out is the loosest value there is, and removing one is loosening. Besides the built-in keys,
// each loaded ability's manifest declares its own as `<ability>.<key>` (P08 point 0.2), held in a
// table the loader's callers fill (`declareKeys`); a limit already set on a key no loaded ability
// declares any more is still read, compared only as equal or not.
import { badName } from '../agents/names.js';
import { formatTomlValue } from '../files/toml-edit.js';
import { EFFORTS, isEffort } from '../lanes/effort.js';

/** What a creation gets of a key (ADR-0009 §2, §5). */
export type Inherit =
  /** the same value, or tighter */
  | 'copy'
  /** at most the creator's remaining depth: its own minus one hop */
  | 'depth'
  /** nothing copied: one limit on the creator covers its whole creation tree */
  | 'tree';

/** A limit's value, as rows and readable copies hold it. */
export type LimitValue = string | number | boolean | string[] | Record<string, number>;

interface KeyRule {
  scope: 'agent' | 'project';
  /** An agent key a project has too, with the same meaning (`budget`, FR-03.24). */
  alsoProject?: true;
  inherit: Inherit;
  /** What it limits, for help and messages. */
  what: string;
  /** The value from TOML or the command line; throws an Error saying what's wrong. */
  parse(raw: unknown): LimitValue;
  /** True when `a` is at least as tight as `b`. */
  atMost(a: LimitValue, b: LimitValue): boolean;
  /** The tighter of two values, both holding (a process running as a person, ADR-0009 §4). */
  both(a: LimitValue, b: LimitValue): LimitValue;
  /** Its creator's choice: the limited agent itself never sets it (`proposals_to`, FR-03.03). */
  notSelf?: true;
}

/** Turns `raw` into a list: a list of text, or text with commas between items. */
function textList(raw: unknown, item: (text: string) => string | undefined): string[] {
  const items =
    typeof raw === 'string'
      ? raw
          .split(',')
          .map((part) => part.trim())
          .filter((part) => part !== '')
      : Array.isArray(raw)
        ? raw
        : undefined;
  if (items === undefined || items.some((one) => typeof one !== 'string')) {
    throw new Error('is a list, e.g. ["a", "b"] or a,b');
  }
  for (const one of items as string[]) {
    const why = item(one);
    if (why) throw new Error(`"${one}" ${why}`);
  }
  return [...new Set(items as string[])].sort();
}

/** Every item of `a` is one of `b`'s, as `covers` judges it. */
function subset(
  a: LimitValue,
  b: LimitValue,
  covers: (outer: string, inner: string) => boolean = (x, y) => x === y,
): boolean {
  return (a as string[]).every((inner) => (b as string[]).some((outer) => covers(outer, inner)));
}

/** What both lists allow. */
function intersect(
  a: LimitValue,
  b: LimitValue,
  covers: (outer: string, inner: string) => boolean = (x, y) => x === y,
): string[] {
  const left = (a as string[]).filter((one) => (b as string[]).some((o) => covers(o, one)));
  const right = (b as string[]).filter((one) => (a as string[]).some((o) => covers(o, one)));
  return [...new Set([...left, ...right])].sort();
}

/** A lane name or a tool's `tool/*` covers a lane (or the same pattern). */
export function laneCovers(outer: string, inner: string): boolean {
  if (outer === inner) return true;
  return outer.endsWith('/*') && inner.startsWith(outer.slice(0, -1)) && !inner.endsWith('/*');
}

function laneItem(text: string): string | undefined {
  return /^[^\s/*]+\/(\*|[^\s*]+)$/.test(text)
    ? undefined
    : "is a lane name (e.g. claude-code/sonnet) or a tool's lanes (e.g. claude-code/*)";
}

function lowerName(text: string): string | undefined {
  return /^[a-z0-9][a-z0-9._-]*$/.test(text) ? undefined : 'is a lowercase name';
}

const HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

function bool(raw: unknown): boolean {
  if (raw === true || raw === 'yes') return true;
  if (raw === false || raw === 'no') return false;
  throw new Error('is true or false');
}

function whole(raw: unknown, min: number): number {
  const n = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < min) {
    throw new Error(`is a whole number from ${min}`);
  }
  return n;
}

function percent(raw: unknown): number {
  const n = typeof raw === 'string' && /^\d+(\.\d+)?%?$/.test(raw) ? parseFloat(raw) : raw;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 100) {
    throw new Error('is a percent of each window, 0 to 100');
  }
  return n;
}

/** All pools, in a budget table: a budget of one number is this key alone. */
export const ALL_POOLS = '*';

/** A pool's share in a budget: its own, else the one for all pools, else none. */
export function budgetShare(budget: LimitValue, pool: string): number {
  const table = budget as Record<string, number>;
  return table[pool] ?? table[ALL_POOLS] ?? Infinity;
}

const UNITS: Record<string, number> = {
  B: 1,
  KB: 1024,
  MB: 1024 ** 2,
  GB: 1024 ** 3,
  TB: 1024 ** 4,
};

/** A size limit's value in bytes (e.g. `20GB`); Infinity for anything else. */
export function bytes(size: LimitValue): number {
  const match = /^(\d+(?:\.\d+)?)(B|KB|MB|GB|TB)$/.exec(String(size));
  return match ? parseFloat(match[1]!) * UNITS[match[2]!]! : Infinity;
}

/** A size such as `20GB`, written with its unit in capitals. */
function size(raw: unknown): string {
  const match = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb)$/i.exec(String(raw).trim());
  if (typeof raw !== 'string' || !match) throw new Error('is a size such as "20GB"');
  return `${match[1]}${match[2]!.toUpperCase()}`;
}

const listRule = (
  scope: KeyRule['scope'],
  what: string,
  item: (text: string) => string | undefined,
  covers?: (outer: string, inner: string) => boolean,
): KeyRule => ({
  scope,
  inherit: 'copy',
  what,
  parse: (raw) => textList(raw, item),
  atMost: (a, b) => subset(a, b, covers),
  both: (a, b) => intersect(a, b, covers),
});

const boolRule = (what: string): KeyRule => ({
  scope: 'agent',
  inherit: 'copy',
  what,
  parse: bool,
  // false is tighter.
  atMost: (a, b) => a === false || b === true,
  both: (a, b) => a === true && b === true,
});

const RULES: Readonly<Record<string, KeyRule>> = {
  allowed_lanes: listRule('agent', 'which lanes may run it', laneItem, laneCovers),
  max_effort: {
    scope: 'agent',
    inherit: 'copy',
    what: 'the highest effort its runs may use',
    parse(raw) {
      if (!isEffort(raw)) throw new Error(`is one of ${EFFORTS.join(', ')}`);
      return raw;
    },
    atMost: (a, b) => EFFORTS.indexOf(a as never) <= EFFORTS.indexOf(b as never),
    both: (a, b) => (EFFORTS.indexOf(a as never) <= EFFORTS.indexOf(b as never) ? a : b),
  },
  can_assign: listRule('agent', 'which persons it may give work to', (name) =>
    badName(name) ? "is a person's name" : undefined,
  ),
  budget: {
    scope: 'agent',
    // A project's `budget` counts the runs of its tasks (FR-03.24, P19 point 10).
    alsoProject: true,
    inherit: 'tree',
    what: 'its usage in each window of a quota pool, as a percent of the window',
    parse(raw) {
      if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
        const table: Record<string, number> = {};
        for (const [pool, value] of Object.entries(raw)) table[pool] = percent(value);
        if (Object.keys(table).length === 0) throw new Error('names at least one pool');
        return table;
      }
      return { [ALL_POOLS]: percent(raw) };
    },
    atMost(a, b) {
      const pools = new Set([ALL_POOLS, ...Object.keys(a), ...Object.keys(b)]);
      return [...pools].every((pool) => budgetShare(a, pool) <= budgetShare(b, pool));
    },
    both(a, b) {
      const out: Record<string, number> = {};
      for (const pool of new Set([ALL_POOLS, ...Object.keys(a), ...Object.keys(b)])) {
        const least = Math.min(budgetShare(a, pool), budgetShare(b, pool));
        if (Number.isFinite(least)) out[pool] = least;
      }
      return out;
    },
  },
  max_depth: {
    scope: 'agent',
    inherit: 'depth',
    what: 'how long a chain of assignments starting from it may get',
    parse: (raw) => whole(raw, 0),
    atMost: (a, b) => (a as number) <= (b as number),
    both: (a, b) => Math.min(a as number, b as number),
  },
  max_parallel: {
    scope: 'agent',
    inherit: 'tree',
    what: 'how many tasks it and its creations run at once',
    parse: (raw) => whole(raw, 1),
    atMost: (a, b) => (a as number) <= (b as number),
    both: (a, b) => Math.min(a as number, b as number),
  },
  can_create_persons: boolRule('whether it may create persons or processes'),
  can_create_mods: boolRule('whether it may create or change modifications'),
  disk_budget: {
    scope: 'agent',
    inherit: 'tree',
    what: 'the disk its worktrees and browser copies may use',
    parse: size,
    atMost: (a, b) => bytes(a) <= bytes(b),
    both: (a, b) => (bytes(a) <= bytes(b) ? a : b),
  },
  allowed_sites: listRule('agent', 'the sites its browser tasks may visit', (host) =>
    HOST.test(host) ? undefined : "is a site's host name, e.g. example.com",
  ),
  // Who a person's lesson proposals go to (FR-03.03, FR-02.07; P09 point 0.5): a person or you.
  // Any value is tighter than none; one value is never tighter than another.
  proposals_to: {
    scope: 'agent',
    inherit: 'copy',
    what: 'who its lesson proposals go to: a person, or you',
    parse(raw) {
      if (typeof raw !== 'string' || (raw !== 'you' && badName(raw))) {
        throw new Error("is a person's name, or you");
      }
      return raw;
    },
    atMost: (a, b) => a === b,
    // The person's own value holds for a process running as it: the lessons are the person's.
    both: (_a, b) => b,
    notSelf: true,
  },
  allowed_vendors: listRule(
    'project',
    'which companies may see the project: who makes a model and who runs it',
    lowerName,
  ),
};

/** Every built-in limit key of a person or process. */
export const AGENT_LIMIT_KEYS = Object.keys(RULES).filter((key) => RULES[key]!.scope === 'agent');

/** The types a declared key can have (ADR-0005 point 3). */
export const DECLARED_TYPES = ['list', 'number', 'bool', 'size'] as const;
export type DeclaredType = (typeof DECLARED_TYPES)[number];

/** Which way a declared key is tighter. */
export type Tighter = 'lower' | 'higher' | 'false' | 'true';

/** A limit key an ability's manifest declares (`[limits.<key>]`, P08 point 0.2). */
export interface DeclaredKey {
  ability: string;
  /** The key inside the ability, e.g. `max_rows`. */
  key: string;
  type: DeclaredType;
  /** `lower`/`higher` for a number or size, `false`/`true` for a bool; none takes the usual way. */
  tighter?: Tighter | undefined;
  /** The value its ability gets when no limit is set (`${limit.<key>}`). */
  default?: LimitValue | undefined;
  help: string;
}

/** A declared key's full name: `<ability>.<key>`. */
export function declaredName(ability: string, key: string): string {
  return `${ability}.${key}`;
}

/** The shape of a declared key's full name. */
const DECLARED_NAME = /^[a-z0-9][a-z0-9-]*\.[a-z][a-z0-9_]*$/;

function number(raw: unknown): number {
  const n = typeof raw === 'string' && /^-?\d+(\.\d+)?$/.test(raw.trim()) ? Number(raw) : raw;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error('is a number');
  return n;
}

/** The rule of a key `key` declares. */
function declaredRule(key: DeclaredKey): KeyRule {
  const what = key.help;
  switch (key.type) {
    case 'list':
      return listRule('agent', what, (item) =>
        item.trim() === '' || item.includes(',') ? 'is a list item, with no comma' : undefined,
      );
    case 'bool':
      if (key.tighter !== 'true') return boolRule(what);
      return {
        ...boolRule(what),
        atMost: (a, b) => a === true || b === false,
        both: (a, b) => a === true || b === true,
      };
    case 'number':
    case 'size': {
      const measure = key.type === 'size' ? bytes : (value: LimitValue): number => value as number;
      const higher = key.tighter === 'higher';
      const tight = (a: LimitValue, b: LimitValue): boolean =>
        higher ? measure(a) >= measure(b) : measure(a) <= measure(b);
      return {
        scope: 'agent',
        inherit: 'copy',
        what,
        parse: key.type === 'size' ? size : number,
        atMost: tight,
        both: (a, b) => (tight(a, b) ? a : b),
      };
    }
  }
}

/** A key set once whose ability isn't loaded now: equal or not, nothing more (ADR-0009 §2). */
const UNDECLARED: KeyRule = {
  scope: 'agent',
  inherit: 'copy',
  what: 'a limit its ability declared (that ability is not loaded now)',
  parse: (raw) => raw as LimitValue,
  atMost: (a, b) => JSON.stringify(a) === JSON.stringify(b),
  both: (a) => a,
};

/** The keys the loaded abilities declare now, by full name. */
const declared = new Map<string, { key: DeclaredKey; rule: KeyRule }>();

/** Sets the declared keys to `keys` (the loaded abilities'), replacing what was there. */
export function declareKeys(keys: readonly DeclaredKey[]): void {
  declared.clear();
  for (const key of keys) {
    declared.set(declaredName(key.ability, key.key), { key, rule: declaredRule(key) });
  }
}

/** The declared keys known now, by full name. */
export function declaredKeys(): DeclaredKey[] {
  return [...declared.values()].map((entry) => entry.key);
}

/** `raw` as `key`'s value; throws an Error saying what's wrong (a manifest's `default`). */
export function parseDeclared(key: DeclaredKey, raw: unknown): LimitValue {
  return declaredRule(key).parse(raw);
}

/** A project's one limit key (FR-03.02, FR-08.21). */
export const PROJECT_LIMIT_KEYS = Object.keys(RULES).filter(
  (key) => RULES[key]!.scope === 'project' || RULES[key]!.alsoProject === true,
);

/** A built-in key, or one shaped like a declared key, whether or not its ability is loaded now. */
export function isLimitKey(key: string): boolean {
  return Object.hasOwn(RULES, key) || DECLARED_NAME.test(key);
}

/** A built-in key, or one a loaded ability declares now: the keys `limit set` takes. */
export function isKnownLimitKey(key: string): boolean {
  return Object.hasOwn(RULES, key) || declared.has(key);
}

/** The key's rule; throws for a key that isn't one. */
function rule(key: string): KeyRule {
  const found = Object.hasOwn(RULES, key)
    ? RULES[key]
    : (declared.get(key)?.rule ?? (DECLARED_NAME.test(key) ? UNDECLARED : undefined));
  if (!found) throw new Error(`"${key}" isn't a limit key`);
  return found;
}

export function keyScope(key: string): 'agent' | 'project' {
  return rule(key).scope;
}

/** True when `key` can be set on a target of this kind (a project also takes `budget`). */
export function keyFits(key: string, scope: 'agent' | 'project'): boolean {
  const found = rule(key);
  return found.scope === scope || (scope === 'project' && found.alsoProject === true);
}

export function keyInherit(key: string): Inherit {
  return rule(key).inherit;
}

/** True for a key the limited agent may never set or remove itself (FR-03.03). */
export function keyNotSelf(key: string): boolean {
  return rule(key).notSelf === true;
}

export function keyWhat(key: string): string {
  return rule(key).what;
}

/** `raw` as `key`'s value; throws an Error saying what's wrong. */
export function parseLimit(key: string, raw: unknown): LimitValue {
  try {
    return rule(key).parse(raw);
  } catch (error) {
    throw new Error(`${key} ${(error as Error).message}`, { cause: error });
  }
}

/** True when `a` is at least as tight as `b`. No limit (undefined) is the loosest. */
export function atMost(key: string, a: LimitValue | undefined, b: LimitValue | undefined): boolean {
  if (b === undefined) return true;
  if (a === undefined) return false;
  return rule(key).atMost(a, b);
}

/** Two values of a key are the same limit. */
export function sameLimit(
  key: string,
  a: LimitValue | undefined,
  b: LimitValue | undefined,
): boolean {
  return atMost(key, a, b) && atMost(key, b, a);
}

/** Both limits at once: the tighter of each (ADR-0009 §4). */
export function bothLimits(
  key: string,
  a: LimitValue | undefined,
  b: LimitValue | undefined,
): LimitValue | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return rule(key).both(a, b);
}

/**
 * What a creation gets of its creator's `value` (FR-03.06): the same value, one hop less depth,
 * or nothing for a key counted over the creation tree.
 */
export function inheritedValue(key: string, value: LimitValue): LimitValue | undefined {
  switch (rule(key).inherit) {
    case 'copy':
      return value;
    case 'depth':
      return Math.max(0, (value as number) - 1);
    case 'tree':
      return undefined;
  }
}

/** A key as a readable copy writes it: a declared key is quoted, since its name holds a dot. */
export function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

/** A value as TOML, for readable copies: a budget for all pools is its one number. */
export function limitToml(key: string, value: LimitValue): string {
  if (key === 'budget') {
    const table = value as Record<string, number>;
    const pools = Object.keys(table);
    if (pools.length === 1 && pools[0] === ALL_POOLS) return String(table[ALL_POOLS]);
    const parts = pools.map(
      (pool) => `${/^[A-Za-z0-9_-]+$/.test(pool) ? pool : JSON.stringify(pool)} = ${table[pool]}`,
    );
    return `{ ${parts.join(', ')} }`;
  }
  return formatTomlValue(value as string | number | boolean | string[]);
}

/** A value as people read it on one line. */
export function limitText(key: string, value: LimitValue): string {
  return limitToml(key, value);
}
