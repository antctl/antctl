import { configDefaults, defineConfig } from 'vitest/config';
import { ENV_PREFIX } from './src/name.js';

// A slower machine (CI) can stretch every test's time limit: ANTCTL_TEST_TIMEOUT_SCALE=3 gives each
// three times as long. Unset, it's 1.
const scale = Number(process.env[`${ENV_PREFIX}TEST_TIMEOUT_SCALE`]) || 1;
// And run fewer test files at once: ANTCTL_TEST_MAX_WORKERS=2. Unset, vitest picks.
const maxWorkers = Number(process.env[`${ENV_PREFIX}TEST_MAX_WORKERS`]) || undefined;
// In CI (GitHub's runners set CI=true) a failed test runs up to twice more: a few tests that
// depend on file timing fail now and then on the runners. One that fails all three times fails.
const retry = process.env['CI'] === 'true' ? 2 : 0;

// The real agent tools are slow to start and heavy on the CPU, so the tests that run them go in a
// second pass of their own (vitest.tools.config.ts) instead of beside the timing-sensitive ones; so
// does installing the packed package, which npm makes slow on a loaded machine.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: [
      ...configDefaults.exclude,
      'test/real-tools.test.ts',
      'test/install.test.ts',
      'test/chain-speed.test.ts',
      'test/speed.test.ts',
    ],
    globalSetup: ['test/global-setup.ts'],
    setupFiles: ['test/isolate-nest.ts', 'test/ci-linux-skips.ts'],
    testTimeout: 20_000 * scale,
    hookTimeout: 10_000 * scale,
    ...(maxWorkers === undefined ? {} : { maxWorkers }),
    retry,
  },
});
