import { defineConfig } from 'vitest/config';
import { ENV_PREFIX } from './src/name.js';

// The second pass of `pnpm test`: the tests that run the real agent tools, alone. They use the
// dist/ the first pass built. Each skips a tool that isn't installed, and they run only on Windows.
// The timing tests (the ledger's, and the advisory speed.test.ts) and installing the packed package
// run here too, with the machine to itself.

// A slower machine (CI) can stretch every test's time limit: ANTCTL_TEST_TIMEOUT_SCALE=3 gives each
// three times as long. Unset, it's 1.
const scale = Number(process.env[`${ENV_PREFIX}TEST_TIMEOUT_SCALE`]) || 1;
// And run fewer test files at once: ANTCTL_TEST_MAX_WORKERS=2. Unset, vitest picks.
const maxWorkers = Number(process.env[`${ENV_PREFIX}TEST_MAX_WORKERS`]) || undefined;
// In CI (GitHub's runners set CI=true) a failed test runs up to twice more: a few tests that
// depend on file timing fail now and then on the runners. One that fails all three times fails.
const retry = process.env['CI'] === 'true' ? 2 : 0;
// In CI the real agent tools' tests don't run at all: GitHub's machines have no Claude Code, Codex,
// Antigravity or OpenCode, so there is nothing for them to test. On your machine they run.
const realTools = process.env['CI'] === 'true' ? [] : ['test/real-tools.test.ts'];

export default defineConfig({
  test: {
    include: [
      ...realTools,
      'test/chain-speed.test.ts',
      'test/speed.test.ts',
      'test/install.test.ts',
    ],
    globalSetup: ['test/hide-herdr.ts'],
    setupFiles: ['test/isolate-nest.ts'],
    testTimeout: 120_000 * scale,
    hookTimeout: 10_000 * scale,
    ...(maxWorkers === undefined ? {} : { maxWorkers }),
    retry,
  },
});
