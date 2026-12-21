// The real pinned browser (P08 phases 11 and 12; ADR-0016, FR-05.06; P08 point 0.17): Playwright
// MCP started as a run starts it, headless and `--isolated`, opens a page of a local test server
// and returns its text. It uses the app's own Playwright MCP and its pinned Chromium build (which it
// doesn't download: without them it fails, saying so), a throwaway profile, and only 127.0.0.1.
// Then a main profile holding logins for two local host names gives a task granted one of them a
// copy with only that one's cookies. Only with ANTCTL_REAL_BROWSER=1, on Windows.
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { describe, expect, it } from 'vitest';
import { copyDir, mainProfile, prepareCopy } from '../src/browser/copies.js';
import { playwrightDriver, type Cookie } from '../src/browser/driver.js';
import { appBrowserTool } from '../src/browser/pinned.js';
import { browserServer } from '../src/browser/server.js';
import { ENV_PREFIX } from '../src/name.js';
import { core, ok } from './goal-helpers.js';
import { tempDir } from './helpers.js';
import { folder } from './work-helpers.js';

export const REAL_BROWSER =
  process.env[`${ENV_PREFIX}REAL_BROWSER`] === '1' && process.platform === 'win32';

/** A local server answering every path with a page naming the host it was asked for. */
export async function pageServer(): Promise<{ server: Server; port: number }> {
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(
      `<html><body><h1>Fixture page for ${request.headers.host ?? '?'}</h1></body></html>`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: (server.address() as AddressInfo).port };
}

describe.skipIf(!REAL_BROWSER)('Playwright MCP on the pinned browser', () => {
  it(
    'started as a run starts it, opens a local page headless and returns its text',
    { timeout: 120_000 },
    async () => {
      const found = await appBrowserTool().find();
      if ('missing' in found) throw new Error(`${found.missing} (${found.fix})`);
      expect(existsSync(found.executable), 'the pinned Chromium build is installed').toBe(true);
      const { server, port } = await pageServer();
      const spec = browserServer(
        { browser: found, sites: [], caps: [] },
        { node: process.execPath, task_folder: tempDir() },
      );
      const child = spawn(spec.command, spec.args, { stdio: ['pipe', 'pipe', 'inherit'] });
      const replies = new Map<number, (message: Record<string, unknown>) => void>();
      createInterface({ input: child.stdout }).on('line', (line) => {
        try {
          const message = JSON.parse(line) as { id?: number };
          if (message.id !== undefined) replies.get(message.id)?.(message);
        } catch {
          // Not a message.
        }
      });
      let next = 1;
      const call = (method: string, params: unknown): Promise<Record<string, unknown>> => {
        const id = next++;
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        return new Promise((resolve) => replies.set(id, resolve));
      };
      try {
        await call('initialize', {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'antctl-test', version: '0' },
        });
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
        );
        const opened = await call('tools/call', {
          name: 'browser_navigate',
          arguments: { url: `http://127.0.0.1:${port}/` },
        });
        expect(JSON.stringify(opened)).toContain(`Fixture page for 127.0.0.1:${port}`);
      } finally {
        child.kill();
        server.close();
      }
    },
  );
});

describe.skipIf(!REAL_BROWSER)("antctl's profile and task copies on the pinned browser", () => {
  it(
    'a main profile with logins for two local hosts gives a task granted one only that one',
    { timeout: 300_000 },
    async () => {
      const found = await appBrowserTool().find();
      if ('missing' in found) throw new Error(`${found.missing} (${found.fix})`);
      const home = await folder();
      await ok(home, [
        'create',
        'person',
        'ana',
        '--lane',
        'claude-code/haiku',
        '--ability',
        'browser',
      ]);
      const ledger = await core(home);
      try {
        const driver = playwrightDriver(found.core);
        const login = (host: string): Cookie => ({
          name: 'session',
          value: `login-of-${host}`,
          domain: host,
          path: '/',
          expires: Math.floor(Date.now() / 1000) + 3600,
          httpOnly: true,
          secure: false,
          sameSite: 'Lax',
        });
        // The main profile holds both logins, as `browser open` would leave them.
        await driver.addState({
          executable: found.executable,
          profile: mainProfile(home),
          state: { cookies: [login('a.localhost'), login('b.localhost')], origins: [] },
        });
        const deps = { ledger, home, driver, browser: found };
        const copy = await prepareCopy(deps, { task: 'real-a', sites: ['a.localhost'] });
        expect(copy).toEqual({ profile: copyDir(home, 'real-a') });
        const left = await driver.trim({
          executable: found.executable,
          profile: copyDir(home, 'real-a'),
          keep: ['b.localhost'],
        });
        // What the copy held: a.localhost's cookie, cleared now by the second trim; none of b's.
        expect(left.left).toEqual([]);
        expect(left.cleared).toContain('https://a.localhost');
        expect(left.cleared).not.toContain('https://b.localhost');
      } finally {
        await ledger.close();
      }
    },
  );
});
