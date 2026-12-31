// Driving the pinned browser for antctl's profile (ADR-0016 points 3–5; FR-05.02–FR-05.05;
// P08 point 0.15): trimming a task's copy to its granted sites, opening a visible window for you
// on the main profile or a task's copy, and adding a kept login to the main profile. The real
// driver loads the app's own playwright-core; tests give a fake, and no test opens a window.
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { siteCovers } from './server.js';

/** A cookie as Playwright's `storageState` holds it. */
export interface Cookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'Strict' | 'Lax' | 'None';
}

/** What a profile holds for sites: its cookies and each origin's local storage. */
export interface StorageState {
  cookies: Cookie[];
  origins: { origin: string; localStorage: { name: string; value: string }[] }[];
}

/** What a trim did: the origins cleared, and the hosts of cookies still outside the sites kept. */
export interface Trimmed {
  cleared: string[];
  left: string[];
}

export interface BrowserDriver {
  /**
   * Opens `profile` headless and clears every origin it holds data for outside `keep` (cookies,
   * then `Storage.clearDataForOrigin`), then lists its cookies again (ADR-0016 point 4).
   */
  trim(input: { executable: string; profile: string; keep: readonly string[] }): Promise<Trimmed>;
  /**
   * Opens a visible window on `profile` with no automation, at `url` if given; `onCapture` gets
   * its state on every page load and every few seconds. Resolves when you close it.
   */
  window(input: {
    executable: string;
    profile: string;
    url?: string | undefined;
    onCapture: (state: StorageState) => void;
  }): Promise<void>;
  /** Adds `state` (one site's cookies and local storage) to `profile`, headless and offline. */
  addState(input: { executable: string; profile: string; state: StorageState }): Promise<void>;
}

/** `state` filtered to `site` and its subdomains (FR-05.04). */
export function stateOfSite(state: StorageState, site: string): StorageState {
  return {
    cookies: state.cookies.filter((cookie) => siteCovers(site, cookie.domain)),
    origins: state.origins.filter((one) => {
      try {
        return siteCovers(site, new URL(one.origin).hostname);
      } catch {
        return false;
      }
    }),
  };
}

/** An origin from a Chromium storage folder's name, e.g. `https_example.com_0.indexeddb.leveldb`. */
export function originOfFolder(name: string): string | undefined {
  const match = /^(https?)_(.+?)_(\d+)(?:\.[a-z.]+)?$/.exec(name);
  if (!match) return undefined;
  const [, scheme, host, port] = match as unknown as [string, string, string, string];
  const fallback = scheme === 'https' ? '443' : '80';
  return `${scheme}://${host}${port === '0' || port === fallback ? '' : `:${port}`}`;
}

/**
 * Every origin `profile` holds data for, besides cookies: its per-origin storage folders, the
 * origins named in its local storage, and the sites in its history.
 */
export function storedOrigins(profile: string): string[] {
  const found = new Set<string>();
  const base = path.join(profile, 'Default');
  for (const folder of ['IndexedDB', 'File System', 'databases']) {
    const dir = path.join(base, folder);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const origin = originOfFolder(name);
      if (origin) found.add(origin);
    }
  }
  // The history's file too, read as bytes (only the ledger opens databases, ADR-0028).
  const files: string[] = existsSync(path.join(base, 'History'))
    ? [path.join(base, 'History')]
    : [];
  for (const folder of ['Local Storage/leveldb', 'Session Storage', 'Service Worker/Database']) {
    const dir = path.join(base, ...folder.split('/'));
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (/\.(log|ldb)$/.test(name)) files.push(path.join(dir, name));
    }
  }
  for (const file of files) {
    const text = readFileSync(file).toString('latin1');
    for (const match of text.matchAll(/https?:\/\/[a-z0-9.-]+(?::\d+)?/gi)) {
      found.add(match[0].toLowerCase());
    }
  }
  return [...found].sort();
}

/** playwright-core's API, as far as the driver uses it. */
interface Playwright {
  chromium: {
    launchPersistentContext(
      dir: string,
      options: Record<string, unknown>,
    ): Promise<PlaywrightContext>;
    connectOverCDP(endpoint: string): Promise<{
      contexts(): PlaywrightContext[];
      close(): Promise<void>;
    }>;
  };
}

interface PlaywrightPage {
  on(event: 'load', handler: () => void): void;
  route(
    url: string,
    handler: (route: { fulfill(r: Record<string, unknown>): Promise<void> }) => void,
  ): Promise<void>;
  goto(url: string): Promise<unknown>;
  evaluate<T>(fn: (arg: T) => void, arg: T): Promise<void>;
}

interface PlaywrightContext {
  cookies(): Promise<Cookie[]>;
  clearCookies(filter?: { domain?: string | RegExp }): Promise<void>;
  addCookies(cookies: Cookie[]): Promise<void>;
  storageState(): Promise<StorageState>;
  pages(): PlaywrightPage[];
  newPage(): Promise<PlaywrightPage>;
  newCDPSession(
    page: PlaywrightPage,
  ): Promise<{ send(method: string, params: unknown): Promise<unknown> }>;
  on(event: 'page', handler: (page: PlaywrightPage) => void): void;
  close(): Promise<void>;
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The driver on the app's own playwright-core, at `core` (the package's folder). */
export function playwrightDriver(core: string): BrowserDriver {
  const load = (): Playwright => createRequire(import.meta.url)(core) as Playwright;
  const headless = (executable: string): Record<string, unknown> => ({
    executablePath: executable,
    headless: true,
    offline: true,
    args: ['--no-first-run', '--no-default-browser-check'],
  });
  return {
    async trim({ executable, profile, keep }) {
      const origins = storedOrigins(profile);
      const context = await load().chromium.launchPersistentContext(profile, headless(executable));
      try {
        const kept = (host: string): boolean => keep.some((site) => siteCovers(site, host));
        const hosts = new Set((await context.cookies()).map((c) => c.domain.replace(/^\./, '')));
        for (const host of hosts) {
          if (!kept(host))
            await context.clearCookies({ domain: new RegExp(`^\\.?${escape(host)}$`) });
        }
        const page = context.pages()[0] ?? (await context.newPage());
        const cdp = await context.newCDPSession(page);
        const cleared = new Set<string>();
        for (const origin of [
          ...origins,
          ...[...hosts].flatMap((host) => [`https://${host}`, `http://${host}`]),
        ]) {
          const host = new URL(origin).hostname;
          if (kept(host)) continue;
          await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
          cleared.add(origin);
        }
        const left = (await context.cookies())
          .map((cookie) => cookie.domain.replace(/^\./, ''))
          .filter((host) => !kept(host));
        return { cleared: [...cleared].sort(), left: [...new Set(left)].sort() };
      } finally {
        await context.close();
      }
    },

    async window({ executable, profile, url, onCapture }) {
      const portFile = path.join(profile, 'DevToolsActivePort');
      rmSync(portFile, { force: true });
      const child = spawn(
        executable,
        [
          `--user-data-dir=${profile}`,
          '--remote-debugging-port=0',
          '--no-first-run',
          '--no-default-browser-check',
          // Chromium's trial experiments can leave the connection below without an answer.
          '--disable-field-trial-config',
          url ?? 'about:blank',
        ],
        { stdio: 'ignore' },
      );
      const exited = new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        child.once('error', () => resolve());
      });
      let closed = false;
      void exited.then(() => {
        closed = true;
      });
      let port: string | undefined;
      for (let waited = 0; !closed && waited < 30_000 && port === undefined; waited += 250) {
        if (existsSync(portFile)) port = readFileSync(portFile, 'utf8').split(/\r?\n/)[0];
        if (port === undefined) await sleep(250);
      }
      if (port === undefined || closed) {
        await exited;
        return;
      }
      // The connection only reads the state; without it the window still works and keeps its logins.
      const browser = await load()
        .chromium.connectOverCDP(`http://127.0.0.1:${port}`)
        .catch(() => undefined);
      if (!browser) {
        await exited;
        return;
      }
      const context = browser.contexts()[0];
      const capture = (): void => {
        if (!context || closed) return;
        context.storageState().then(onCapture, () => undefined);
      };
      if (context) {
        for (const page of context.pages()) page.on('load', capture);
        context.on('page', (page) => page.on('load', capture));
      }
      capture();
      const timer = setInterval(capture, 3000);
      await exited;
      clearInterval(timer);
      await browser.close().catch(() => undefined);
    },

    async addState({ executable, profile, state }) {
      const context = await load().chromium.launchPersistentContext(profile, {
        ...headless(executable),
        offline: false,
      });
      try {
        if (state.cookies.length > 0) await context.addCookies(state.cookies);
        const page = context.pages()[0] ?? (await context.newPage());
        // Every request is answered here, so nothing reaches the network.
        await page.route('**/*', (route) => {
          void route.fulfill({ status: 200, contentType: 'text/html', body: '<html></html>' });
        });
        for (const one of state.origins) {
          if (one.localStorage.length === 0) continue;
          await page.goto(`${one.origin}/`);
          await page.evaluate((items) => {
            for (const item of items) localStorage.setItem(item.name, item.value);
          }, one.localStorage);
        }
      } finally {
        await context.close();
      }
    },
  };
}
