// The limit keys the loaded abilities declare (FR-03.03, ADR-0009 §2, P08 point 0.2): each
// `[limits.<key>]` of an ability your colony, the app or a project holds, as `<ability>.<key>`.
// Commands that set or read limits declare them first, so `limit set` takes them and compares
// them like the built-in keys.
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { declareKeys, parseDeclared, type DeclaredKey, type LimitValue } from '../limits/keys.js';
import type { PartsLoader, Resolution } from '../mods/loader.js';

interface LimitSection {
  type: DeclaredKey['type'];
  tighter?: DeclaredKey['tighter'];
  default?: unknown;
  help: string;
}

/** The keys `resolution`'s manifest declares (its manifest was checked when it loaded). */
export function keysOf(resolution: Resolution): DeclaredKey[] {
  const ability = resolution.name;
  const limits = (resolution.part.manifest.sections.limits ?? {}) as Record<string, LimitSection>;
  return Object.entries(limits).map(([key, section]) => {
    const declared: DeclaredKey = { ability, key, type: section.type, help: section.help };
    if (section.tighter !== undefined) declared.tighter = section.tighter;
    if (section.default !== undefined) {
      declared.default = parseDeclared(declared, section.default) satisfies LimitValue;
    }
    return declared;
  });
}

/** Projects that have their own abilities. */
function projectsWithAbilities(home: string): string[] {
  const root = path.join(home, 'team', 'projects');
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((name) => {
        try {
          return readdirSync(path.join(root, name, 'mods', 'abilities')).length > 0;
        } catch {
          return false;
        }
      });
  } catch {
    return [];
  }
}

/**
 * Declares the keys of every ability the loader sees: global work's, then each project's own
 * (a key's first declaration wins). Returns them.
 */
export async function declareLoadedKeys(loader: PartsLoader): Promise<DeclaredKey[]> {
  const keys = new Map<string, DeclaredKey>();
  const scopes: (string | undefined)[] = [
    undefined,
    ...(loader.safe ? [] : projectsWithAbilities(loader.home)),
  ];
  for (const project of scopes) {
    for (const resolution of (await loader.effective('ability', project)).values()) {
      for (const key of keysOf(resolution)) {
        const name = `${key.ability}.${key.key}`;
        if (!keys.has(name)) keys.set(name, key);
      }
    }
  }
  declareKeys([...keys.values()]);
  return [...keys.values()];
}
