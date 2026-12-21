import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import hideRealHerdr from './hide-herdr.js';

// Tests that run the real `antctl` entry need dist/ built from the current source. With
// TEST_SKIP_BUILD=1 the build already made is used, so test runs side by side don't rebuild it at
// once.
export default function setup(): void {
  hideRealHerdr();
  if (process.env['TEST_SKIP_BUILD'] === '1') return;
  execFileSync(
    process.execPath,
    [fileURLToPath(new URL('../scripts/build.mjs', import.meta.url))],
    {
      stdio: 'inherit',
    },
  );
}
