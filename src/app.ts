import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The installed package's folder (the app, ADR-0004). src/ and dist/ both sit one level below it. */
export const APP_DIR = fileURLToPath(new URL('..', import.meta.url));

/** The package version from package.json. */
export function appVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string;
  };
  return pkg.version;
}
