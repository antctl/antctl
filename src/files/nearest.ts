// How near two words are, to name the one a misspelling was meant to be. Pure, and with no imports,
// so any command can load it.

/** The number of single-character edits that turn one text into the other. */
export function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row.push(
        Math.min((previous[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + cost),
      );
    }
    previous = row;
  }
  return previous[b.length] ?? 0;
}

/** The words of a model's name without its numbers: claude, code, haiku of `claude-code/haiku-4-5`. */
const modelWords = (name: string): string[] =>
  name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== '' && !/\d/.test(word));

/** Whether two words are one, but for a typo; a short word has to be the same. */
function sameWord(a: string, b: string): boolean {
  const short = Math.min(a.length, b.length);
  return a === b || (short > 3 && editDistance(a, b) <= (short > 4 ? 2 : 1));
}

/**
 * The model most likely meant by `name`: of the same family, whatever its version or the way its
 * tool is written. Models' names look alike, so the nearest text may be a much stronger or weaker
 * one; with none of the family there is no answer.
 */
export function nearestModel(name: string, models: readonly string[]): string | undefined {
  const asked = modelWords(name);
  if (asked.length === 0) return undefined;
  const distance = (model: string): number => editDistance(name.toLowerCase(), model.toLowerCase());
  return models
    .filter((model) => {
      const all = modelWords(model);
      const family = modelWords(model.slice(model.indexOf('/') + 1));
      return (
        // A name of numbers only (`codex/o3`) has no family to compare.
        family.length > 0 &&
        asked.every((word) => all.some((one) => sameWord(word, one))) &&
        family.every((word) => asked.some((one) => sameWord(word, one)))
      );
    })
    .sort((a, b) => distance(a) - distance(b))[0];
}

/** The candidate nearest to the word, when one is near enough to be a likely typo. */
export function nearest(word: string, candidates: readonly string[]): string | undefined {
  const limit = Math.max(2, Math.floor(word.length / 3));
  let best: string | undefined;
  let bestDistance = limit + 1;
  for (const candidate of candidates) {
    const distance = editDistance(word.toLowerCase(), candidate.toLowerCase());
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}
