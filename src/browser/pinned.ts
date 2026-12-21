// The pinned browser (ADR-0016 point 2, FR-05.06; P08 point 0.15): Playwright MCP's entry and the
// Chromium build the app's Playwright version pins, so a profile is never opened by two builds.
// Both packages are the app's own dependencies at exact versions; the Chromium build goes into
// Playwright's own browser folder the first time it's needed, with a notice. Everything that
// starts a browser takes a `BrowserTool`, which tests fake: no test downloads or opens one.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { COMMAND } from '../name.js';

/** The packages the browser comes from (Apache-2.0). */
export const PLAYWRIGHT_MCP = '@playwright/mcp';
export const PLAYWRIGHT_CORE = 'playwright-core';

export interface PinnedBrowser {
  /** Playwright MCP's entry script, which this Node runs (never through a shell). */
  mcp: string;
  /** The pinned Chromium build's executable (there or not yet). */
  executable: string;
  /** playwright-core's folder, which the driver loads. */
  core: string;
  versions: { mcp: string; core: string };
}

/** The browser isn't there: why, and how to fix it. */
export interface BrowserMissing {
  missing: string;
  fix: string;
}

/** How the harness finds and installs the pinned browser; tests give a fake. */
export interface BrowserTool {
  find(): Promise<PinnedBrowser | BrowserMissing>;
  /** Installs the pinned Chromium build into Playwright's own browser folder. */
  install(pinned: PinnedBrowser): Promise<void>;
}

/** A package's folder as the app's own dependency, or undefined when it isn't installed. */
function packageDir(name: string): string | undefined {
  const require = createRequire(import.meta.url);
  for (const dir of require.resolve.paths(name) ?? []) {
    const folder = path.join(dir, ...name.split('/'));
    if (existsSync(path.join(folder, 'package.json'))) return folder;
  }
  return undefined;
}

function packageJson(folder: string): { version?: string; bin?: string | Record<string, string> } {
  return JSON.parse(readFileSync(path.join(folder, 'package.json'), 'utf8')) as {
    version?: string;
    bin?: string | Record<string, string>;
  };
}

/** The app's own browser: Playwright MCP and playwright-core from its dependencies. */
export function appBrowserTool(): BrowserTool {
  return {
    async find() {
      const mcpDir = packageDir(PLAYWRIGHT_MCP);
      const coreDir = packageDir(PLAYWRIGHT_CORE);
      if (!mcpDir || !coreDir) {
        return {
          missing: `${!mcpDir ? PLAYWRIGHT_MCP : PLAYWRIGHT_CORE} isn't installed with ${COMMAND}`,
          fix: `reinstall ${COMMAND}: the browser comes with it`,
        };
      }
      const mcp = packageJson(mcpDir);
      const bin = typeof mcp.bin === 'string' ? mcp.bin : Object.values(mcp.bin ?? {})[0];
      if (!bin) return { missing: `${PLAYWRIGHT_MCP} has no entry`, fix: `reinstall ${COMMAND}` };
      const require = createRequire(import.meta.url);
      const core = require(coreDir) as { chromium: { executablePath(): string } };
      return {
        mcp: path.join(mcpDir, bin),
        executable: core.chromium.executablePath(),
        core: coreDir,
        versions: {
          mcp: mcp.version ?? 'not found',
          core: packageJson(coreDir).version ?? 'not found',
        },
      };
    },
    async install(pinned) {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [path.join(pinned.core, 'cli.js'), 'install', 'chromium'],
          {
            stdio: 'ignore',
            windowsHide: true,
          },
        );
        child.once('error', reject);
        child.once('exit', (code) =>
          code === 0 ? resolve() : reject(new Error(`the install exited ${code}`)),
        );
      });
    },
  };
}

/**
 * The pinned browser, ready to start: found, and its Chromium build installed (the first time,
 * with `notice`); or why not, with the fix.
 */
export async function readyBrowser(
  tool: BrowserTool,
  notice: (line: string) => void,
): Promise<{ browser: PinnedBrowser } | { problem: string }> {
  const found = await tool.find();
  if ('missing' in found)
    return { problem: `the browser can't start: ${found.missing} (${found.fix})` };
  if (!existsSync(found.executable)) {
    notice(
      `installing the browser ${PLAYWRIGHT_CORE} ${found.versions.core} pins into Playwright's own browser folder; this happens once`,
    );
    try {
      await tool.install(found);
    } catch (error) {
      return {
        problem: `the browser couldn't be installed: ${(error as Error).message} (\`${COMMAND} doctor\` says what's missing)`,
      };
    }
    if (!existsSync(found.executable)) {
      return { problem: `the browser's install left no ${found.executable}` };
    }
  }
  return { browser: found };
}
