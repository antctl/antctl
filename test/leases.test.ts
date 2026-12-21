// Phase 5: leases (FR-11.21; ADR-0028 "Leases").
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveCaller } from '../src/cli/caller.js';
import { LEDGER_DIR } from '../src/home/home.js';
import { LEASES, openLedger, type LedgerOptions } from '../src/ledger/ledger.js';
import { LEDGER_FILE } from '../src/name.js';
import { ownStartTime, type ProcessId } from '../src/proc/start-time.js';
import { REPO_DIR, tempDir } from './helpers.js';

const children: ChildProcess[] = [];
// Runs before the temp folders are removed (after-hooks run in reverse), so no child still has
// the ledger open then.
afterEach(async () => {
  const stopping = children.splice(0);
  for (const child of stopping) child.kill();
  await Promise.all(stopping.map(exited));
});

function newFile(): string {
  return path.join(tempDir(), LEDGER_DIR, LEDGER_FILE);
}

async function newLedger(options: Partial<LedgerOptions> = {}, file = newFile()) {
  return openLedger(file, { caller: resolveCaller({}), create: true, ...options });
}

const me = (): ProcessId => ({ pid: process.pid, startedAt: ownStartTime() });

/** A process that takes the lease `name` and holds it until it's killed. */
async function startHolder(
  file: string,
  name: string,
): Promise<{ child: ChildProcess; holder: ProcessId & { taken: boolean } }> {
  const script = path.join(REPO_DIR, 'test', 'fixtures', 'lease-holder.mjs');
  const child = spawn(process.execPath, [script, file, name], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  const holder = await new Promise<ProcessId & { taken: boolean }>((resolve, reject) => {
    let out = '';
    let err = '';
    child.stdout!.on('data', (data: Buffer) => {
      out += data.toString();
      if (out.includes('\n')) resolve(JSON.parse(out) as ProcessId & { taken: boolean });
    });
    child.stderr!.on('data', (data: Buffer) => (err += data.toString()));
    child.on('exit', () => reject(new Error(`lease holder stopped: ${err}`)));
  });
  return { child, holder };
}

/** A live process that holds nothing; its pid stands in for a reused one. */
async function startSleeper(): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], {
    stdio: 'ignore',
  });
  children.push(child);
  await new Promise((resolve) => child.once('spawn', resolve));
  return child;
}

function exited(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once('exit', () => resolve());
  });
}

describe('taking, renewing and releasing (ADR-0028)', () => {
  it('takes a free lease for this process, and releases it', async () => {
    const ledger = await newLedger();
    const result = await ledger.takeLease(LEASES.fileHistory);
    expect(result).toMatchObject({ taken: true, lease: { name: 'file-history', holder: me() } });
    expect(await ledger.lease(LEASES.fileHistory)).toEqual(result.lease);
    expect(await ledger.releaseLease(LEASES.fileHistory)).toBe(true);
    expect(await ledger.lease(LEASES.fileHistory)).toBeUndefined();
    expect(await ledger.releaseLease(LEASES.fileHistory)).toBe(false);
    await ledger.close();
  });

  it('refuses a lease this live process already holds', async () => {
    const ledger = await newLedger();
    await ledger.takeLease(LEASES.restore);
    const again = await ledger.takeLease(LEASES.restore);
    expect(again).toMatchObject({ taken: false, lease: { holder: me() } });
    await ledger.close();
  });

  it('renews and releases only for the holder', async () => {
    const ledger = await newLedger({ isAlive: async () => true });
    const other = { pid: 4242, startedAt: 1_700_000_000_000 };
    const taken = await ledger.takeLease('merge', { holder: other });
    expect(taken.taken).toBe(true);
    expect(await ledger.renewLease('merge')).toBe(false);
    expect(await ledger.releaseLease('merge')).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await ledger.renewLease('merge', { holder: other })).toBe(true);
    const renewed = await ledger.lease('merge');
    expect(renewed!.renewedAt > taken.lease.renewedAt).toBe(true);
    expect(renewed!.takenAt).toBe(taken.lease.takenAt);
    expect(await ledger.releaseLease('merge', { holder: other })).toBe(true);
    await ledger.close();
  });

  it("frees a dead holder's lease at once on the next take", async () => {
    const judged: ProcessId[] = [];
    const ledger = await newLedger({
      isAlive: async (holder) => {
        judged.push(holder);
        return false;
      },
    });
    const dead = { pid: 4242, startedAt: 1_700_000_000_000 };
    await ledger.takeLease('merge', { holder: dead });
    const result = await ledger.takeLease('merge');
    expect(result).toMatchObject({ taken: true, lease: { holder: me() }, freedFrom: dead });
    expect(judged).toEqual([dead]);
    await ledger.close();
  });

  it('refuses bad lease names and holders', async () => {
    const ledger = await newLedger();
    await expect(ledger.takeLease('')).rejects.toThrow(/bad lease name/);
    await expect(ledger.takeLease('x', { holder: { pid: -1, startedAt: 0 } })).rejects.toThrow(
      /bad lease holder/,
    );
    await ledger.close();
  });
});

describe('liveness with real processes (FR-11.21, ADR-0028)', () => {
  it('takes over a lease held by a killed process', { timeout: 30_000 }, async () => {
    const file = newFile();
    const ledger = await newLedger({}, file);
    const { child, holder } = await startHolder(file, LEASES.fileHistory);
    expect(holder.taken).toBe(true);
    expect((await ledger.lease(LEASES.fileHistory))?.holder.pid).toBe(child.pid);

    child.kill();
    await exited(child);
    const result = await ledger.takeLease(LEASES.fileHistory);
    expect(result).toMatchObject({
      taken: true,
      lease: { holder: me() },
      freedFrom: { pid: child.pid },
    });
    await ledger.close();
  });

  it('refuses a lease held by a live process', { timeout: 30_000 }, async () => {
    const file = newFile();
    const ledger = await newLedger({}, file);
    const { child, holder } = await startHolder(file, LEASES.restore);
    const result = await ledger.takeLease(LEASES.restore);
    expect(result).toMatchObject({
      taken: false,
      lease: { holder: { pid: child.pid, startedAt: holder.startedAt } },
    });
    await ledger.close();
  });

  it(
    'does not let a reused pid with another start time keep a lease',
    { timeout: 30_000 },
    async () => {
      const ledger = await newLedger();
      const sleeper = await startSleeper();
      // The lease records the pid with a start time an hour before this process began.
      const earlier = { pid: sleeper.pid!, startedAt: Date.now() - 3_600_000 };
      await ledger.takeLease(LEASES.restore, { holder: earlier });
      const result = await ledger.takeLease(LEASES.restore);
      expect(result).toMatchObject({ taken: true, lease: { holder: me() }, freedFrom: earlier });
      expect(sleeper.exitCode).toBeNull(); // the pid is still running
      await ledger.close();
    },
  );
});
