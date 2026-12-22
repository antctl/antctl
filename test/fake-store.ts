// A credential store in memory (P08 phases 3 and 4): every test that runs a command in this process
// gives one, so no test reads or writes your real credentials (ADR-0012 §1).
import {
  decodeValue,
  encodeValue,
  targetName,
  type CredentialRequest,
  type CredentialStore,
  type Encoding,
} from '../src/credentials/store.js';

/** How this machine's store keeps a value when nothing says otherwise, as `knownCredentials` reads it. */
const OWN_ENCODING: Encoding = process.platform === 'win32' ? 'utf16le' : 'utf8';

/** A store in memory, holding each value as its bytes, counting its calls. */
export class FakeStore implements CredentialStore {
  readonly kind = 'windows' as const;
  readonly label = 'a fake store';
  readonly bytes = new Map<string, string>();
  reads: CredentialRequest[][] = [];

  /** A store holding `values` by name, each in `encoding`. */
  static holding(values: Record<string, string>, encoding: Encoding = OWN_ENCODING): FakeStore {
    const store = new FakeStore();
    for (const [name, value] of Object.entries(values)) {
      store.bytes.set(targetName(name), encodeValue(value, encoding));
    }
    return store;
  }

  read(requests: readonly CredentialRequest[]): Promise<Map<string, string>> {
    this.reads.push([...requests]);
    const out = new Map<string, string>();
    for (const request of requests) {
      const stored = this.bytes.get(targetName(request.name));
      if (stored !== undefined) out.set(request.name, decodeValue(stored, request.encoding));
    }
    return Promise.resolve(out);
  }

  write(name: string, value: string, encoding: Encoding): Promise<void> {
    this.bytes.set(targetName(name), encodeValue(value, encoding));
    return Promise.resolve();
  }

  remove(name: string): Promise<void> {
    this.bytes.delete(targetName(name));
    return Promise.resolve();
  }
}

/** An empty store, for an `Io` that runs commands in this process. */
export const noStore = (): Promise<CredentialStore> => Promise.resolve(new FakeStore());
