/**
 * Identity contract nonces for writes this browser makes (QA D-01, #644).
 *
 * Two transitions by one identity to one contract that carry the same nonce
 * and are both still able to execute are both accepted at broadcast; Platform
 * executes one and drops the other without a result. So every write runs
 * under `withIdentityWriteLock`, and every transition this browser signs is
 * recorded here as pending until it is confirmed or refused, or Platform shows
 * it can no longer execute:
 *  - a transition this browser built itself carries a nonce it chose, past
 *    `mark`, so it never shares one with another it built, whether that one
 *    executed or not. It is settled once Platform shows that nonce consumed.
 *  - a transition the SDK signed carries a nonce the SDK neither takes nor
 *    reports. It starts only once nothing this browser signed may still
 *    execute. The SDK signs one past the higher of the tip a node gives it and
 *    the last nonce it signed in this tab (`refreshIdentityNonce` makes it
 *    read the tip again, but keeps that last nonce), so what it signs lies
 *    after `signedAfter` (the tip read under the lock, or `floor` when that
 *    read is behind what this browser saw spent) and no later than
 *    `signedAtMost` (one past the higher of that and `mark`, which every nonce
 *    this browser signed or may have signed is at most). The mark goes to
 *    `signedAtMost`, so nothing this browser builds takes any nonce in that
 *    range, and the transition is settled once Platform shows any nonce in it
 *    consumed: nothing but this transition can take one while it is pending.
 *    It holds writes back only for {@link PENDING_LIFETIME_MS}, but the nonces
 *    it may carry stay spent for good (the floor): while the tip is behind
 *    them, the SDK, which would sign one past that tip, signs nothing: a
 *    write takes a chosen nonce past the mark instead, or, with no builder (a
 *    payment), first spends those nonces on no-ops (#604).
 * A lost answer therefore holds nothing back once its transition lands: the
 * next write reads the tip, sees it, and goes ahead.
 *
 * A known-nonce transition that never lands is ended by spending its nonce on
 * a no-op (`nonce-void.ts`, #777): automatically for a create or chosen write
 * once it has been out long enough to count as dropped, and for a wallet
 * request only when the user cancels it ({@link cancelWalletRequests}).
 *
 * One gap stays, the one the write lock has too (`identity-write-lock.ts`):
 * another device can write between the tip read and the SDK's signature.
 * Creates catch such a clash after the fact (`stateTransitionService.createDocument`).
 *
 * `stateTransitionService.createDocument` and the wallet token builder choose
 * their nonce with {@link allocateNonce}, through {@link awaitNonce}. Writes
 * the SDK signs itself (document replace and delete, token and moderation
 * transitions) go through {@link withSdkSignedWrite}.
 */
import { Identifier } from '@dashevo/wasm-sdk';
import { logger } from '@/lib/logger';
import { CHOSEN_WRITE_NOT_SENT_ERROR, EARLIER_PAYMENT_UNCHECKED_ERROR, NONCE_STORE_ERROR, PAYMENT_PENDING_ERROR, PENDING_WRITE_ERROR, isConsensusRefusal, isIdentityNonceConflictError, isNonceSpentRefusal, sentWriteOutcomeUnknown } from '@/lib/error-utils';
import { allocateIdentityContractNonce, identityContractNonceConsumed, nextIdentityContractNonce } from '@/lib/document-id';
import { lastAcceptedNonce, nonceAdmissible } from '@/lib/nonce-rules.mjs';
import { withIdentityWriteLock } from '@/lib/identity-write-lock';
import { CriticalKeyCancelledError } from '@/lib/auth/critical-key';
import { getEvoSdk } from './evo-sdk-service';
import { YAPPR_CONTRACT_ID } from '../constants';
import type { WalletPayment } from './wallet-payment-outcome';
import { VoidNotSentError, voidNonce, type VoidVerdict } from './nonce-void';

/** A signed transition that may still execute. */
export interface PendingTransition {
  id: string;
  /** The nonce it carries, or null when the SDK chose it. */
  nonce: bigint | null;
  /** With a null nonce: the SDK signed a nonce after this one (see the module comment). */
  signedAfter?: bigint;
  /** With a null nonce: and no later than this one. */
  signedAtMost?: bigint;
  /**
   * When it stops holding writes back unless settled first (see
   * {@link PENDING_LIFETIME_MS}). A known nonce has one only while its write
   * is prepared and not yet sent; null once it may have gone out.
   */
  expiresAt: number | null;
  /**
   * With a known nonce and a null `expiresAt`: when it may have gone out (a
   * create's or a chosen write's broadcast, a wallet request's QR). A tab on an
   * older build drops it; such an entry counts from when this tab first saw it.
   */
  sentAt?: number;
  /**
   * What the transition writes, as an opaque key its caller chose (a Pollr
   * ballot names its poll), so a caller can tell which pending transitions can
   * touch what it is about to do. App writes may bypass each other only when
   * both scopes are present and differ. Absent means unknown: it may touch
   * anything. Moderation uses `moderation:<contract>:identity:<identity>` or
   * `moderation:<contract>:document:<type>:<id>` across all actions on a target.
   * Fee claims use `moderation:<contract>:pot:<pot>`.
   * Wallet requests use WALLET_TOKEN_SCOPE and impose no ordering constraint.
   */
  scope?: string;
}

export interface NonceReservation {
  /** The highest nonce this browser signed, or that the SDK may have signed for it, for the identity on the contract. */
  mark: bigint;
  /** The highest nonce this browser knows spent: one it saw at the tip, or one it saw its own transition take. */
  floor: bigint;
  pending: PendingTransition[];
}

/**
 * How long an SDK-signed transition that Platform never shows settled holds
 * other writes back, counted from when the page sending it last worked on it
 * (its answer was lost, or the page closed). It is settled as soon as a nonce
 * it may carry is consumed, so this is only reached by one that never took
 * one: dropped, or refused without an answer. One that expires still counts
 * the nonces it may carry as spent (see `floorAfterSettling`). Tenderdash
 * re-checks its mempool after every block and a valid transition executes in
 * the next one, so a minute is many blocks past the one it would have
 * executed in. A transition whose nonce is known (a create, a wallet request)
 * never expires once it may have gone out: it stays pending until Platform
 * shows that nonce consumed. A chosen-nonce write has this lifetime only while
 * it is prepared, so a page that closes before sending holds nothing back for
 * good; {@link markSent} clears it right before the broadcast. The evidence of
 * a send is that null `expiresAt`, a field every deployment's serializer
 * keeps, so a tab still running an older build cannot erase it.
 */
const PENDING_LIFETIME_MS = 60 * 1000;

/** How long a write waits for pending transitions to settle before it gives up unsent. */
const PENDING_POLLS = 5;
const PENDING_POLL_MS = 2_000;

/** How often, and how far apart, Platform is read for the nonce a transition took (an answered SDK-signed one, a no-op). */
const SPENT_READS = 3;
const SPENT_READ_MS = 1_000;

/** The sequence part of an identity contract nonce (the upper 24 bits are its missing-revision set). */
const NONCE_SEQUENCE_MASK = (BigInt(1) << BigInt(40)) - BigInt(1);

/**
 * Kept in localStorage, the one copy every tab reads and writes, only under
 * the write lock. A transition is signed only once its reservation is stored
 * there: one this tab alone knew of would be invisible to the next tab to take
 * the lock. Not scoped to the deployment (`lib/storage-scope.ts`), like the
 * lock itself: a nonce belongs to the identity and the contract, and two
 * deployments on one origin (`/` and `/staging`) can write to the same
 * contract. The contract id in the key keeps deployments on different
 * contracts apart.
 */
const RESERVATION_PREFIX = 'yappr:nonce-reservation:';

export const WALLET_TOKEN_SCOPE = 'wallet-token';

/**
 * Entries this tab released (each on a verdict) whose release localStorage may
 * not have stored: never read back as pending, so a failed write cannot bring
 * a settled one back.
 */
const released = new Set<string>();

/**
 * Floors this tab raised (per reservation key) that localStorage may not have
 * stored, for the same reason: never read back lower.
 */
const raisedFloors = new Map<string, bigint>();

function reservationKey(ownerId: string, contractId: string): string {
  return `${RESERVATION_PREFIX}${ownerId}:${contractId}`;
}

const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);

/** The sequence part of the raw value `identities.contractNonce` returned: the last nonce Platform executed. */
const tipOf = (current: bigint | undefined | null): bigint => nextIdentityContractNonce(current) - BigInt(1);

/** Whether Platform shows any nonce from `from` to `to` consumed (none past the tip is; every one far behind it is). */
function anyConsumed(current: bigint | undefined | null, from: bigint, to: bigint): boolean {
  const last = to < tipOf(current) ? to : tipOf(current);
  for (let nonce = from; nonce <= last; nonce++) {
    if (identityContractNonceConsumed(current, nonce)) return true;
  }
  return false;
}

/** A stored sequence number, or undefined. */
function sequence(value: unknown): bigint | undefined {
  return typeof value === 'string' && /^\d+$/.test(value) ? BigInt(value) & NONCE_SEQUENCE_MASK : undefined;
}

/**
 * Throws {@link NONCE_STORE_ERROR} when localStorage cannot be read: nothing
 * is then known about what this browser signed, so nothing is sent.
 */
export function loadReservation(ownerId: string, contractId: string): NonceReservation | null {
  try {
    const raw = localStorage.getItem(reservationKey(ownerId, contractId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      mark: string;
      floor?: unknown;
      pending: { id: string; nonce: string | null; signedAfter?: unknown; signedAtMost?: unknown; expiresAt: number | null; sentAt?: unknown; scope?: unknown }[];
    };
    return {
      mark: BigInt(parsed.mark),
      floor: max(sequence(parsed.floor) ?? BigInt(0), raisedFloors.get(reservationKey(ownerId, contractId)) ?? BigInt(0)),
      pending: parsed.pending
        .filter((p) => !released.has(p.id))
        .map((p) => {
          const signedAfter = p.nonce === null ? sequence(p.signedAfter) : undefined;
          const signedAtMost = p.nonce === null ? sequence(p.signedAtMost) : undefined;
          return {
            id: p.id,
            nonce: p.nonce === null ? null : BigInt(p.nonce),
            expiresAt: p.expiresAt,
            // Both, or neither: one without its range only expires.
            ...(signedAfter !== undefined && signedAtMost !== undefined ? { signedAfter, signedAtMost } : {}),
            ...(typeof p.sentAt === 'number' ? { sentAt: p.sentAt } : {}),
            ...(typeof p.scope === 'string' ? { scope: p.scope } : {}),
          };
        }),
    };
  } catch (error) {
    logger.warn('Could not read nonce reservations:', error);
    throw new Error(NONCE_STORE_ERROR);
  }
}

/** Throws {@link NONCE_STORE_ERROR} when localStorage refuses the write (blocked or full). */
function saveReservation(ownerId: string, contractId: string, reservation: NonceReservation): void {
  try {
    const pending = reservation.pending.map((p) => ({
      id: p.id,
      nonce: p.nonce === null ? null : p.nonce.toString(),
      expiresAt: p.expiresAt,
      ...(p.signedAfter !== undefined && p.signedAtMost !== undefined
        ? { signedAfter: p.signedAfter.toString(), signedAtMost: p.signedAtMost.toString() }
        : {}),
      ...(p.sentAt !== undefined ? { sentAt: p.sentAt } : {}),
      ...(p.scope !== undefined ? { scope: p.scope } : {}),
    }));
    localStorage.setItem(
      reservationKey(ownerId, contractId),
      JSON.stringify({ mark: reservation.mark.toString(), floor: reservation.floor.toString(), pending })
    );
  } catch (error) {
    logger.warn('Could not store nonce reservations:', error);
    throw new Error(NONCE_STORE_ERROR);
  }
}

/**
 * A wallet payment request this browser showed (#950), kept until whether it
 * paid has been read and, when it did, shown: its pending reservation goes
 * once its nonce is spent, and the wallet may have paid it long after its QR
 * closed. Kept under a key of its own, which no build before this one
 * rewrites. `payment` is what its token-history record must say; one a cancel
 * found without a receipt (a request an older build showed) has none.
 */
export interface WalletReceipt {
  nonce: bigint;
  payment?: WalletPayment;
  /** Proved paid, and that not yet shown. */
  paid?: true;
  /** Spent, its record unreadable too many times in a row: shown as "may have gone through", then dropped. */
  maybe?: true;
  /** How many reads in a row found it spent and its record unreadable. */
  unread?: number;
}

const RECEIPT_PREFIX = 'yappr:wallet-receipts:';

/** Throws {@link NONCE_STORE_ERROR} when localStorage cannot be read: nothing is then known about earlier requests. */
export function loadReceipts(ownerId: string, contractId: string): WalletReceipt[] {
  try {
    const raw = localStorage.getItem(`${RECEIPT_PREFIX}${ownerId}:${contractId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { nonce: string; paid?: boolean; maybe?: boolean; unread?: number; payment?: { kind: string; to?: string; amount: string; note?: string; cost?: string } }[];
    return parsed.map((r) => {
      const nonce = BigInt(r.nonce);
      const p = r.payment;
      const payment: WalletPayment | undefined = p?.kind === 'transfer' && typeof p.to === 'string'
        ? { kind: 'transfer', nonce, to: p.to, amount: BigInt(p.amount), ...(typeof p.note === 'string' ? { note: p.note } : {}) }
        : p?.kind === 'directPurchase' && typeof p.cost === 'string'
          ? { kind: 'directPurchase', nonce, amount: BigInt(p.amount), cost: BigInt(p.cost) }
          : undefined;
      return {
        nonce,
        ...(payment ? { payment } : {}),
        ...(r.paid ? { paid: true as const } : {}),
        ...(r.maybe ? { maybe: true as const } : {}),
        ...(typeof r.unread === 'number' && r.unread > 0 ? { unread: r.unread } : {}),
      };
    });
  } catch (error) {
    logger.warn('Could not read wallet payment receipts:', error);
    throw new Error(NONCE_STORE_ERROR);
  }
}

/** Throws {@link NONCE_STORE_ERROR} when localStorage refuses the write. Only under the write lock. */
export function saveReceipts(ownerId: string, contractId: string, receipts: WalletReceipt[]): void {
  try {
    const key = `${RECEIPT_PREFIX}${ownerId}:${contractId}`;
    if (receipts.length === 0) {
      localStorage.removeItem(key);
      return;
    }
    localStorage.setItem(key, JSON.stringify(receipts.map((r) => ({
      nonce: r.nonce.toString(),
      ...(r.paid ? { paid: true } : {}),
      ...(r.maybe ? { maybe: true } : {}),
      ...(r.unread ? { unread: r.unread } : {}),
      ...(r.payment ? {
        payment: r.payment.kind === 'transfer'
          ? { kind: r.payment.kind, to: r.payment.to, amount: r.payment.amount.toString(), ...(r.payment.note !== undefined ? { note: r.payment.note } : {}) }
          : { kind: r.payment.kind, amount: r.payment.amount.toString(), cost: r.payment.cost.toString() },
      } : {}),
    }))));
  } catch (error) {
    logger.warn('Could not store wallet payment receipts:', error);
    throw new Error(NONCE_STORE_ERROR);
  }
}

/** Add a receipt for each nonce that has none. Throws {@link NONCE_STORE_ERROR} when that can't be stored. */
export function addReceipts(ownerId: string, contractId: string, added: WalletReceipt[]): void {
  const receipts = loadReceipts(ownerId, contractId);
  const fresh = added.filter((r) => !receipts.some((other) => other.nonce === r.nonce));
  if (fresh.length > 0) saveReceipts(ownerId, contractId, [...receipts, ...fresh]);
}

/**
 * A wallet request leaving `pending` (its nonce spent) keeps a receipt (#950):
 * one an earlier build showed has none, and nothing else would read whether
 * it paid. Throws {@link NONCE_STORE_ERROR} when that can't be stored, and the
 * write dropping it must then not go ahead.
 */
function keepReceiptsOf(ownerId: string, contractId: string, reservation: NonceReservation | null, live: PendingTransition[]): void {
  const leaving = (reservation?.pending ?? []).flatMap((p) => (p.scope === WALLET_TOKEN_SCOPE && p.nonce !== null && !live.includes(p) ? [{ nonce: p.nonce }] : []));
  if (leaving.length > 0) addReceipts(ownerId, contractId, leaving);
}

/**
 * Drop the pending wallet request at `nonce`, which Platform showed spent or
 * past executing, raising the floor to it: a spent nonce is evidence no later
 * write may count as its own (#950). Under the write lock.
 */
export function dropSpentWalletEntry(ownerId: string, contractId: string, nonce: bigint): void {
  const reservation = loadReservation(ownerId, contractId);
  if (!reservation) return;
  const pending = reservation.pending.filter((p) => !(p.scope === WALLET_TOKEN_SCOPE && p.nonce === nonce));
  if (pending.length === reservation.pending.length && reservation.floor >= nonce) return;
  saveReservation(ownerId, contractId, { ...reservation, floor: max(reservation.floor, nonce), pending });
}

/**
 * The pending transitions that may still execute, given the raw value
 * `identities.contractNonce` returned: not one whose nonce (or, SDK-signed,
 * any nonce it may carry) is consumed, and not one past its lifetime (an
 * SDK-signed one, or a chosen-nonce one that was never sent). Consumption is final, so a node that is behind only keeps one
 * pending longer.
 */
export function stillPending(current: bigint | undefined | null, reservation: NonceReservation | null, now = Date.now()): PendingTransition[] {
  return (reservation?.pending ?? []).filter((p) => {
    if (p.expiresAt !== null && p.expiresAt <= now) return false;
    if (p.nonce !== null) return !identityContractNonceConsumed(current, p.nonce);
    if (p.signedAfter === undefined || p.signedAtMost === undefined) return true;
    return !anyConsumed(current, p.signedAfter + BigInt(1), p.signedAtMost);
  });
}

/**
 * The nonce a transition this browser builds itself should carry, or null
 * when none is safe: one past the mark, so it never takes a nonce this browser
 * signed or may have signed before. None while an SDK-signed transition may
 * still execute (its nonce is unknown), nor when one past the mark is too far
 * ahead of the tip for Drive to accept and a transition may still execute at
 * the one after it.
 */
export function allocateNonce(current: bigint | undefined | null, reservation: NonceReservation | null, now = Date.now()): bigint | null {
  const live = stillPending(current, reservation, now);
  if (live.some((p) => p.nonce === null)) return null;
  const nonce = allocateIdentityContractNonce(current, reservation?.mark ?? null);
  if (reservation && nonce <= reservation.mark && live.length > 0) return null;
  return nonce;
}

/**
 * How long after it may have gone out a sent transition with a known nonce (a
 * create, a chosen write) that Platform never shows executed counts as
 * dropped, for the reason {@link PENDING_LIFETIME_MS} gives: a write it holds
 * back may then spend its nonce on a no-op ({@link voidNonce}), after which it
 * can never execute (#777). Wallet requests are never voided this way: a
 * wallet may sign one long after its QR closed, so only the user cancels one
 * ({@link cancelWalletRequests}).
 */
const DORMANT_AFTER_MS = PENDING_LIFETIME_MS;

/** When this tab first saw a sent entry that carries no `sentAt` (one an older build stored). */
const firstSeen = new Map<string, number>();

/** Entries this tab sent a no-op for: a later "nonce already present" may be that no-op's own. */
const voidsSent = new Set<string>();

function dormant(entry: PendingTransition, now: number): boolean {
  if (entry.nonce === null || entry.expiresAt !== null || entry.scope === WALLET_TOKEN_SCOPE) return false;
  if (entry.sentAt === undefined && !firstSeen.has(entry.id)) firstSeen.set(entry.id, now);
  return (entry.sentAt ?? firstSeen.get(entry.id) ?? now) + DORMANT_AFTER_MS <= now;
}

/** What spending a pending transition's nonce on a no-op showed about it (see {@link voidPending}). */
export type VoidOutcome = 'cancelled' | 'executed' | 'unknown' | 'open';

/** Whether Platform shows `nonce` consumed within a few reads (a node behind the one that executed it shows it later). */
async function nonceSeenConsumed(ownerId: string, contractId: string, nonce: bigint): Promise<boolean> {
  for (let attempt = 0; attempt < SPENT_READS; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, SPENT_READ_MS));
    try {
      const sdk = await getEvoSdk();
      if (identityContractNonceConsumed(await sdk.identities.contractNonce(ownerId, contractId), nonce)) return true;
    } catch (error) {
      logger.debug('Could not read the contract nonce after a no-op:', error);
    }
  }
  return false;
}

/**
 * Spend a pending entry's nonce on a no-op ({@link voidNonce}), under the
 * caller's write lock, and release the entry once that nonce is consumed:
 *  - 'cancelled': the no-op took the nonce, so the transition never executes;
 *  - 'executed': the transition had already taken it;
 *  - 'unknown': the nonce is consumed, by the transition or by an earlier no-op;
 *  - 'open': nothing shows the nonce consumed, and the entry stays pending.
 * A nonce at the far edge of the window behind the tip, which Drive no longer
 * admits and which never executed, is released unsent.
 */
async function voidPending(ownerId: string, contractId: string, current: bigint | undefined, entry: PendingTransition): Promise<VoidOutcome> {
  const nonce = entry.nonce;
  if (nonce === null) return 'open';
  if (!nonceAdmissible(current, nonce)) {
    // Past the window ahead only on a lagging read, which proves nothing.
    if (nonce > tipOf(current)) return 'open';
    releaseNonce(ownerId, contractId, entry);
    return 'cancelled';
  }
  const repeat = voidsSent.has(entry.id);
  let verdict: VoidVerdict | null = null;
  try {
    verdict = await voidNonce(ownerId, contractId, nonce);
  } catch (error) {
    if (error instanceof VoidNotSentError) {
      logger.warn('Could not send a no-op to spend a stuck nonce:', error.reason);
      return 'open';
    }
    logger.warn('A no-op to spend a stuck nonce got no verdict:', error);
  }
  voidsSent.add(entry.id);
  if (verdict === 'taken') {
    releaseNonce(ownerId, contractId, entry, nonce);
    return repeat ? 'unknown' : 'executed';
  }
  if (!(await nonceSeenConsumed(ownerId, contractId, nonce))) return 'open';
  releaseNonce(ownerId, contractId, entry, nonce);
  return verdict === 'voided' ? 'cancelled' : 'unknown';
}

/** What {@link cancelWalletRequests} did, and the nonces of the requests that may have paid. */
export interface CancelResult {
  outcome: VoidOutcome;
  /** Each request whose nonce was taken before its no-op could take it ('executed' or 'unknown'): whether it paid is read from its nonce (`wallet-payment-outcome.ts`). */
  spent: bigint[];
  /** Each request its no-op took: it never paid, and its receipt is gone. */
  cancelled: bigint[];
}

/**
 * Cancel this browser's open wallet payment requests for the identity on the
 * contract (#777): each one's nonce is spent on a no-op, so a wallet that
 * scanned its QR can no longer execute it. Resolves to the least settled
 * outcome ({@link voidPending}): 'open' when one is still pending, 'executed'
 * when one's nonce was used before the no-op, 'unknown' when one may have paid
 * (its nonce is already consumed, or no request is stored any more), and
 * 'cancelled' only when each request it found is now unable to pay and never
 * did.
 */
export async function cancelWalletRequests(ownerId: string, contractId: string): Promise<CancelResult> {
  return withIdentityWriteLock(ownerId, contractId, async () => {
    const sdk = await getEvoSdk();
    const current = await sdk.identities.contractNonce(ownerId, contractId);
    const reservation = loadReservation(ownerId, contractId);
    const requests = (reservation?.pending ?? []).filter((p) => p.scope === WALLET_TOKEN_SCOPE);
    if (requests.length === 0) return { outcome: 'unknown', spent: [], cancelled: [] };
    // Each one keeps a receipt before anything is released (#950): one whose nonce went may have paid. If that
    // can't be stored, nothing is released and this throws.
    addReceipts(ownerId, contractId, requests.flatMap((p) => (p.nonce === null ? [] : [{ nonce: p.nonce }])));
    const live = stillPending(current, reservation);
    const outcomes: VoidOutcome[] = [];
    const spent: bigint[] = [];
    const voided: bigint[] = [];
    for (const entry of requests) {
      let outcome: VoidOutcome;
      if (live.includes(entry)) {
        outcome = await voidPending(ownerId, contractId, current, entry);
      } else {
        // Its nonce is consumed already: by the wallet, as far as anything here can tell.
        releaseNonce(ownerId, contractId, entry, entry.nonce ?? undefined);
        outcome = 'unknown';
      }
      outcomes.push(outcome);
      if ((outcome === 'executed' || outcome === 'unknown') && entry.nonce !== null) spent.push(entry.nonce);
      if (outcome === 'cancelled' && entry.nonce !== null) voided.push(entry.nonce);
    }
    // A request the no-op took never paid: nothing is left to read. Best effort: a kept one reads unpaid later.
    try {
      if (voided.length > 0) saveReceipts(ownerId, contractId, loadReceipts(ownerId, contractId).filter((r) => !voided.includes(r.nonce)));
    } catch {
      // Already logged.
    }
    return { outcome: (['open', 'executed', 'unknown'] as const).find((outcome) => outcomes.includes(outcome)) ?? 'cancelled', spent, cancelled: voided };
  });
}

/**
 * `blocks` for a write that takes a nonce past every one signed
 * ({@link allocateNonce}): only a window full of sent transitions holds it
 * back, so a dormant one is worth spending, unless an SDK-signed write is
 * pending, which holds it back however much is spent (#777).
 */
export function blocksAllocation(_entry: PendingTransition, pending: PendingTransition[]): boolean {
  return !pending.some((entry) => entry.nonce === null);
}

/**
 * Read the identity's contract nonce until `ready` finds what a write needs
 * in it (a nonce, or nothing pending), re-reading for a few seconds while an
 * earlier transition settles: one whose answer was lost settles as soon as a
 * node shows it landed. With `blocks`, a sent create or chosen write that has
 * stayed unexecuted past {@link DORMANT_AFTER_MS} and that `blocks` says holds
 * the write back has its nonce spent on a no-op first ({@link voidPending}),
 * once per call.
 * Throws {@link PENDING_WRITE_ERROR}, with nothing sent, when that takes
 * longer. Runs under the caller's write lock.
 */
export async function awaitNonce<T>(
  ownerId: string,
  contractId: string,
  ready: (current: bigint | undefined, reservation: NonceReservation | null) => T | null,
  blocks?: (entry: PendingTransition, pending: PendingTransition[]) => boolean
): Promise<{ current: bigint | undefined; value: T }> {
  const sdk = await getEvoSdk();
  const tried = new Set<string>();
  for (let attempt = 0; ; attempt++) {
    const current = await sdk.identities.contractNonce(ownerId, contractId);
    const reservation = loadReservation(ownerId, contractId);
    const value = ready(current, reservation);
    if (value !== null) return { current, value };
    const now = Date.now();
    const pending = blocks ? stillPending(current, reservation, now) : [];
    const stuck = pending.filter((entry) => dormant(entry, now) && !tried.has(entry.id) && blocks?.(entry, pending));
    if (stuck.length > 0) {
      for (const entry of stuck) {
        tried.add(entry.id);
        await voidPending(ownerId, contractId, current, entry);
      }
      continue;
    }
    if (attempt >= PENDING_POLLS) {
      logger.warn(`An earlier transition may still execute (Platform at ${current}); not sending`);
      throw new Error(PENDING_WRITE_ERROR);
    }
    logger.debug(`Waiting on an earlier transition before a write (Platform at ${current})`);
    await new Promise((resolve) => setTimeout(resolve, PENDING_POLL_MS));
  }
}

/**
 * {@link awaitNonce} for a payment: it also waits while a wallet payment
 * request may still execute, since a second payment beside it could pay
 * twice. Throws {@link PAYMENT_PENDING_ERROR} when one is still waiting.
 * First, every earlier wallet request on the YAPPR contract whose nonce went
 * is read (`wallet-receipts.ts`, #950).
 */
export async function awaitPaymentNonce<T>(
  ownerId: string,
  contractId: string,
  ready: (current: bigint | undefined, reservation: NonceReservation | null) => T | null,
  blocks?: (entry: PendingTransition, pending: PendingTransition[]) => boolean
): Promise<{ current: bigint | undefined; value: T }> {
  // Loaded here, not at the top: it reads the token service, which writes through this module.
  const settleReceipts = contractId === YAPPR_CONTRACT_ID ? (await import('./wallet-receipts')).settleReceipts : null;
  for (let round = 0; ; round++) {
    // Nodes that disagree about a spent nonce could keep this going: a few rounds, then it says it couldn't check.
    if (round >= RECEIPT_ROUNDS) throw new Error(EARLIER_PAYMENT_UNCHECKED_ERROR);
    // Earlier requests still open when read: one that goes while this waits is read again before anything is sent.
    const open = settleReceipts ? await settleReceipts(ownerId, contractId) : [];
    let held = false;
    try {
      return await awaitNonce(ownerId, contractId, (tip, reservation) => {
        const live = stillPending(tip, reservation).filter((entry) => entry.scope === WALLET_TOKEN_SCOPE);
        if (open.some((nonce) => !live.some((entry) => entry.nonce === nonce))) throw new RequestWentWhileWaiting();
        held = live.length > 0;
        return held ? null : ready(tip, reservation);
      // Behind a wallet request the payment fails anyway: nothing else is spent on no-ops for it.
      }, blocks && ((entry, pending) => !pending.some((p) => p.scope === WALLET_TOKEN_SCOPE) && blocks(entry, pending)));
    } catch (error) {
      if (error instanceof RequestWentWhileWaiting) continue;
      if (held && error instanceof Error && error.message === PENDING_WRITE_ERROR) throw new Error(PAYMENT_PENDING_ERROR);
      throw error;
    }
  }
}

/** How many times a payment reads the receipts again because an open request went while it waited. */
const RECEIPT_ROUNDS = 3;

/** An earlier wallet request that was open when its receipt was read went while a payment waited (#950). */
class RequestWentWhileWaiting extends Error {}

/**
 * Whether the wallet request at `nonce` may be shown again (#950):
 *  - 'live': Drive would still admit its nonce and it is reserved, so no other
 *    payment is built beside it. One whose reservation this browser lost (its
 *    storage was cleared, or another tab dropped it) is reserved again first;
 *  - 'held': it could still execute but isn't shown: another wallet request is
 *    open beside it (it is reserved again all the same, so cancelling the open
 *    requests cancels it too), or it can't be reserved again (another write
 *    holds its nonce, an SDK-signed write is pending, or Drive wouldn't admit
 *    it on this read);
 *  - 'gone': it can never execute (its nonce is consumed, or fell out of the
 *    window behind the tip). Whether it paid is read from its nonce.
 * A read that puts it past the window ahead comes from a node behind the one
 * it was issued against, so proves nothing: a reserved one stays live, and an
 * unreserved one is held. Runs under the write lock.
 */
export async function holdWalletRequest(ownerId: string, contractId: string, nonce: bigint): Promise<'live' | 'held' | 'gone'> {
  return withIdentityWriteLock(ownerId, contractId, async () => {
    const sdk = await getEvoSdk();
    const current = await sdk.identities.contractNonce(ownerId, contractId);
    if (identityContractNonceConsumed(current, nonce) || (nonce <= tipOf(current) && !nonceAdmissible(current, nonce))) return 'gone';
    const reservation = loadReservation(ownerId, contractId);
    const live = stillPending(current, reservation);
    const own = live.some((p) => p.scope === WALLET_TOKEN_SCOPE && p.nonce === nonce);
    if (!own) {
      if (!nonceAdmissible(current, nonce) || live.some((p) => p.nonce === nonce || p.nonce === null)) return 'held';
      reserveNonce(ownerId, contractId, nonce, current, WALLET_TOKEN_SCOPE);
    }
    return live.some((p) => p.scope === WALLET_TOKEN_SCOPE && p.nonce !== nonce) ? 'held' : 'live';
  });
}

/**
 * Record a signed transition as pending before its broadcast (one that errors
 * may still have gone out), dropping what `current` shows settled. `nonce` is
 * null for one the SDK signs. Neither the mark nor the floor ever goes down.
 * Throws {@link NONCE_STORE_ERROR} when localStorage cannot hold it, and the
 * transition must then not be sent.
 */
export function reserveNonce(
  ownerId: string,
  contractId: string,
  nonce: bigint | null,
  current: bigint | undefined | null,
  scope?: string,
  lifetime = false,
  /** For an SDK-style entry: the one nonce of its range a builder signs, which it then holds alone. */
  signs?: bigint
): PendingTransition {
  const previous = loadReservation(ownerId, contractId);
  const mark = previous?.mark ?? BigInt(0);
  const live = stillPending(current, previous);
  keepReceiptsOf(ownerId, contractId, previous, live);
  const floor = floorAfterSettling(current, previous, live) ?? max(raisedFloors.get(reservationKey(ownerId, contractId)) ?? BigInt(0), tipOf(current));
  // Unique across tabs: releasing one must never release another.
  const id = crypto.randomUUID();
  const signedAtMost = max(floor, mark) + BigInt(1);
  const own = signs !== undefined && signs > floor && signs <= signedAtMost;
  const entry: PendingTransition = nonce === null
    ? { id, nonce, signedAfter: own ? signs - BigInt(1) : floor, signedAtMost: own ? signs : signedAtMost, expiresAt: Date.now() + PENDING_LIFETIME_MS }
    : lifetime ? { id, nonce, expiresAt: Date.now() + PENDING_LIFETIME_MS } : { id, nonce, expiresAt: null, sentAt: Date.now() };
  if (scope !== undefined) entry.scope = scope;
  saveReservation(ownerId, contractId, {
    mark: max(mark, entry.nonce ?? entry.signedAtMost ?? BigInt(0)),
    floor,
    pending: [...live, ...lapsed(current, previous), entry],
  });
  return entry;
}

/**
 * The floor once `current` was read and the entries not in `live` dropped:
 * at least the tip, and at least the last nonce of an SDK-signed entry that
 * expired. That one never showed landing, but it was never refused either
 * (its page may have closed mid-write), so it may still take any nonce in its
 * range; nothing in that range may then settle a later write, and no write
 * signs in it ({@link withSdkSignedWrite}, #604). A known nonce
 * that expired was never sent ({@link markSent}), so it spent nothing. Null
 * without a reservation.
 */
function floorAfterSettling(current: bigint | undefined | null, reservation: NonceReservation | null, live: PendingTransition[]): bigint | null {
  if (!reservation) return null;
  return reservation.pending
    .filter((p) => !live.includes(p) && p.nonce === null && p.signedAtMost !== undefined && !anyConsumed(current, (p.signedAfter ?? BigInt(0)) + BigInt(1), p.signedAtMost))
    .reduce((floor, p) => max(floor, p.signedAtMost ?? floor), max(reservation.floor, tipOf(current)));
}

/**
 * The transition was confirmed or refused: it will not execute later. The
 * mark stays. `spentThrough`, when given, is a nonce Platform has executed
 * (the one the transition took, when it took one) and raises the floor to it.
 * When localStorage refuses the write, other tabs keep the entry pending
 * until it settles on chain, which only holds their writes back.
 */
export function releaseNonce(ownerId: string, contractId: string, entry: PendingTransition, spentThrough?: bigint): void {
  try {
    const reservation = loadReservation(ownerId, contractId);
    if (reservation) {
      const pending = reservation.pending.filter((p) => p.id !== entry.id);
      const floor = spentThrough === undefined ? reservation.floor : max(reservation.floor, spentThrough);
      if (pending.length !== reservation.pending.length || floor !== reservation.floor) {
        saveReservation(ownerId, contractId, { ...reservation, floor, pending });
      }
    }
  } catch {
    // Already logged; this tab no longer reads it as pending, nor the floor lower.
  } finally {
    released.add(entry.id);
    if (spentThrough !== undefined) {
      const key = reservationKey(ownerId, contractId);
      raisedFloors.set(key, max(raisedFloors.get(key) ?? BigInt(0), spentThrough));
    }
  }
}

/**
 * Start a write's lifetime over: the page is still waiting on the SDK, or has
 * just lost the answer, or is still preparing a chosen-nonce write. Never
 * gives a lifetime back to one that has none (a chosen-nonce write marked
 * sent), nor to a prepared chosen-nonce write whose lifetime already ran out. Best effort: when localStorage refuses, it expires a little sooner.
 */
function renewPending(ownerId: string, contractId: string, entry: PendingTransition): void {
  try {
    const reservation = loadReservation(ownerId, contractId);
    if (!reservation) return;
    const stored = reservation.pending.find((p) => p.id === entry.id);
    // A prepared chosen write whose lifetime ran out stays lapsed: another tab may have moved past it (see markSent).
    if (typeof stored?.expiresAt !== 'number' || (stored.nonce !== null && stored.expiresAt <= Date.now())) return;
    const expiresAt = Date.now() + PENDING_LIFETIME_MS;
    saveReservation(ownerId, contractId, { ...reservation, pending: reservation.pending.map((p) => (p.id === entry.id ? { ...p, expiresAt } : p)) });
  } catch {
    // Already logged.
  }
}

/** A chosen-nonce write's reservation ran out, or was dropped, before it could be sent. */
const RESERVATION_LAPSED = 'The nonce reserved for this write lapsed before it was sent';

/**
 * Right before a chosen-nonce transition is broadcast: its entry loses its
 * lifetime, so from then on it holds back every write it could clash with
 * until Platform shows its nonce consumed, whatever happens to this page, and
 * the mark goes past its nonce. A reservation is not permission to send: when
 * the entry already expired or was dropped (this page stalled past its
 * lifetime, and another tab may have moved on), it throws and nothing is sent.
 * Throws {@link NONCE_STORE_ERROR} when that can't be stored, and the
 * transition must then not be sent.
 */
function markSent(ownerId: string, contractId: string, entry: PendingTransition): void {
  const reservation = loadReservation(ownerId, contractId);
  const stored = reservation?.pending.find((p) => p.id === entry.id);
  if (!reservation || !stored || (stored.expiresAt !== null && stored.expiresAt <= Date.now())) throw new Error(RESERVATION_LAPSED);
  saveReservation(ownerId, contractId, {
    ...reservation,
    mark: max(reservation.mark, entry.nonce ?? BigInt(0)),
    pending: reservation.pending.map((p) => (p.id === entry.id ? { ...p, expiresAt: null, sentAt: Date.now() } : p)),
  });
}

/**
 * The nonce an answered SDK-signed transition took, to raise the floor to
 * (`executed`: it was confirmed; otherwise refused, which it may have been
 * before or after it executed). Every nonce up to `signedAfter` was spent
 * before it, and nothing else of this browser can take one in its range, so
 * the tip Platform shows once a nonce in the range is consumed is the one it
 * took. A confirmed one whose range holds a single nonce, signed past the tip
 * read before it (`tipBefore`), took that one. A floor too low lets a node
 * that is behind settle a later write early (a nonce of this one in that
 * write's range), and a floor too high makes a later lost answer wait out its
 * lifetime while the SDK signs below it (until a create, which takes a nonce
 * past the mark, brings the tip past the floor). Only the first can lose a
 * write, so one Platform does not show in its range within a few reads,
 * confirmed or refused (a refusal may have been a paid one), counts as having
 * taken the last nonce of its range.
 */
async function nonceTakenOnAnswer(
  ownerId: string,
  contractId: string,
  entry: PendingTransition,
  executed: boolean,
  tipBefore: bigint
): Promise<bigint | undefined> {
  if (entry.signedAfter === undefined || entry.signedAtMost === undefined) return undefined;
  const from = entry.signedAfter + BigInt(1);
  if (executed && from === entry.signedAtMost && entry.signedAfter === tipBefore) return from;
  for (let attempt = 0; attempt < SPENT_READS; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, SPENT_READ_MS));
    try {
      const sdk = await getEvoSdk();
      const current = await sdk.identities.contractNonce(ownerId, contractId);
      if (anyConsumed(current, from, entry.signedAtMost)) return tipOf(current);
    } catch (error) {
      logger.debug('Could not read the contract nonce after an SDK-signed write:', error);
    }
  }
  return entry.signedAtMost;
}

/** Preparation failed before a chosen-nonce transition could be broadcast. */
export class ChosenWriteNotSentError extends Error {
  constructor(readonly reason: unknown) {
    super(CHOSEN_WRITE_NOT_SENT_ERROR);
    this.name = 'ChosenWriteNotSentError';
  }
}

/** A write's precondition no longer held under the write lock: nothing was reserved or sent. */
export const WRITE_PRECONDITION_FAILED = 'This was not sent: what it depended on changed.';

/** Whether `error` shows the transition will not execute later (see {@link withSdkSignedWrite}). */
function isVerdict(error: unknown): boolean {
  if (isIdentityNonceConflictError(error)) return isNonceSpentRefusal(error);
  return isConsensusRefusal(error);
}

/**
 * Run a write the SDK signs itself under the identity's write lock.
 *
 * Without a chosen-nonce builder, the write starts only once nothing this
 * browser signed may still execute
 * (waiting a few seconds for that, then failing unsent with
 * {@link PENDING_WRITE_ERROR}). It is recorded as pending with no nonce and
 * the range of nonces it may carry (see the module comment): if its outcome
 * stays unknown (a timeout, a transport failure), the next write goes ahead
 * as soon as Platform shows one of them consumed. A consensus refusal is a
 * verdict, but a nonce refusal only when it shows the nonce spent ("already
 * present", "too far in past"): "too far in future" can come from a node
 * behind one that admitted the same transition. On an answer the floor goes
 * to the nonce it took, read back from Platform ({@link nonceTakenOnAnswer}).
 *
 * `writeWithNonce`, when supplied, builds the same action with a chosen nonce
 * past the mark if known-nonce transitions remain outstanding after the normal
 * wait, but only when both app writes have scopes and those scopes differ.
 * Same-scope writes, or app writes unscoped on either side, keep waiting and
 * fail unsent with PENDING_WRITE_ERROR if they do not settle. Wallet requests
 * impose no ordering on these writes. Their nonces stay reserved until
 * consumed, including after a QR closes or a page reloads. Without
 * `writeWithNonce` (a payment), a wallet request still holds the write back
 * ({@link PAYMENT_PENDING_ERROR}).
 * Unknown SDK nonces still hold writes back. A chosen nonce must be one Drive
 * admits ({@link nonceAdmissible}) and never takes the last slot Drive
 * accepts, which stays for creates. A chosen nonce is used only while
 * something this browser signed is still pending, or while the tip is behind
 * the floor. Otherwise the write is recorded as one the SDK signs, with its
 * range of nonces and its lifetime; a write with a builder then signs the top
 * of that range itself rather than one past the tip the SDK reads, which a
 * node behind this browser's own creates would put on a nonce they took
 * (#604). Without a builder (a payment), a write
 * first spends on no-ops every nonce a lost write may still take, past the tip
 * or missing behind it ({@link gapNonces}, {@link spendGap}). It calls `sending` right before its
 * broadcast, and must not send when that throws: from then on the write holds
 * back same-target writes and payments until Platform shows its nonce
 * consumed ({@link markSent}), even if its answer is lost. A chosen write or a
 * create that never reached Platform holds them for {@link DORMANT_AFTER_MS};
 * the write it then holds back spends its nonce on a no-op first, so it can
 * never execute out of order (#777).
 *
 * `scope` is stored with its pending entry (see {@link PendingTransition.scope}).
 *
 * `precondition`, when given, is the last word on whether to send: it runs
 * under the lock after waiting for earlier transitions and before a nonce is
 * reserved. With a chosen-nonce builder an earlier unconfirmed transition may
 * still execute later; the check cannot establish ordering against it. When it
 * resolves false the write fails with
 * {@link WRITE_PRECONDITION_FAILED} and nothing is reserved or sent.
 */
export async function withSdkSignedWrite<T>(
  ownerId: string,
  contractId: string,
  write: () => Promise<T>,
  scope?: string,
  precondition?: () => Promise<boolean>,
  writeWithNonce?: (nonce: bigint, sending: () => void) => Promise<T>
): Promise<T> {
  const send = async (spent: ReadonlySet<bigint>): Promise<T> => {
    let polls = 0;
    const chosen = (tip: bigint | undefined, reservation: NonceReservation | null, floor: bigint) => {
      if (!writeWithNonce) return null;
      const allocated = allocateNonce(tip, reservation);
      if (allocated === null) return null;
      // Past the floor too where a node lags behind it; not from a fallback below a mark too far ahead, where
      // this browser's own earlier writes may hold the nonces past the floor.
      const nonce = allocated > (reservation?.mark ?? BigInt(0)) ? max(allocated, floor + BigInt(1)) : allocated;
      // Drive must admit it, the last slot it accepts stays for creates, and it must be past every nonce counted spent.
      if (!nonceAdmissible(tip, nonce) || nonce === lastAcceptedNonce(tip) || nonce <= floor) return null;
      return { nonce };
    };
    // Without a chosen-nonce builder (a payment), it waits behind a wallet payment request too.
    const { current, value } = await (writeWithNonce ? awaitNonce : awaitPaymentNonce)<{ nonce: bigint | null; gap?: bigint[]; own?: bigint }>(ownerId, contractId, (tip, reservation) => {
      const pending = stillPending(tip, reservation);
      const floor = floorAfterSettling(tip, reservation, pending) ?? tipOf(tip);
      if (pending.length === 0) {
        // The SDK signs one past the tip it reads, which may be a nonce a lost write still holds (#604): a write
        // takes one past the mark itself. Without a builder (a payment) it first spends on no-ops every nonce a
        // lost write may still take, ahead of the tip or missing behind it, so the two can never both execute.
        if (writeWithNonce) {
          if (floor > tipOf(tip)) return chosen(tip, reservation, floor);
          const own = chosen(tip, reservation, floor)?.nonce;
          return own === undefined ? { nonce: null } : { nonce: null, own };
        }
        const gap = gapNonces(tip, reservation, floor);
        if (gap.length === 0) return { nonce: null };
        // Each nonce is spent once: one this write already spent waits for a node to show it consumed.
        const unspent = gap.filter((nonce) => !spent.has(nonce));
        return unspent.length === 0 ? null : { nonce: null, gap: unspent };
      }
      if (!writeWithNonce) return null;
      if (pending.some((entry) => entry.scope !== WALLET_TOKEN_SCOPE) && polls++ < PENDING_POLLS) return null;
      if (pending.some((entry) => conflicts(entry, scope))) return null;
      return chosen(tip, reservation, floor);
    }, writeWithNonce ? (entry) => conflicts(entry, scope) : () => true);
    if (precondition && !(await precondition())) throw new Error(WRITE_PRECONDITION_FAILED);
    if (value.gap !== undefined) {
      await spendGap(ownerId, contractId, current, value.gap);
      return send(new Set([...spent, ...value.gap]));
    }
    if (value.nonce !== null && writeWithNonce) {
      const previousMark = loadReservation(ownerId, contractId)?.mark ?? BigInt(0);
      // Its lifetime keeps starting over while this page prepares it, so a page that dies before sending holds
      // nothing back for good; markSent ends it right before the broadcast.
      const entry = reserveNonce(ownerId, contractId, value.nonce, current, scope, true);
      const alive = setInterval(() => renewPending(ownerId, contractId, entry), PENDING_LIFETIME_MS / 4);
      try {
        const result = await writeWithNonce(value.nonce, () => markSent(ownerId, contractId, entry));
        clearInterval(alive);
        // An affected-state answer can be a snapshot rather than execution proof: released early only once a
        // nonce read proves it can no longer execute.
        await settleChosenNonce(ownerId, contractId, entry);
        return result;
      } catch (error) {
        clearInterval(alive);
        if (error instanceof ChosenWriteNotSentError || error instanceof CriticalKeyCancelledError) {
          releaseNonce(ownerId, contractId, entry);
          // No bytes left this lock, so this allocation never became a signed nonce; unless something went past it since.
          const reservation = loadReservation(ownerId, contractId);
          if (reservation && reservation.mark === entry.nonce) saveReservation(ownerId, contractId, { ...reservation, mark: previousMark });
        } else if (isVerdict(error)) releaseNonce(ownerId, contractId, entry);
        // Otherwise it may still execute: marked sent, it stays pending until its nonce is consumed. One that failed
        // before markSent was never sent, and its lifetime runs out.
        throw error instanceof ChosenWriteNotSentError && error.reason instanceof CriticalKeyCancelledError ? error.reason : error;
      }
    }
    // The SDK signs one past the larger of its own cache and the tip a node reports, and knows nothing of the creates
    // this browser chose nonces for: a node a block behind one makes it sign a nonce that create took (#604). A write
    // with a builder signs the top of the range an SDK-signed write would carry instead, past every nonce this browser
    // signed, and its entry holds that one nonce alone, with the SDK's lifetime.
    const entry = reserveNonce(ownerId, contractId, null, current, scope, false, writeWithNonce ? value.own : undefined);
    const own = writeWithNonce && value.own !== undefined && entry.signedAfter === value.own - BigInt(1) && entry.signedAtMost === value.own ? value.own : undefined;
    if (own === undefined) {
      let sdk: Awaited<ReturnType<typeof getEvoSdk>>;
      try {
        sdk = await getEvoSdk();
      } catch (error) {
        // Nothing was signed: the write never started.
        releaseNonce(ownerId, contractId, entry);
        throw error;
      }
      try { await sdk.wasm.refreshIdentityNonce(new Identifier(ownerId)); } catch { /* best effort */ }
    }
    // While the SDK works, its lifetime keeps starting over: it runs out only
    // a minute after this page stopped (closed, or the answer was lost).
    const alive = setInterval(() => renewPending(ownerId, contractId, entry), PENDING_LIFETIME_MS / 4);
    let result: T;
    try {
      // Kept as an SDK-signed entry, so it is never marked sent: its lifetime ends as the SDK's own would.
      result = await (own !== undefined && writeWithNonce ? writeWithNonce(own, () => undefined) : write());
    } catch (raised) {
      clearInterval(alive);
      const error = raised instanceof ChosenWriteNotSentError && raised.reason instanceof CriticalKeyCancelledError ? raised.reason : raised;
      // A step-up key's session ended before it signed (lib/auth/critical-key.ts): nothing was sent, so no nonce was spent.
      if (error instanceof CriticalKeyCancelledError) releaseNonce(ownerId, contractId, entry);
      else if (isVerdict(error)) releaseNonce(ownerId, contractId, entry, await nonceTakenOnAnswer(ownerId, contractId, entry, false, tipOf(current)));
      // SDK argument/serialization failures happen before broadcast, so they spent no nonce.
      else if (!sentWriteOutcomeUnknown(error)) releaseNonce(ownerId, contractId, entry);
      else renewPending(ownerId, contractId, entry);
      throw error;
    }
    clearInterval(alive);
    releaseNonce(ownerId, contractId, entry, await nonceTakenOnAnswer(ownerId, contractId, entry, true, tipOf(current)));
    return result;
  };
  return withIdentityWriteLock(ownerId, contractId, () => send(new Set()));
}

/**
 * The nonces an SDK-signed entry's write may still take: in its range, not
 * consumed, and ahead of the tip or still admitted behind it. None for an
 * entry with a known nonce or no range.
 */
function openNonces(current: bigint | undefined | null, entry: PendingTransition): bigint[] {
  if (entry.nonce !== null || entry.signedAfter === undefined || entry.signedAtMost === undefined) return [];
  const open: bigint[] = [];
  for (let nonce = entry.signedAfter + BigInt(1); nonce <= entry.signedAtMost; nonce++) {
    if (!identityContractNonceConsumed(current, nonce) && (nonce > tipOf(current) || nonceAdmissible(current, nonce))) open.push(nonce);
  }
  return open;
}

/**
 * SDK-signed entries no longer pending ({@link stillPending}: past their
 * lifetime, or a nonce of their range consumed) whose write may still execute
 * at a nonce in their range (#604). They hold nothing back, but stay stored
 * until none is left, so a write the SDK signs without a builder spends those
 * nonces first ({@link gapNonces}). A nonce in a range may be consumed by a
 * no-op or another device rather than by the write, so one consumed nonce
 * does not settle it.
 */
function lapsed(current: bigint | undefined | null, reservation: NonceReservation | null, now = Date.now()): PendingTransition[] {
  const live = stillPending(current, reservation, now);
  return (reservation?.pending ?? []).filter((p) => !live.includes(p) && openNonces(current, p).length > 0);
}

/** What a write without a builder spends before the SDK signs: from one past the tip through the floor, and the open nonces of lapsed entries. */
function gapNonces(current: bigint | undefined | null, reservation: NonceReservation | null, floor: bigint): bigint[] {
  const gap = new Set<bigint>();
  for (let nonce = tipOf(current) + BigInt(1); nonce <= floor; nonce++) gap.add(nonce);
  for (const entry of lapsed(current, reservation)) for (const nonce of openNonces(current, entry)) gap.add(nonce);
  return [...gap].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * What a payment that takes a nonce of its own (a wallet request) spends
 * before it is built: every nonce a lost SDK-signed write may still take
 * ({@link gapNonces}), so the two can never both execute (#604). None a
 * write still pending may take: a live create keeps its nonce. Read on every
 * poll: a write still holding payments back may lapse while one waits.
 */
export function lostWriteNonces(current: bigint | undefined | null, reservation: NonceReservation | null): bigint[] {
  const pending = stillPending(current, reservation);
  const floor = floorAfterSettling(current, reservation, pending) ?? tipOf(current);
  // A write still pending keeps every nonce it may take: only a lost one's are spent.
  const held = (nonce: bigint) => pending.some((p) => p.nonce !== null
    ? p.nonce === nonce
    : p.signedAfter === undefined || p.signedAtMost === undefined || (nonce > p.signedAfter && nonce <= p.signedAtMost));
  return gapNonces(current, reservation, floor).filter((nonce) => !held(nonce));
}

/** Spend some of {@link lostWriteNonces} on no-ops under the caller's write lock. Throws as {@link spendGap} does. */
export async function spendLostWriteNonces(ownerId: string, contractId: string, current: bigint | undefined, nonces: bigint[]): Promise<void> {
  await spendGap(ownerId, contractId, current, nonces);
}

/**
 * Spend each of `nonces` on a no-op ({@link voidNonce}, #777), lowest first,
 * before a write the SDK signs without a builder: a write whose answer was
 * lost after it stopped holding writes back may carry any of them. Once each
 * is consumed, that write can no longer execute, so a payment can never go out
 * twice beside it. The floor goes to the highest first: a no-op that consumes
 * a nonce in a lost write's range would otherwise stop that range counting
 * toward it, so one that fails part way could let the next write sign inside
 * it. Throws {@link PENDING_WRITE_ERROR}, and the write is not sent, when a
 * nonce cannot be spent or is not shown consumed, and before any no-op when
 * Drive would not admit every one of them; {@link NONCE_STORE_ERROR} when the
 * floor cannot be stored, before any no-op. Runs under the write lock.
 */
async function spendGap(ownerId: string, contractId: string, current: bigint | undefined, nonces: bigint[]): Promise<void> {
  // All or none: a gap Drive would not admit to its end (a node far behind) pays for no no-op it cannot finish.
  if (nonces.some((nonce) => !nonceAdmissible(current, nonce))) throw new Error(PENDING_WRITE_ERROR);
  const floor = nonces.reduce(max, tipOf(current));
  const reservation = loadReservation(ownerId, contractId);
  if (reservation && reservation.floor < floor) saveReservation(ownerId, contractId, { ...reservation, floor });
  const key = reservationKey(ownerId, contractId);
  raisedFloors.set(key, max(raisedFloors.get(key) ?? BigInt(0), floor));
  for (const nonce of nonces) {
    let verdict: VoidVerdict | null = null;
    try {
      verdict = await voidNonce(ownerId, contractId, nonce);
    } catch (error) {
      if (error instanceof VoidNotSentError) {
        logger.warn('Could not send a no-op to spend a nonce a lost write may hold:', error.reason);
        throw new Error(PENDING_WRITE_ERROR);
      }
      logger.warn('A no-op to spend a nonce a lost write may hold got no verdict:', error);
    }
    if (verdict === null && !(await nonceSeenConsumed(ownerId, contractId, nonce))) throw new Error(PENDING_WRITE_ERROR);
  }
}

/** Whether a pending entry holds back an app write to `scope`: it is not a wallet request, and either is unscoped or both share a scope. */
function conflicts(entry: PendingTransition, scope: string | undefined): boolean {
  return entry.scope !== WALLET_TOKEN_SCOPE && (scope === undefined || entry.scope === undefined || entry.scope === scope);
}

async function settleChosenNonce(ownerId: string, contractId: string, entry: PendingTransition): Promise<void> {
  try {
    const sdk = await getEvoSdk();
    const current = await sdk.identities.contractNonce(ownerId, contractId);
    if (entry.nonce !== null && identityContractNonceConsumed(current, entry.nonce)) releaseNonce(ownerId, contractId, entry, entry.nonce);
  } catch (error) {
    logger.debug('Could not prove the chosen nonce consumed:', error);
  }
}

/**
 * Drop every pending transition of the identity on the contract that Platform
 * shows can no longer execute (see {@link stillPending}), and resolve to how
 * many it dropped. Every write does this itself when it starts; a caller that
 * wants to know whether a write whose answer was lost has since settled (a
 * delivery kit read back at its new revision) runs it directly. A failed read
 * proves nothing and drops nothing. Runs under the write lock, so no write is
 * in flight while it reads.
 */
export async function settlePendingWrites(ownerId: string, contractId: string): Promise<number> {
  return withIdentityWriteLock(ownerId, contractId, async () => {
    const reservation = loadReservation(ownerId, contractId);
    if (!reservation || reservation.pending.length === 0) return 0;
    let current: bigint | undefined;
    try {
      const sdk = await getEvoSdk();
      current = await sdk.identities.contractNonce(ownerId, contractId);
    } catch (error) {
      logger.debug('Could not read the contract nonce to settle pending writes:', error);
      return 0;
    }
    const pending = stillPending(current, reservation);
    keepReceiptsOf(ownerId, contractId, reservation, pending);
    const kept = [...pending, ...lapsed(current, reservation)];
    const settled = reservation.pending.length - kept.length;
    if (settled > 0) saveReservation(ownerId, contractId, { mark: reservation.mark, floor: floorAfterSettling(current, reservation, pending) ?? reservation.floor, pending: kept });
    return settled;
  });
}
