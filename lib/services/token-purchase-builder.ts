/**
 * Token Purchase Builder
 *
 * Builds an UNSIGNED TokenDirectPurchaseTransition, handed to a remote wallet to
 * sign with its CRITICAL key. The batch plumbing it shares with the tip builder
 * lives in token-transition-builder.ts.
 */

import { TokenDirectPurchaseTransition } from '@dashevo/wasm-sdk';
import { buildUnsignedTokenBatch, type WalletTransitionRequest } from './token-transition-builder';
import type { PurchasePayment } from './wallet-payment-outcome';

/**
 * Build the unsigned state transition bytes for a YAPP direct purchase.
 *
 * @param buyerId - Identity ID (Base58) of the buyer the wallet signs for
 * @param amount - Whole YAPP tokens to buy
 * @param totalAgreedPrice - Max credits to spend, as quoted to the user
 * @returns Serialized unsigned StateTransition bytes for the dash-st: URI,
 *   `discard` for a request abandoned before it was shown, and the payment its
 *   token-history record proves
 */
export async function buildUnsignedDirectPurchaseTransition(
  buyerId: string,
  amount: bigint,
  totalAgreedPrice: bigint
): Promise<WalletTransitionRequest & { payment: PurchasePayment }> {
  const request = await buildUnsignedTokenBatch('TokenPurchaseBuilder', buyerId, (base) =>
    new TokenDirectPurchaseTransition({
      base,
      tokenCount: amount,
      totalAgreedPrice,
    })
  );
  return { ...request, payment: { kind: 'directPurchase', nonce: request.nonce, amount, cost: totalAgreedPrice } };
}
