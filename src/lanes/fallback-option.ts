// `--fallback` as typed: `none`, a group's name, or models in order (repeated, or with commas).
import { UsageError } from '../errors.js';
import { COMMAND } from '../name.js';
import { NO_FALLBACK, type FallbackValue } from './fallback.js';
import type { LanesFile } from './lanes-file.js';
import { resolveLane } from './resolve.js';
import { similarGroups } from './similar.js';

/** What the words mean; undefined when they name no model and no group. */
export function fallbackValue(
  lanes: LanesFile,
  written: Readonly<Record<string, readonly string[]>>,
  typed: readonly string[],
): FallbackValue | undefined {
  const words = typed.flatMap((one) => one.split(',')).map((one) => one.trim());
  if (words.length === 0 || words.includes('')) return undefined;
  if (words.length === 1) {
    const [word] = words;
    if (word === NO_FALLBACK) return NO_FALLBACK;
    if (similarGroups(lanes, written).has(word!)) return word;
  }
  const models = words.map((word) => resolveLane(lanes.lanes, word));
  return models.every((model) => lanes.lanes[model] !== undefined) ? models : undefined;
}

/** `fallbackValue`, refused when it means nothing. */
export function fallbackOption(
  lanes: LanesFile,
  written: Readonly<Record<string, readonly string[]>>,
  typed: readonly string[],
): FallbackValue {
  const value = fallbackValue(lanes, written, typed);
  if (value !== undefined) return value;
  throw new UsageError(`"${typed.join(', ')}" names no model and no group`, {
    fix: `give models (\`${COMMAND} status\` lists them), a group (\`${COMMAND} lane similar\`) or "${NO_FALLBACK}"`,
  });
}

/** A person's or process's two keys for a value: a list of models, or a group or `"none"`. */
export function asPartKeys(value: FallbackValue): {
  fallbacks: string[];
  fallback: string | null;
} {
  return typeof value === 'string'
    ? { fallbacks: [], fallback: value }
    : { fallbacks: [...value], fallback: null };
}
