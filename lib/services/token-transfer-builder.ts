/**
 * Token Transfer Builder
 *
 * Builds an UNSIGNED TokenTransferTransition for a YAPP tip, handed to a remote
 * wallet to sign with its CRITICAL key — exactly as token-purchase-builder.ts
 * does for a direct purchase. The batch construction they share lives in
 * token-transition-builder.ts.
 */

import { TokenTransferTransition } from '@dashevo/wasm-sdk';
import { yappIsTransferable } from '../contract-topology';
import { buildUnsignedTokenBatch, type WalletTransitionRequest } from './token-transition-builder';
import type { TransferPayment } from './wallet-payment-outcome';

/**
 * Build the unsigned state transition bytes for a YAPP transfer (a tip).
 *
 * @param senderId - Identity ID (Base58) of the tipper the wallet signs for
 * @param recipientId - Identity ID (Base58) receiving the tokens
 * @param amount - Whole YAPP tokens to transfer
 * @param publicNote - The tip note (see lib/tip-note.ts); signed with the transfer
 * @returns Serialized unsigned StateTransition bytes for the dash-st: URI,
 *   `discard` for a request abandoned before it was shown, and the payment its
 *   token-history record proves. Rejects where YAPP is not transferable (v15),
 *   which the chain would refuse (40726).
 */
export async function buildUnsignedYappTipTransition(
  senderId: string,
  recipientId: string,
  amount: bigint,
  publicNote?: string
): Promise<WalletTransitionRequest & { payment: TransferPayment }> {
  if (!yappIsTransferable()) throw new Error('YAPP can\'t be sent to other accounts');
  const request = await buildUnsignedTokenBatch('TokenTransferBuilder', senderId, (base) =>
    new TokenTransferTransition({
      base,
      recipientId,
      amount,
      ...(publicNote ? { publicNote } : {}),
    })
  );
  return { ...request, payment: { kind: 'transfer', nonce: request.nonce, to: recipientId, amount, ...(publicNote ? { note: publicNote } : {}) } };
}
