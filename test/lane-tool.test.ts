// One switch per agent tool (R04 M4): `lane pause|resume|toggle <tool>` act on all its lanes, and a
// lane added later for a tool whose lanes are all paused starts paused.
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { coreCaller } from '../src/cli/caller.js';
import { main } from '../src/cli/main.js';
import { EXIT } from '../src/errors.js';
import { ledgerFile } from '../src/home/home.js';
import { readLanes } from '../src/lanes/lanes-file.js';
import { stateChanges } from '../src/lanes/apply.js';
import { withToolPauses } from '../src/lanes/upkeep.js';
import { openLedger, type Ledger } from '../src/ledger/ledger.js';
import { addFakeTool, FAKE_MODES } from './fake-adapter.js';
import { folder, type CliResult } from './work-helpers.js';

async function run(home: string, argv: string[]): Promise<CliResult> {
  let stdout = '';
  let stderr = '';
  const code = await main([...argv, '--colony', home], {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
    env: process.env,
    cwd: home,
    homedir: homedir(),
  });
  return { code, stdout, stderr };
}

async function withLedgerAt<T>(home: string, fn: (ledger: Ledger) => Promise<T>): Promise<T> {
  const ledger = await openLedger(ledgerFile(home), { caller: coreCaller() });
  try {
    return await fn(ledger);
  } finally {
    await ledger.close();
  }
}

async function readyFleet(): Promise<string> {
  const home = await folder();
  addFakeTool(home);
  await withLedgerAt(home, (ledger) =>
    ledger.setLaneStates(
      FAKE_MODES.map((mode) => ({ lane: `fake/${mode}`, installed: true, reason: 'a test' })),
    ),
  );
  return home;
}

const states = (home: string) =>
  withLedgerAt(home, async (ledger) =>
    [...(await ledger.laneStates())].map(([lane, row]) => `${lane}=${row.state}`).sort(),
  );

describe('a tool as one switch', () => {
  it('pauses and resumes every lane of the tool by its name', async () => {
    const home = await readyFleet();
    const paused = await run(home, ['lane', 'pause', 'fake']);
    expect(paused.code, paused.stderr).toBe(EXIT.ok);
    expect(paused.stdout).toBe(
      `fake is off: it gets no work (${FAKE_MODES.length} models; \`antctl lane resume fake\` turns it on)\n`,
    );
    expect((await states(home)).every((one) => one.endsWith('=paused'))).toBe(true);
    expect((await run(home, ['lane', 'pause', 'fake'])).stdout).toBe('fake is already paused\n');

    const back = await run(home, ['lane', 'resume', 'fake']);
    expect(back.code, back.stderr).toBe(EXIT.ok);
    expect(back.stdout).toMatch(/^fake is on: it may get work \(\d+ models/);
    expect((await states(home)).every((one) => one.endsWith('=ready'))).toBe(true);
  });

  it('still takes one lane, and refuses a name that is neither', async () => {
    const home = await readyFleet();
    await run(home, ['lane', 'pause', 'fake/report']);
    const now = await states(home);
    expect(now).toContain('fake/report=paused');
    expect(now.filter((one) => one.endsWith('=ready')).length).toBe(FAKE_MODES.length - 1);
    const bad = await run(home, ['lane', 'pause', 'nothing']);
    expect(bad.code).not.toBe(EXIT.ok);
  });

  it("toggles the selected lane's whole tool", async () => {
    const home = await readyFleet();
    await run(home, ['lane', 'toggle', 'fake/report']);
    expect((await states(home)).every((one) => one.endsWith('=paused'))).toBe(true);
    await run(home, ['lane', 'toggle', 'fake/report']);
    expect((await states(home)).every((one) => one.endsWith('=ready'))).toBe(true);
  });

  it('switching a tool on checks it first: a model it gained comes on with it (P31)', async () => {
    const home = await readyFleet();
    await run(home, ['lane', 'pause', 'fake']);
    // The fake tool lists `print-report`; lanes.toml no longer has it, as if the tool gained it.
    const file = path.join(home, 'lanes.toml');
    writeFileSync(
      file,
      readFileSync(file, 'utf8').replace(
        /^\[lanes\."fake\/print-report"\][\s\S]*?(?=^\[|(?![\s\S]))/m,
        '',
      ),
    );
    expect((await readLanes(home)).file.lanes['fake/print-report']).toBeUndefined();
    const back = await run(home, ['lane', 'resume', 'fake']);
    expect(back.code, back.stderr).toBe(EXIT.ok);
    expect(back.stdout).toMatch(/1 new: fake\/print-report;/);
    expect((await readLanes(home)).file.lanes['fake/print-report']).toBeDefined();
    expect(await states(home)).toContain('fake/print-report=ready');
  });

  it("starts a lane added later paused when all its tool's lanes are", async () => {
    const home = await readyFleet();
    await run(home, ['lane', 'pause', 'fake']);
    const { file } = await readLanes(home);
    const first = file.lanes['fake/report']!;
    const grown = { ...file, lanes: { ...file.lanes, 'fake/extra': { ...first, model: 'extra' } } };
    const changes = await withLedgerAt(home, (ledger) =>
      withToolPauses(
        ledger,
        grown,
        stateChanges(grown, [{ tool: 'fake', status: 'ready' } as never]),
      ),
    );
    expect(changes.find((c) => c.lane === 'fake/extra')?.pause).toBe('you');
    // A lane the ledger already knows is left as it was.
    expect(changes.find((c) => c.lane === 'fake/report')?.pause).toBeUndefined();
  });
});
