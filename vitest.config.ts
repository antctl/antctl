import { configDefaults, defineConfig } from 'vitest/config';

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
    setupFiles: ['test/isolate-nest.ts'],
    testTimeout: 20_000,
  },
});
