// The real Windows Credential Manager (P08 phase 3; ADR-0012 §1, FR-07.04; P08 point 0.17): a
// throwaway `antctl-test-<random>` credential written through the PowerShell helper, read back in
// one call in both encodings, and deleted. It touches no other credential: it reads only its own
// throwaway name. Only with ANTCTL_REAL_STORE=1, on Windows.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { WindowsStore, probeWindows } from '../src/credentials/store.js';
import { ENV_PREFIX } from '../src/name.js';

const REAL = process.env[`${ENV_PREFIX}REAL_STORE`] === '1' && process.platform === 'win32';

describe.skipIf(!REAL)('Windows Credential Manager through the one-call script', () => {
  it('writes, reads back in one call and deletes a throwaway credential', async () => {
    const probe = await probeWindows(process.env);
    expect(probe.languageMode).toBe('FullLanguage');
    const store = new WindowsStore(process.env);
    const names = ['utf16le', 'utf8'].map(
      (encoding) => `antctl-test-${randomBytes(6).toString('hex')}-${encoding}`,
    );
    const value = `throwaway-Pässwörd-€-${randomBytes(4).toString('hex')}`;
    try {
      await store.write(names[0]!, value, 'utf16le');
      await store.write(names[1]!, value, 'utf8');
      const read = await store.read([
        { name: names[0]!, encoding: 'utf16le', env: 'X' },
        { name: names[1]!, encoding: 'utf8', env: 'Y' },
        { name: `${names[0]!}-missing`, encoding: 'utf8', env: 'Z' },
      ]);
      expect(read.get(names[0]!)).toBe(value);
      expect(read.get(names[1]!)).toBe(value);
      expect(read.size).toBe(2);
    } finally {
      for (const name of names) await store.remove(name);
    }
    const gone = await store.read(names.map((name) => ({ name, encoding: 'utf8', env: 'X' })));
    expect(gone.size).toBe(0);
  }, 60_000);
});
