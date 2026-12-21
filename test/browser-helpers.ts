// Shared by P08's browser tests (phases 11 and 12): a pinned browser whose "Playwright MCP" is the
// fixture tool server and whose executable is an empty file of the test's, and a fake browser tool
// that "installs" it. Nothing here downloads or opens a browser.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { BrowserTool, PinnedBrowser } from '../src/browser/pinned.js';
import { REPO_DIR, tempDir } from './helpers.js';

export const ECHO = path.join(REPO_DIR, 'test', 'fixtures', 'echo-mcp.mjs');

/** A pinned browser whose "Playwright MCP" is the fixture server; installed unless told not. */
export function fakePinned(dir = tempDir(), installed = true): PinnedBrowser {
  const executable = path.join(dir, 'chrome-win64', 'chrome.exe');
  if (installed) {
    mkdirSync(path.dirname(executable), { recursive: true });
    writeFileSync(executable, '');
  }
  return {
    mcp: ECHO,
    executable,
    core: dir,
    versions: { mcp: '0.0.0-test', core: '0.0.0-test' },
  };
}

/** A fake browser tool; `install` makes the executable and counts its calls. */
export function fakeBrowserTool(pinned: PinnedBrowser): BrowserTool & { installs: number } {
  const tool = {
    installs: 0,
    find: async () => pinned,
    install: async (found: PinnedBrowser) => {
      tool.installs++;
      mkdirSync(path.dirname(found.executable), { recursive: true });
      writeFileSync(found.executable, '');
    },
  };
  return tool;
}
