/**
 * Whether a wallet payment request (a YAPP tip or purchase shown as a QR)
 * paid, proved from the request's own nonce (#950).
 *
 * YAPP keeps transfer and direct-purchase history, so the transition that
 * executes writes a token-history document whose id Platform derives from the
 * token, the owner, the event type and the transition's identity contract
 * nonce (rs-drive `historical_document_id`). That document is immutable and
 * can't be deleted. Once the request's nonce can no longer execute, that
 * document present and naming this request's recipient and amount means it
 * paid; proved absent at a height no lower than the read that showed the nonce
 * spent means it never will. A balance comparison or a lookalike tip can't
 * tell these apart: another payment can produce the same change. A cut that
 * keeps no history never proves either. This relies on the wallet signing the
 * request's bytes as given, nonce included, as a dash-st: request requires.
 */
import bs58 from 'bs58';
import { sha256 } from '@noble/hashes/sha2.js';
import { logger } from '@/lib/logger';
import { identityContractNonceConsumed } from '@/lib/document-id';
import { NONCE_SEQUENCE_MASK, nonceAdmissible } from '@/lib/nonce-rules.mjs';
import { yappKeepsHistory } from '@/lib/contract-topology';
import { TOKEN_HISTORY_CONTRACT_ID, YAPPR_CONTRACT_ID } from '../constants';
import { getEvoSdk } from './evo-sdk-service';
import { tokenService } from './token-service';
import { documentToPlainObject, identifierToBase58 } from './sdk-helpers';

/** A YAPP tip request: the `transfer` record it leaves. */
export interface TransferPayment { kind: 'transfer'; nonce: bigint; to: string; amount: bigint; note?: string }
/**
 * A Buy YAPP request: the `directPurchase` record it leaves. `cost` is the cap
 * the request agreed to; the record holds the price Drive charged, which can
 * be lower (rs-drive builds the action with the required price).
 */
export interface PurchasePayment { kind: 'directPurchase'; nonce: bigint; amount: bigint; cost: bigint }
/** What a wallet request pays, as the token-history document it leaves will record it. */
export type WalletPayment = TransferPayment | PurchasePayment;

/**
 * - 'paid': its token-history document exists;
 * - 'not-paid': its nonce can't execute any more and no such document exists, so it never will pay;
 * - 'open': its nonce can still execute;
 * - 'unknown': nothing proved either way yet (a read failed, or every proof came from a node behind).
 */
export type WalletPaymentOutcome = 'paid' | 'not-paid' | 'open' | 'unknown';

const RECORD_READS = 3;
const RECORD_READ_MS = 2_000;

function bigEndian(nonce: bigint): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, nonce);
  return bytes;
}

/**
 * The id of the token-history document a token transition at `nonce` writes:
 * `generate_document_id_v0(tokenId, ownerId, "history_<type>", nonce as 8 big-endian bytes)`.
 */
export function walletPaymentRecordId(tokenId: string, ownerId: string, kind: WalletPayment['kind'], nonce: bigint): string {
  const parts = [bs58.decode(tokenId), bs58.decode(ownerId), new TextEncoder().encode(`history_${kind}`), bigEndian(nonce)];
  const buffer = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    buffer.set(part, offset);
    offset += part.length;
  }
  return bs58.encode(sha256(sha256(buffer)));
}

function toBigInt(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
  return null;
}

/**
 * Whether a token-history document at the request's nonce records this
 * request (its id already commits to the token, the owner and the kind).
 * Another transition of the owner's can take the nonce (a write from another
 * device that never saw the reservation); it leaves a document with other
 * content, and this request then can no longer pay. Null when a field can't
 * be read: that proves nothing either way.
 */
export function recordIsPayment(payment: WalletPayment, record: Record<string, unknown>): boolean | null {
  if (payment.kind === 'transfer') {
    const to = identifierToBase58(record.toIdentityId);
    const amount = toBigInt(record.amount);
    const note = record.publicNote === undefined || record.publicNote === null ? '' : record.publicNote;
    if (to === null || amount === null || typeof note !== 'string') return null;
    return to === payment.to && amount === payment.amount && note === (payment.note ?? '');
  }
  const amount = toBigInt(record.tokenAmount);
  const charged = toBigInt(record.purchaseCost);
  if (amount === null || charged === null) return null;
  return amount === payment.amount && charged <= payment.cost;
}

/** Whether a transition at `nonce` can never execute, given the raw contract nonce. */
function nonceDead(current: bigint | undefined, nonce: bigint): boolean {
  return identityContractNonceConsumed(current, nonce) || (nonce <= (BigInt(current ?? 0) & NONCE_SEQUENCE_MASK) && !nonceAdmissible(current, nonce));
}

type Kind = WalletPayment['kind'];

/**
 * The token-history documents of `kinds` at the owner's `nonce`, once that
 * nonce can never execute: each kind's document, or null when every kind is
 * proved absent at a height no lower than the nonce read. 'open' while the
 * nonce can still execute; 'unknown' when a read fails, every proof comes from
 * a node behind, or the cut keeps no history for one of the kinds.
 */
async function recordsAt(ownerId: string, nonce: bigint, kinds: Kind[]): Promise<{ kind: Kind; record: Record<string, unknown> } | null | 'open' | 'unknown'> {
  try {
    const [sdk, tokenId] = await Promise.all([getEvoSdk(), tokenService.getTokenId()]);
    const spent = await sdk.identities.contractNonceWithProof(ownerId, YAPPR_CONTRACT_ID);
    if (!nonceDead(spent.data, nonce)) return 'open';
    // Without history, a spent nonce leaves nothing to tell a payment from anything else that took it.
    if (!kinds.every(yappKeepsHistory)) return 'unknown';
    const unproved = new Set(kinds);
    for (let attempt = 0; attempt < RECORD_READS && unproved.size > 0; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, RECORD_READ_MS));
      for (const kind of [...unproved]) {
        const probe = await sdk.documents.getWithProof(TOKEN_HISTORY_CONTRACT_ID, kind, walletPaymentRecordId(tokenId, ownerId, kind, nonce));
        if (probe.data) return { kind, record: documentToPlainObject(probe.data) };
        // A node behind the block that spent the nonce can't show its document yet.
        if (probe.metadata.height >= spent.metadata.height) unproved.delete(kind);
      }
    }
    return unproved.size === 0 ? null : 'unknown';
  } catch (error) {
    logger.warn('Could not look up a wallet payment request:', error);
    return 'unknown';
  }
}

/** Where the wallet request for `payment`, signed by `ownerId`, stands (see {@link WalletPaymentOutcome}). */
export async function walletPaymentOutcome(ownerId: string, payment: WalletPayment): Promise<WalletPaymentOutcome> {
  const found = await recordsAt(ownerId, payment.nonce, [payment.kind]);
  if (found === 'open' || found === 'unknown') return found;
  if (found === null) return 'not-paid';
  const matches = recordIsPayment(payment, found.record);
  return matches === null ? 'unknown' : matches ? 'paid' : 'not-paid';
}

/**
 * Where a wallet request this tab knows only by its nonce stands (one another
 * modal or tab showed, found when it was cancelled): 'paid' when a YAPP
 * transfer or purchase took its nonce, 'not-paid' when neither did and none
 * can.
 */
export async function earlierRequestOutcome(ownerId: string, nonce: bigint): Promise<WalletPaymentOutcome> {
  const found = await recordsAt(ownerId, nonce, ['transfer', 'directPurchase']);
  if (found === 'open' || found === 'unknown') return found;
  return found === null ? 'not-paid' : 'paid';
}
