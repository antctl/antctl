// A run's browser (ADR-0016, FR-05.06, FR-05.07; P08 point 0.15): at the start of a run whose
// abilities need the browser, the pinned browser is made ready (installed the first time, with a
// notice), and the run's browser need is worked out: the sites its agent is granted (its own and,
// through an `as` grant, its person's), its `allowed_sites`, and the capabilities its abilities ask
// for. An agent granted no site, a bare lane and a run without a task get the clean browser.
import type { Needs } from '../abilities/needs.js';
import { holds } from '../grants/grants.js';
import type { Ledger } from '../ledger/ledger.js';
import { heldLimits } from '../limits/check-data.js';
import { bothLimits } from '../limits/keys.js';
import { appBrowserTool, readyBrowser, type BrowserTool } from './pinned.js';
import type { BrowserNeed } from './server.js';

/** The sites `agent` holds a login for (FR-05.12), its person's through an `as` grant included. */
export async function grantedSites(ledger: Ledger, agent: string): Promise<string[]> {
  if (agent === 'bare') return [];
  const holding = await holds(ledger, agent);
  const sites = [...holding.own, ...holding.fromPerson]
    .filter((grant) => grant.kind === 'site')
    .map((grant) => grant.name);
  return [...new Set(sites)].sort();
}

/** The tightest `allowed_sites` `agent` is held to, when one is set (ADR-0016 point 6). */
export async function allowedSitesOf(ledger: Ledger, agent: string): Promise<string[] | undefined> {
  let value: unknown;
  for (const limit of await heldLimits(ledger, agent)) {
    if (limit.key === 'allowed_sites') {
      value = bothLimits('allowed_sites', value as never, limit.value);
    }
  }
  return Array.isArray(value) ? (value as string[]) : undefined;
}

export interface BrowserDeps {
  ledger: Ledger;
  /** The pinned browser; the app's own when absent. Tests give a fake. */
  browser?: BrowserTool | undefined;
  notice?: ((line: string) => void) | undefined;
}

/**
 * The run's browser need (without its profile folder, which comes with the run's folder), or why
 * the run can't start: the browser can't be found or installed.
 */
export async function prepareBrowser(
  deps: BrowserDeps,
  input: { agent: string; needs: Needs; task: string | null },
): Promise<{ browser: Omit<BrowserNeed, 'profile'> } | { refused: string }> {
  const ready = await readyBrowser(deps.browser ?? appBrowserTool(), deps.notice ?? (() => {}));
  if ('problem' in ready) return { refused: ready.problem };
  const sites = input.task === null ? [] : await grantedSites(deps.ledger, input.agent);
  const allowedSites =
    input.agent === 'bare' ? undefined : await allowedSitesOf(deps.ledger, input.agent);
  return {
    browser: {
      browser: ready.browser,
      sites,
      ...(allowedSites ? { allowedSites } : {}),
      caps: input.needs.browserCaps,
    },
  };
}
