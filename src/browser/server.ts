// The `browser` ability's tool server (ADR-0016 points 1, 2 and 6; FR-05.06, FR-05.07, FR-05.09;
// P08 point 0.15): this Node running Playwright MCP's entry, never through a shell, with the pinned
// executable, headless; `--isolated` (a clean throwaway profile) for an agent granted no site, else
// `--user-data-dir` the task's copy of antctl's profile; `--allowed-origins` from `allowed_sites`
// (a guide, not a fence); its output in the task's folder; and the extra capabilities abilities
// such as `computer-use` ask for. It's the run's one browser: no vendor's own browser is turned on.
import path from 'node:path';
import type { PinnedBrowser } from './pinned.js';

/** The tool server's name in every agent tool's config. */
export const BROWSER_SERVER = 'browser';

/** What the run's browser server is made from, known at the run's start. */
export interface BrowserNeed {
  browser: PinnedBrowser;
  /** The sites the agent is granted; none gives the clean browser. */
  sites: readonly string[];
  /** The agent's `allowed_sites` limit, when one is set. */
  allowedSites?: readonly string[] | undefined;
  /** Playwright MCP's extra capabilities its abilities ask for (`browser_caps`). */
  caps: readonly string[];
  /** The profile folder: the task's copy; none gives the clean browser too. */
  profile?: string | undefined;
}

/** A site covers itself and its subdomains (ADR-0016 point 1). */
export function siteCovers(site: string, host: string): boolean {
  const h = host.toLowerCase().replace(/^\./, '');
  return h === site || h.endsWith(`.${site}`);
}

/** `allowed_sites` as origins: each site and its subdomains, over https and http. */
export function allowedOrigins(sites: readonly string[]): string {
  return sites
    .flatMap((site) => [`https://${site}`, `https://*.${site}`, `http://${site}`])
    .join(';');
}

/** The server's program, arguments and variables, once the task's folder is known. */
export function browserServer(
  need: BrowserNeed,
  places: { node: string; task_folder: string },
): { name: string; command: string; args: string[]; env: Record<string, string> } {
  const profile = need.sites.length > 0 ? need.profile : undefined;
  return {
    name: BROWSER_SERVER,
    command: places.node,
    args: [
      need.browser.mcp,
      '--executable-path',
      need.browser.executable,
      '--headless',
      ...(profile === undefined ? ['--isolated'] : ['--user-data-dir', profile]),
      ...(need.allowedSites && need.allowedSites.length > 0
        ? ['--allowed-origins', allowedOrigins(need.allowedSites)]
        : []),
      '--output-dir',
      path.join(places.task_folder, 'browser'),
      ...(need.caps.length > 0 ? ['--caps', need.caps.join(',')] : []),
    ],
    env: {},
  };
}
