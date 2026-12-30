// Output types are parts (FR-10.10, ADR-0025, P08 point 0.18): each is a folder
// `output-types/<name>/` whose `[output-type]` says how its value is checked, whether a report
// holding one waits for an outcome, and one example entry. The built-in `file`, `doc`, `url`,
// `tests`, `pr` and `commit` (the `worktrees` ability's) ship as parts; abilities add more. A report is read against the types the loader
// sees for its run's project, and an entry of any other type is kept as `unknown`.
import type { PartsLoader } from '../mods/loader.js';
import { BRANCH_PREFIX } from '../name.js';

export interface OutputType {
  name: string;
  /** `url`: the value must be a link. */
  value: 'text' | 'url';
  /** A report holding one waits for an outcome (a pull request's merge, FR-09.29). */
  outcome: boolean;
  /** One entry, e.g. `file notes.md`. */
  example: string;
  /** A regular expression the value must match, when the type sets one. */
  pattern?: string;
}

export type OutputTypes = ReadonlyMap<string, OutputType>;

/** A review verdict's form (ADR-0015 point 5): the commit reviewed, then the verdict. */
export const REVIEW_PATTERN = '^[0-9a-f]{7,40}\\s+(approve|changes-requested)$';

/**
 * The built-in types as their parts say, for a reader with no loader at hand (`antctl report`
 * outside a colony); the parts are what counts.
 */
export const BUILT_IN_OUTPUT_TYPES: OutputTypes = new Map(
  (
    [
      ['file', 'text', false, 'file notes.md'],
      ['doc', 'text', false, 'doc docs/plan.md'],
      ['url', 'url', false, 'url https://example.com/page'],
      ['tests', 'text', false, 'tests 42 passed, 0 failed'],
      ['pr', 'url', true, 'pr https://github.com/owner/repo/pull/7'],
      [
        'commit',
        'text',
        false,
        `commit ${BRANCH_PREFIX}/ana/1a2b3c4d 9f8e7d6c5b4a39281706f5e4d3c2b1a098765432`,
      ],
    ] as const
  )
    .map(([name, value, outcome, example]): [string, OutputType] => [
      name,
      { name, value, outcome, example },
    ])
    .concat([
      [
        'review',
        {
          name: 'review',
          value: 'text',
          outcome: false,
          example: 'review 9f8e7d6c5b4a39281706f5e4d3c2b1a098765432 approve',
          pattern: REVIEW_PATTERN,
        },
      ],
    ]),
);

/** One thing a review found that goes wrong (P92). */
export interface Finding {
  file: string;
  line?: number;
  text: string;
}

/** The findings stored with a report, whatever a row may hold; undefined when it has none. */
export function readFindings(value: unknown): Finding[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((one: unknown) => {
    const { file, line, text } = (one ?? {}) as Record<string, unknown>;
    if (typeof file !== 'string' || typeof text !== 'string') return [];
    return [{ file, ...(typeof line === 'number' ? { line } : {}), text }];
  });
}

/** A review output's commit and verdict, or undefined when it isn't one. */
export function reviewVerdict(
  value: string,
): { sha: string; verdict: 'approve' | 'changes-requested' } | undefined {
  const match = new RegExp(REVIEW_PATTERN, 'u').exec(value.trim());
  if (!match) return undefined;
  return {
    sha: value.trim().split(/\s+/)[0]!,
    verdict: match[1] as 'approve' | 'changes-requested',
  };
}

/** The output types the loader sees for `project`'s work (or global work without one). */
export async function loadOutputTypes(
  loader: PartsLoader,
  project?: string | null,
): Promise<OutputTypes> {
  const types = new Map<string, OutputType>();
  for (const [name, resolution] of await loader.effective('output-type', project ?? undefined)) {
    const section = (resolution.part.manifest.sections['output-type'] ?? {}) as {
      value?: 'text' | 'url';
      outcome?: boolean;
      example?: string;
      pattern?: string;
    };
    types.set(name, {
      name,
      value: section.value ?? 'text',
      outcome: section.outcome ?? false,
      example: section.example ?? name,
      ...(section.pattern === undefined ? {} : { pattern: section.pattern }),
    });
  }
  return types;
}
