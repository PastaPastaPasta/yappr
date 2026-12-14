import { logger } from '@/lib/logger';
import { TtlMap } from '@/lib/caches/ttl-map';
import { getEvoSdk } from './evo-sdk-service';
import { signerService } from './signer-service';
import { ContractBounds, IdentityPublicKeyInCreation, PrivateKey } from '@dashevo/wasm-sdk';
import { appConnectPins, isAppConnectBuild } from '@/lib/app-connect/config';
import { isBoundToContract } from '@/lib/crypto/encryption-key-lookup';
import { DEVNET_NAME, getConfiguredNetwork, keyNetwork } from '@/lib/constants'
import { bytesEqual, requireBytes } from '@/lib/bytes'
import { findMatchingKeyIndex, getPublicKey } from '@/lib/crypto/keys'
import { extractErrorMessage, isIdentityNonceConflictError, isStaleIdentityBaseRefusal, sentWriteOutcomeUnknown } from '@/lib/error-utils'
import { getSecurityLevelName, KeyPurpose, KeyType, SecurityLevel, resolveKeyPurpose, resolveKeyType } from '@/lib/crypto/identity-keys'
import { crossTabLocks, withIdentityUpdateLock } from '@/lib/identity-write-lock'
import { sleep } from '@/lib/retry-utils'
import { Identifier } from '@dashevo/wasm-sdk'

/**
 * Where the revision floor is kept: by chain and identity, never under a
 * deployment's storage scope. The identity update lock is one per origin, so
 * every build on it for one chain (root, /staging, /testing) must read the
 * same floor.
 */
const chainName = () => (getConfiguredNetwork() === 'devnet' ? `devnet-${DEVNET_NAME}` : getConfiguredNetwork())
const provedRevisionKey = (identityId: string) => `yappr:identity-revision:${chainName()}:${identityId}`
const FRESH_READS = 5
const FRESH_READ_PAUSE_MS = 1500
export const STALE_IDENTITY_ERROR = "Your account's latest change hasn't reached the network yet. Try again in a moment."

/**
 * Floors this tab proved that storage refused to keep (full or blocked), by
 * storage key: the other tabs can't see them, but this one still waits for them.
 */
const provedHere = new Map<string, number>()

/** The floor stored for every tab under `key`, or null. */
function storedRevision(key: string): number | null {
  let raw: string | null = null
  try {
    raw = localStorage.getItem(key)
  } catch {
    // Storage blocked: nothing was stored.
  }
  const revision = raw === null ? NaN : Number(raw)
  return Number.isSafeInteger(revision) ? revision : null
}

/** The revision the last identity update this browser stored (or this tab could not store) proved left the identity at, or null. */
function provedIdentityRevision(identityId: string): number | null {
  const key = provedRevisionKey(identityId)
  const stored = storedRevision(key)
  const here = provedHere.get(key) ?? null
  return stored === null ? here : here === null ? stored : Math.max(stored, here)
}

/** Records a proved identity update, so the next one (any tab) waits for a read that has it. */
export function noteProvedIdentityRevision(identityId: string, revision: unknown): void {
  const value = Number(revision)
  if (!Number.isSafeInteger(value)) return
  const key = provedRevisionKey(identityId)
  // A floor only this tab kept is published with it once storage takes writes again, never lowered by an older proof.
  const floor = Math.max(value, provedHere.get(key) ?? -1)
  if (floor <= (storedRevision(key) ?? -1)) return
  try {
    localStorage.setItem(key, String(floor))
  } catch (error) {
    provedHere.set(key, floor)
    logger.warn('identity: storage refused the proved revision, so only this tab waits for it', extractErrorMessage(error))
  }
}

/**
 * Under {@link withIdentityUpdateLock}: the identity to build an update on,
 * read at least as fresh as the last update this browser proved and as
 * `seenRevision`, a revision the caller already read (a node a block behind
 * would hand back a key id and revision already taken), with the SDK's cached
 * identity nonce refreshed (another tab may have used it). Null when there is
 * no such identity; rejects with {@link STALE_IDENTITY_ERROR} when no read
 * catches up.
 */
export async function identityForUpdate(identityId: string, seenRevision?: bigint | number) {
  const sdk = await getEvoSdk()
  try { await sdk.wasm.refreshIdentityNonce(new Identifier(identityId)) } catch { /* best effort */ }
  const proved = provedIdentityRevision(identityId)
  const seen = seenRevision !== undefined && Number.isSafeInteger(Number(seenRevision)) ? Number(seenRevision) : null
  const floor = proved === null ? seen : seen === null ? proved : Math.max(proved, seen)
  for (let attempt = 0; ; attempt++) {
    const identity = await sdk.identities.fetch(identityId)
    if (!identity || floor === null || Number(identity.revision ?? 0) >= floor) return identity
    if (attempt + 1 >= FRESH_READS) throw new Error(STALE_IDENTITY_ERROR)
    await sleep(FRESH_READ_PAUSE_MS)
  }
}

export interface IdentityPublicKey {
  id: number;
  type: number;
  purpose: number;
  securityLevel: number;              // Required (normalized in getIdentity)
  readOnly?: boolean;
  disabledAt?: number;
  contractBounds?: unknown;
  data: string | Uint8Array;
}

export interface IdentityInfo {
  id: string;
  balance: number;
  publicKeys: IdentityPublicKey[];
  revision: number;
}

export interface IdentityBalance {
  confirmed: number;
  total: number;
}

type IdentityPublicKeyLike = {
  purpose?: unknown;
  purposeNumber?: unknown;
  keyType?: unknown;
  keyTypeNumber?: unknown;
  type?: unknown;
  disabledAt?: unknown;
  contractBounds?: unknown;
};

function isIdentityKeyForPurpose(key: IdentityPublicKeyLike, purpose: number): boolean {
  return (
    resolveKeyPurpose(key.purposeNumber ?? key.purpose) === purpose &&
    resolveKeyType(key.keyTypeNumber ?? key.keyType ?? key.type) === KeyType.ECDSA_SECP256K1
  );
}

function safeStringify(value: unknown): string {
  const seen = new WeakSet<object>();

  try {
    return JSON.stringify(
      value,
      (_key, current) => {
        if (typeof current === 'bigint') {
          return `${current.toString()}n`;
        }

        if (typeof current === 'object' && current !== null) {
          if (seen.has(current)) {
            return '[Circular]';
          }
          seen.add(current);
        }

        return current;
      },
      2
    );
  } catch {
    try {
      return String(value);
    } catch {
      return '[Unserializable value]';
    }
  }
}

class IdentityService {
  private static readonly CACHE_TTL_MS = 60_000;
  private identityCache = new TtlMap<string, IdentityInfo>(IdentityService.CACHE_TTL_MS);
  private balanceCache = new TtlMap<string, IdentityBalance>(IdentityService.CACHE_TTL_MS);

  /**
   * Fetch identity information. Cached for a minute; `fresh` skips the cache
   * (and refreshes it with what it reads), for a decision that must see the
   * keys as they are now, such as which encryption key a secret is sealed to.
   * Throws when the read fails.
   */
  async getIdentity(identityId: string, { fresh = false }: { fresh?: boolean } = {}): Promise<IdentityInfo | null> {
    try {
      // Check cache
      const cached = fresh ? undefined : this.identityCache.get(identityId);
      if (cached) return cached;

      const sdk = await getEvoSdk();

      // Fetch identity using EvoSDK facade
      logger.debug(`Fetching identity: ${identityId}`);
      const identityResponse = await sdk.identities.fetch(identityId);
      
      if (!identityResponse) {
        logger.warn(`Identity not found: ${identityId}`);
        return null;
      }

      // identity_fetch returns an object with a toJSON method
      const identity = identityResponse.toJSON();
      
      logger.debug('Raw identity response:', safeStringify(identity));
      logger.debug('Public keys from identity:', identity.publicKeys);

      // Normalize public keys so every field is present
      const rawPublicKeys = identity.publicKeys || [];
      const normalizedPublicKeys: IdentityPublicKey[] = rawPublicKeys.map((key: IdentityPublicKey) => ({
        id: key.id,
        type: key.type,
        purpose: key.purpose,
        securityLevel: key.securityLevel ?? 2, // Default to HIGH (2) if missing
        readOnly: key.readOnly ?? false,
        disabledAt: key.disabledAt,
        contractBounds: key.contractBounds,
        data: key.data
      }));

      const identityInfo: IdentityInfo = {
        id: identity.id || identityId,
        balance: Number(identity.balance ?? 0),
        publicKeys: normalizedPublicKeys,
        revision: Number(identity.revision ?? 0)
      };

      // Cache the result
      this.identityCache.set(identityId, identityInfo);

      return identityInfo;
    } catch (error) {
      logger.error('Error fetching identity:', error);
      throw error;
    }
  }

  /**
   * Find the identity that holds a public key, by the key's hash160. Platform
   * indexes ECDSA_SECP256K1 keys as unique and ECDSA_HASH160 keys as
   * non-unique; a non-unique hash shared by several identities is ambiguous,
   * so it resolves to null. Returns the identity ID, or null.
   */
  async getIdentityIdByPublicKeyHash(publicKeyHash: Uint8Array): Promise<string | null> {
    const sdk = await getEvoSdk();
    const identity = await sdk.identities.byPublicKeyHash(publicKeyHash);
    if (identity) return identity.id.toBase58();
    const shared = await sdk.identities.byNonUniquePublicKeyHash(publicKeyHash);
    return shared.length === 1 ? shared[0].id.toBase58() : null;
  }

  /**
   * Find the identity whose unique key has this hash160, or null when none
   * does. For a recovery phrase's DIP-13 master key, which wallets register as
   * an ECDSA_SECP256K1 key and Platform indexes as unique, so the non-unique
   * index is never consulted (on testnet it answers a hash nobody holds with
   * "no proof in result" instead of an empty list).
   */
  async getIdentityIdByMasterKeyHash(publicKeyHash: Uint8Array): Promise<string | null> {
    const sdk = await getEvoSdk();
    const identity = await sdk.identities.byPublicKeyHash(publicKeyHash);
    return identity ? identity.id.toBase58() : null;
  }

  /**
   * Get identity balance
   */
  async getBalance(identityId: string): Promise<IdentityBalance> {
    try {
      // Check cache
      const cached = this.balanceCache.get(identityId);
      if (cached) return cached;

      const sdk = await getEvoSdk();

      logger.debug(`Fetching balance for: ${identityId}`);
      const balanceResponse = await sdk.identities.balance(identityId);

      // Convert bigint to number, handle undefined.
      // Warn if the value exceeds Number.MAX_SAFE_INTEGER to avoid silent truncation.
      let confirmedBalance = 0;
      if (balanceResponse !== undefined && balanceResponse !== null) {
        if (balanceResponse > BigInt(Number.MAX_SAFE_INTEGER)) {
          logger.warn(`Balance ${balanceResponse} credits exceeds Number.MAX_SAFE_INTEGER; precision may be lost`);
        }
        confirmedBalance = Number(balanceResponse);
      }

      logger.debug(`Balance for ${identityId}: ${confirmedBalance} credits`);

      const balanceInfo: IdentityBalance = {
        confirmed: confirmedBalance,
        total: confirmedBalance
      };

      // Cache the result
      this.balanceCache.set(identityId, balanceInfo);

      return balanceInfo;
    } catch (error) {
      logger.error('Error fetching balance:', error);
      // Rethrow so callers can tell "balance unknown" from a real zero —
      // returning 0 here made transient DAPI failures block valid purchases
      // ("Not enough DASH credits") and report "You have 0 DASH" on tips.
      throw error;
    }
  }

  /**
   * Record a credit balance a write's wait result carried (`ownerBalance`,
   * platform#4887: from protocol 14 the proof of an owned, fee-paying
   * transition includes the owner's balance after it), so the next
   * `getBalance` skips a round-trip. The value is a snapshot at the proof's
   * block and may already include later writes of the same identity; the
   * cache's TTL bounds how long it is trusted.
   */
  recordBalance(identityId: string, credits: bigint): void {
    if (credits > BigInt(Number.MAX_SAFE_INTEGER)) {
      // A number would round it; leave the cache to the exact query path.
      logger.warn(`Balance ${credits} credits exceeds Number.MAX_SAFE_INTEGER; not caching the proof's owner balance`);
      this.balanceCache.delete(identityId);
      return;
    }
    const confirmed = Number(credits);
    this.balanceCache.set(identityId, { confirmed, total: confirmed });
  }

  /**
   * Clear cache for an identity
   */
  clearCache(identityId?: string): void {
    if (identityId) {
      this.identityCache.delete(identityId);
      this.balanceCache.delete(identityId);
    } else {
      this.identityCache.clear();
      this.balanceCache.clear();
    }
  }

  /**
   * Clear expired cache entries
   */
  cleanupCache(): void {
    this.identityCache.prune();
    this.balanceCache.prune();
  }

  /**
   * Check if identity has an active (non-disabled) encryption key (purpose=1, type=0)
   */
  async hasEncryptionKey(identityId: string): Promise<boolean> {
    try {
      const { hasEncryptionKeyOnIdentity } = await import('@/lib/crypto/encryption-key-lookup');
      const identity = await this.getIdentity(identityId);
      if (!identity) return false;
      return hasEncryptionKeyOnIdentity(identity.publicKeys);
    } catch (error) {
      logger.error('Error checking encryption key:', error);
      return false;
    }
  }

  /**
   * The revision of one fresh read whose identity has a key with exactly `data` (that `counts`, when given),
   * and that key's id, or null.
   */
  private async keyOnIdentity(
    identityId: string,
    data: Uint8Array,
    counts: (key: IdentityPublicKeyLike) => boolean = () => true,
  ): Promise<{ revision: number; keyId: number } | null> {
    const sdk = await getEvoSdk();
    const identity = await sdk.identities.fetch(identityId);
    const key = identity?.publicKeys.find((candidate) => counts(candidate) && bytesEqual(requireBytes(candidate.data, 'identity key data'), data));
    return identity && key ? { revision: Number(identity.revision ?? 0), keyId: key.keyId } : null;
  }

  /** The revision of one fresh read whose identity has a key with exactly `data`, or null. */
  private async keyRevision(identityId: string, data: Uint8Array): Promise<number | null> {
    return (await this.keyOnIdentity(identityId, data))?.revision ?? null;
  }

  /**
   * The first fresh read (a few, paced) whose identity has a key with exactly `data`: its revision and the
   * key's id, or null when none does.
   */
  private async keyReadBack(
    identityId: string,
    data: Uint8Array,
    counts: (key: IdentityPublicKeyLike) => boolean,
  ): Promise<{ revision: number; keyId: number } | null> {
    for (let read = 0; read < FRESH_READS; read++) {
      if (read > 0) await sleep(FRESH_READ_PAUSE_MS);
      try {
        const found = await this.keyOnIdentity(identityId, data, counts);
        if (found) return found;
      } catch (error) {
        logger.warn(`Could not read back the new key of ${identityId}:`, extractErrorMessage(error));
      }
    }
    return null;
  }

  /**
   * For a key confirmed outside the update lock: under the lock, one fresh identity read, and when it has
   * the key, its revision is recorded so the next update (any tab) builds on it. Returns whether the read
   * had the key. Where the lock is unavailable nothing is recorded: no update is signed here to read it.
   */
  async recordKeyRevision(identityId: string, data: Uint8Array): Promise<boolean> {
    if (!crossTabLocks()) return await this.keyRevision(identityId, data) !== null;
    return await withIdentityUpdateLock(identityId, async () => {
      const revision = await this.keyRevision(identityId, data);
      if (revision === null) return false;
      noteProvedIdentityRevision(identityId, revision);
      return true;
    });
  }

  /**
   * Validate that a private key has sufficient security level for identity updates
   * Identity modifications REQUIRE a MASTER (0) security level key    * CRITICAL keys are NOT sufficient for identity updates.
   *
   * @param privateKeyWif - The WIF-encoded private key to validate
   * @param identityId - The identity to validate against
   * @returns Validation result with security level info
   */
  async validateKeySecurityLevel(
    privateKeyWif: string,
    identityId: string
  ): Promise<{
    isValid: boolean;
    securityLevel?: number;
    keyId?: number;
    error?: string;
  }> {
    try {
      const identity = await this.getIdentity(identityId);

      if (!identity) {
        return { isValid: false, error: 'Identity not found' };
      }

      // Match against every key first so a non-MASTER match can be named in
      // the error, then require MASTER: identity updates accept nothing less.
      const keyInfos = identity.publicKeys.map(key => ({
        id: key.id,
        type: key.type,
        purpose: key.purpose,
        securityLevel: key.securityLevel,
        data: requireBytes(key.data, 'identity key data')
      }));
      const match = findMatchingKeyIndex(privateKeyWif, keyInfos, keyNetwork());

      if (!match) {
        return { isValid: false, error: 'Private key does not match any key on this identity' };
      }

      if (match.securityLevel !== SecurityLevel.MASTER) {
        const levelName = getSecurityLevelName(match.securityLevel);
        return {
          isValid: false,
          securityLevel: match.securityLevel,
          keyId: match.keyId,
          error: `Identity modifications require a MASTER key. You provided a ${levelName} key.`
        };
      }

      return {
        isValid: true,
        securityLevel: match.securityLevel,
        keyId: match.keyId
      };
    } catch (error) {
      logger.error('Error validating key security level:', error);
      return {
        isValid: false,
        error: error instanceof Error ? error.message : 'Failed to validate key'
      };
    }
  }

  /**
   * Add an encryption public key to an identity
   * This creates an identity update state transition
   *
   * NOTE: Identity modifications on Dash Platform REQUIRE a MASTER (0) security level key
   * for signing in SDK 3.0.0. CRITICAL (1) and HIGH (2) keys are NOT sufficient.
   * This is enforced by the WASM SDK which verifies the signer has a private key
   * matching one of the identity's MASTER keys.
   *
   * @param identityId - The identity to update
   * @param encryptionPrivateKey - The private key bytes (32 bytes)
   * @param signingPrivateKeyWif - The MASTER level key for signing (in WIF format)
   * @param contractId - Optional contract ID to bind the key to
   * @param options.cancelled - Asked once the identity update lock is held (it may wait behind another
   *   tab's update) and again right before the broadcast: when it answers true nothing is sent and the
   *   result is `{ success: false, cancelled: true }`
   * @returns Result with success status and the new key ID
   */
  async addEncryptionKey(
    identityId: string,
    encryptionPrivateKey: Uint8Array,
    signingPrivateKeyWif: string,
    _contractId?: string, // Reserved for future use: contract-bound keys
    options: { cancelled?: () => boolean } = {}
  ): Promise<{ success: boolean; keyId?: number; error?: string; cancelled?: boolean }> {
    return withIdentityUpdateLock(identityId, () => this.addEncryptionKeyLocked(identityId, encryptionPrivateKey, signingPrivateKeyWif, options))
      .catch((error: unknown) => ({ success: false, error: extractErrorMessage(error) }));
  }

  private async addEncryptionKeyLocked(
    identityId: string,
    encryptionPrivateKey: Uint8Array,
    signingPrivateKeyWif: string,
    options: { cancelled?: () => boolean }
  ): Promise<{ success: boolean; keyId?: number; error?: string; cancelled?: boolean }> {
    if (options.cancelled?.()) return { success: false, cancelled: true };
    try {
      const sdk = await getEvoSdk();

      // On App Connect builds the messaging key is bound to the yappr-app
      // anchor (the only key peers look up there); other encryption keys,
      // such as DashPay's, neither count nor stand in for it.
      const anchorId = isAppConnectBuild() ? appConnectPins()?.appId : undefined;
      if (isAppConnectBuild() && !anchorId) {
        return { success: false, error: 'Encryption keys can\'t be added on this build' };
      }
      if (encryptionPrivateKey.length !== 32) {
        return { success: false, error: `Invalid encryption private key: expected 32 bytes, got ${encryptionPrivateKey.length}` };
      }
      const publicKeyBytes = getPublicKey(encryptionPrivateKey);
      const encryptionKeyHex = Array.from(encryptionPrivateKey).map(b => b.toString(16).padStart(2, '0')).join('');

      /** An encryption key that counts for messaging here: enabled, and bound to the anchor on App Connect builds. */
      const isUsableEncryptionKey = (key: IdentityPublicKeyLike) => isIdentityKeyForPurpose(key, KeyPurpose.ENCRYPTION)
        && !key.disabledAt
        && (!anchorId || isBoundToContract(key.contractBounds, anchorId));

      type Result = { success: boolean; keyId?: number; error?: string; cancelled?: boolean };
      type Attempt = { done: Result } | { on: number; keyId: number } | { accepted: number; keyId: number } | { error: unknown; base: number };
      const alreadyHasKey: Result = { success: false, error: 'Identity already has an encryption key' };

      /**
       * Reads under the lock (at least as fresh as `floor`) and adds the key on that base. A retry that finds
       * this very key already on the identity has nothing to add.
       */
      const attempt = async (retrying: boolean, floor?: number): Promise<Attempt> => {
        const identity = await identityForUpdate(identityId, floor);
        if (!identity) return { done: { success: false, error: 'Identity not found' } };
        const base = Number(identity.revision ?? 0);

        const usable = identity.publicKeys.filter(isUsableEncryptionKey);
        // On a retry the first attempt's key may be on already, beside one added from elsewhere.
        const ours = retrying ? usable.find((key) => bytesEqual(requireBytes(key.data, 'identity key data'), publicKeyBytes)) : undefined;
        if (ours) return { on: base, keyId: ours.keyId };
        if (usable.length > 0) return { done: alreadyHasKey };

        const keyId = identity.publicKeys.reduce((max, key) => Math.max(max, key.keyId), 0) + 1;
        // dev.8 narrowed PurposeLike/SecurityLevelLike/KeyTypeLike to require
        // lowercase string variants (or numeric enum values).
        const newKey = new IdentityPublicKeyInCreation({
          keyId,
          purpose: 'encryption',
          securityLevel: 'medium',
          keyType: 'ecdsa_secp256k1',
          isReadOnly: false,
          data: publicKeyBytes,
          ...(anchorId ? { contractBounds: ContractBounds.SingleContract(anchorId) } : {}),
        });

        // Validate signing key has sufficient security level before calling SDK
        const validation = await this.validateKeySecurityLevel(signingPrivateKeyWif, identityId);
        if (!validation.isValid) {
          logger.error('Signing key validation failed:', validation.error);
          return { done: { success: false, error: validation.error } };
        }
        if (options.cancelled?.()) return { done: { success: false, cancelled: true } };

        logger.debug(`Adding encryption key (id=${keyId}) to identity ${identityId} at revision ${base}...`);
        // Create signer with the master key (for signing the update transition)
        const signer = await signerService.createSigner(signingPrivateKeyWif);
        let encryptionPrivateKeyObj: PrivateKey | undefined;
        try {
          // Dash Platform requires a "key proof" signature from each new key being added,
          // so the signer holds both the master key and the new encryption key.
          encryptionPrivateKeyObj = PrivateKey.fromHex(encryptionKeyHex, keyNetwork());
          signer.addKey(encryptionPrivateKeyObj);

          // The last moment a caller can still back out: everything after this may be on chain.
          if (options.cancelled?.()) return { done: { success: false, cancelled: true } };

          try {
            await sdk.identities.update({ identity, addPublicKeys: [newKey], signer });
            return { accepted: base + 1, keyId };
          } catch (error) {
            return { error, base };
          }
        } finally {
          encryptionPrivateKeyObj?.free();
          signer.free();
        }
      };

      let outcome = await attempt(false);
      if ('done' in outcome) return outcome.done;
      // A revision or key id refusal is definite even when its code was lost; of the stale-base refusals only a nonce one may hide a landed update.
      const mayHaveLanded = (error: unknown) => isStaleIdentityBaseRefusal(error) ? isIdentityNonceConflictError(error) : sentWriteOutcomeUnknown(error);
      // Whether the first attempt may have landed, so a refused retry is read back rather than reported.
      let firstUnknown = false;
      // Refused for a base another update had moved past: once more from a fresh read, unless the caller backed out.
      // Platform takes one update per revision, so the retry can't land a second key beside the first.
      if ('error' in outcome && isStaleIdentityBaseRefusal(outcome.error) && !options.cancelled?.()) {
        logger.warn('Adding the encryption key was refused for a stale base; retrying on a fresh read', extractErrorMessage(outcome.error));
        // A nonce refusal says nothing about the revision; a revision or key id refusal says the chain is (most likely) past it.
        const floor = isIdentityNonceConflictError(outcome.error) ? outcome.base : outcome.base + 1;
        const first = outcome.error;
        const retry = await attempt(true, floor).catch((error: unknown) => {
          // Nothing more was sent: the first attempt settles as it would have without a retry.
          logger.warn('The encryption key retry sent nothing', extractErrorMessage(error));
          return null;
        });
        // A retry that stopped before sending (cancelled, refused locally, or another key appeared) answers for
        // itself, unless the first attempt may have landed: then that key is read back below.
        if (retry && 'done' in retry && (retry.done === alreadyHasKey || !mayHaveLanded(first))) return retry.done;
        if (retry && !('done' in retry)) {
          outcome = retry;
          firstUnknown = mayHaveLanded(first);
        }
      }

      if ('on' in outcome || 'accepted' in outcome) {
        // Still under the lock: the next update (any tab) waits for a read at this revision.
        noteProvedIdentityRevision(identityId, 'on' in outcome ? outcome.on : outcome.accepted);
        this.clearCache(identityId);
        return { success: true, keyId: outcome.keyId };
      }
      if (!firstUnknown && !mayHaveLanded(outcome.error)) throw outcome.error;

      // No verdict (a timeout, a result proof that could not be checked during a quorum rotation, or a nonce
      // another update may have taken): the key may be on the identity already, under either attempt's id.
      const found = await this.keyReadBack(identityId, publicKeyBytes, isUsableEncryptionKey);
      if (!found) throw outcome.error;
      logger.warn(`Adding key ${found.keyId} reported "${extractErrorMessage(outcome.error)}" but the identity has it`);
      noteProvedIdentityRevision(identityId, found.revision);
      this.clearCache(identityId);
      return { success: true, keyId: found.keyId };
    } catch (error) {
      logger.error('Error adding encryption key:', error);
      // Extract more detailed error info
      let errorMessage = 'Unknown error';
      if (error instanceof Error) {
        errorMessage = error.message;
        logger.error('Error stack:', error.stack);
        logger.error('Error name:', error.name);
        // Check for WASM error properties
        const wasmError = error as { code?: string; data?: unknown; kind?: string | number };
        if (wasmError.code) logger.error('Error code:', wasmError.code);
        if (wasmError.data) logger.error('Error data:', safeStringify(wasmError.data));
        if (wasmError.kind !== undefined) logger.error('Error kind:', wasmError.kind);
        // Log all enumerable properties
        logger.error('Error properties:', Object.keys(error));
      }
      return {
        success: false,
        error: errorMessage
      };
    }
  }

}

// Singleton instance
export const identityService = new IdentityService();

// Set up periodic cache cleanup
if (typeof window !== 'undefined') {
  setInterval(() => {
    identityService.cleanupCache();
  }, 60000); // Clean up every minute
}
