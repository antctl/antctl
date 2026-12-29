// The values `own_setup` takes, apart from where they are read, so that the settings files' schemas
// can use them.
import * as v from 'valibot';
import { UsageError } from '../errors.js';

export const OWN_LEVELS = ['all', 'project', 'skills', 'none'] as const;
export type OwnLevel = (typeof OWN_LEVELS)[number];
/**
 * A level, or names; `all` and `project` among the names add to that level. Names with a minus
 * are left out: `["-todoist"]` is all but that.
 */
export type OwnSetup = OwnLevel | string[];
export const DEFAULT_OWN_SETUP: OwnSetup = 'all';

/** The name that stands for every online account of yours. */
export const ACCOUNTS = 'accounts';

const name = v.pipe(v.string(), v.minLength(1, "can't be empty"));
export const OwnSetupSchema = v.union(
  [v.picklist(OWN_LEVELS), v.pipe(v.array(name), v.minLength(1, "can't be empty"))],
  `must be ${OWN_LEVELS.join(', ')}, or a list of names`,
);

const isLevel = (word: string): word is OwnLevel =>
  (OWN_LEVELS as readonly string[]).includes(word);

/** A value as written in a file; undefined when it isn't one. */
export function ownSetupValue(value: unknown): OwnSetup | undefined {
  const parsed = v.safeParse(OwnSetupSchema, value);
  return parsed.success ? parsed.output : undefined;
}

/** `--own-setup` as typed: a level, or names (repeated, or with commas). */
export function ownSetupOption(typed: readonly string[]): OwnSetup {
  const words = typed.flatMap((one) => one.split(',')).map((one) => one.trim());
  if (words.length === 0 || words.includes('')) {
    throw new UsageError('--own-setup names nothing', {
      fix: `give ${OWN_LEVELS.join(', ')}, or names (repeat it, or use commas)`,
    });
  }
  return words.length === 1 && isLevel(words[0]!) ? words[0] : words;
}

/** A name with a minus is left out of what the rest says, or of everything: `-todoist`, `-hooks`. */
export const isMinus = (word: string): boolean => word.startsWith('-') && word.length > 1;

export const ownSetupSaying = (value: OwnSetup): string =>
  typeof value === 'string' ? value : value.join(', ');

/**
 * True when `value` gives a run nothing that the setting in force, `now`, doesn't: it only takes away,
 * is the same, or is a level (less what has a minus) no higher than that one. A name is never within a
 * level, since it can be an online account's, which no level brings.
 */
export function staysWithin(value: OwnSetup, now: OwnSetup): boolean {
  if (onlyNarrows(value) || JSON.stringify(value) === JSON.stringify(now)) return true;
  if (typeof now !== 'string') return false;
  const kept = (typeof value === 'string' ? [value] : value).filter((one) => !isMinus(one));
  const levels: OwnLevel[] = kept.length === 0 ? ['all'] : kept.filter(isLevel);
  return (
    levels.length >= kept.length &&
    levels.every((one) => OWN_LEVELS.indexOf(one) >= OWN_LEVELS.indexOf(now))
  );
}

/** True when it can only take away from what a run gets, so anybody who assigns may say it. */
export const onlyNarrows = (value: OwnSetup): boolean =>
  typeof value === 'string'
    ? value === 'skills' || value === 'none'
    : value.includes('skills') && value.every((one) => one === 'skills' || isMinus(one));
