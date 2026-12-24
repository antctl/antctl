import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The installed package's folder (the app, ADR-0004). src/ and dist/ both sit one level below it. */
export const APP_DIR = fileURLToPath(new URL('..', import.meta.url));

/** The package version from package.json, of the app in `appDir`. */
export function appVersion(appDir: string = APP_DIR): string {
  const pkg = JSON.parse(readFileSync(path.join(appDir, 'package.json'), 'utf8')) as {
    version: string;
  };
  return pkg.version;
}
