// The daemon's daily ask for antctl's latest version on npm (P53 decision 1; FR-15.35; ADR-0039
// point 1): `GET <registry>/antctl/latest`, a short timeout, no retries. The answer, or only when
// it asked if the ask failed, goes to the file in the nest that commands, the UI and doctor read.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { colonyName } from '../home/home.js';
import { COLONIES_FILE, PACKAGE_NAME } from '../name.js';
import { envValue } from '../proc/env.js';
import {
  olderThan,
  parseVersion,
  readUpdateState,
  updateCheckOffByEnv,
  UPDATE_DAY_MS,
  writeUpdateState,
} from './update.js';

/** The registry npm uses when none is set. */
export const DEFAULT_REGISTRY = 'https://registry.npmjs.org';

/** How long the ask may take. */
const ASK_MS = 5_000;

/** The URL of the package's latest version: `npm_config_registry` when set, else npm's. */
export function latestUrl(env: NodeJS.ProcessEnv): string {
  const registry = (envValue(env, 'npm_config_registry') ?? '').trim() || DEFAULT_REGISTRY;
  return `${registry.replace(/\/+$/, '')}/${PACKAGE_NAME}/latest`;
}

export interface UpdateCheckDeps {
  nest: string;
  env: NodeJS.ProcessEnv;
  /** `update_check` from `antctl.toml`. */
  enabled: boolean;
  now?: number;
  fetch?: typeof fetch;
}

/** What one call did: nothing (not due, or off), or the version found, or why the ask failed. */
export type UpdateCheckResult =
  { kind: 'skipped' } | { kind: 'checked'; latest: string } | { kind: 'failed'; why: string };

/** True when the daemon may ask now: on, not in CI or a test run, and the last ask a day old. */
export function updateCheckDue(deps: UpdateCheckDeps): boolean {
  if (!deps.enabled || updateCheckOffByEnv(deps.env)) return false;
  // A test run never asks the network.
  if (envValue(deps.env, 'VITEST')) return false;
  const now = deps.now ?? Date.now();
  return olderThan(readUpdateState(deps.nest).checkedAt, UPDATE_DAY_MS, now);
}

/** Asks npm once when due, and records the answer. Never throws. */
export async function checkForUpdate(deps: UpdateCheckDeps): Promise<UpdateCheckResult> {
  try {
    if (!updateCheckDue(deps)) return { kind: 'skipped' };
    const now = deps.now ?? Date.now();
    const checkedAt = new Date(now).toISOString();
    mkdirSync(deps.nest, { recursive: true });
    // The ask is recorded first, so a failure waits a day like a success.
    writeUpdateState(deps.nest, { checkedAt });
    try {
      const response = await (deps.fetch ?? fetch)(latestUrl(deps.env), {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(ASK_MS),
      });
      if (!response.ok) return { kind: 'failed', why: `the registry answered ${response.status}` };
      const body = (await response.json()) as { version?: unknown };
      const latest = typeof body.version === 'string' ? body.version : undefined;
      if (latest === undefined || !parseVersion(latest)) {
        return { kind: 'failed', why: 'the registry gave no version' };
      }
      writeUpdateState(deps.nest, { latest, checkedAt });
      return { kind: 'checked', latest };
    } catch (error) {
      return { kind: 'failed', why: error instanceof Error ? error.message : String(error) };
    }
  } catch (error) {
    return { kind: 'failed', why: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * True when `colony` belongs to `nest`: it is one of the nest's colonies by name, or on the nest's
 * list of colonies you've opened.
 */
export async function colonyOfNest(colony: string, nest: string): Promise<boolean> {
  if (colonyName(colony, nest) !== undefined) return true;
  const { colonyKey, readKnownColonies } = await import('../home/known.js');
  const { sameFolder } = await import('../files/folders.js');
  const key = colonyKey(colony);
  const known = await readKnownColonies(path.join(nest, COLONIES_FILE));
  return known.colonies.some((one) => sameFolder(colonyKey(one.path), key));
}
