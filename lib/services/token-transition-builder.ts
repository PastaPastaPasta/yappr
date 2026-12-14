/**
 * Unsigned token transitions for remote-wallet signing.
 *
 * Every batch carrying a token transition needs a CRITICAL authentication key,
 * which the app does not hold for wallet-login users — so the transition is
 * built here unsigned and its bytes are encoded into a dash-st: URI for a
 * remote wallet (e.g. Dash Evo Tool) to sign and broadcast, the same channel
 * the key-registration flow uses (see identity-update-builder.ts).
 */

import { logger } from '@/lib/logger';
import { tokenService } from './token-service';
import { YAPPR_CONTRACT_ID, YAPP_TOKEN_POSITION } from '../constants';
import { TokenBaseTransition, TokenTransition, BatchedTransition, BatchTransition } from '@dashevo/wasm-sdk';
import { withIdentityWriteLock } from '@/lib/identity-write-lock';
import { lastAcceptedNonce, nonceAdmissible } from '@/lib/nonce-rules.mjs';
import { WALLET_TOKEN_SCOPE, addReceipts, allocateNonce, awaitPaymentNonce, blocksAllocation, loadReceipts, releaseNonce, reserveNonce, saveReceipts, lostWriteNonces, spendLostWriteNonces } from './identity-nonce';
import type { WalletPayment } from './wallet-payment-outcome';

/**
 * An unsigned transition for a wallet, and the way to take it back. The bytes
 * hold a nonce reserved as pending until Platform shows it consumed, since a
 * wallet can sign them at any later time. Call `discard` only while the bytes
 * have never been shown (the build was abandoned before its QR went up); once
 * a wallet may have them, only consumption of the nonce frees it, by the
 * wallet or by the user cancelling the request (`cancelWalletRequests`). It
 * takes the write lock, like every other change to the shared reservation.
 */
export interface WalletTransitionRequest<P extends WalletPayment = WalletPayment> {
  bytes: Uint8Array;
  nonce: bigint;
  discard: () => Promise<void>;
  /** What it pays, as its token-history record will say; kept as its receipt (#950). */
  payment: P;
}

/**
 * Serialize an unsigned single-transition batch for `ownerId`.
 *
 * The transition carries a reserved identity-contract nonce. Later app writes
 * use different nonces: even after its QR closes, a scanned request may still
 * execute until Platform proves that its nonce is consumed or outside the
 * nonce window. Until then no other payment is built or sent, so one payment
 * can never go out twice.
 *
 * @param label - Prefix for the debug lines, naming the calling flow
 * @param ownerId - Identity ID (Base58) the wallet signs for
 * @param build - Wraps the shared base into the concrete token transition
 * @returns Serialized unsigned StateTransition bytes for the dash-st: URI, and
 *   `discard` for a request abandoned before it was shown
 */
export async function buildUnsignedTokenBatch<P extends WalletPayment>(
  label: string,
  ownerId: string,
  build: (base: TokenBaseTransition) => ConstructorParameters<typeof TokenTransition>[0],
  describe: (nonce: bigint) => P
): Promise<WalletTransitionRequest<P>> {
  const tokenId = await tokenService.getTokenId();

  // The wallet broadcasts later, so the lock cannot cover that; taking the
  // nonce past every one this browser signed, and reserving it as pending
  // until Platform shows it consumed (the wallet may sign it long after the QR
  // is gone), keeps any later write from signing the same one (QA D-01). It is
  // reserved only once the bytes exist, so a failed build holds nothing. It
  // never takes the last nonce Drive accepts: it stays pending for as long as
  // a wallet may sign it, and that slot is the one left for creates.
  return withIdentityWriteLock(ownerId, YAPPR_CONTRACT_ID, async () => {
    // A lost SDK-signed payment may still take a nonce behind this one, even one that lapses while this waits: each
    // such nonce is spent first, once, so both can't pay (#604). One already spent waits for a node to show it consumed.
    const allocate = async (spent: ReadonlySet<bigint>): Promise<{ current: bigint | undefined; value: bigint }> => {
      const { current, value } = await awaitPaymentNonce<bigint | bigint[]>(ownerId, YAPPR_CONTRACT_ID, (tip, reservation) => {
        const lost = lostWriteNonces(tip, reservation);
        if (lost.length > 0) {
          const unspent = lost.filter((n) => !spent.has(n));
          return unspent.length > 0 ? unspent : null;
        }
        const allocated = allocateNonce(tip, reservation);
        return allocated !== null && nonceAdmissible(tip, allocated) && allocated !== lastAcceptedNonce(tip) ? allocated : null;
      }, blocksAllocation);
      if (typeof value === 'bigint') return { current, value };
      await spendLostWriteNonces(ownerId, YAPPR_CONTRACT_ID, current, value);
      return allocate(new Set([...spent, ...value]));
    };
    const { current: rawNonce, value: nonce } = await allocate(new Set());
    logger.debug(`${label}: nonce raw=${rawNonce} using=${nonce}`);

    const base = new TokenBaseTransition({
      identityContractNonce: nonce,
      tokenContractPosition: YAPP_TOKEN_POSITION,
      dataContractId: YAPPR_CONTRACT_ID,
      tokenId,
    });
    const batched = new BatchedTransition(new TokenTransition(build(base)));
    const stateTransition = BatchTransition.fromBatchedTransitions([batched], ownerId, 0).toStateTransition();
    stateTransition.setIdentityContractNonce(nonce);
    const bytes = stateTransition.toBytes();
    logger.debug(`${label}: unsigned transition bytes length: ${bytes.length}`);

    const entry = reserveNonce(ownerId, YAPPR_CONTRACT_ID, nonce, rawNonce, WALLET_TOKEN_SCOPE);
    const payment = describe(nonce);
    // Its receipt outlives the reservation, so whether it paid is read even after the reservation goes (#950).
    // Not shown without one.
    try {
      addReceipts(ownerId, YAPPR_CONTRACT_ID, [{ nonce, payment }]);
    } catch (error) {
      releaseNonce(ownerId, YAPPR_CONTRACT_ID, entry);
      throw error;
    }
    // Never shown to a wallet, so never signed: its nonce was not taken.
    // The receipt goes first: one left without its reservation would be reserved again as an open request.
    const discard = () => withIdentityWriteLock(ownerId, YAPPR_CONTRACT_ID, async () => {
      saveReceipts(ownerId, YAPPR_CONTRACT_ID, loadReceipts(ownerId, YAPPR_CONTRACT_ID).filter((r) => r.nonce !== nonce));
      releaseNonce(ownerId, YAPPR_CONTRACT_ID, entry);
    });
    return { bytes, nonce, discard, payment };
  });
}
