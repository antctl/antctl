// Doctor's browser check (FR-15.12, ADR-0016 point 2; P08 point 0.15): whether Playwright MCP and
// playwright-core came with the app, whether the Chromium build they pin is installed (it's
// installed the first time a browser task or `browser open` needs it), and the plain statement
// that agents run as your OS user, so site grants decide what a task is handed, not what an agent
// could read. Changes nothing and downloads nothing.
import { existsSync } from 'node:fs';
import { appBrowserTool, type BrowserTool } from '../browser/pinned.js';
import { COMMAND } from '../name.js';
import type { Finding } from './doctor.js';

export async function checkBrowser(tool: BrowserTool = appBrowserTool()): Promise<Finding[]> {
  const found = await tool.find().catch((error: unknown) => ({
    missing: `the browser's packages couldn't be read: ${(error as Error).message}`,
    fix: `reinstall ${COMMAND}`,
  }));
  if ('missing' in found) {
    return [
      {
        check: 'browser',
        level: 'warning',
        message: `the browser ability can't start: ${found.missing}`,
        fix: found.fix,
      },
    ];
  }
  const findings: Finding[] = [];
  if (existsSync(found.executable)) {
    findings.push({
      check: 'browser',
      level: 'ok',
      message: `browser: Playwright MCP ${found.versions.mcp} on the Chromium build playwright-core ${found.versions.core} pins`,
    });
  } else {
    findings.push({
      check: 'browser',
      level: 'note',
      message: `the Chromium build playwright-core ${found.versions.core} pins isn't installed`,
      fix: `it's installed into Playwright's own browser folder the first time a browser task or \`${COMMAND} browser open\` needs it`,
    });
  }
  findings.push({
    check: 'browser',
    level: 'note',
    message:
      'agents run as your OS user, so any agent could read browser/ and its task copies; a site grant decides which logins a task is handed, not what an agent set on it could reach',
  });
  return findings;
}
