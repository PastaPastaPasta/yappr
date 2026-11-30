/**
 * Whether the wallet payment requests this browser showed paid, read before
 * any new payment (#950).
 *
 * A wallet can pay a request after its QR closed. Its pending reservation then
 * goes with the next write, so each request keeps a receipt
 * (`identity-nonce.ts` {@link WalletReceipt}) from the moment its QR is built
 * until whether it paid has been read by its nonce
 * (`wallet-payment-outcome.ts`) and, when it did, shown. A receipt proved
 * unpaid goes at once; one proved paid stays, and holds every payment back
 * with {@link EARLIER_PAYMENT_PAID_ERROR}, until a modal has shown that
 * message for it in this tab ({@link acknowledgeAnnouncedPayments}).
 */
import { logger } from '@/lib/logger';
import { EARLIER_PAYMENT_PAID_ERROR, EARLIER_PAYMENT_UNCHECKED_ERROR, EARLIER_PAYMENT_UNREADABLE_ERROR } from '@/lib/error-utils';
import { NONCE_SEQUENCE_MASK, nonceAdmissible } from '@/lib/nonce-rules.mjs';
import { identityContractNonceConsumed } from '@/lib/document-id';
import { withIdentityWriteLock } from '@/lib/identity-write-lock';
import { getEvoSdk } from './evo-sdk-service';
import { WALLET_TOKEN_SCOPE, addReceipts, dropSpentWalletEntry, loadReceipts, loadReservation, reserveNonce, saveReceipts, stillPending, type WalletReceipt } from './identity-nonce';
import { earlierRequestOutcome, walletPaymentOutcome, type WalletPayment } from './wallet-payment-outcome';

/** Where the earlier requests stand once read. */
export interface EarlierRequests {
  /** Proved paid and not yet shown. */
  paid: bigint[];
  /** Spent, its record unreadable {@link UNREADABLE_AFTER} times in a row, and that not yet shown. */
  maybe: bigint[];
  /** Still able to execute, and reserved, so a payment is held back by it. */
  live: bigint[];
  /** Spent, but whether it paid can't be read yet. */
  unknown: bigint[];
}

/** After this many reads in a row find a spent request's record unreadable, it is shown as "may have gone through". */
const UNREADABLE_AFTER = 3;

/** Paid receipts this tab told the user about, per identity and contract, which a modal then acknowledges. */
const announced = new Map<string, bigint[]>();

const announceKey = (ownerId: string, contractId: string) => `${ownerId}:${contractId}`;

/**
 * Read every receipt, under the caller's write lock: one still pending (or
 * still executable, its reservation lost, and reserved again) is live; one
 * spent is looked up by its nonce, against what it paid when that is known.
 * Unpaid receipts and their spent reservations are dropped, paid ones are
 * marked. A failed nonce read leaves every receipt unknown. A wallet request
 * reserved with no receipt (an earlier build showed it), and each nonce in
 * `alsoRead` whose receipt went (another tab showed its outcome, and this one
 * has not), get a bare receipt first: whatever took its nonce is read.
 */
async function readReceipts(ownerId: string, contractId: string, alsoRead: bigint[] = [], known?: WalletPayment): Promise<EarlierRequests> {
  const unreceipted = (loadReservation(ownerId, contractId)?.pending ?? [])
    .flatMap((p) => (p.scope === WALLET_TOKEN_SCOPE && p.nonce !== null ? [p.nonce] : []));
  // What a request paid, when the caller still knows it, so its record must match that payment.
  addReceipts(ownerId, contractId, [...unreceipted, ...alsoRead].map((nonce) => (known?.nonce === nonce ? { nonce, payment: known } : { nonce })));
  const receipts = loadReceipts(ownerId, contractId);
  const result: EarlierRequests = { paid: [], maybe: [], live: [], unknown: [] };
  if (receipts.length === 0) return result;
  let current: bigint | undefined;
  try {
    const sdk = await getEvoSdk();
    current = await sdk.identities.contractNonce(ownerId, contractId);
  } catch (error) {
    logger.warn('Could not read the contract nonce to check earlier payment requests:', error);
    for (const r of receipts) (r.paid ? result.paid : r.maybe ? result.maybe : result.unknown).push(r.nonce);
    return result;
  }
  const live = stillPending(current, loadReservation(ownerId, contractId)).filter((p) => p.scope === WALLET_TOKEN_SCOPE);
  const kept: WalletReceipt[] = [];
  for (const receipt of receipts) {
    if (receipt.paid || receipt.maybe) {
      kept.push(receipt);
      (receipt.paid ? result.paid : result.maybe).push(receipt.nonce);
      continue;
    }
    const tip = BigInt(current ?? 0) & NONCE_SEQUENCE_MASK;
    // Dead even while still reserved: 24 behind the tip Drive no longer admits it.
    const dead = identityContractNonceConsumed(current, receipt.nonce) || (receipt.nonce <= tip && !nonceAdmissible(current, receipt.nonce));
    if (!dead && live.some((p) => p.nonce === receipt.nonce)) {
      kept.push(receipt);
      result.live.push(receipt.nonce);
      continue;
    }
    if (!dead) {
      kept.push(receipt);
      const reservation = loadReservation(ownerId, contractId);
      const held = stillPending(current, reservation).some((p) => p.nonce === null || p.nonce === receipt.nonce);
      if (nonceAdmissible(current, receipt.nonce) && !held) {
        // Its reservation was lost while it can still execute: reserved again, so nothing pays beside it.
        reserveNonce(ownerId, contractId, receipt.nonce, current, WALLET_TOKEN_SCOPE);
        result.live.push(receipt.nonce);
      } else result.unknown.push(receipt.nonce);
      continue;
    }
    const outcome = receipt.payment ? await walletPaymentOutcome(ownerId, receipt.payment) : await earlierRequestOutcome(ownerId, receipt.nonce);
    if (outcome === 'paid' || outcome === 'not-paid') dropSpentWalletEntry(ownerId, contractId, receipt.nonce);
    if (outcome === 'paid' && !receipt.payment) {
      // Only that some payment used its nonce is known, not that it was this one: it may have gone through.
      kept.push({ ...receipt, maybe: true });
      result.maybe.push(receipt.nonce);
    } else if (outcome === 'paid') {
      kept.push({ ...receipt, paid: true });
      result.paid.push(receipt.nonce);
    } else if (outcome !== 'not-paid') {
      // Its nonce is spent: it can no longer pay, so a record that stays unreadable ends in a warning, not a wall.
      const unread = (receipt.unread ?? 0) + 1;
      if (unread >= UNREADABLE_AFTER) {
        dropSpentWalletEntry(ownerId, contractId, receipt.nonce);
        kept.push({ ...receipt, unread, maybe: true });
        result.maybe.push(receipt.nonce);
      } else {
        kept.push({ ...receipt, unread });
        result.unknown.push(receipt.nonce);
      }
    }
  }
  saveReceipts(ownerId, contractId, kept);
  return result;
}

/**
 * Before a payment, under its write lock: throws
 * {@link EARLIER_PAYMENT_PAID_ERROR} while an earlier request proved paid has
 * not been shown in this tab, and {@link EARLIER_PAYMENT_UNCHECKED_ERROR}
 * while whether one paid can't be read, until {@link UNREADABLE_AFTER} reads
 * in a row have failed: then {@link EARLIER_PAYMENT_UNREADABLE_ERROR} says it
 * may have gone through, once, like a paid one. A live one is left to hold
 * the payment back as it always has; resolves to their nonces, which the
 * payment reads again should one go while it waits.
 */
export async function settleReceipts(ownerId: string, contractId: string): Promise<bigint[]> {
  const { paid, maybe, live, unknown } = await readReceipts(ownerId, contractId);
  // One message at a time, and only what it says is acknowledged: a "may have gone through" waits for its own turn.
  if (paid.length > 0 || maybe.length > 0) {
    announced.set(announceKey(ownerId, contractId), paid.length > 0 ? paid : maybe);
    throw new Error(paid.length > 0 ? EARLIER_PAYMENT_PAID_ERROR : EARLIER_PAYMENT_UNREADABLE_ERROR);
  }
  if (unknown.length > 0) throw new Error(EARLIER_PAYMENT_UNCHECKED_ERROR);
  return live;
}

/**
 * {@link readReceipts} under the write lock, for the cancel notice
 * (`open-payment-request.tsx`), which passes every nonce it has reviewed so
 * far: one whose receipt went since is read again rather than taken as gone.
 */
export async function reviewEarlierRequests(ownerId: string, contractId: string, reviewed: bigint[] = [], shown?: WalletPayment): Promise<EarlierRequests> {
  return withIdentityWriteLock(ownerId, contractId, () => readReceipts(ownerId, contractId, reviewed, shown));
}

/**
 * Drop the receipts at `nonces`, and their spent reservations, once a modal
 * has shown what became of them (paid, or proved unable to pay). Best effort.
 */
export async function forgetWalletRequests(ownerId: string, contractId: string, nonces: bigint[]): Promise<void> {
  if (nonces.length === 0) return;
  return withIdentityWriteLock(ownerId, contractId, async () => {
    for (const nonce of nonces) dropSpentWalletEntry(ownerId, contractId, nonce);
    const receipts = loadReceipts(ownerId, contractId);
    const kept = receipts.filter((r) => !nonces.includes(r.nonce));
    if (kept.length !== receipts.length) saveReceipts(ownerId, contractId, kept);
  });
}

/**
 * The user has seen the {@link EARLIER_PAYMENT_PAID_ERROR} this tab raised for
 * the identity on the contract: the receipts it was about are dropped, and no
 * others.
 */
export async function acknowledgeAnnouncedPayments(ownerId: string, contractId: string): Promise<void> {
  const key = announceKey(ownerId, contractId);
  const nonces = announced.get(key) ?? [];
  announced.delete(key);
  return forgetWalletRequests(ownerId, contractId, nonces);
}
