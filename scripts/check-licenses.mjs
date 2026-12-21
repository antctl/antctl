// Fails if a production dependency is under a license that isn't on the allow-list (ADR-0007
// point 4: runtime dependencies must allow distribution under Apache-2.0).
//
// It checks every package installed for production (runtime dependencies and what they pull in,
// not dev tools), using `pnpm licenses list --prod --json`. A license that is an SPDX expression
// passes when one side of an OR is allowed, or every side of an AND is allowed.
//
// Usage: pnpm check:licenses   (exit 0 = all allowed, 1 = a problem found)
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ALLOWED = new Set([
  'MIT',
  'ISC',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'Apache-2.0',
  '0BSD',
  'BlueOak-1.0.0',
  'CC0-1.0',
  'Unlicense',
  'Python-2.0',
  'CC-BY-4.0',
]);

/** Per-package exceptions, `name: reason`. Keep this empty unless a package truly needs one. */
const EXCEPTIONS = {};

const projectDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Splits `text` on the top-level `word` operator (OR / AND), ignoring parenthesised parts. */
function splitTop(text, word) {
  const parts = [];
  let depth = 0;
  let start = 0;
  const op = ` ${word} `;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') depth--;
    else if (depth === 0 && text.startsWith(op, i)) {
      parts.push(text.slice(start, i));
      start = i + op.length;
      i = start - 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** True when the SPDX expression may be used under the allow-list. */
export function isAllowed(expression) {
  let text = expression.trim();
  // Unwrap parentheses that enclose the whole expression.
  while (text.startsWith('(')) {
    let depth = 0;
    let closesAtEnd = false;
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '(') depth++;
      else if (text[i] === ')') depth--;
      if (depth === 0) {
        closesAtEnd = i === text.length - 1;
        break;
      }
    }
    if (!closesAtEnd) break;
    text = text.slice(1, -1).trim();
  }
  const ors = splitTop(text, 'OR');
  if (ors.length > 1) return ors.some(isAllowed);
  const ands = splitTop(text, 'AND');
  if (ands.length > 1) return ands.every(isAllowed);
  return ALLOWED.has(text);
}

function listProduction() {
  const args = ['licenses', 'list', '--prod', '--json'];
  // pnpm sets npm_execpath to its own script when it runs a package script.
  const pnpmScript = process.env.npm_execpath;
  const viaNode = Boolean(pnpmScript) && /\.[cm]?js$/.test(pnpmScript);
  if (!viaNode) {
    console.error('Run this through pnpm: pnpm check:licenses');
    process.exit(1);
  }
  const out = execFileSync(process.execPath, [pnpmScript, ...args], {
    cwd: projectDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return Object.values(JSON.parse(out)).flat();
}

const packages = listProduction();
const problems = [];
let excepted = 0;
for (const pkg of packages) {
  if (isAllowed(pkg.license)) continue;
  if (Object.hasOwn(EXCEPTIONS, pkg.name)) {
    excepted++;
    continue;
  }
  problems.push(`${pkg.name}@${pkg.versions.join(', ')}: ${pkg.license}`);
}

if (problems.length > 0) {
  console.error('Production dependencies with a license that is not allowed:');
  for (const line of problems) console.error(`  ${line}`);
  process.exit(1);
}
console.log(
  `check-licenses: ${packages.length} production packages, all licenses allowed` +
    (excepted > 0 ? ` (${excepted} by exception)` : ''),
);
