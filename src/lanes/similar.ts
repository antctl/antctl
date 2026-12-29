// The models that can take over from each other: groups antctl ships, and yours under `[similar]`
// in antctl.toml. A group you wrote replaces the shipped one of that name whole and stays as
// written. In a group you haven't written, every model no group names is put by its tier, so new
// models arrive by themselves; one with no tier confirmed stays out. A `*` in a name is a version:
// the newest model that fits takes the place, so no group names a version.
import type { LanesFile, Tier } from './lanes-file.js';
import { resolveLane } from './resolve.js';
import { compareStamps, stampOf } from './versions.js';

/** The groups named after a level. */
export const LEVELS = ['strong', 'mid', 'cheap'] as const;

export const SHIPPED_SIMILAR: Readonly<Record<string, readonly string[]>> = {
  strong: [
    'claude-code/opus',
    'antigravity/gemini-*-neon',
    'antigravity/claude-opus-*',
    'antigravity/gemini-helium',
  ],
  // Gemini Helium is strong, and here too: the list says who is similar, not the level.
  mid: ['claude-code/sonnet', 'antigravity/claude-sonnet-*', 'antigravity/gemini-helium'],
  cheap: ['claude-code/haiku', 'antigravity/gemini-*-hydrogen', 'codex/gpt-*-luna'],
};

export interface Group {
  models: string[];
  /** You wrote it, so it stays as it is. */
  written: boolean;
}

/** What each `*` of `pattern` stands for in this model's name; undefined when it doesn't fit. */
function starsIn(lanes: LanesFile, pattern: string, name: string): string[] | undefined {
  const parts = pattern.split('*').map((part) => part.replace(/[\\^$.|?+()[\]{}]/g, '\\$&'));
  const fits = new RegExp(`^${parts.join('(\\d[\\d.-]*)')}$`);
  // As with a whole name, its tool may be left out.
  const lane = lanes.lanes[name]!;
  const found =
    fits.exec(name) ?? fits.exec(lane.model) ?? fits.exec(name.slice(lane.tool.length + 1));
  return found?.slice(1);
}

/** Whether an entry of a group is a `*` that this model fits, be it the newest or not. */
export const coveredBy = (lanes: LanesFile, entry: string, name: string): boolean =>
  entry.includes('*') && starsIn(lanes, entry, name) !== undefined;

/** The newest of your models that `pattern` fits; one with a confirmed tier goes first. */
function newest(lanes: LanesFile, pattern: string): string | undefined {
  return Object.keys(lanes.lanes)
    .flatMap((name) => {
      const stars = starsIn(lanes, pattern, name);
      if (!stars) return [];
      return [
        { name, open: lanes.lanes[name]!.tier === 'unconfirmed', stamps: stars.map(stampOf) },
      ];
    })
    .sort((a, b) => {
      if (a.open !== b.open) return Number(a.open) - Number(b.open);
      for (const [i, stamp] of a.stamps.entries()) {
        const by = compareStamps(b.stamps[i]!, stamp);
        if (by !== 0) return by;
      }
      return 0;
    })[0]?.name;
}

/** The model of yours that a name in a group stands for; undefined when you have none. */
export const known = (lanes: LanesFile, text: string): string | undefined => {
  if (text.includes('*')) return newest(lanes, text);
  try {
    const name = resolveLane(lanes.lanes, text);
    return lanes.lanes[name] ? name : undefined;
  } catch {
    return undefined;
  }
};

/** Every group as it stands, with the models of yours that are in it. */
export function similarGroups(
  lanes: LanesFile,
  written: Readonly<Record<string, readonly string[]>> = {},
): Map<string, Group> {
  const out = new Map<string, Group>();
  const grouped = new Set<string>();
  for (const name of new Set([...Object.keys(SHIPPED_SIMILAR), ...Object.keys(written)])) {
    const mine = written[name];
    const models = [...(mine ?? SHIPPED_SIMILAR[name]!)]
      .map((one) => known(lanes, one))
      .filter((one): one is string => one !== undefined)
      .filter((one) => mine !== undefined || lanes.lanes[one]!.tier !== 'unconfirmed');
    out.set(name, { models: [...new Set(models)], written: mine !== undefined });
    for (const model of models) grouped.add(model);
  }
  for (const [model, lane] of Object.entries(lanes.lanes)) {
    const group = out.get(lane.tier);
    if (group && !group.written && !grouped.has(model)) group.models.push(model);
  }
  return out;
}

/**
 * The groups a job on `lane` takes its equals from: those holding it, only the one of its level
 * (`level`, the job's or agent's tier, else the model's own) when that is one of them; a model in
 * no group, the one of its level.
 */
export function groupsOf(
  lanes: LanesFile,
  groups: ReadonlyMap<string, Group>,
  lane: string,
  level?: string,
): string[] {
  const own: Tier | undefined = lanes.lanes[lane]?.tier;
  const holding = [...groups].filter(([, group]) => group.models.includes(lane)).map(([n]) => n);
  for (const one of [level, own]) if (one !== undefined && holding.includes(one)) return [one];
  if (holding.length > 0) return holding;
  const of = level ?? own;
  return of !== undefined && groups.has(of) ? [of] : [];
}

/** A model's name without its tool: Claude's by family and version, an alias having no version. */
function modelOf(model: string): { family: string; version: string } {
  const id = model.slice(model.lastIndexOf('/') + 1).toLowerCase();
  const family = /(opus|sonnet|haiku|fable)/.exec(id)?.[1];
  if (!family) return { family: id, version: '' };
  const version = id.split('-').filter((part) => /^\d+(\.\d+)?$/.test(part) && part.length < 8);
  return { family, version: version.join('.') };
}

export function sameModel(a: string, b: string): boolean {
  const [x, y] = [modelOf(a), modelOf(b)];
  return x.family === y.family && (x.version === '' || y.version === '' || x.version === y.version);
}

/**
 * A group's models in the order tried for a job on `own`: as written, else the same model through
 * another tool first, then the plan with the most room; models on its own plan come last.
 */
export function groupOrder(
  lanes: LanesFile,
  group: Group,
  own: string,
  percents?: ReadonlyMap<string, number>,
): string[] {
  const others = group.models.filter((one) => one !== own);
  if (group.written) return others;
  const mine = lanes.lanes[own]?.pool;
  const rank = (name: string): [number, number, number] => {
    const lane = lanes.lanes[name]!;
    return [
      Number(lane.pool === mine),
      Number(!sameModel(lane.model, lanes.lanes[own]?.model ?? '')),
      percents?.get(lane.pool) ?? 0,
    ];
  };
  return others
    .map((name, at) => ({ name, at, by: rank(name) }))
    .sort((a, b) => a.by[0] - b.by[0] || a.by[1] - b.by[1] || a.by[2] - b.by[2] || a.at - b.at)
    .map((one) => one.name);
}
