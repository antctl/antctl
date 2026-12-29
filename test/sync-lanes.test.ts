// Setup never reads history on a tool the user doesn't use (R04 B3; ADR-0034 point 5; FR-14.15):
// every tool's history is read on one lane by default, and with `per_vendor` each tool's only on a
// lane of its own vendor.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LANES_FILE } from '../src/lanes/lanes-file.js';
import { syncLanes, type SyncDeps, type SyncPlan } from '../src/sync/sources.js';
import { tempDir } from './helpers.js';

const LANES: Record<string, { tool: string; vendor: string }> = {
  'antigravity/gemini': { tool: 'antigravity', vendor: 'google' },
  'claude-code/sonnet': { tool: 'claude-code', vendor: 'anthropic' },
  'codex/gpt': { tool: 'codex', vendor: 'openai' },
};

function setup(options: {
  states: Record<string, string>;
  sessions?: { folder: string; tool: string; lastActiveAt: string }[];
  lane?: string;
  perVendor?: boolean;
  projects?: { name: string; path: string }[];
  more?: typeof LANES;
}): SyncDeps {
  const home = tempDir();
  const text = Object.entries({ ...LANES, ...options.more })
    .map(
      ([name, one]) =>
        `[lanes."${name}"]\ntool = "${one.tool}"\nmodel = "m"\nvendor = "${one.vendor}"\npool = "p-${one.vendor}"\ntier = "cheap"\n`,
    )
    .join('\n');
  writeFileSync(path.join(home, LANES_FILE), text);
  const ledger = {
    laneStates: async () =>
      new Map(Object.entries(options.states).map(([lane, state]) => [lane, { lane, state }])),
    sessions: async () => options.sessions ?? [],
    projects: async () => options.projects ?? [],
    limitRows: async () => [],
  };
  return {
    ledger,
    home,
    perVendor: options.perVendor ?? false,
    ...(options.lane ? { lane: options.lane } : {}),
  } as unknown as SyncDeps;
}

const ready = {
  'antigravity/gemini': 'ready',
  'claude-code/sonnet': 'ready',
  'codex/gpt': 'ready',
};
const lanesOf = (map: Map<string, string>): string[] => [...new Set(map.values())];
const planOf = (vendor: string, count: number): SyncPlan =>
  ({
    folder: '/work/x',
    sources: [
      {
        sessions: Array.from({ length: count }, () => ({ vendor })),
      },
    ],
    files: [],
    anything: true,
  }) as unknown as SyncPlan;

describe('the lane a sync reads on (FR-14.15)', () => {
  it('uses [sync] lane when it is ready, and skips it when paused', async () => {
    const on = setup({ states: ready, lane: 'codex/gpt' });
    expect(lanesOf(await syncLanes(on, '/work/x'))).toEqual(['codex/gpt']);
    const off = setup({
      states: { ...ready, 'codex/gpt': 'paused', 'antigravity/gemini': 'paused' },
      lane: 'codex/gpt',
      sessions: [{ folder: '/work/x', tool: 'claude', lastActiveAt: '2026-01-01T00:00:00Z' }],
    });
    expect(lanesOf(await syncLanes(off, '/work/x'))).toEqual(['claude-code/sonnet']);
  });

  it("takes the vendor of the project's last active session, whatever was read most", async () => {
    const sessions = [
      { folder: '/work/x', tool: 'claude', lastActiveAt: '2026-01-01T00:00:00Z' },
      { folder: '/work/x', tool: 'codex', lastActiveAt: '2026-01-02T00:00:00Z' },
      { folder: '/work/x', tool: 'shell', lastActiveAt: '2026-01-03T00:00:00Z' },
      { folder: '/work/y', tool: 'claude', lastActiveAt: '2026-02-01T00:00:00Z' },
    ];
    const lanes = async (folder: string, states: Record<string, string>) =>
      lanesOf(await syncLanes(setup({ states, sessions }), folder, planOf('google', 3)));
    expect(await lanes('/work/x', ready)).toEqual(['codex/gpt']);
    expect(await lanes('/work/x', { ...ready, 'codex/gpt': 'paused' })).toEqual([
      'claude-code/sonnet',
    ]);
    // Another project's session says nothing about this one.
    expect(await lanes('/work/z', ready)).toEqual(['antigravity/gemini']);
  });

  it('looks past a session of a tool that runs the models of several companies', async () => {
    const more = {
      'opencode/big': { tool: 'opencode', vendor: 'google' },
      'opencode/small': { tool: 'opencode', vendor: 'openai' },
    };
    const sessions = [
      { folder: '/work/x', tool: 'claude', lastActiveAt: '2026-01-01T00:00:00Z' },
      { folder: '/work/x', tool: 'opencode', lastActiveAt: '2026-01-02T00:00:00Z' },
    ];
    const deps = setup({ states: ready, sessions, more });
    expect(lanesOf(await syncLanes(deps, '/work/x'))).toEqual(['claude-code/sonnet']);
    // With one company's models only, its sessions say whose.
    const one = { 'opencode/small': more['opencode/small'] };
    const only = setup({ states: ready, sessions, more: one });
    expect(lanesOf(await syncLanes(only, '/work/x'))).toEqual(['codex/gpt']);
  });

  it('takes no session of a project beside this one in the same outer project', async () => {
    const root = tempDir();
    const at = (name: string): string => path.join(root, name);
    const projects = [
      { name: 'mono', path: root },
      { name: 'app', path: at('app') },
      { name: 'api', path: at('api') },
    ];
    const sessions = [
      { folder: at('app'), tool: 'claude', lastActiveAt: '2026-01-01T00:00:00Z' },
      { folder: at('api'), tool: 'codex', lastActiveAt: '2026-01-02T00:00:00Z' },
    ];
    const deps = setup({ states: ready, sessions, projects });
    expect(lanesOf(await syncLanes(deps, at('app')))).toEqual(['claude-code/sonnet']);
  });

  it('then the vendor whose sessions are read, never the first listed', async () => {
    const deps = setup({ states: ready });
    expect(lanesOf(await syncLanes(deps, '/work/x', planOf('anthropic', 3)))).toEqual([
      'claude-code/sonnet',
    ]);
  });

  it("reads every vendor on one lane by default, and on its own vendor's with per_vendor", async () => {
    const all = await syncLanes(setup({ states: ready, lane: 'codex/gpt' }), '/work/x');
    expect([...all.keys()].sort()).toEqual(['anthropic', 'google', 'openai']);
    expect(lanesOf(all)).toEqual(['codex/gpt']);
    const own = await syncLanes(setup({ states: ready, perVendor: true }), '/work/x');
    expect(Object.fromEntries(own)).toEqual({
      anthropic: 'claude-code/sonnet',
      google: 'antigravity/gemini',
      openai: 'codex/gpt',
    });
  });

  it('with nothing ready for those, returns no lane at all', async () => {
    const deps = setup({ states: { ...ready, 'claude-code/sonnet': 'paused' } });
    expect((await syncLanes(deps, '/work/x', planOf('anthropic', 3))).size).toBe(0);
    expect((await syncLanes(deps, '/work/x')).size).toBe(0);
  });
});
