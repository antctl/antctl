// Run tokens (ADR-0023, FR-09.13): a fresh random token before each turn, its hash recorded in the
// ledger, the token itself only in that turn's environment; the next turn revokes it. The fixed
// prefix lets the redaction pattern catch any token anywhere (ADR-0012).
import { randomBytes } from 'node:crypto';
import type { RunIdentity } from '../cli/caller.js';
import { tokenHash, type Ledger } from '../ledger/ledger.js';
import { TOKEN_PREFIX } from '../name.js';

export interface MintedToken {
  token: string;
  hash: string;
}

/** A new token: the prefix and 32 random bytes. */
export function mintToken(): MintedToken {
  const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  return { token, hash: tokenHash(token) };
}

/**
 * The token for the next turn of a run: the run's earlier tokens are revoked, the new one's hash
 * recorded. `ledger` writes as the harness.
 */
export async function tokenForTurn(ledger: Ledger, identity: RunIdentity): Promise<MintedToken> {
  await ledger.revokeTokens(identity.run, `turn ${identity.turn} started`);
  const minted = mintToken();
  await ledger.issueToken(minted.hash, identity);
  return minted;
}
