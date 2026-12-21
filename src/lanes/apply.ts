// What doctor and init do with the agent tools they found (FR-08.07, FR-15.09, FR-15.10,
// FR-15.15, FR-15.18): the lanes and pools to add for ready tools, the unconfirmed lanes to fill in
// from the adapters' model tables, and each lane's state. Pure functions over lanes.toml's text and
// the tool reports; the callers write the file and the ledger.
import type { ToolReport } from '../adapters/detect.js';
import { setTomlValue, type TomlEditValue } from '../files/toml-edit.js';
import type { LaneStateChange } from '../ledger/ledger.js';
import {
  DEFAULT_SPARE_THRESHOLD,
  LANES_FILE,
  appendBlocks,
  laneText,
  poolText,
  type Lane,
  type LanesFile,
  type Pool,
} from './lanes-file.js';

/** A lane's default name: `<tool>/<model>` (FR-08.03). */
export function laneName(tool: string, model: string): string {
  return `${tool}/${model}`;
}

export interface LaneAdditions {
  /** New lanes per tool, in the order the tools were reported. */
  lanes: { tool: string; label: string; name: string; lane: Lane }[];
  pools: { name: string; pool: Pool }[];
}

/**
 * The lanes and pools to add for the ready tools: one lane per model a tool offers that lanes.toml
 * doesn't have yet (by name, or the same tool and model under another name), and each pool they
 * use that isn't there. Nothing already in the file changes (FR-15.18).
 */
export function laneAdditions(file: LanesFile, reports: readonly ToolReport[]): LaneAdditions {
  const have = new Set(Object.values(file.lanes).map((lane) => `${lane.tool}\u0000${lane.model}`));
  const additions: LaneAdditions = { lanes: [], pools: [] };
  const pools = new Set(Object.keys(file.pools));
  for (const report of reports) {
    if (report.status !== 'ready') continue;
    for (const model of report.models) {
      const name = laneName(report.tool, model.model);
      const key = `${report.tool}\u0000${model.model}`;
      if (name in file.lanes || have.has(key)) continue;
      have.add(key);
      additions.lanes.push({
        tool: report.tool,
        label: report.label,
        name,
        lane: {
          tool: report.tool,
          model: model.model,
          vendor: model.vendor,
          pool: model.pool,
          tier: model.tier,
          efforts: model.efforts ?? [],
          weight: 1,
          strengths: model.strengths,
        },
      });
      if (pools.has(model.pool)) continue;
      const info = report.pools.find((pool) => pool.name === model.pool);
      pools.add(model.pool);
      additions.pools.push({
        name: model.pool,
        pool: { spare_threshold: DEFAULT_SPARE_THRESHOLD, windows: info?.windows ?? [] },
      });
    }
  }
  return additions;
}

/** lanes.toml's text with the additions appended, each tool's lanes under a comment. */
export function withAdditions(text: string, additions: LaneAdditions, file = LANES_FILE): string {
  const blocks: string[] = [];
  let tool: string | undefined;
  for (const added of additions.lanes) {
    const lane = laneText(added.name, added.lane);
    blocks.push(added.tool === tool ? lane : `# ${added.label}\n${lane}`);
    tool = added.tool;
  }
  for (const { name, pool } of additions.pools) blocks.push(poolText(name, pool));
  return appendBlocks(text, blocks, file);
}

/** An edit to one key of lanes.toml. */
export interface LaneEdit {
  lane: string;
  path: (string | number)[];
  value: TomlEditValue;
}

/**
 * Fills in lanes still marked unconfirmed whose tool is ready and whose adapter's table now knows
 * the model (ADR-0017, FR-15.09): tier, vendor, and the effort levels and strengths when the lane
 * has none. A lane you've confirmed isn't touched (FR-15.13).
 */
export function unconfirmedFills(file: LanesFile, reports: readonly ToolReport[]): LaneEdit[] {
  const edits: LaneEdit[] = [];
  for (const [name, lane] of Object.entries(file.lanes)) {
    if (lane.tier !== 'unconfirmed') continue;
    const report = reports.find((r) => r.tool === lane.tool && r.status === 'ready');
    const model = report?.models.find((m) => m.model === lane.model);
    if (!model || model.tier === 'unconfirmed') continue;
    edits.push({ lane: name, path: ['lanes', name, 'tier'], value: model.tier });
    if (lane.vendor !== model.vendor) {
      edits.push({ lane: name, path: ['lanes', name, 'vendor'], value: model.vendor });
    }
    if (lane.efforts.length === 0 && (model.efforts ?? []).length > 0) {
      edits.push({ lane: name, path: ['lanes', name, 'efforts'], value: model.efforts! });
    }
    if (lane.strengths.length === 0 && model.strengths.length > 0) {
      edits.push({ lane: name, path: ['lanes', name, 'strengths'], value: model.strengths });
    }
  }
  return edits;
}

/** lanes.toml's text with the edits made line by line, comments kept (ADR-0005). */
export function withEdits(text: string, edits: readonly LaneEdit[], file = LANES_FILE): string {
  let result = text;
  for (const edit of edits) result = setTomlValue(result, edit.path, edit.value, file);
  return result;
}

const STATUS_WORDS: Record<string, string> = {
  'not-installed': 'is not installed',
  'not-logged-in': 'is not logged in',
  error: "'s adapter failed",
};

/**
 * Each lane's installed fact from its tool (FR-15.10, FR-08.08): installed when the tool is
 * installed and logged in, else not. Its pool's quota and its pauses are other facts, left alone,
 * so a lane whose tool went away while its pool was out is `disabled` once the pool is back.
 */
export function stateChanges(file: LanesFile, reports: readonly ToolReport[]): LaneStateChange[] {
  return Object.entries(file.lanes).map(([name, lane]): LaneStateChange => {
    const report = reports.find((r) => r.tool === lane.tool);
    if (!report) {
      return { lane: name, installed: false, reason: `no adapter named ${lane.tool}` };
    }
    if (report.status === 'ready') return { lane: name, installed: true };
    return {
      lane: name,
      installed: false,
      reason: `${report.label} ${STATUS_WORDS[report.status] ?? report.status}`,
    };
  });
}
