// Finding an agent tool's real program (ADR-0003, ADR-0020). npm installs a command as a shim (a
// `.cmd` file on Windows, a link elsewhere) that Node can't start without a shell, so the shim is
// followed to what it runs: a native program is started directly; a JS entry is started with node,
// unless the tool's package ships a native program the entry would only start (the adapter names
// where). Never a shell.
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { envValue } from './env.js';

export interface ProgramSpec {
  command: string;
  native?: readonly string[] | undefined;
  paths?: readonly string[] | undefined;
}

export interface ResolvedProgram {
  /** What to spawn. */
  program: string;
  /** Arguments before the tool's own: the entry script when the program is node. */
  prefix: string[];
  /** The file found on PATH (or in a known place) that led here. */
  via: string;
}

const isFile = (file: string): boolean => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/** The npm package root holding `file`: the nearest folder above it with a package.json. */
function packageRoot(file: string): string | undefined {
  let dir = path.dirname(file);
  for (;;) {
    if (existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** A JS entry: the native program its package ships, else node plus the script. */
function fromScript(script: string, spec: ProgramSpec, via: string, node: string): ResolvedProgram {
  const root = packageRoot(script);
  if (root) {
    for (const rel of spec.native ?? []) {
      const native = path.join(root, rel);
      if (isFile(native)) return { program: native, prefix: [], via };
    }
  }
  return { program: node, prefix: [script], via };
}

const isScript = (file: string): boolean => /\.(c|m)?js$/i.test(file);

/** What an npm `.cmd` shim runs: the `"%dp0%\…" %*` target. */
export function shimTarget(shim: string): string | undefined {
  const text = readFileSync(shim, 'utf8');
  const match = /"%dp0%\\([^"]+)"\s+%\*/i.exec(text);
  return match ? path.join(path.dirname(shim), match[1]!) : undefined;
}

/** True for a file that starts with a `#!` line running node. */
function nodeShebang(file: string): boolean {
  try {
    // Only the first bytes: a native program such as git.exe is megabytes (P19 point 9).
    const fd = openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(200);
      const read = readSync(fd, buffer, 0, 200, 0);
      return /^#!.*\bnode\b/.test(buffer.toString('utf8', 0, read));
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

function fromFile(file: string, spec: ProgramSpec, node: string): ResolvedProgram | undefined {
  if (process.platform === 'win32' && /\.cmd$/i.test(file)) {
    const target = shimTarget(file);
    if (!target || !isFile(target)) return undefined;
    if (isScript(target)) {
      const local = path.join(path.dirname(file), 'node.exe');
      return fromScript(target, spec, file, isFile(local) ? local : node);
    }
    return { program: target, prefix: [], via: file };
  }
  const real = realpathSync(file);
  if (isScript(real) || nodeShebang(real)) return fromScript(real, spec, file, node);
  return { program: real, prefix: [], via: file };
}

/** `${VAR}` in a known path, from `env`; undefined when a variable isn't set. */
export function expand(template: string, env: NodeJS.ProcessEnv): string | undefined {
  let missing = false;
  const out = template.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
    const value = envValue(env, name);
    if (value === undefined || value === '') missing = true;
    return value ?? '';
  });
  return missing ? undefined : path.normalize(out);
}

/**
 * Finds the program for `spec` on `env`'s PATH (with PATHEXT's `.exe` and `.cmd` on Windows),
 * then in its known places. Undefined when it isn't installed.
 */
export function resolveProgram(
  spec: ProgramSpec,
  env: NodeJS.ProcessEnv,
  node: string = process.execPath,
): ResolvedProgram | undefined {
  const dirs = (envValue(env, 'PATH') ?? '').split(path.delimiter).filter((dir) => dir !== '');
  const names =
    process.platform === 'win32' ? [`${spec.command}.exe`, `${spec.command}.cmd`] : [spec.command];
  for (const dir of dirs) {
    for (const name of names) {
      const file = path.join(dir, name);
      if (!isFile(file)) continue;
      const found = fromFile(file, spec, node);
      if (found) return found;
    }
  }
  for (const template of spec.paths ?? []) {
    const file = expand(template, env);
    if (file !== undefined && isFile(file)) {
      return isScript(file)
        ? fromScript(file, spec, file, node)
        : { program: file, prefix: [], via: file };
    }
  }
  return undefined;
}
