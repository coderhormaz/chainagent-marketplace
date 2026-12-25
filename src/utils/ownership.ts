import { ethers } from 'ethers';
import type { Request } from 'express';
import type { ProxyEntry } from '../services/registry';
import { verifyEnsWalletBinding } from './ens';

export type OwnerAction = 'add-model' | 'remove-model' | 'set-status';

const MAX_AGE_MS = 5 * 60 * 1000;
const MAX_CLOCK_SKEW_MS = 60 * 1000;

/**
 * Messages already accepted by this instance, with the time they expire.
 * The short expiry limits reuse on other instances, which do not share this map.
 */
const usedMessages = new Map<string, number>();

export class OwnerCheckError extends Error {
  constructor(readonly status: 401 | 403 | 503, message: string) {
    super(message);
  }
}

/**
 * Text the listing owner signs. It names the exact change, so a signature
 * cannot be reused for another action, listing or value.
 * Keep in sync with signAsOwner() in public/app.js.
 */
export function buildOwnerMessage(
  action: OwnerAction,
  proxy: Pick<ProxyEntry, 'id' | 'ens_name'>,
  details: Record<string, unknown>,
  timestamp: string
): string {
  return [
    'ChainAgent Marketplace',
    '',
    `Action: ${action}`,
    `Listing: ${proxy.ens_name}`,
    `Listing ID: ${proxy.id}`,
    `Details: ${JSON.stringify(details)}`,
    `Time: ${timestamp}`,
  ].join('\n');
}

/**
 * Throw unless the request carries a fresh signature from the wallet
 * registered on the listing, and the ENS name still resolves to that wallet.
 */
export async function assertListingOwner(
  req: Request,
  proxy: ProxyEntry,
  action: OwnerAction,
  details: Record<string, unknown>
): Promise<void> {
  const signature = req.get('x-wallet-signature');
  const timestamp = req.get('x-wallet-timestamp');

  if (!signature || !timestamp) {
    throw new OwnerCheckError(
      401,
      'Sign this change with the wallet registered for the listing (x-wallet-signature and x-wallet-timestamp headers).'
    );
  }

  const signedAt = Date.parse(timestamp);
  const age = Date.now() - signedAt;
  if (!Number.isFinite(signedAt) || age > MAX_AGE_MS || age < -MAX_CLOCK_SKEW_MS) {
    throw new OwnerCheckError(401, 'The signature has expired or its time is invalid. Please sign again.');
  }

  const message = buildOwnerMessage(action, proxy, details, timestamp);
  let signer: string;
  try {
    signer = ethers.verifyMessage(message, signature);
  } catch {
    throw new OwnerCheckError(401, 'Invalid wallet signature.');
  }

  if (signer.toLowerCase() !== proxy.wallet_address?.toLowerCase()) {
    throw new OwnerCheckError(403, 'Only the wallet registered for this listing can change it.');
  }

  try {
    await verifyEnsWalletBinding(proxy.ens_name, signer);
  } catch (err: any) {
    // ethers errors carry a code, and their message can include the private RPC URL.
    if (err?.code) {
      console.error('[Ownership] ENS lookup failed:', err.code);
      throw new OwnerCheckError(503, 'Could not check the ENS name right now. Please try again.');
    }
    throw new OwnerCheckError(403, err.message);
  }

  // No await between the check and the insert, so two parallel requests cannot both pass.
  const now = Date.now();
  for (const [hash, expiresAt] of usedMessages) {
    if (expiresAt < now) usedMessages.delete(hash);
  }
  const messageHash = ethers.hashMessage(message);
  if (usedMessages.has(messageHash)) {
    throw new OwnerCheckError(401, 'This signature has already been used. Please sign again.');
  }
  usedMessages.set(messageHash, signedAt + MAX_AGE_MS);
}
