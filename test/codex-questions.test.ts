// Codex's own question tools in a background run (known issue 30): nobody would see what they ask, so both
// are off, and the agent is told that a question ends its turn.
import { describe, expect, it } from 'vitest';
import type { RunSpec } from '../src/adapters/contract.js';
import { resumeCommand, startCommand } from '../src/parts/adapters/codex/index.js';

const RUN: RunSpec = {
  run: 'r1',
  task: 't1',
  kind: 'task',
  lane: 'codex/luna',
  model: 'luna',
  dir: '/fleet/runs/t1',
  cwd: '/work',
  context: '/fleet/runs/t1/context.md',
  contextText: 'context',
  prompt: 'do it',
  uuid: '00000000-0000-4000-8000-000000000000',
  turn: 1,
  platform: 'linux',
};

describe('a Codex agent with a question', () => {
  it('has no question tool of Codex’s own, on a start and on a resume', () => {
    for (const { args } of [startCommand(RUN), resumeCommand(RUN, 's1', 'go on')]) {
      const at = args.indexOf('tools.experimental_request_user_input.enabled=false');
      expect(args[at - 1]).toBe('-c');
    }
  });

  it('is told how to ask, on the full base and on the slim one', () => {
    expect(startCommand(RUN).stdin).toContain("'needs-decision'");
    const slim = startCommand({ ...RUN, base: 'slim', baseText: 'short' });
    expect(slim.stdin).toBe('do it');
    expect(slim.files?.[0]?.content).toMatch(/^short\n[^]*'needs-decision'/);
  });
});
