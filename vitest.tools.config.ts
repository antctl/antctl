import { defineConfig } from 'vitest/config';

// The second pass of `pnpm test`: the tests that run the real agent tools, alone. They use the
// dist/ the first pass built. Each skips a tool that isn't installed, and they run only on Windows.
// The timing tests (the ledger's, and the advisory speed.test.ts) and installing the packed package
// run here too, with the machine to itself.
export default defineConfig({
  test: {
    include: [
      'test/real-tools.test.ts',
      'test/chain-speed.test.ts',
      'test/speed.test.ts',
      'test/install.test.ts',
    ],
    globalSetup: ['test/hide-herdr.ts'],
    setupFiles: ['test/isolate-nest.ts'],
    testTimeout: 120_000,
  },
});
