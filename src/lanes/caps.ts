// One cap per agent tool (FR-08.27, R05 decision 6, M4): which tiers of its lanes may get work,
// `cheap` (cheap lanes only), `mid` (cheap and mid) or `all` (the default). It's kept in lanes.toml
// (`[tools.<tool>] cap`), recorded in the ledger with who set it, and each lane above it is `capped`
// (FR-08.08): it gets no work, not as a fallback and not when anyone names it. A lane whose tier is
// `unconfirmed` counts as `strong`. The console's control and `antctl lane cap` both call
// `setToolCap`.
import { AppError } from '../errors.js';
import { editTomlFile } from '../files/toml-edit.js';
import { writeTextFile } from '../files/write.js';
import { writeRecorded } from '../history/recorder.js';
import type { Ledger } from '../ledger/ledger.js';
import { COMMAND } from '../name.js';
import { existsSync } from 'node:fs';
import {
  LANES_FILE,
  TOOL_CAPS,
  lanesPath,
  readLanes,
  type LanesFile,
  type Tier,
  type ToolCap,
} from './lanes-file.js';

export { TOOL_CAPS, type ToolCap };

export function isToolCap(text: unknown): text is ToolCap {
  return typeof text === 'string' && (TOOL_CAPS as readonly string[]).includes(text);
}

const TIER_ORDER: Readonly<Record<Tier, number>> = { cheap: 0, mid: 1, strong: 2, unconfirmed: 2 };
const CAP_ORDER: Readonly<Record<ToolCap, number>> = { cheap: 0, mid: 1, all: 2 };

/** True when a lane of `tier` is within `cap`; `unconfirmed` counts as `strong` (FR-08.27). */
export function capAllows(cap: ToolCap | undefined, tier: Tier): boolean {
  return cap === undefined || TIER_ORDER[tier] <= CAP_ORDER[cap];
}

/** `tool`'s cap in lanes.toml; `all` when it sets none. */
export function capOf(lanes: LanesFile, tool: string): ToolCap {
  return lanes.tools?.[tool]?.cap ?? 'all';
}

/** True when lane `name` is above its tool's cap. */
export function isCapped(lanes: LanesFile, name: string): boolean {
  const lane = lanes.lanes[name];
  return lane !== undefined && !capAllows(capOf(lanes, lane.tool), lane.tier);
}

/** A cap in plain words, e.g. for a control's label. */
export function capWords(cap: ToolCap): string {
  return cap === 'cheap' ? 'cheap only' : cap === 'mid' ? 'up to mid' : 'all';
}

/** Why a lane of `tier` on `tool` gets no work under `cap`, with how to lift it. */
export function capWhy(tool: string, cap: ToolCap, tier: Tier): string {
  return `it is capped: ${tool} is set to ${capWords(cap)} and this lane is ${tier === 'unconfirmed' ? 'of an unconfirmed tier, which counts as strong' : tier} (\`${COMMAND} lane cap ${tool} all\` lifts it)`;
}

/** Each agent tool in lanes.toml with its cap. */
export async function toolCaps(home: string): Promise<Map<string, ToolCap>> {
  const { file } = await readLanes(home);
  const out = new Map<string, ToolCap>();
  for (const lane of Object.values(file.lanes)) out.set(lane.tool, capOf(file, lane.tool));
  return out;
}

export interface CapChange {
  tool: string;
  cap: ToolCap;
  previous: ToolCap;
  /** The tool's lanes now above it, and those no longer. */
  capped: string[];
  uncapped: string[];
}

/**
 * Sets `tool`'s cap (FR-08.27): written to lanes.toml (recorded in file history), the change
 * recorded in the ledger with who made it, and each of its lanes `capped` or not as the cap says.
 * Running runs finish. For `antctl lane cap` and the console's control.
 */
export async function setToolCap(
  ledger: Ledger,
  home: string,
  tool: string,
  cap: ToolCap,
): Promise<CapChange> {
  if (!isToolCap(cap)) {
    throw new AppError(`"${String(cap)}" isn't a cap`, { fix: `use ${TOOL_CAPS.join(', ')}` });
  }
  const { file } = await readLanes(home);
  const lanes = Object.entries(file.lanes).filter(([, lane]) => lane.tool === tool);
  if (lanes.length === 0) {
    throw new AppError(`there's no agent tool named "${tool}" in ${LANES_FILE}`, {
      fix: `see the lanes with \`${COMMAND} status\``,
    });
  }
  const previous = capOf(file, tool);
  if (previous !== cap) {
    await writeRecorded(ledger, home, async () => {
      const where = lanesPath(home);
      if (!existsSync(where)) await writeTextFile(where, '');
      await editTomlFile(where, [{ path: ['tools', tool, 'cap'], value: cap }]);
      return [LANES_FILE];
    });
  }
  const capped = lanes.filter(([, lane]) => !capAllows(cap, lane.tier)).map(([name]) => name);
  const uncapped = lanes.filter(([, lane]) => capAllows(cap, lane.tier)).map(([name]) => name);
  // The facts are set again even with the cap unchanged, so lanes added since get theirs.
  await ledger.recordToolCap({ tool, cap, previous, capped, uncapped });
  return { tool, cap, previous, capped, uncapped };
}
