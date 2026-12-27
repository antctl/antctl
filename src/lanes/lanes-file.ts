// `lanes.toml` (ADR-0017, ADR-0030; FR-08.01–FR-08.06): the lanes, each one agent tool + one model
// + the subscription that pays for it, and the quota pools they share. Which lanes are ready lives
// in the ledger, not here. The harness only ever appends lanes and pools, or edits single keys, so
// your comments survive (ADR-0005).
import { existsSync } from 'node:fs';
import path from 'node:path';
import * as v from 'valibot';
import { readTextFile } from '../files/text.js';
import { parseToml, validateToml } from '../files/toml.js';
import { formatTomlValue } from '../files/toml-edit.js';
import { EFFORTS } from './effort.js';
import { runByReader } from './run-by.js';

export const LANES_FILE = 'lanes.toml';

/** A lane's tier; `unconfirmed` lanes get work only when an assigner names them (FR-08.06). */
export const TIERS = ['strong', 'mid', 'cheap', 'unconfirmed'] as const;
export type Tier = (typeof TIERS)[number];

/** A limit window's length (ADR-0030): rolling 5 hours, a day, a week, a month. */
export const PERIODS = ['5h', 'daily', 'weekly', 'monthly'] as const;
export type Period = (typeof PERIODS)[number];

/** The spare-quota threshold of a pool that doesn't set one, in percent (ADR-0030). */
export const DEFAULT_SPARE_THRESHOLD = 70;
/** In a weekly or monthly window's last hours, what is left would expire: `low` work may use up to this (P55). */
export const DEFAULT_EXPIRING_THRESHOLD = 90;
export const DEFAULT_EXPIRING_HOURS = 24;

/**
 * How much a token read again from a cache counts against a pool that doesn't say (ADR-0030 point
 * 3): a tenth of a new one, about what it costs a plan.
 */
export const DEFAULT_CACHE_READ_WEIGHT = 0.1;

const text = v.pipe(v.string(), v.minLength(1, "can't be empty"));

const LaneSchema = v.object({
  tool: text,
  model: text,
  vendor: text,
  /** Who runs it, when your adapter's manifest doesn't say it right; see `run-by.ts`. */
  run_by: v.optional(text),
  pool: text,
  tier: v.picklist(TIERS, `must be one of ${TIERS.join(', ')}`),
  /** The effort levels the model offers; with none, a run's effort is ignored (FR-08.24). */
  efforts: v.optional(v.array(v.picklist(EFFORTS, `must be one of ${EFFORTS.join(', ')}`)), []),
  weight: v.optional(v.pipe(v.number(), v.minValue(0, "can't be negative")), 1),
  strengths: v.optional(v.array(v.string()), []),
});

const WindowSchema = v.pipe(
  v.object({
    /** The tool's own name for a reported window (e.g. `five_hour`), the period for a default one. */
    name: v.optional(text),
    period: v.optional(v.picklist(PERIODS, `must be one of ${PERIODS.join(', ')}`)),
    source: v.picklist(['reported', 'default'], 'must be "reported" or "default"'),
    quota_estimate: v.optional(v.pipe(v.number(), v.minValue(0, "can't be negative"))),
  }),
  v.check(
    (window) => window.source === 'reported' || window.period !== undefined,
    'a default window needs its period',
  ),
);

const PoolSchema = v.object({
  spare_threshold: v.optional(
    v.pipe(v.number(), v.minValue(0), v.maxValue(100, 'is a percentage, 0 to 100')),
    DEFAULT_SPARE_THRESHOLD,
  ),
  /** The threshold in a weekly or monthly window's last `expiring_hours`, when that is higher. */
  expiring_threshold: v.optional(
    v.pipe(v.number(), v.minValue(0), v.maxValue(100, 'is a percentage, 0 to 100')),
  ),
  expiring_hours: v.optional(v.pipe(v.number(), v.minValue(0, "can't be negative"))),
  /** What a token read from a cache counts against the pool; `DEFAULT_CACHE_READ_WEIGHT` if unset. */
  cache_read_weight: v.optional(v.pipe(v.number(), v.minValue(0), v.maxValue(1, 'is 0 to 1'))),
  windows: v.optional(v.array(WindowSchema), []),
});

/** Which tiers of an agent tool's lanes may get work (FR-08.27): `all` when left out. */
export const TOOL_CAPS = ['cheap', 'mid', 'all'] as const;
export type ToolCap = (typeof TOOL_CAPS)[number];

const ToolSchema = v.object({
  cap: v.optional(v.picklist(TOOL_CAPS, `must be one of ${TOOL_CAPS.join(', ')}`)),
});

/** The lane names that start this are the harness's own (a flow's `cmd` steps run on `cmd/local`), P26 point 7. */
export const RESERVED_LANE_PREFIX = 'cmd/';

/** A lane name: any text that doesn't start with the reserved prefix. */
const LaneName = v.pipe(
  v.string(),
  v.check(
    (name) => !name.startsWith(RESERVED_LANE_PREFIX),
    `lane names starting with "${RESERVED_LANE_PREFIX}" are reserved for the harness (flow cmd steps); pick another name`,
  ),
);

export const LanesFileSchema = v.object({
  lanes: v.optional(v.record(LaneName, LaneSchema), {}),
  pools: v.optional(v.record(v.string(), PoolSchema), {}),
  /** Each agent tool's settings, by tool: its cap (FR-08.27). */
  tools: v.optional(v.record(v.string(), ToolSchema)),
});

export type Lane = v.InferOutput<typeof LaneSchema>;
export type LimitWindow = v.InferOutput<typeof WindowSchema>;
export type Pool = v.InferOutput<typeof PoolSchema>;
export type LanesFile = v.InferOutput<typeof LanesFileSchema>;

/** What a token read from a cache counts against `pool`. */
export function cacheReadWeight(lanes: LanesFile, pool: string): number {
  return lanes.pools[pool]?.cache_read_weight ?? DEFAULT_CACHE_READ_WEIGHT;
}

export function lanesPath(home: string): string {
  return path.join(home, LANES_FILE);
}

/** Checks lanes.toml text; throws a FileError naming the line and key of a problem. */
export function parseLanes(content: string, file = LANES_FILE): LanesFile {
  return validateToml(LanesFileSchema, parseToml(content, file), content, file);
}

/** Reads your colony's lanes.toml; a missing file has no lanes. */
export async function readLanes(home: string): Promise<{ file: LanesFile; text: string }> {
  const file = lanesPath(home);
  if (!existsSync(file)) return { file: { lanes: {}, pools: {} }, text: '' };
  const content = await readTextFile(file);
  const parsed = parseLanes(content, file);
  const runBy = runByReader(home);
  for (const lane of Object.values(parsed.lanes)) {
    const runner = lane.run_by ?? runBy(lane.tool, lane.model);
    if (runner !== undefined) lane.run_by = runner;
  }
  return { file: parsed, text: content };
}

/** A lane's `[lanes."<name>"]` table as TOML lines. */
export function laneText(name: string, lane: Lane): string {
  return [
    `[lanes.${JSON.stringify(name)}]`,
    `tool = ${formatTomlValue(lane.tool)}`,
    `model = ${formatTomlValue(lane.model)}`,
    `vendor = ${formatTomlValue(lane.vendor)}`,
    `pool = ${formatTomlValue(lane.pool)}`,
    `tier = ${formatTomlValue(lane.tier)}`,
    `efforts = ${formatTomlValue(lane.efforts)}`,
    `weight = ${Number.isInteger(lane.weight) ? lane.weight.toFixed(1) : String(lane.weight)}`,
    `strengths = ${formatTomlValue(lane.strengths)}`,
  ].join('\n');
}

function tableKey(name: string): string {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

/** A pool's table and its windows as TOML lines. */
export function poolText(name: string, pool: Pool): string {
  const key = tableKey(name);
  const lines = [`[pools.${key}]`, `spare_threshold = ${pool.spare_threshold}`];
  if (pool.expiring_threshold !== undefined) {
    lines.push(`expiring_threshold = ${pool.expiring_threshold}`);
  }
  if (pool.expiring_hours !== undefined) lines.push(`expiring_hours = ${pool.expiring_hours}`);
  if (pool.cache_read_weight !== undefined) {
    lines.push(`cache_read_weight = ${pool.cache_read_weight}`);
  }
  for (const window of pool.windows) {
    lines.push('', `[[pools.${key}.windows]]`);
    if (window.name !== undefined) lines.push(`name = ${formatTomlValue(window.name)}`);
    if (window.period !== undefined) lines.push(`period = ${formatTomlValue(window.period)}`);
    lines.push(`source = ${formatTomlValue(window.source)}`);
    if (window.quota_estimate !== undefined) {
      lines.push(`quota_estimate = ${window.quota_estimate}`);
    }
  }
  return lines.join('\n');
}

/** Text with `blocks` appended, each after an empty line; the result is checked by parsing it. */
export function appendBlocks(
  content: string,
  blocks: readonly string[],
  file = LANES_FILE,
): string {
  if (blocks.length === 0) return content;
  let result = content;
  if (result !== '' && !result.endsWith('\n')) result += '\n';
  for (const block of blocks) {
    if (result !== '' && !result.endsWith('\n\n')) result += '\n';
    result += `${block}\n`;
  }
  parseLanes(result, file);
  return result;
}
