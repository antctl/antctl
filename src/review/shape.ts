// What a flow script's own process needs of a built-in review. It may read nothing but this
// package's folder, so this file loads no other package, and neither may what loads it.
import type { BUILT_IN } from '../adapters/contract.js';

/** `BUILT_IN` of the adapter contract, without loading it. */
export const BUILT_IN_REVIEW: typeof BUILT_IN = 'built-in';

/** The shape a flow script gets back from a built-in review. */
export const REVIEW_SHAPE = {
  pass: 'yes/no',
  findings: [{ file: 'text', 'line?': 'number', what: 'text' }],
};
