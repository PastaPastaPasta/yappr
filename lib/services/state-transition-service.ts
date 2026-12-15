import { chosenNonceWrites } from './chosen-nonce-writes';
import { logger } from '@/lib/logger';
import { scopedKey } from '@/lib/storage-scope';
import { getEvoSdk } from './evo-sdk-service';
import { PlatformVersion } from '@dashevo/wasm-sdk';
import { networkPlatformVersion } from '@/lib/platform-version.mjs';
import { signerService } from './signer-service';
import { documentBuilderService } from './document-builder-service';
import type { IdentityPublicKey as WasmIdentityPublicKey } from '@dashevo/wasm-sdk/compressed';
import { reportSigningFailure, reportSigningSuccess, resolveSigningKey, type SigningKey } from '@/lib/auth/signing-keys';
import { documentSigningRequest, maxActionFee } from '@/lib/app-connect/signing-plan';
import { BLOG_YAPP_TOKEN_COSTS, STOREFRONT_YAPP_TOKEN_COSTS, YAPPR_BLOG_CONTRACT_ID, YAPPR_CONTRACT_ID, YAPPR_STOREFRONT_CONTRACT_ID, YAPP_TOKEN_POSITION, blogCommentsCostYapp, storefrontReviewsCostYapp } from '../constants';
import { tokenCostFor, yappIsPausedForGood, type DocumentAction } from '../contract-topology';
import { planPayment } from '../payment-preference';
import { DEFAULT_FEE_MULTIPLIER_PERMILLE, FEE_MULTIPLIER_TOLERANCE_PERCENT, actionFeeAgreementOptions, declaredActionFeeFor, tokenPaymentOptions } from '../transition-agreements';
import { CREATE_NOT_RECORDED_ERROR, PENDING_WRITE_ERROR, extractErrorMessage, messageWithConsensusCode, isConsensusRefusal, isTimeoutError, isAlreadyExistsError, isNonFatalWaitError, isFeeMultiplierNotToleratedError, isIdentityNonceConflictError, isNonceSpentRefusal, isNotFoundAnswer, isOutcomeUnknownError, sentWriteOutcomeUnknown } from '../error-utils';
import { useSettingsStore } from '../store';
import { tokenService } from './token-service';
import { identityService } from './identity-service';
import { documentToPlainObject } from './sdk-helpers';
import { base64ToBytes, bytesToBase64 } from '@/lib/bytes';
import { documentIdForCreate, identityContractNonceConsumed } from '@/lib/document-id';
import { buildSignedCreateTransition } from '@/lib/manual-batch';
import { ensureRegisteredContract } from '@/lib/registered-contracts';
import { withIdentityWriteLock } from '@/lib/identity-write-lock';
import { criticalKeySession, liveSessionCheck } from '@/lib/auth/critical-key';
import { allocateNonce, awaitNonce, blocksAllocation, releaseNonce, reserveNonce, withSdkSignedWrite, type PendingTransition } from './identity-nonce';
import {
  DocumentActionFeeAgreement,
  StateTransition,
  PrivateKey,
  PrefundedVotingBalance,
  Identifier,
  TokenPaymentInfo,
} from '@dashevo/wasm-sdk';
import type { TokenPaymentInfoOptions } from '@dashevo/wasm-sdk';


/**
 * A signed create: enough to settle its outcome later
 * ({@link StateTransitionService.settleCreate}), whatever happens to this
 * browser's replay cache. `transition` is the signed transition's bytes,
 * which hold nothing secret (they are what goes on the wire).
 */
export interface CreateReceipt {
  contractId: string;
  documentType: string;
  ownerId: string;
  documentId: string;
  nonce: bigint;
  transition: Uint8Array;
}

/** What {@link StateTransitionService.settleCreate} proved of an unconfirmed create (null: still unknown). */
export type CreateSettlement = 'landed' | 'not-recorded' | 'stalled' | null;

export interface StateTransitionResult {
  success: boolean;
  transactionHash?: string;
  document?: Record<string, unknown>;
  /** Whether the document is confirmed query-visible on Platform. */
  confirmed?: boolean;
  /** On an unconfirmed create: how to settle it later. */
  receipt?: CreateReceipt;
  error?: string;
}

/** Key for localStorage ST cache */
const ST_CACHE_PREFIX = scopedKey('yappr:pending-st:');

/** Max age for cached ST entries (24 hours in ms) */
const ST_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Hard cap on cached entries as a safety net */
const ST_CACHE_MAX_ENTRIES = 50;

interface CachedSTEntry {
  /** Base64-encoded ST bytes */
  data: string;
  /** Timestamp when cached (ms since epoch) */
  cachedAt: number;
}

/**
 * The epoch fee multiplier (permille) the last action fee agreement was priced
 * with. Read once per session from `epoch.current()`, forgotten on a 40134 so
 * the next write re-reads it. Consensus charges the EXECUTING epoch's
 * multiplier whatever this says; the agreement only bounds how far above the
 * known value it may be.
 */
let knownFeeMultiplierPermille: bigint | null = null;

type ConnectedSdk = Awaited<ReturnType<typeof getEvoSdk>>;

/**
 * The owner's credit balance a wait result carries, or null. wasm-sdk
 * 4.2.0-beta.4 sets it as an untyped `ownerBalance` bigint on the verified
 * result (platform#4887) — present for owned, fee-paying transitions proved
 * at protocol 14, absent otherwise — so it is read defensively.
 */
export function ownerBalanceOf(result: unknown): bigint | null {
  if (typeof result !== 'object' || result === null) return null;
  const value = (result as { ownerBalance?: unknown }).ownerBalance;
  return typeof value === 'bigint' ? value : null;
}

/** A create's `beforeBroadcast` refused it: nothing was reserved or sent. */
class BroadcastRefusedError extends Error {
  constructor(refusal: unknown) {
    super(extractErrorMessage(refusal));
  }
}

/** Run a create's `beforeBroadcast`; a throw refuses the broadcast. */
function checkBeforeBroadcast(beforeBroadcast: ((receipt?: CreateReceipt) => void) | undefined, receipt?: CreateReceipt): void {
  try {
    beforeBroadcast?.(receipt);
  } catch (error) {
    throw new BroadcastRefusedError(error);
  }
}

/** Cache the owner balance a wait result carried, when it carried one. */
function recordOwnerBalance(ownerId: string, result: unknown): void {
  const ownerBalance = ownerBalanceOf(result);
  if (ownerBalance !== null) identityService.recordBalance(ownerId, ownerBalance);
}

async function currentFeeMultiplierPermille(sdk: ConnectedSdk): Promise<bigint> {
  if (knownFeeMultiplierPermille !== null) return knownFeeMultiplierPermille;
  try {
    knownFeeMultiplierPermille = BigInt((await sdk.epoch.current()).feeMultiplierPermille);
    return knownFeeMultiplierPermille;
  } catch (error) {
    // Better to agree at the default than to send no agreement: 40132 is
    // certain without one, 40134 unlikely at the default with a 20% tolerance.
    logger.warn('Epoch read failed; agreeing to the action fee at the default multiplier:', extractErrorMessage(error));
    return DEFAULT_FEE_MULTIPLIER_PERMILLE;
  }
}

/**
 * Save serialized state transition bytes for retry.
 * Uses localStorage for persistence across page reloads.
 */
function savePendingSTBytes(documentId: string, bytes: Uint8Array): void {
  try {
    const key = ST_CACHE_PREFIX + documentId;
    const entry: CachedSTEntry = {
      data: bytesToBase64(bytes),
      cachedAt: Date.now(),
    };
    localStorage.setItem(key, JSON.stringify(entry));
  } catch (err) {
    logger.warn('Failed to save pending ST bytes:', err);
  }
}

/**
 * Load previously saved state transition bytes.
 */
function loadPendingSTBytes(documentId: string): Uint8Array | null {
  try {
    const key = ST_CACHE_PREFIX + documentId;
    const raw = localStorage.getItem(key);
    if (!raw) return null;

    // Entries are JSON with a timestamp; plain base64 is an older shape still read.
    let base64: string;
    try {
      const parsed = JSON.parse(raw) as CachedSTEntry;
      // Check if entry is expired
      if (parsed.cachedAt && Date.now() - parsed.cachedAt > ST_CACHE_MAX_AGE_MS) {
        localStorage.removeItem(key);
        return null;
      }
      base64 = parsed.data;
    } catch {
      // Legacy format: plain base64 string
      base64 = raw;
    }

    return base64ToBytes(base64);
  } catch {
    return null;
  }
}

/**
 * Clear saved state transition bytes after confirmation.
 */
function clearPendingSTBytes(documentId: string): void {
  try {
    localStorage.removeItem(ST_CACHE_PREFIX + documentId);
  } catch {
    // Ignore
  }
}

/**
 * Clean up old pending ST entries older than 24 hours,
 * and enforce a hard cap of ST_CACHE_MAX_ENTRIES.
 */
function cleanupOldPendingSTs(): void {
  try {
    const now = Date.now();
    const entries: { key: string; cachedAt: number }[] = [];
    const keysToRemove: string[] = [];

    // Collect all ST cache keys first to avoid index-shifting bugs
    // when calling removeItem() during index-based iteration.
    const allKeys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(ST_CACHE_PREFIX)) allKeys.push(key);
    }

    for (const key of allKeys) {
      const raw = localStorage.getItem(key);
      if (!raw) continue;

      let cachedAt = 0;
      try {
        const parsed = JSON.parse(raw) as CachedSTEntry;
        cachedAt = parsed.cachedAt ?? 0;
      } catch {
        // Legacy entry without timestamp — treat as expired
        cachedAt = 0;
      }

      // Evict entries older than 24h; an entry without a timestamp is older still.
      if (cachedAt === 0 || now - cachedAt > ST_CACHE_MAX_AGE_MS) {
        keysToRemove.push(key);
        continue;
      }

      entries.push({ key, cachedAt });
    }

    for (const key of keysToRemove) {
      localStorage.removeItem(key);
    }

    // If still over the hard cap, remove oldest first
    if (entries.length > ST_CACHE_MAX_ENTRIES) {
      entries.sort((a, b) => a.cachedAt - b.cachedAt);
      for (let i = 0; i < entries.length - ST_CACHE_MAX_ENTRIES; i++) {
        localStorage.removeItem(entries[i].key);
      }
    }
  } catch {
    // Ignore
  }
}

class StateTransitionService {
  /**
   * The key that signs a write of `documentType` on `contractId`: the App
   * Connect key ring's narrowest covering key, or the stored raw key
   * (lib/auth/signing-keys.ts). Throws before anything is built when no key
   * can sign it.
   */
  private async signingKeyFor(
    ownerId: string,
    publicKeys: WasmIdentityPublicKey[],
    contractId: string,
    documentType: string,
    action: DocumentAction,
    multiplier: bigint = DEFAULT_FEE_MULTIPLIER_PERMILLE
  ): Promise<SigningKey> {
    // A budgeted key must afford the write's declared action fee too, at the
    // multiplier the write agrees to (read once per write by the caller, which
    // builds the agreement at the same value) plus the tolerance above it.
    // Replace and delete are never priced (assertUnpricedAction).
    const actionFee = maxActionFee(declaredActionFeeFor(contractId, documentType, action), multiplier, FEE_MULTIPLIER_TOLERANCE_PERCENT);
    const key = await resolveSigningKey(ownerId, publicKeys, documentSigningRequest(contractId, documentType, actionFee));
    logger.debug(`Using signing key id=${key.identityKey.keyId} with security level ${key.identityKey.securityLevel}`);
    return key;
  }

  /** A refused write's result, after the key ring has seen the refusal. */
  private async refused(ownerId: string, signingKey: SigningKey | null, error: unknown): Promise<StateTransitionResult> {
    if (signingKey) await reportSigningFailure(ownerId, signingKey, error);
    return { success: false, error: messageWithConsensusCode(error) };
  }

  /**
   * Check if a document already exists on Platform by ID.
   * Returns the document if found, null if not found.
   * Throws on network/transport errors so callers can handle them.
   */
  private async checkDocumentExists(
    contractId: string,
    documentType: string,
    documentId: string
  ): Promise<Record<string, unknown> | null> {
    const sdk = await getEvoSdk();
    try {
      const doc = await sdk.documents.get(contractId, documentType, documentId);
      if (doc) {
        // Normalize zero-arg toObject() output back to the JSON-like shape Yappr expects.
        return documentToPlainObject(doc);
      }
      return null;
    } catch (err) {
      // A "not found" answer is absence. A read that failed (a transport
      // error, or a proof whose quorum key the SDK lacks: "Quorum not found in
      // cache") proves nothing and propagates.
      if (isNotFoundAnswer(err)) return null;
      throw err;
    }
  }

  /**
   * Wait (briefly) for a document to become queryable.
   *
   * Only needed after a create that came back UNCONFIRMED: `createDocument`
   * normally waits for the transition to execute in a block, so its success means
   * the document is already there. When DAPI's confirmation wait times out the
   * broadcast usually still landed, but nothing has proven it — and on a topology
   * where every reference is `refersTo`-checked, writing a child against an
   * unproven parent is rejected by consensus and the fee is spent anyway.
   *
   * Returns false rather than throwing when the document is still not visible
   * after `attempts` polls, so callers can tell the user to retry.
   */
  async waitForDocument(
    contractId: string,
    documentType: string,
    documentId: string,
    { attempts = 6, intervalMs = 3_000 }: { attempts?: number; intervalMs?: number } = {}
  ): Promise<boolean> {
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        if (await this.checkDocumentExists(contractId, documentType, documentId)) return true;
      } catch (error) {
        // A transport failure says nothing about whether the document landed.
        logger.warn(`waitForDocument: probe failed for ${documentType} ${documentId}:`, extractErrorMessage(error));
      }
      if (attempt < attempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    }
    return false;
  }

  /**
   * The `$tokenPaymentInfo` a create of `documentType` should carry, or
   * undefined when it pays credits (an unpriced type, or an `optional` cost the
   * viewer chose not to pay in YAPP). Three contracts declare a `tokenCost`:
   * the social contract charges its own YAPP, while storefront v2–v5 and blog
   * v2–v6 charge the SOCIAL contract's YAPP (storefront v6 and blog v7 charge
   * an action fee instead) — a cross-contract cost, so those
   * agreements name that contract explicitly and stay required (neither
   * contract declares `optional`).
   *
   * On the social contract the bag follows the viewer's payment plan: on v2
   * the cost is required and this is the historical position-and-cap bag; on
   * v9 the `payWith` setting and the YAPP balance decide, a `yapp` plan adds
   * the contract's gas offer (PreferContractOwner) and a `credits` plan sends
   * nothing at all.
   *
   * A balance read that FAILS plans credits, so an unknown balance can never
   * become a 40700. A read that succeeds but is STALE still can — Platform
   * reads lag writes, two tabs plan against the same balance, and the cached-ST
   * replay re-sends a payment the YAPP may since have left. Those surface as
   * insufficient-YAPP, which on an optional cost tells the user they can switch
   * to credits rather than only offering to sell them more.
   */
  private async resolveTokenPayment(
    contractId: string,
    documentType: string,
    ownerId: string
  ): Promise<TokenPaymentInfoOptions | undefined> {
    if (contractId === YAPPR_CONTRACT_ID) {
      const cost = tokenCostFor(documentType);
      if (!cost) return undefined;
      // The balance only matters when it can change the answer: paying in YAPP
      // on an optional cost, where too little means planning credits instead. A
      // user who chose credits, or a required cost consensus gives no choice
      // about, must not pay a balance round-trip on every like.
      // YAPP paused for good is never spent, so its balance never matters.
      const payWith = useSettingsStore.getState().payWith;
      const balance = cost.optional && payWith === 'yapp' && !yappIsPausedForGood() ? await this.yappBalanceOrNull(ownerId) : null;
      const plan = planPayment(documentType, 'create', balance, payWith);
      if (plan.fallbackReason) logger.debug(`Paying ${documentType} in ${plan.payWith} (${plan.fallbackReason})`);
      return tokenPaymentOptions(plan, YAPP_TOKEN_POSITION);
    }
    const crossContract = (amount: number | undefined): TokenPaymentInfoOptions | undefined =>
      amount ? { paymentTokenContractId: YAPPR_CONTRACT_ID, tokenContractPosition: YAPP_TOKEN_POSITION, maximumTokenCost: BigInt(amount) } : undefined;
    if (contractId === YAPPR_STOREFRONT_CONTRACT_ID && storefrontReviewsCostYapp()) {
      return crossContract((STOREFRONT_YAPP_TOKEN_COSTS as Record<string, number>)[documentType]);
    }
    if (contractId === YAPPR_BLOG_CONTRACT_ID && blogCommentsCostYapp()) {
      return crossContract((BLOG_YAPP_TOKEN_COSTS as Record<string, number>)[documentType]);
    }
    return undefined;
  }

  private async yappBalanceOrNull(ownerId: string): Promise<bigint | null> {
    try {
      return await tokenService.getBalance(ownerId);
    } catch (error) {
      logger.warn('YAPP balance unavailable; paying in credits:', extractErrorMessage(error));
      return null;
    }
  }

  /**
   * The `$actionFeeAgreement` a transition on `documentType`/`action` must
   * carry, or undefined when the contract charges nothing for it (every action
   * on social v2; every action but `post`/`reply` create on v9; every blog
   * action but a `blog`/`blogPost`/`blogComment` create on blog v7; every
   * storefront action but a store, item or review create on storefront v6). Built from the
   * contract's declared amounts and the multiplier this session knows: a
   * different amount is 40133, no agreement is 40132.
   */
  private resolveActionFeeAgreement(
    contractId: string,
    documentType: string,
    action: DocumentAction,
    multiplier: bigint
  ): DocumentActionFeeAgreement | undefined {
    const fee = declaredActionFeeFor(contractId, documentType, action);
    if (!fee) return undefined;
    const agreement = new DocumentActionFeeAgreement(actionFeeAgreementOptions(fee, multiplier));
    logger.debug(`Agreeing to the ${documentType} ${action} fee: moderators=${fee.moderators} owner=${fee.owner} at ${agreement.knownFeeMultiplierPermille ?? 'fixed'} permille`);
    return agreement;
  }

  /**
   * The facade's `replace`/`delete` options cannot carry an action fee
   * agreement, so a priced replace or delete would be a paid 40132. No cut
   * prices those actions (`lib/contract-topology.test.ts` pins it); should one,
   * this fails BEFORE signing rather than after paying.
   */
  private assertUnpricedAction(contractId: string, documentType: string, action: DocumentAction): void {
    if (declaredActionFeeFor(contractId, documentType, action)) {
      throw new Error(`${documentType} ${action} charges an action fee, which this write path cannot agree to yet`);
    }
  }

  /**
   * The outcome of a create whose broadcast or wait gave no verdict, or null
   * when it is still unknown. Its nonce consumed means it can no longer
   * execute later: either it did, and its document is there, or something
   * else took the nonce. Only a proof settles it, and both reads are proved,
   * so absence counts only when the document proof is from a block at least
   * as high as the one that showed the nonce consumed: a node a block behind
   * cannot report it missing. Anything short of that (the nonce still free, a
   * read failing, a proof from lower down) leaves it unknown, and the caller
   * reports "may have landed" rather than building another create.
   */
  private async settleUnconfirmedCreate(
    sdk: ConnectedSdk,
    contractId: string,
    documentType: string,
    ownerId: string,
    documentId: string,
    nonce: bigint
  ): Promise<StateTransitionResult | null> {
    try {
      const consumedAt = await sdk.identities.contractNonceWithProof(ownerId, contractId);
      if (!identityContractNonceConsumed(consumedAt.data, nonce)) return null;
      for (let attempt = 0; attempt < 4; attempt++) {
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 3_000));
        const probe = await sdk.documents.getWithProof(contractId, documentType, documentId);
        if (probe.data) {
          clearPendingSTBytes(documentId);
          return { success: true, transactionHash: documentId, document: documentToPlainObject(probe.data), confirmed: true };
        }
        if (probe.metadata.height >= consumedAt.metadata.height) {
          logger.warn(`Nonce ${nonce} is consumed and ${documentType} ${documentId} is proved absent at height ${probe.metadata.height}`);
          clearPendingSTBytes(documentId);
          return { success: false, error: CREATE_NOT_RECORDED_ERROR };
        }
      }
      return null;
    } catch (error) {
      logger.warn(`Could not settle unconfirmed ${documentType} ${documentId}:`, extractErrorMessage(error));
      return null;
    }
  }

  /**
   * The outcome of a create reported unconfirmed: `landed`, `not-recorded`
   * (its nonce spent and the document proved absent: it never landed, or for
   * a deletable type it landed and was deleted since), or null while that is
   * unknown. A create whose nonce is still free is sent again first, with the
   * same signed bytes from the receipt (never from the replay cache, which
   * expires), so it either executes or its nonce goes, and an outcome can be proved.
   * `stalled` when that re-send is refused and its nonce is still free: it
   * cannot execute now, though it might later. `mayResend`, when given, is
   * asked right before that re-send: false keeps it proof-only (null when the
   * proof alone does not decide).
   */
  async settleCreate(receipt: CreateReceipt, { mayResend }: { mayResend?: () => boolean } = {}): Promise<CreateSettlement> {
    const { contractId, documentType, ownerId, documentId, nonce } = receipt;
    const sdk = await getEvoSdk();
    const outcome = (settled: StateTransitionResult | null) => settled === null ? null : settled.success ? 'landed' : 'not-recorded';
    const settled = await this.settleUnconfirmedCreate(sdk, contractId, documentType, ownerId, documentId, nonce);
    if (settled) return outcome(settled);
    if (mayResend && !mayResend()) return null;
    let refused = false;
    try {
      const stateTransition = StateTransition.fromBytes(receipt.transition);
      await sdk.stateTransitions.broadcastStateTransition(stateTransition);
      await sdk.stateTransitions.waitForResponse(stateTransition);
    } catch (error) {
      // Already in flight, or no verdict: only the proof below decides. A nonce clash says nothing
      // about these bytes ("already present" is what a landed one gets), so it is no refusal here.
      refused = isConsensusRefusal(error) && !isIdentityNonceConflictError(error);
      logger.warn(`Re-sending ${documentType} ${documentId} gave no verdict:`, extractErrorMessage(error));
    }
    const after = outcome(await this.settleUnconfirmedCreate(sdk, contractId, documentType, ownerId, documentId, nonce));
    // Refused now with its nonce still free: it may execute later (say, once its cause is gone), but not today.
    return after ?? (refused ? 'stalled' : null);
  }

  /**
   * Create a document with idempotent retry via ST byte caching.
   *
   * This is the typed write path: `documentData` should already use `Uint8Array` for binary
   * fields before it is wrapped in a `Document`. It may be a function of the document's id
   * for data that must commit to the id before the document exists: the function is called once,
   * with the id the create transition WILL carry, and the same nonce is then used for the
   * broadcast, so the id the data was built against is the id Platform stores.
   *
   * Writes by one identity to one contract run one at a time, across tabs
   * (`withIdentityWriteLock`), and each create takes a nonce past every one
   * this browser signed (`lib/services/identity-nonce.ts`), so two never share
   * one (QA D-01). A create whose outcome is unknown is never rebuilt: it is
   * reported unconfirmed ("may have landed") unless a proof settles it, and
   * reported failed only when Platform proves its nonce consumed and its
   * document absent at that height or later.
   *
   * Instead of using sdk.documents.create() (which atomically builds,
   * signs, broadcasts, and waits — bumping the nonce each time), we:
   *
   * 1. Fetch the identity contract nonce from Platform and pick the next one
   *    past every nonce this browser signed
   * 2. Derive the document id from that nonce (protocol 14; wasm-dpp2's
   *    `Document.generateId` via `lib/document-id.ts`) and build the Document
   *    with it, wrapped in a DocumentCreateTransition
   * 3. Bundle into a BatchTransition → StateTransition carrying the same nonce
   * 4. Sign the StateTransition (3 and 4 are `buildSignedCreateTransition`,
   *    `lib/manual-batch.ts`)
   * 5. Cache the signed ST bytes (localStorage), keyed by the id
   * 6. Broadcast via sdk.stateTransitions.broadcastStateTransition()
   * 7. Wait via sdk.stateTransitions.waitForResponse()
   *
   * When a call finds cached bytes under its id it rebroadcasts that SAME
   * signed ST instead of building a new one: Platform either accepts it or
   * reports it already processed, and no new nonce is spent.
   *
   * Be clear about what that buys today. The id is a function of the nonce and
   * of fresh entropy, so a fresh call always derives a fresh id and never finds
   * its predecessor's bytes; the cache only replays when a caller re-derives
   * the same id, which none does (equally true before protocol 14, when the id
   * was a function of fresh entropy alone). The guard against a double write
   * on a timed-out wait is therefore the optimistic `confirmed: false` return
   * below, which callers surface as "may have succeeded" rather than retrying.
   * Making the cache reachable needs a caller-supplied idempotency key to key
   * it by — a separate change.
   *
   * There is no pre-create "already exists" probe by id for the same reason:
   * a document under a freshly derived id can only exist if THIS signed
   * transition already landed, which is exactly what the cached-bytes path
   * checks.
   */
  async createDocument(
    contractId: string,
    documentType: string,
    ownerId: string,
    documentData: Record<string, unknown> | ((documentId: string) => Promise<Record<string, unknown>> | Record<string, unknown>),
    options?: {
      /**
       * An explicit token payment agreement, overriding the one resolved from
       * the contract's declarations and the viewer's payment plan.
       * `maximumTokenCost` is the cap the user agrees to spend. Token position
       * defaults to 0 (the YAPP token).
       */
      tokenPayment?: {
        tokenContractPosition?: number;
        /** The contract defining the token when it is not `contractId` (cross-contract tokenCost). */
        paymentTokenContractId?: string;
        maximumTokenCost: number;
      };
      /**
       * How to confirm the transition. `'strict'` (default) is the historical
       * path: `waitForResponse` plus get-by-id existence probes and ST-byte
       * caching for idempotent rebroadcast.
       *
       * `'affectedState'` is for **indexOnly** document types (v9 likes): those
       * have no id-addressable stored row, so `documents.get` can never confirm
       * one (which also makes the ST-byte replay cache useless — its probe
       * would never resolve), and their proofs resolve as an affected-state
       * snapshot rather than `ExecutionProved`, which strict waiting rejects
       * even though the write landed. This mode skips every get-by-id probe and
       * waits via `waitForAffectedState`; callers that need a stronger
       * confirmation must read the write back through a value query.
       */
      confirmation?: 'strict' | 'affectedState';
      /** Stored with the nonce reservation: what this create writes (see `PendingTransition.scope`). */
      reservationScope?: string;
      /**
       * Signs at this nonce, that of an earlier create of this browser that has
       * not executed and may (a stalled one, see `settleCreate`), instead of the
       * next free one: at most one of the two can ever execute, so this one
       * replaces it rather than leaving it to land later. Not sent once that
       * nonce is spent ({@link PENDING_WRITE_ERROR}).
       */
      replacesNonce?: bigint;
      /**
       * Called just before the transition is broadcast (each time it is):
       * after every read and build that comes first (the identity, its nonce,
       * the payment), and before its nonce is reserved or its bytes cached.
       * Throwing refuses the create: nothing is sent, and the create fails
       * with the hook's message.
       * Lets a caller count only what was really broadcast, and stop a write
       * it gave up on while it waited for the lock or a read. A strict create
       * passes its receipt, so a caller can keep it before anything is sent
       * (absent when cached bytes are replayed).
       */
      beforeBroadcast?: (receipt?: CreateReceipt) => void;
      /**
       * Signs with this key instead of the one the key ring or the stored raw
       * key would pick: for a write only a particular key may sign (DPNS takes
       * an unbound CRITICAL or HIGH authentication key).
       */
      signingKey?: SigningKey;
      /**
       * What a create that enters a contest pays into it, on the index it
       * contests. From protocol 14 `credits` is the most it pays: Platform
       * charges the fund to join, and refuses the create (charging only its
       * fees) when that fund is more. Before 14 it must be exactly the fund.
       */
      prefundedVotingBalance?: { indexName: string; credits: bigint };
    }
  ): Promise<StateTransitionResult> {
    const result = await withIdentityWriteLock(ownerId, contractId, () => this.createDocumentLocked(contractId, documentType, ownerId, documentData, options));
    if (result.success) reportSigningSuccess(ownerId);
    return result;
  }

  private async createDocumentLocked(
    contractId: string,
    documentType: string,
    ownerId: string,
    documentData: Parameters<StateTransitionService['createDocument']>[3],
    options: Parameters<StateTransitionService['createDocument']>[4]
  ): Promise<StateTransitionResult> {
    const affectedStateMode = options?.confirmation === 'affectedState';
    let signingKey: SigningKey | null = null;
    try {
      const sdk = await getEvoSdk();
      const wasm = sdk.wasm;
      // A priced create agrees to the registered contract's fee: unless this contract's record is
      // proved (read from the chain, or a bundled seed revalidation confirmed), read it from the
      // chain first, so an unproved or missing declaration is never agreed to (40133).
      if (declaredActionFeeFor(contractId, documentType, 'create')) {
        await ensureRegisteredContract(contractId, () => sdk.contracts.fetch(contractId));
      }

      const identity = await sdk.identities.fetch(ownerId);
      if (!identity) {
        throw new Error('Identity not found');
      }
      // Read once: the key is chosen for, and the agreement signed at, this same multiplier.
      const feeMultiplier = declaredActionFeeFor(contractId, documentType, 'create')
        ? await currentFeeMultiplierPermille(sdk)
        : DEFAULT_FEE_MULTIPLIER_PERMILLE;
      signingKey = options?.signingKey ?? await this.signingKeyFor(ownerId, identity.publicKeys, contractId, documentType, 'create', feeMultiplier);
      const { identityKey } = signingKey;

      // --- The nonce comes first: the document id is derived from it ---
      // DIP-30: nonce is u64 where lower 40 bits = sequence number,
      // upper 24 bits = missing revision bitset. Only increment the sequence part,
      // and go past every nonce this browser signed, executed or not.
      // A write whose answer was lost stops holding this one back as soon as
      // Platform shows it landed (awaitNonce re-reads the tip for a few seconds).
      let nonceRead: { current: bigint | undefined; value: bigint };
      try {
        const replaces = options?.replacesNonce;
        nonceRead = replaces === undefined
          ? await awaitNonce(ownerId, contractId, allocateNonce, blocksAllocation)
          : await awaitNonce(ownerId, contractId, (current) => (identityContractNonceConsumed(current, replaces) ? null : replaces));
      } catch (error) {
        if (extractErrorMessage(error) === PENDING_WRITE_ERROR) return { success: false, error: PENDING_WRITE_ERROR };
        throw error;
      }
      const { current: currentNonce, value: newNonce } = nonceRead;
      logger.debug(`Nonce: current=${currentNonce}, using=${newNonce}`);
      let pendingEntry: PendingTransition | null = null;
      // A verdict on this transition (confirmed, refused, or settled by proof):
      // it will not execute later. `spent` is false only for a refusal at
      // broadcast, which never took the nonce.
      const decided = (result: StateTransitionResult, spent = true): StateTransitionResult => {
        if (pendingEntry) releaseNonce(ownerId, contractId, pendingEntry, spent ? newNonce : undefined);
        return result;
      };
      // Platform refused it for its nonce: taken by another write, or by this
      // very transition executing before an SDK retry of its broadcast. Only a
      // proof tells which, so it is never rebuilt. indexOnly callers read the
      // write back by value on a failure; a strict create is settled by proof,
      // or else reported unconfirmed. It stays pending unless the refusal shows
      // the nonce spent: "too far in future" comes from a node behind one that
      // may have admitted it.
      const nonceRefused = async (refusal: unknown): Promise<StateTransitionResult> => {
        if (isNonceSpentRefusal(refusal)) decided({ success: false });
        try { await sdk.wasm.refreshIdentityNonce(new Identifier(ownerId)); } catch { /* best effort */ }
        if (affectedStateMode) return { success: false, error: messageWithConsensusCode(refusal) };
        const settled = await this.settleUnconfirmedCreate(sdk, contractId, documentType, ownerId, documentId, newNonce);
        if (settled) return decided(settled);
        logger.warn(`${documentType} ${documentId} refused for its nonce with its outcome unproven — reporting it unconfirmed:`, extractErrorMessage(refusal));
        return unconfirmed();
      };

      const entropy = crypto.getRandomValues(new Uint8Array(32));
      const documentId = documentIdForCreate({ contractId, ownerId, documentTypeName: documentType, entropy, identityContractNonce: newNonce, platformVersion: networkPlatformVersion(PlatformVersion, sdk) });
      const resolvedData = typeof documentData === 'function' ? await documentData(documentId) : documentData;
      logger.debug(`Creating ${documentType} document ${documentId} with data:`, resolvedData);

      // Build the typed Document. Binary fields remain Uint8Array on this path.
      const document = await documentBuilderService.buildDocumentForCreate(
        contractId,
        documentType,
        ownerId,
        resolvedData,
        { entropy, identityContractNonce: newNonce }
      );
      const resultDocument = { $id: documentId, $ownerId: ownerId, $type: documentType, ...resolvedData };
      // Set once it is signed. Never for indexOnly: settling reads the document by id, which an indexOnly
      // row never is, so it would read absent.
      let receipt: CreateReceipt | undefined;
      // Sent with no verdict yet: the receipt lets a caller settle it later (settleCreate).
      const unconfirmed = (): StateTransitionResult => ({
        success: true, transactionHash: documentId, document: resultDocument, confirmed: false,
        ...(receipt ? { receipt } : {}),
      });

      // --- Check for a cached ST from a previous timed-out attempt ---
      // Meaningless in affectedState mode: the replay flow settles through
      // get-by-id probes an indexOnly doctype cannot answer.
      const cachedBytes = affectedStateMode ? null : loadPendingSTBytes(documentId);
      if (cachedBytes) {
        logger.debug(`Found cached ST bytes for ${documentId} — checking Platform...`);

        // First check if it already landed
        const existingDoc = await this.checkDocumentExists(contractId, documentType, documentId);
        if (existingDoc) {
          logger.debug(`Document ${documentId} already confirmed on Platform`);
          clearPendingSTBytes(documentId);
          return { success: true, transactionHash: documentId, document: existingDoc, confirmed: true };
        }

        // Not confirmed yet — rebroadcast the same ST
        checkBeforeBroadcast(options?.beforeBroadcast);
        logger.debug(`Rebroadcasting cached ST for ${documentId}...`);
        try {
          const cachedST = StateTransition.fromBytes(cachedBytes);
          await sdk.stateTransitions.broadcastStateTransition(cachedST);
          const result = await sdk.stateTransitions.waitForResponse(cachedST);
          logger.debug(`Rebroadcast succeeded for ${documentId}`, result);
          recordOwnerBalance(ownerId, result);
          clearPendingSTBytes(documentId);
          try { await wasm.refreshIdentityNonce(new Identifier(ownerId)); } catch { /* best effort */ }
          return { success: true, transactionHash: documentId, document: resultDocument, confirmed: true };
        } catch (rebroadcastErr) {
          if (isAlreadyExistsError(rebroadcastErr)) {
            // Already processed — confirm on Platform
            const doc = await this.checkDocumentExists(contractId, documentType, documentId);
            if (doc) {
              clearPendingSTBytes(documentId);
              return { success: true, transactionHash: documentId, document: doc, confirmed: true };
            }
          }
          if (isTimeoutError(rebroadcastErr)) {
            // Still timing out — check Platform one more time
            const doc = await this.checkDocumentExists(contractId, documentType, documentId);
            if (doc) {
              clearPendingSTBytes(documentId);
              return { success: true, transactionHash: documentId, document: doc, confirmed: true };
            }
          }
          // No verdict on the replayed bytes: they may yet land, so never build another create.
          if (sentWriteOutcomeUnknown(rebroadcastErr)) {
            return { success: true, transactionHash: documentId, document: resultDocument, confirmed: false };
          }
          // Genuine failure on rebroadcast — clear cache and fall through to create fresh.
          // A 40134 here is about the multiplier the CACHED bytes agreed to, and the
          // fresh transition built below prices its agreement from the same session
          // cache: without this it is refused for the identical reason.
          if (isFeeMultiplierNotToleratedError(rebroadcastErr)) knownFeeMultiplierPermille = null;
          logger.warn('Rebroadcast failed, will create fresh ST:', extractErrorMessage(rebroadcastErr));
          clearPendingSTBytes(documentId);
        }
      }

      // --- Build the StateTransition manually ---

      // What the write pays and agrees to: the token payment (or none, for a
      // credits write on an optional cost) and the action fee agreement the
      // type demands. Both are part of the signed bytes cached below, so the
      // rebroadcast path above replays them verbatim — correct, since the
      // amounts are fixed at type creation.
      const paymentOptions: TokenPaymentInfoOptions | undefined = options?.tokenPayment
        ? {
            ...(options.tokenPayment.paymentTokenContractId ? { paymentTokenContractId: options.tokenPayment.paymentTokenContractId } : {}),
            tokenContractPosition: options.tokenPayment.tokenContractPosition ?? YAPP_TOKEN_POSITION,
            maximumTokenCost: BigInt(options.tokenPayment.maximumTokenCost),
          }
        : await this.resolveTokenPayment(contractId, documentType, ownerId);
      const tokenPaymentInfo = paymentOptions ? new TokenPaymentInfo(paymentOptions) : undefined;
      if (paymentOptions) {
        logger.debug(`Attaching tokenPaymentInfo for ${documentType}: maxCost=${paymentOptions.maximumTokenCost} gasFeesPaidBy=${paymentOptions.gasFeesPaidBy ?? 0}`);
      }
      const actionFeeAgreement = this.resolveActionFeeAgreement(contractId, documentType, 'create', feeMultiplier);

      // The transition re-derives the id from the document's entropy and this
      // nonce (wasm-dpp2, beta.4) and writes it back onto `document` — the id
      // derived above, and the one consensus recomputes.
      const stateTransition = buildSignedCreateTransition({
        document,
        ownerId,
        identityContractNonce: newNonce,
        tokenPaymentInfo,
        actionFeeAgreement,
        ...(options?.prefundedVotingBalance ? { prefundedVotingBalance: new PrefundedVotingBalance(options.prefundedVotingBalance) } : {}),
        privateKey: PrivateKey.fromWIF(signingKey.wif),
        identityKey,
      });
      logger.debug('StateTransition built and signed');
      // Strict mode only: the replay flow depends on get-by-id probes affectedState mode cannot make
      // (an indexOnly duplicate is instead rejected structurally, 40105).
      if (!affectedStateMode) {
        const stBytes = stateTransition.toBytes();
        // toBytes() might return ArrayBuffer or similar
        receipt = { contractId, documentType, ownerId, documentId, nonce: newNonce, transition: stBytes instanceof Uint8Array ? stBytes : new Uint8Array(stBytes) };
      }
      checkBeforeBroadcast(options?.beforeBroadcast, receipt);

      // Cache the signed ST bytes BEFORE broadcasting.
      if (receipt) {
        savePendingSTBytes(documentId, receipt.transition);
        logger.debug(`Cached ${receipt.transition.byteLength} ST bytes for ${documentId}`);
      }

      // Reserved before the broadcast: a broadcast that errors may still have
      // gone out, and skipping a nonce that did not only leaves a gap Drive fills.
      pendingEntry = reserveNonce(ownerId, contractId, newNonce, currentNonce, options?.reservationScope);
      try {
        await sdk.stateTransitions.broadcastStateTransition(stateTransition);
        logger.debug('Broadcast succeeded, waiting for confirmation...');
      } catch (broadcastErr) {
        if (isIdentityNonceConflictError(broadcastErr)) return await nonceRefused(broadcastErr);
        // Refused: it never executes, and nothing was written.
        if (isConsensusRefusal(broadcastErr)) {
          decided({ success: false }, false);
          throw broadcastErr;
        }
        // "Already in mempool/chain": these very bytes went out on an earlier
        // try, so wait for them below. Any other failure carries no verdict (a
        // node may have taken the broadcast before the connection failed), so
        // the create is not reported failed, which would invite a rebuild.
        if (!isAlreadyExistsError(broadcastErr)) {
          logger.warn(`Broadcast of ${documentId} failed without a verdict — reporting it unconfirmed:`, extractErrorMessage(broadcastErr));
          if (affectedStateMode) return { success: false, error: messageWithConsensusCode(broadcastErr) };
          const settled = await this.settleUnconfirmedCreate(sdk, contractId, documentType, ownerId, documentId, newNonce);
          if (settled) return decided(settled);
          return unconfirmed();
        }
        logger.debug(`Broadcast of ${documentId} already in flight, waiting for it:`, extractErrorMessage(broadcastErr));
      }

      // The SDK auto-retries the wait on deadline exceeded.
      // indexOnly transitions never resolve as ExecutionProved — their proof is an
      // affected-state snapshot — so affectedState mode waits with the method
      // that accepts that outcome instead of failing a write that landed.
      try {
        const waited = affectedStateMode
          ? await sdk.stateTransitions.waitForAffectedState(stateTransition)
          : await sdk.stateTransitions.waitForResponse(stateTransition);
        logger.debug(`Document ${documentId} confirmed`);
        recordOwnerBalance(ownerId, waited);
        clearPendingSTBytes(documentId);
        decided({ success: true });
        // Refresh the SDK's internal nonce cache since we manually managed the nonce.
        // Without this, subsequent operations using the high-level API (e.g. delete)
        // would use a stale cached nonce.
        try {
          await wasm.refreshIdentityNonce(new Identifier(ownerId));
        } catch (refreshErr) {
          logger.warn('Failed to refresh nonce cache:', refreshErr);
        }
      } catch (waitErr) {
        // Checked before the duplicate family below, which skips anything with
        // a numeric consensus code, 40204 included.
        if (isIdentityNonceConflictError(waitErr)) return await nonceRefused(waitErr);
        if (isTimeoutError(waitErr)) {
          logger.warn(`waitForResponse timed out for ${documentId} — ST bytes cached for retry`);
          // Check Platform in case it landed despite timeout
          let doc = null;
          try { doc = await this.checkDocumentExists(contractId, documentType, documentId); } catch (checkErr) {
            logger.warn(`checkDocumentExists failed for ${documentId}:`, extractErrorMessage(checkErr));
          }
          if (doc) {
            clearPendingSTBytes(documentId);
            return decided({ success: true, transactionHash: documentId, document: doc, confirmed: true });
          }
          // A duplicate nonce is accepted at broadcast and then dropped with no
          // result, which also reads as a timeout (QA S1-02).
          const settled = affectedStateMode ? null : await this.settleUnconfirmedCreate(sdk, contractId, documentType, ownerId, documentId, newNonce);
          if (settled) return decided(settled);
          // Leave ST bytes cached for next retry — don't throw yet, return optimistic success
          // since broadcast succeeded and the ST is valid
          try { await wasm.refreshIdentityNonce(new Identifier(ownerId)); } catch { /* best effort */ }
          return unconfirmed();
        }
        if (isAlreadyExistsError(waitErr)) {
          let doc = null;
          try { doc = await this.checkDocumentExists(contractId, documentType, documentId); } catch (checkErr) {
            logger.warn(`checkDocumentExists failed for ${documentId}:`, extractErrorMessage(checkErr));
          }
          try { await wasm.refreshIdentityNonce(new Identifier(ownerId)); } catch { /* best effort */ }
          // Not seen yet: the bytes stay cached, the one thing settleCreate can re-send if the mempool drops them.
          if (!doc) return unconfirmed();
          decided({ success: true });
          clearPendingSTBytes(documentId);
          return { success: true, transactionHash: documentId, document: doc, confirmed: true };
        }
        // Non-fatal verification errors (e.g. newly deployed contract not yet propagated
        // to all nodes). Broadcast succeeded, so check Platform then return optimistic success.
        if (isNonFatalWaitError(waitErr)) {
          logger.warn(`waitForResponse hit non-fatal error for ${documentId}: ${extractErrorMessage(waitErr)}`);
          let doc = null;
          try { doc = await this.checkDocumentExists(contractId, documentType, documentId); } catch (checkErr) {
            logger.warn(`checkDocumentExists failed for ${documentId}:`, extractErrorMessage(checkErr));
          }
          if (doc) {
            clearPendingSTBytes(documentId);
            return decided({ success: true, transactionHash: documentId, document: doc, confirmed: true });
          }
          const settled = await this.settleUnconfirmedCreate(sdk, contractId, documentType, ownerId, documentId, newNonce);
          if (settled) return decided(settled);
          try { await wasm.refreshIdentityNonce(new Identifier(ownerId)); } catch { /* best effort */ }
          return unconfirmed();
        }
        // Refused: it never executes, and nothing was written.
        if (isConsensusRefusal(waitErr)) {
          decided({ success: false });
          throw waitErr;
        }
        // Any other wait failure (transport, "rate limited" on a dropped
        // duplicate as in QA S1-02, a malformed response) carries no verdict:
        // the broadcast went out and may have executed. Unconfirmed unless a
        // proof settles it, never a failure a caller would rebuild. (indexOnly
        // callers read a failure back by value instead.)
        if (affectedStateMode) throw waitErr;
        logger.warn(`Wait on ${documentId} failed without a verdict — reporting it unconfirmed:`, extractErrorMessage(waitErr));
        const settled = await this.settleUnconfirmedCreate(sdk, contractId, documentType, ownerId, documentId, newNonce);
        if (settled) return decided(settled);
        try { await wasm.refreshIdentityNonce(new Identifier(ownerId)); } catch { /* best effort */ }
        return unconfirmed();
      }

      // Cleanup old entries periodically
      cleanupOldPendingSTs();

      return { success: true, transactionHash: documentId, document: resultDocument, confirmed: true };
    } catch (error) {
      if (error instanceof BroadcastRefusedError) return { success: false, error: error.message };
      // The epoch multiplier outran the tolerance the agreement allowed: the
      // known value is stale, so the next write re-reads it. Not retried here
      // (a paid refusal bumped the nonce; the caller decides).
      if (isFeeMultiplierNotToleratedError(error)) knownFeeMultiplierPermille = null;
      logger.error('Error creating document:', error);
      return this.refused(ownerId, signingKey, error);
    }
  }

  /**
   * Update a document using the typed API.
   * `documentData` should already use `Uint8Array` for binary fields.
   */
  async updateDocument(
    contractId: string,
    documentType: string,
    documentId: string,
    ownerId: string,
    documentData: Record<string, unknown>,
    revision: number,
    /** Stored with the nonce reservation: what this replace writes (see `PendingTransition.scope`). */
    reservationScope?: string
  ): Promise<StateTransitionResult> {
    let key: SigningKey | null = null;
    // Set once the SDK is asked to sign and send: an error before that sent nothing.
    let sent = false;
    const newRevision = revision + 1;
    try {
      // Taken before anything is awaited: a sign-out or account switch meanwhile stops a chosen-nonce write unsent.
      const assertLive = liveSessionCheck(ownerId, criticalKeySession());
      this.assertUnpricedAction(contractId, documentType, 'replace');
      const sdk = await getEvoSdk();

      logger.debug(`Updating ${documentType} document ${documentId}...`);

      const identity = await sdk.identities.fetch(ownerId);
      if (!identity) {
        throw new Error('Identity not found');
      }
      key = await this.signingKeyFor(ownerId, identity.publicKeys, contractId, documentType, 'replace');

      const document = await documentBuilderService.buildDocumentForReplace(
        contractId,
        documentType,
        documentId,
        ownerId,
        documentData,
        newRevision
      );
      logger.debug('Built document for replacement');

      const { signer, identityKey: signingKey } = await signerService.createSignerFromWasmKey(key.wif, key.identityKey);

      const wif = key.wif;
      const write = (nonce?: bigint, sending?: () => void, executed?: () => void) => {
        sent = true;
        const writer = nonce === undefined ? sdk : chosenNonceWrites(sdk, ownerId, nonce, wif, signingKey, assertLive, sending, executed);
        return writer.documents.replace({ document, identityKey: signingKey, signer });
      };
      await withSdkSignedWrite(ownerId, contractId, write, reservationScope, undefined, write);
      logger.debug('Document update submitted successfully');
      reportSigningSuccess(ownerId);

      return {
        success: true,
        transactionHash: documentId,
        document: {
          $id: documentId,
          $ownerId: ownerId,
          $type: documentType,
          $revision: newRevision,
          ...documentData
        }
      };
    } catch (error) {
      // Sent, but no verdict came back (a timeout, a result proof that could
      // not be checked, a transport failure): it may have landed. It stays a
      // failure, never a success read off the revision alone, which another
      // device's replace can have reached; its message tells the user to check
      // (categorizeError). The next write starts once the chain shows its
      // nonce consumed (identity-nonce).
      if (sent && sentWriteOutcomeUnknown(error)) logger.warn(`Replace of ${documentType} ${documentId} sent without a verdict:`, extractErrorMessage(error));
      logger.error('Error updating document:', error);
      return this.refused(ownerId, key, error);
    }
  }

  /**
   * Delete a document using the typed API
   */
  async deleteDocument(
    contractId: string,
    documentType: string,
    documentId: string,
    ownerId: string,
    /** Re-checked under the write lock right before sending (see withSdkSignedWrite). */
    precondition?: () => Promise<boolean>,
    /** As `createDocument`'s `signingKey`: for a delete only a particular key may sign. */
    options: { signingKey?: SigningKey } = {}
  ): Promise<StateTransitionResult> {
    let key: SigningKey | null = null;
    // Set once the SDK is asked to sign and send: an error before that sent nothing.
    let sent = false;
    try {
      // Taken before anything is awaited: a sign-out or account switch meanwhile stops a chosen-nonce write unsent.
      const assertLive = liveSessionCheck(ownerId, criticalKeySession());
      this.assertUnpricedAction(contractId, documentType, 'delete');
      const sdk = await getEvoSdk();

      logger.debug(`Deleting ${documentType} document ${documentId}...`);

      const identity = await sdk.identities.fetch(ownerId);
      if (!identity) {
        throw new Error('Identity not found');
      }
      key = options.signingKey ?? await this.signingKeyFor(ownerId, identity.publicKeys, contractId, documentType, 'delete');

      const documentForDelete = documentBuilderService.buildDocumentForDelete(
        contractId,
        documentType,
        documentId,
        ownerId
      );
      logger.debug('Built document identifier for deletion');

      const { signer, identityKey: signingKey } = await signerService.createSignerFromWasmKey(key.wif, key.identityKey);

      const wif = key.wif;
      const write = (nonce?: bigint, sending?: () => void, executed?: () => void) => {
        sent = true;
        const writer = nonce === undefined ? sdk : chosenNonceWrites(sdk, ownerId, nonce, wif, signingKey, assertLive, sending, executed);
        return writer.documents.delete({ document: documentForDelete, identityKey: signingKey, signer });
      };
      await withSdkSignedWrite(ownerId, contractId, write, undefined, precondition, write);
      logger.debug('Document deletion submitted successfully');
      reportSigningSuccess(ownerId);

      return {
        success: true,
        transactionHash: documentId
      };
    } catch (error) {
      // As in updateDocument: sent with no verdict stays a failure whose message
      // says it may have gone through. An absence read now cannot confirm it: a
      // node behind the document's creation answers "absent" too.
      if (sent && sentWriteOutcomeUnknown(error)) logger.warn(`Delete of ${documentType} ${documentId} sent without a verdict:`, extractErrorMessage(error));
      logger.error('Error deleting document:', error);
      return this.refused(ownerId, key, error);
    }
  }

  /**
   * Delete an **indexOnly** document by its full value tuple.
   *
   * indexOnly doctypes (v9 `like`/`likeReply`) store nothing under the document
   * id — the index entries ARE the rows — so the identifier-only delete path is
   * useless there. Drive instead needs every property value plus the consensus
   * `$createdAt` (when the row commits to it) to recompute and remove each
   * index entry, which means the
   * delete must be handed a fully-populated Document (the from_document /
   * index-only-delete route in the SDK), the call shape the social batteries
   * prove live on moutai.
   *
   * indexOnly transitions never resolve as `ExecutionProved`; from 4.2.0-beta.7
   * the facade waits for the affected state instead, which shows the entry gone
   * but not that this transition removed it. The transient wait signatures still
   * return optimistic success (`confirmed: false`), and callers that must know
   * re-read the liked state off the chain.
   */
  async deleteDocumentByValues(
    contractId: string,
    documentType: string,
    ownerId: string,
    tuple: {
      /** The document id to put on the transition ($id from a covering query projection). */
      documentId: string;
      /**
       * The consensus `$createdAt` (ms) recovered from a covering index
       * projection. Omitted where the row does not commit to it (v11 likes,
       * whose `$createdAt` indexes all outlive deletes; the SDK drops one
       * passed on such a type).
       */
      createdAtMs?: number;
      /** Every content property, with identifier fields as raw `Uint8Array` bytes. */
      data: Record<string, unknown>;
    }
  ): Promise<StateTransitionResult> {
    const { documentId, createdAtMs, data } = tuple;
    let key: SigningKey | null = null;
    try {
      // Taken before anything is awaited: a sign-out or account switch meanwhile stops a chosen-nonce write unsent.
      const assertLive = liveSessionCheck(ownerId, criticalKeySession());
      this.assertUnpricedAction(contractId, documentType, 'delete');
      const sdk = await getEvoSdk();

      logger.debug(`Deleting ${documentType} by values (indexOnly): ${documentId}`);

      const identity = await sdk.identities.fetch(ownerId);
      if (!identity) {
        throw new Error('Identity not found');
      }
      key = await this.signingKeyFor(ownerId, identity.publicKeys, contractId, documentType, 'delete');

      const document = await documentBuilderService.buildDocumentForValuesDelete(
        contractId,
        documentType,
        documentId,
        ownerId,
        data,
        createdAtMs
      );

      const { signer, identityKey: signingKey } = await signerService.createSignerFromWasmKey(key.wif, key.identityKey);

      let sent = false;
      try {
        // From evo-sdk 4.2.0-beta.7 (platform#5136) this resolves once the
        // proof shows the entry gone: an indexOnly delete waits for the
        // affected state instead of throwing the strict wait's snapshot error.
        const wif = key.wif;
        const write = (nonce?: bigint, sending?: () => void) => {
          sent = true;
          return nonce === undefined
            ? sdk.documents.delete({ document, identityKey: signingKey, signer })
            : chosenNonceWrites(sdk, ownerId, nonce, wif, signingKey, assertLive, sending).documents.deleteByValues(document);
        };
        await withSdkSignedWrite(ownerId, contractId, write, undefined, undefined, write);
        logger.debug(`indexOnly delete ${documentId} confirmed`);
        reportSigningSuccess(ownerId);
      } catch (waitErr) {
        // Before the send nothing went out; after it, a timeout or an answer that
        // could not be verified (a quorum rotation) may still have landed.
        const maybeLanded = isOutcomeUnknownError(waitErr) || isNonFatalWaitError(waitErr) || isAlreadyExistsError(waitErr);
        if (!sent || !maybeLanded) throw waitErr;
        logger.warn(`Delete-by-values wait unresolved for ${documentId} — assuming success:`, extractErrorMessage(waitErr));
        reportSigningSuccess(ownerId);
        return { success: true, transactionHash: documentId, confirmed: false };
      }

      return { success: true, transactionHash: documentId, confirmed: true };
    } catch (error) {
      logger.error('Error deleting document by values:', error);
      return this.refused(ownerId, key, error);
    }
  }
}

// Singleton instance
export const stateTransitionService = new StateTransitionService();
