// Which company runs a model, i.e. gets the text sent to it, which its maker need not be: Claude
// inside Antigravity is run by Google. The lane's adapter says it in its manifest
// (`[adapter] runs_models`: a company, or `{provider}` for the part of the model's id before `/`,
// with `[adapter.providers]` naming the company of a provider called otherwise). It is read with
// lanes.toml and never written there; a `run_by` you set on a lane wins. An adapter that says
// nothing leaves only the maker known.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { APP_DIR } from '../app.js';
import { readTextFileNow } from '../files/text.js';
import { parseToml } from '../files/toml.js';

interface Says {
  runs: string;
  providers: Record<string, unknown>;
}

/** What the manifest in `folder` says of who runs its models, when it does. */
function saysIn(folder: string): Says | undefined {
  const file = path.join(folder, 'adapter.toml');
  if (!existsSync(file)) return undefined;
  try {
    const parsed = parseToml(readTextFileNow(file), file) as {
      adapter?: { runs_models?: unknown; providers?: Record<string, unknown> };
    };
    const runs = parsed.adapter?.runs_models;
    return typeof runs === 'string' && runs !== ''
      ? { runs, providers: parsed.adapter?.providers ?? {} }
      : undefined;
  } catch {
    // A broken manifest is told of by the loader.
    return undefined;
  }
}

/**
 * Looks up who runs the models of lanes in the colony at `home`, each tool's manifest read once:
 * your copy of the adapter, else the built-in one, so an older copy that says nothing doesn't
 * loosen a limit.
 */
export function runByReader(home: string): (tool: string, model: string) => string | undefined {
  const read = new Map<string, Says | undefined>();
  return (tool, model) => {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(tool)) return undefined;
    if (!read.has(tool)) {
      read.set(
        tool,
        saysIn(path.join(home, 'adapters', tool)) ??
          saysIn(path.join(APP_DIR, 'dist', 'parts', 'adapters', tool)),
      );
    }
    const says = read.get(tool);
    if (!says) return undefined;
    if (says.runs !== '{provider}') return says.runs.toLowerCase();
    const at = model.indexOf('/');
    if (at <= 0) return undefined;
    const provider = model.slice(0, at).toLowerCase();
    const named = says.providers[provider];
    return typeof named === 'string' ? named.toLowerCase() : provider;
  };
}
