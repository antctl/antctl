// Benchmark acceptance (P26): whether a lane's tool can ask comes from its adapter.
import { describe, expect, it } from 'vitest';
import { laneAsks } from '../src/console/session.js';
import { fleet, ok } from './goal-helpers.js';

describe('asks, from the adapter', () => {
  it('status --lanes --json gives each Claude Code lane asks = true', async () => {
    const home = await fleet(['ana']);
    const status = JSON.parse(await ok(home, ['status', '--lanes', '--json'])) as {
      lanes: { lane: string; tool: string; asks?: unknown }[];
    };
    const claude = status.lanes.filter((one) => one.tool === 'claude-code');
    expect(claude.length).toBeGreaterThan(0);
    for (const one of claude) expect(one.asks, one.lane).toBe(true);
  });

  it("laneAsks follows the lane's asks field", () => {
    const lane = { lane: 'custom/model', tool: 'custom', state: 'ready', tier: 'cheap' };
    expect(laneAsks({ ...lane, asks: false } as never)).toBe(false);
    expect(laneAsks({ ...lane, asks: true } as never)).toBe(true);
    expect(laneAsks(lane as never)).toBe(true);
  });
});
