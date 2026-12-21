// Imported by the entry before anything else, so it may only import modules with no dependencies.
import { PRODUCT_NAME } from './name.js';

/** The oldest Node line antctl runs on, and the one it recommends (ADR-0003, FR-15.12, NFR-11). */
export const MIN_NODE = 24;
export const RECOMMENDED_NODE = 26;

export function nodeMajor(version: string): number {
  return Number.parseInt(version.replace(/^v/, '').split('.')[0] ?? '', 10);
}

/** Says why this Node is too old, or returns undefined when it's new enough. */
export function nodeVersionProblem(version: string): string | undefined {
  if (nodeMajor(version) >= MIN_NODE) return undefined;
  return (
    `${PRODUCT_NAME} needs Node ${MIN_NODE} or later (Node ${RECOMMENDED_NODE} recommended), ` +
    `but this is Node ${version.replace(/^v/, '')}; install a newer Node from https://nodejs.org`
  );
}
