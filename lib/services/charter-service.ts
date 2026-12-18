/**
 * Standing for election as a moderation team, from the app: the writes the
 * release CLI (scripts/file-release-charters.mjs) makes, one person at a time,
 * signed in this browser with the same shared builders
 * (lib/moderation-charters/transitions.mjs) and checked by the same rules
 * (lib/moderation-charters/rules.mjs):
 *
 * - a leader files `reason`s, a `submittedCharter` (the proposal), and once
 *   the election is open an `electedCharter` (the application, with the 0.5
 *   DASH contest deposit) naming members chosen from the join requests;
 * - a member files a `joinRequest` whose message only the leader can read;
 * - after seating the leader adds and takes off members.
 *
 * Keys. Every charters document is an ordinary document write, signed with
 * an unbound CRITICAL or HIGH authentication key: the session's own raw key
 * when it has one, or a CRITICAL key held for this session (the shared
 * step-up, `lib/auth/critical-key.ts`). A session with neither (a wallet
 * session holds no key that may sign for the charters contract) hands the
 * unsigned create to the wallet (`dashpay://sign`, lib/app-connect/wallet-sign.ts)
 * on App Connect builds, with "Enter a key instead" asking the step-up sheet
 * for the CRITICAL key to sign those same bytes; elsewhere the sheet asks at
 * once. The charter keys join requests are encrypted between are derived
 * (lib/moderation-charters/charter-keys.ts): from the session's messaging key
 * (v2), added through the wallet or a typed MASTER key, else from the MASTER
 * key (v1). Every key typed in lives in this tab's memory only: a charter key
 * until `forgetKeys()` or the end of its sign-in, a CRITICAL key "kept for
 * this tab" in the shared sheet until sign-out (the shared step-up's own rule).
 *
 * Each create is signed once under a known nonce and kept until proved, so
 * "try again" after an uncertain outcome broadcasts the same bytes and can
 * never file a second proposal or pay a second deposit.
 */
import * as secp256k1 from '@noble/secp256k1'
import type { Document as WasmDocument, Identity, IdentityPublicKey } from '@dashevo/wasm-sdk'
import { logger } from '@/lib/logger'
import { keyNetwork } from '@/lib/constants'
import { matchIdentityKey } from '@/lib/crypto/keys'
import { KeyPurpose, SecurityLevel } from '@/lib/crypto/identity-keys'
import { privateKeyToWif } from '@/lib/crypto/wif'
import { base64ToBytes, bytesEqual, bytesToBase64, requireBytes } from '@/lib/bytes'
import { CriticalKeyCancelledError, askForKey, availableCriticalKey, cancelPrompt, criticalKeyFor, criticalKeySession, type KeyPrompt } from '@/lib/auth/critical-key'
import { askWallet, closeWalletSign, walletSignAvailable, walletSignExpiry, walletSignUri, type WalletSignOutcome, type WalletSignPrompt } from '@/lib/app-connect/wallet-sign'
import { isAppConnectBuild, messagingAnchorId } from '@/lib/app-connect/config'
import { currentIdentityId } from '@/lib/auth/active-identity'
import { hasAppConnectSession } from '@/lib/auth/signing-keys'
import { getEncryptionKeyBytes, getPrivateKey } from '@/lib/secure-storage'
import { getConfiguredNetwork } from '@/lib/constants'
import { getPublicKey } from '@/lib/crypto/keys'
import { resolveEncryptionPublicKey } from '@/lib/crypto/encryption-key-lookup'
import { recoveryPhraseOffered } from '@/lib/auth/recovery-phrase'
import { looksLikeRecoveryPhrase } from '@/lib/auth/critical-key-input'
import { phraseCharterKey } from '@/lib/moderation-charters/phrase-charter-key'
import { buildUnsignedDocumentTypeKeyTransition } from './identity-update-builder'
import { NONCE_STORE_ERROR, extractErrorMessage, isAlreadyExistsError, isIdentityNonceConflictError, isStaleIdentityBaseRefusal, sentWriteOutcomeUnknown } from '@/lib/error-utils'
import { sleep } from '@/lib/retry-utils'
import { CHARTERS_CONTRACT_ID, CHARTER_KEYS, isCharterKey, type RewardSplit } from '@/lib/moderation-charters/rules.mjs'
import {
  buildCharterCreate, buildCharterDelete, charterIdBytes, charterKeyInCreation, charterNonceConsumed, charterStepExists, signCharterCreate, signCharterTransition,
  type CharterDocumentType, type SignedCharterCreate,
} from '@/lib/moderation-charters/transitions.mjs'
import { IDENTITY_UPDATE_UNLOCKED, crossTabLocks, withIdentityUpdateLock, withIdentityWriteLock } from '@/lib/identity-write-lock'
import {
  deriveCharterKey, deriveCharterKeyV2, forgetCharterKeys, heldCharterKey, holdCharterKey, keyMatches, matchCharterKey, readPrivateKeyInput, type CharterRole,
} from '@/lib/moderation-charters/charter-keys'
import { CHARTER_UNCERTAIN_MESSAGE, CharterActionError, charterActionError, isStatelessRefusal, type CharterAction } from '@/lib/moderation-charters/refusals'
import type { CreateFees } from '@/lib/moderation-charters/costs'
import { getEvoSdk } from './evo-sdk-service'
import { chosenNonceWrites } from './chosen-nonce-writes'
import { WRITE_PRECONDITION_FAILED, allocateNonce, awaitNonce, releaseNonce, reserveNonce, withSdkSignedWrite, type PendingTransition } from './identity-nonce'
import { stateTransitionService } from './state-transition-service'
import { base58ToBytes, documentToPlainObject, identifierToBase58 } from './sdk-helpers'
import { toProposal, toReason, type CharterProposal, type CharterReason } from './moderation-election-service'
import { STALE_IDENTITY_ERROR, identityForUpdate, identityService, noteProvedIdentityRevision } from './identity-service'
import { networkPlatformVersion } from '@/lib/platform-version.mjs'

/** A join request as the leader's list shows it (its message is read separately). */
export interface JoinRequest {
  id: string
  ownerId: string
  createdAt: number | null
}

/** A team change after seating: the document and the member it names. */
export interface TeamRecord {
  id: string
  memberId: string
}

const PROOF_ATTEMPTS = 12
const PROOF_PAUSE_MS = 5000
const CHARTER_KEY_TAKEN = 'A charter key was just added to this account from somewhere else. Try again to unlock it.'
const WALLET_KEY_MAY_STILL_ADD = 'Your wallet can still add your charter key for up to an hour. Approve it there, then try again here.'
const PAGE = 100
/** At most this many pages of join requests or reasons are read (10,000 documents). */
const MAX_PAGES = 100

/** What was typed, as a WIF; the bytes read from it are zeroed. */
const asWif = (input: string) => {
  const bytes = readPrivateKeyInput(input)
  try {
    return privateKeyToWif(bytes, keyNetwork())
  } finally {
    bytes.fill(0)
  }
}
const keyData = (key: IdentityPublicKey) => requireBytes(key.data, 'identity key data')
const keyInputError = (error: unknown) => (error instanceof Error ? error.message : 'That key could not be read.')
/** The documents a query returned, without the holes the SDK leaves for absent ones. */
const presentDocs = (docs: Map<unknown, WasmDocument | null | undefined>) => [...docs.values()].filter((doc): doc is WasmDocument => !!doc)

async function wasmModule() {
  // getEvoSdk initialised this same glue; never compile the wasm a second time.
  return import('@dashevo/wasm-sdk')
}

/** The identity, read fresh (keys change as charter keys are added). */
async function fetchIdentity(identityId: string) {
  const sdk = await getEvoSdk()
  const identity = await sdk.identities.fetch(identityId)
  if (!identity) throw new CharterActionError("Your account couldn't be read. Try again in a moment.", 'refused')
  return identity
}

/**
 * A create that may still land, with the nonce reservation that keeps others
 * off its nonce. `unsigned`: handed to the wallet (`dashpay://sign`) with its
 * signature empty, so this browser never broadcasts it; the wallet may sign
 * it, or a key typed in later signs these same bytes.
 */
interface PendingCreate {
  signed: SignedCharterCreate
  fingerprint: string
  reservation: PendingTransition
  unsigned?: true
  /** With `unsigned`: when the last request shown for it stops being signable (Unix seconds). */
  walletUntil?: number
}

/**
 * Signed creates live in localStorage, the one source of truth for every tab
 * and every deployment of this origin (the signed bytes are what goes on the
 * wire, nothing secret): a reload or another tab resends and proves the same
 * transition instead of signing a second one under a new nonce. Keyed like the
 * nonce store, by owner, contract and slot, and not scoped by base path or
 * storage epoch: the charters contract is the same for every deployment.
 */
const PENDING_PREFIX = `yappr:charter-pending:${CHARTERS_CONTRACT_ID}:`

const MAY_STILL_LAND = 'Your last try may still go through. Check again in a minute before changing anything.'
const APPLICATION_MAY_STILL_LAND = 'Your application may still go through. Check the election on this page before applying again.'
const EARLIER_VERSION_FILED = 'An earlier version of this was filed, not the one you just sent. Refresh to see it.'
const STILL_SENDING = 'Your last try is still being sent. Wait for it before changing anything.'
const WALLET_MAY_STILL_SIGN = 'Your wallet can still approve this for up to an hour. Approve it there, or try again here to show the request again.'
const WALLET_APPLICATION_MAY_STILL_SIGN = 'Your wallet can still approve this application for up to an hour. Approve it there, or check the election here before applying again.'

/** Documents an owner holds at most one of per slot: a late copy of a wallet request let go is refused as a duplicate. */
const UNIQUE_PER_OWNER: ReadonlySet<CharterDocumentType> = new Set(['reason', 'joinRequest', 'addedModerator', 'removedModerator'])
/** How long after its request stopped being signable a wallet request may still land (the wallet resending what it signed). */
const WALLET_GRACE_MS = 10 * 60_000

/** Whether writes this browser can't sign go to the wallet first (App Connect builds with the wallet sheet mounted). */
const walletOffered = () => isAppConnectBuild() && walletSignAvailable()

const WALLET_TITLES: Record<CharterAction, string> = {
  reason: 'Approve the reason in your wallet',
  proposal: 'Approve the proposal in your wallet',
  join: 'Approve your join request in your wallet',
  application: 'Approve the application in your wallet',
  'add-member': 'Approve adding the member in your wallet',
  'remove-member': 'Approve taking the member off in your wallet',
  'undo-team-change': 'Approve the change in your wallet',
  'charter-key': 'Approve your charter key in your wallet',
}

/** What the wallet sheet says the wallet is asked to approve. */
function walletWhy(action: CharterAction): string {
  if (action === 'application') {
    return 'Your wallet signs the application with your account\'s own key. It pays the 0.5 DASH contest deposit from your credits, which is not refunded.'
  }
  if (action === 'charter-key') {
    return 'Your wallet adds your charter key to your account, signed with your MASTER key. The charter key can only encrypt or read join messages.'
  }
  return 'Your wallet signs this moderation team document with your account\'s own key and sends it. Nothing is typed into Yappr.'
}

/**
 * The session's messaging private key (the caller zeroes it) when it is the
 * identity's current anchor-bound ENCRYPTION key, read fresh: the only source
 * a new v2 charter key is made from. Null otherwise, or when the read fails.
 */
async function currentMessagingKey(identityId: string): Promise<Uint8Array | null> {
  const bytes = getEncryptionKeyBytes(identityId)
  if (!bytes) return null
  const current = await resolveEncryptionPublicKey(identityId, async () => null).catch(() => null)
  if (current && bytesEqual(current, getPublicKey(bytes))) return bytes
  bytes.fill(0)
  return null
}

/** A key that signs charters documents here, with the identity key it is. */
type SigningKey = { wif: string; identityKey: IdentityPublicKey }

/** The session's own raw key when it is an unbound CRITICAL or HIGH authentication key; never a wallet session's. */
function sessionRawKey(identityId: string, publicKeys: IdentityPublicKey[]): SigningKey | null {
  // A wallet session must not reach past its grant to a raw key left in storage.
  const raw = hasAppConnectSession(identityId) ? null : getPrivateKey(identityId)?.trim()
  if (!raw) return null
  const result = matchIdentityKey(raw, publicKeys, {
    network: keyNetwork(), purpose: KeyPurpose.AUTHENTICATION, allowedSecurityLevels: [SecurityLevel.CRITICAL, SecurityLevel.HIGH],
  })
  return result.ok && signingKeyProblem(result, result.key) === null ? { wif: raw, identityKey: result.key } : null
}

/** The role's newest charter key on the identity, the one `charterKey` uses. */
function latestCharterKey(keys: IdentityPublicKey[], role: CharterRole): IdentityPublicKey | undefined {
  const { purpose, documentType } = CHARTER_KEYS[role]
  return keys.filter((key) => isCharterKey(key, purpose, documentType)).sort((a, b) => b.keyId - a.keyId)[0]
}

/** Signs the unsigned transition `bytes` as they are with `signing`. */
function signWith(w: Awaited<ReturnType<typeof wasmModule>>, bytes: Uint8Array, signing: SigningKey) {
  const privateKey = w.PrivateKey.fromWIF(signing.wif)
  try {
    return signCharterTransition(w, bytes, privateKey, signing.identityKey)
  } finally {
    privateKey.free()
  }
}

/** Records on the stored wallet request (only while storage still holds it) when the request just shown stops being signable. */
function noteWalletExpiry(key: string, entry: PendingCreate, until: number): void {
  entry.walletUntil = Math.max(entry.walletUntil ?? 0, until)
  try {
    // Only over the same wallet request: never over a copy another tab has signed since, which it must keep resending.
    const stored = loadSlot(key)
    if (stored && !isLanded(stored) && stored.unsigned && stored.reservation.id === entry.reservation.id && bytesEqual(stored.signed.bytes, entry.signed.bytes)) {
      savePendingCreate(key, { ...stored, walletUntil: Math.max(stored.walletUntil ?? 0, until) })
    }
  } catch {
    // Unreadable: the entry stays as it was, and is let go later (or never, which only keeps the slot).
  }
}

/** Whether the entry was stored: when it was not, nothing may be broadcast. */
function savePendingCreate(key: string, entry: PendingCreate): boolean {
  try {
    const { signed, fingerprint, reservation, unsigned, walletUntil } = entry
    localStorage.setItem(PENDING_PREFIX + key, JSON.stringify({
      signed: { ...signed, bytes: bytesToBase64(signed.bytes) },
      fingerprint,
      reservation: { id: reservation.id, nonce: String(reservation.nonce), expiresAt: reservation.expiresAt, scope: reservation.scope },
      ...(unsigned ? { unsigned, walletUntil } : {}),
    }))
    return true
  } catch (error) {
    logger.warn('charters: a signed create could not be stored; not sending it', extractErrorMessage(error))
    return false
  }
}

/**
 * What a slot holds once its create is proved landed, in place of the signed
 * create: a retry from any tab, whose own read may still lag, answers from it
 * (filed, or filed in an earlier version) and signs nothing. For
 * {@link LANDED_TRUSTED_MS} it is trusted as is; after that a retry saying the
 * same thing is answered only once the document is proved still there, and a
 * write saying something else is a new one. A proposal's marker for the same
 * contents stays authoritative at any age: proposals can never be deleted, so
 * an absence read (which may be stale) never reopens one.
 */
interface LandedCreate {
  landed: string
  fingerprint: string
  at: number
}

const LANDED_TRUSTED_MS = 15 * 60_000

const isRecent = (marker: LandedCreate) => {
  const age = Date.now() - marker.at
  return age >= 0 && age < LANDED_TRUSTED_MS
}

type StoredSlot = PendingCreate | LandedCreate

const isLanded = (stored: StoredSlot): stored is LandedCreate => 'landed' in stored

/** Replaces the slot's stored create with its landed marker, only while storage still holds `entry`. */
function markLanded(key: string, entry: PendingCreate): void {
  try {
    if (storedReservationId(key) !== entry.reservation.id) return
    const marker: LandedCreate = { landed: entry.signed.id, fingerprint: entry.fingerprint, at: Date.now() }
    localStorage.setItem(PENDING_PREFIX + key, JSON.stringify(marker))
  } catch (error) {
    // The create landed either way: the signed entry stays, and a later retry proves it again.
    logger.warn('charters: a landed create could not be marked; keeping its signed entry', extractErrorMessage(error))
  }
}

/** The reservation id of the signed create the slot holds now, if any (throws when storage or the value can't be read). */
function storedReservationId(key: string): unknown {
  const raw = localStorage.getItem(PENDING_PREFIX + key)
  return raw === null ? undefined : (JSON.parse(raw) as { reservation?: { id?: unknown } }).reservation?.id
}

/**
 * What the slot holds: a signed create, a landed marker, or null for nothing.
 * A stored value that cannot be read may still be a transition that lands, so
 * it never reads as "none": the write stops as uncertain instead of signing
 * another.
 */
function loadSlot(key: string): StoredSlot | null {
  let raw: string | null
  try {
    raw = localStorage.getItem(PENDING_PREFIX + key)
  } catch {
    // Storage blocked: nothing can have been stored, and nothing will be sent (savePendingCreate fails).
    return null
  }
  if (raw === null) return null
  try {
    const saved = JSON.parse(raw) as {
      signed: Omit<SignedCharterCreate, 'bytes'> & { bytes: string }
      fingerprint: string
      reservation: { id: string; nonce: string; expiresAt: number | null; scope?: string }
      unsigned?: unknown
      walletUntil?: unknown
    } | LandedCreate
    if ('landed' in saved) {
      if (typeof saved.landed !== 'string' || typeof saved.fingerprint !== 'string' || typeof saved.at !== 'number') throw new Error('unexpected shape')
      return saved
    }
    if (typeof saved.signed?.id !== 'string' || typeof saved.signed.nonce !== 'string' || typeof saved.signed.bytes !== 'string'
      || typeof saved.fingerprint !== 'string' || typeof saved.reservation?.id !== 'string') throw new Error('unexpected shape')
    return {
      signed: { ...saved.signed, bytes: base64ToBytes(saved.signed.bytes) },
      fingerprint: saved.fingerprint,
      reservation: { ...saved.reservation, nonce: BigInt(saved.reservation.nonce) },
      // Read as unsigned whatever else it says, so these bytes are never broadcast as they are.
      ...(saved.unsigned === undefined ? {} : { unsigned: true as const, walletUntil: typeof saved.walletUntil === 'number' ? saved.walletUntil : undefined }),
    }
  } catch (error) {
    logger.warn('charters: a stored create could not be read; not signing another', extractErrorMessage(error))
    throw new CharterActionError(MAY_STILL_LAND, 'uncertain')
  }
}

/** Removes the slot's stored create only while it is still `entry` (another tab may have replaced it). */
function forgetPendingCreate(key: string, entry: PendingCreate): void {
  try {
    if (storedReservationId(key) === entry.reservation.id) localStorage.removeItem(PENDING_PREFIX + key)
  } catch {
    // Storage blocked or the value unreadable: leave it, the next write stops on it.
  }
}

/** Whether the slot holds a signed create that may still go through (an unreadable value may). */
function hasPendingCreate(key: string): boolean {
  try {
    const stored = loadSlot(key)
    return stored !== null && !isLanded(stored)
  } catch {
    // Unreadable: it may still go through, which is what this asks.
    return true
  }
}

/** Frees a slot on the owner's deliberate say-so, its nonce kept as spent. */
async function abandonSlot(ownerId: string, key: string): Promise<void> {
  await withIdentityWriteLock(ownerId, CHARTERS_CONTRACT_ID, async () => {
    let stored: StoredSlot | null = null
    try {
      stored = loadSlot(key)
    } catch {
      // Unreadable: drop the raw value below all the same.
    }
    try {
      localStorage.removeItem(PENDING_PREFIX + key)
    } catch {
      // Storage blocked: nothing was stored there.
    }
    // Its nonce may still execute: counting it spent raises the floor past it (the safe direction), so nothing new reuses it.
    if (stored && !isLanded(stored)) releaseNonce(ownerId, CHARTERS_CONTRACT_ID, stored.reservation, BigInt(stored.signed.nonce))
  })
}

type MatchResult = ReturnType<typeof matchIdentityKey<IdentityPublicKey>>

/** Why a typed key can't sign charters documents, in words; null when it can. */
function signingKeyProblem(result: MatchResult, key: IdentityPublicKey | null): string | null {
  if (result.ok) return key && (key as { contractBounds?: unknown }).contractBounds ? 'That key only signs for another contract. Use your CRITICAL or HIGH key.' : null
  if (result.reason === 'rejected' && result.match.securityLevel === SecurityLevel.MASTER) {
    return "That's your MASTER key. Charter documents are signed with your CRITICAL or HIGH key."
  }
  if (result.reason === 'rejected') return "That key can't sign documents. Use your CRITICAL or HIGH key."
  return "That key isn't one of this account's keys."
}

/**
 * The session an action began in: this page's key generation (bumped by
 * `endActions` when the view that began it is left, and by `forgetKeys` when
 * the page is) and the sign-in it ran under (the auth
 * controller's epoch, moved by every sign-in and sign-out, and the identity).
 * A write checks it right before each step that signs, sends or asks for a
 * key, so leaving the page or signing out stops whatever it has not yet done.
 */
export interface CharterSession {
  generation: number
  epoch: number
  identityId: string | null
}

class CharterService {
  /** The write each slot has under way, so a second click joins it instead of signing again. */
  private inFlight = new Map<string, { fingerprint: string; work: Promise<string> }>()
  /** Bumped by `endActions` (and so `forgetKeys`): an action begun in an earlier generation goes no further. */
  private generation = 0
  /** Bumped by `forgetKeys` alone: a charter key unlocked or added across it is not kept. */
  private keysGeneration = 0
  /** The MASTER-key prompt this service has open on the shared sheet, so `endActions` can close it. */
  private openPrompt: KeyPrompt | null = null
  /** The wallet request this service has open on the wallet sheet, so `endActions` can close it. */
  private openWalletPrompt: WalletSignPrompt | null = null

  /**
   * The current session, to pass to each write of a multi-write action (key
   * setup, reasons, then the proposal): once `endActions` runs, every later
   * write of that action is refused unsigned, not only the one under way.
   */
  session(): CharterSession {
    return { generation: this.generation, epoch: criticalKeySession(), identityId: currentIdentityId() }
  }

  /**
   * Whether `session` still holds for `ownerId`'s write: this page has not
   * forgotten its keys, the sign-in it began in (auth epoch and identity) is
   * still the one, so a sign-out ends it at once, before its key cleanup is
   * done, and that sign-in is `ownerId`'s (a session never signs, sends or
   * asks a key for another account).
   */
  private isLive(session: CharterSession, ownerId: string): boolean {
    return session.generation === this.generation && this.signInHolds(session, ownerId)
  }

  /** Whether the sign-in `session` began in is still `ownerId`'s, whatever view of the page is showing. */
  private signInHolds(session: CharterSession, ownerId: string): boolean {
    return session.epoch === criticalKeySession() && session.identityId === ownerId && currentIdentityId() === ownerId
  }


  /**
   * Stops every charters action under way, keeping the keys this tab holds (on moving to another view of the
   * page: a proposal, the start form, another contract's tab). Nothing begun before it signs, sends or asks again.
   */
  endActions(): void {
    this.generation++
    // The prompts this service opened close with the view that asked (the sheet is app-wide): its MASTER-key
    // prompt, and a CRITICAL-key request for charters, which only this service makes and every waiter on
    // which the bump above has just ended.
    const open = this.openPrompt
    cancelPrompt((request) => (open !== null && request.prompt === open) || (!request.prompt && request.use === 'charter'))
    const wallet = this.openWalletPrompt
    if (wallet) closeWalletSign((prompt) => prompt === wallet)
  }

  /** Drops every key this tab was given for charters (on leaving the page, signing out or switching account). */
  forgetKeys(): void {
    this.keysGeneration++
    this.endActions()
    forgetCharterKeys()
  }

  // ---- reads ------------------------------------------------------------------

  async getProposal(id: string): Promise<CharterProposal | null> {
    // A link with a mangled id names no proposal; it is not a failed read.
    if (base58ToBytes(id)?.length !== 32) return null
    const sdk = await getEvoSdk()
    const doc = await sdk.moderationCharters.submittedCharter(id)
    if (!doc) return null
    try {
      return toProposal(documentToPlainObject(doc))
    } finally {
      doc.free()
    }
  }

  /** The reasons `ownerId` filed, by code (any proposal of theirs may list them). */
  async ownReasons(ownerId: string): Promise<CharterReason[]> {
    const sdk = await getEvoSdk()
    const docs = await sdk.documents.query({ dataContractId: CHARTERS_CONTRACT_ID, documentTypeName: 'reason',
      where: [['$ownerId', '==', ownerId]], orderBy: [['code', 'asc']], limit: PAGE })
    return presentDocs(docs).map((doc) => toReason(documentToPlainObject(doc)))
  }

  /** Every join request for a proposal, in the order of their owners' ids. */
  async joinRequests(submittedCharterId: string): Promise<JoinRequest[]> {
    const requests: JoinRequest[] = []
    await this.eachJoinRequest(submittedCharterId, (doc) => {
      const data = documentToPlainObject(doc)
      requests.push({ id: identifierToBase58(data.$id) ?? '', ownerId: identifierToBase58(data.$ownerId) ?? '', createdAt: Number(data.$createdAt ?? NaN) || null })
    })
    return requests
  }

  private async eachJoinRequest(submittedCharterId: string, visit: (doc: WasmDocument) => Promise<void> | void): Promise<void> {
    const sdk = await getEvoSdk()
    let startAfter: string | undefined
    for (let page = 0; page < MAX_PAGES; page++) {
      const docs = presentDocs(await sdk.moderationCharters.joinRequests({ submittedCharterId, limit: PAGE, ...(startAfter ? { startAfter } : {}) }))
      for (const doc of docs) {
        try {
          await visit(doc)
        } finally {
          startAfter = doc.id.toBase58()
          doc.free()
        }
      }
      if (docs.length < PAGE) return
    }
  }

  /**
   * The messages of a proposal's join requests, decrypted with the leader's
   * charter key (asked for when this tab does not hold it): by request id,
   * null where a message could not be read. Nothing decrypted is returned
   * once `session` (the leader's, by default this one) has ended.
   */
  async readJoinMessages(submittedCharterId: string, leaderId: string, { session }: { session?: CharterSession } = {}): Promise<Map<string, string | null>> {
    const generation = session ?? this.session()
    const leaderKey = await this.charterKey(leaderId, 'leader', { create: false, session: generation })
    const sdk = await getEvoSdk()
    const { PrivateKey } = await wasmModule()
    const contract = await sdk.contracts.fetch(CHARTERS_CONTRACT_ID)
    if (!contract) throw new CharterActionError("The join requests couldn't be read. Try again in a moment.", 'refused')
    const recipientPrivateKey = PrivateKey.fromWIF(privateKeyToWif(leaderKey, keyNetwork()))
    const messages = new Map<string, string | null>()
    try {
      await this.eachJoinRequest(submittedCharterId, async (doc) => {
        const id = doc.id.toBase58()
        try {
          const data = documentToPlainObject(doc)
          const member = await sdk.identities.fetch(doc.ownerId.toBase58())
          const senderKey = member?.getPublicKeyById(Number(data.senderKeyId))
          if (!senderKey) throw new Error('the sender key is missing')
          const bytes = await sdk.encryptedFor.decrypt({ dataContract: contract, document: doc, property: 'encryptedMessage', recipientPrivateKey, senderKey })
          messages.set(id, new TextDecoder('utf-8', { fatal: true }).decode(bytes))
        } catch (error) {
          logger.warn('charters: a join message could not be read', extractErrorMessage(error))
          messages.set(id, null)
        }
      })
    } finally {
      contract.free()
      recipientPrivateKey.free()
      leaderKey.fill(0)
    }
    // Signed out or switched account while decrypting: the plaintext is dropped, never handed on.
    if (!this.isLive(generation, leaderId)) {
      messages.clear()
      this.assertSameSession(generation, leaderId)
    }
    return messages
  }

  /** The additions or removals the seated leader made, as they stand now. */
  async teamRecords(type: 'addedModerator' | 'removedModerator', electedCharterId: string): Promise<TeamRecord[]> {
    const sdk = await getEvoSdk()
    const docs = await sdk.documents.query({ dataContractId: CHARTERS_CONTRACT_ID, documentTypeName: type,
      where: [['electedCharterId', '==', electedCharterId]], orderBy: [['memberId', 'asc']], limit: PAGE })
    return presentDocs(docs).map((doc) => {
      const data = documentToPlainObject(doc)
      return { id: identifierToBase58(data.$id) ?? '', memberId: identifierToBase58(data.memberId) ?? '' }
    })
  }

  /** The members who asked to leave and are still on the team. */
  async pendingResignations(electedCharterId: string): Promise<string[]> {
    const sdk = await getEvoSdk()
    const docs = await sdk.moderationCharters.pendingResignationRequests(electedCharterId)
    return docs.map((doc) => {
      try {
        return doc.ownerId.toBase58()
      } finally {
        doc.free()
      }
    })
  }

  /** The identity's credit balance, read fresh; null when it can't be read. */
  async balance(identityId: string): Promise<bigint | null> {
    try {
      const sdk = await getEvoSdk()
      const balance = await sdk.identities.balance(identityId)
      return balance === undefined || balance === null ? null : BigInt(balance)
    } catch (error) {
      logger.warn('charters: balance read failed', extractErrorMessage(error))
      return null
    }
  }

  /**
   * What one create of each charters type costs (fees only, deposit apart),
   * priced offline from the proved charters contract for a write of this
   * shape: `descriptionBytes`, `reasons` and `members` size the variable fields.
   */
  async createFees(shape: { descriptionBytes: number; reasons: number; members: number }): Promise<CreateFees> {
    const sdk = await getEvoSdk()
    const w = await wasmModule()
    const contract = await sdk.contracts.fetch(CHARTERS_CONTRACT_ID)
    if (!contract) throw new Error('the charters contract could not be read')
    try {
      const fee = (type: keyof CreateFees, fields: Record<string, { present?: boolean; length?: number }> = {}) => {
        const cost = w.documentCreateCost(contract, type, { fields }, networkPlatformVersion(w.PlatformVersion, sdk))
        return BigInt(cost.storage.credits.newValues) + BigInt(cost.processingCredits.newValues)
      }
      return {
        reason: fee('reason', { description: { length: 200 } }),
        submittedCharter: fee('submittedCharter', { description: { length: Math.max(1, shape.descriptionBytes) }, reasons: { length: shape.reasons } }),
        joinRequest: fee('joinRequest', { encryptedMessage: { length: 160 } }),
        electedCharter: fee('electedCharter', { members: { length: shape.members } }),
        addedModerator: fee('addedModerator'),
        removedModerator: fee('removedModerator'),
      }
    } finally {
      contract.free()
    }
  }

  /** Whether the identity already holds its charter key of `role` (so setting it up costs nothing). */
  async hasCharterKey(identityId: string, role: CharterRole): Promise<boolean> {
    const identity = await fetchIdentity(identityId)
    const { purpose, documentType } = CHARTER_KEYS[role]
    return identity.publicKeys.some((key) => isCharterKey(key, purpose, documentType))
  }

  // ---- keys -------------------------------------------------------------------

  /**
   * A key that may sign charters documents for `identityId`: the session's
   * own raw key when it is an unbound CRITICAL or HIGH authentication key,
   * else the account's CRITICAL key from the shared step-up (one held for this
   * sign-in, or asked for with its sheet), bound to `generation`'s sign-in.
   */
  private async signingKey(identityId: string, generation: CharterSession = this.session()): Promise<SigningKey> {
    const identity = await fetchIdentity(identityId)
    // An action cancelled meanwhile asks for nothing, and keeps nothing typed for it.
    this.assertSameSession(generation, identityId)
    const raw = sessionRawKey(identityId, identity.publicKeys)
    if (raw) return raw
    // A key bound to another contract can't sign charters ('charter' use): a held one is passed over for the
    // sheet, which refuses one typed in before it closes.
    const critical = await criticalKeyFor(identityId, identity.publicKeys, 'charter', null, generation.epoch)
    this.assertSameSession(generation, identityId)
    return { wif: critical.wif, identityKey: critical.key }
  }

  /**
   * The key that signs a new charters create in this browser without asking
   * ({@link signingKey}'s first two choices), or null when the write goes to
   * the wallet instead: a session with no such key on an App Connect build.
   * Elsewhere (no wallet sheet, a legacy build) the shared step-up asks.
   */
  private async localSigningKey(identityId: string, generation: CharterSession): Promise<SigningKey | null> {
    if (!walletOffered()) return this.signingKey(identityId, generation)
    const identity = await fetchIdentity(identityId)
    this.assertSameSession(generation, identityId)
    const raw = sessionRawKey(identityId, identity.publicKeys)
    if (raw) return raw
    const held = availableCriticalKey(identityId, identity.publicKeys, 'charter', null)
    return held ? { wif: held.wif, identityKey: held.key } : null
  }

  /**
   * Hands the unsigned create `entry` (stored under `key`) to the wallet and
   * waits on the wallet sheet: resolves to the document id once it is proved
   * landed, or, when a key is typed in instead, to the same transition signed
   * with it and sent (the wallet's copy and this one share a nonce and an id,
   * so at most one lands). Closing the sheet leaves the request signable, so
   * the entry stays and the write is reported as one that may still go
   * through; trying again shows the same request.
   */
  private async approveInWallet(
    action: CharterAction,
    key: string,
    entry: PendingCreate,
    generation: CharterSession,
    io: {
      lock: <T>(work: () => Promise<T>) => Promise<T>
      exists: (signed: SignedCharterCreate) => Promise<boolean | null>
      send: (entry: PendingCreate, fresh: boolean) => Promise<PendingCreate>
    },
  ): Promise<string | PendingCreate> {
    const { owner: ownerId, type } = entry.signed
    const prompt: WalletSignPrompt = {
      title: WALLET_TITLES[action],
      why: walletWhy(action),
      uri: async () => {
        const until = walletSignExpiry()
        noteWalletExpiry(key, entry, until)
        return walletSignUri(entry.signed.bytes, until)
      },
      check: async () => (await io.exists(entry.signed) === true ? 'landed' : 'pending'),
      fallback: 'Enter a key instead',
    }
    const outcome = await this.askInWallet(ownerId, prompt, generation)
    if (outcome === 'landed') return io.lock(async () => this.proved(ownerId, key, entry))
    if (outcome !== 'fallback') {
      throw new CharterActionError(type === 'electedCharter' ? WALLET_APPLICATION_MAY_STILL_SIGN : WALLET_MAY_STILL_SIGN, 'uncertain')
    }
    const signing = await this.signingKey(ownerId, generation)
    const w = await wasmModule()
    return io.lock(async () => {
      this.assertSameSession(generation, ownerId)
      // Another tab may have settled or replaced the slot meanwhile; only this very request is signed here.
      const stored = loadSlot(key)
      if (stored && isLanded(stored) && stored.landed === entry.signed.id) return stored.landed
      if (!stored || isLanded(stored) || stored.reservation.id !== entry.reservation.id || (stored.unsigned && !bytesEqual(stored.signed.bytes, entry.signed.bytes))) {
        throw new CharterActionError(MAY_STILL_LAND, 'uncertain')
      }
      if (await io.exists(entry.signed) === true) return this.proved(ownerId, key, entry)
      // Another tab signed this same request with a key typed in there: resend its bytes, never sign a second copy.
      if (!stored.unsigned) return io.send(stored, false)
      const signed: PendingCreate = { signed: { ...entry.signed, ...signWith(w, entry.signed.bytes, signing) }, fingerprint: entry.fingerprint, reservation: entry.reservation }
      // Stored before the broadcast: a reload resends these bytes. The wallet's request stays signable either way.
      if (!savePendingCreate(key, signed)) throw new CharterActionError(NONCE_STORE_ERROR, 'refused')
      return io.send(signed, true)
    })
  }

  /** The page forgot its keys, or the sign-in it began in ended (sign-out, a switch of account) meanwhile: stop. */
  private assertSameSession(generation: CharterSession, ownerId: string): void {
    if (!this.isLive(generation, ownerId)) throw new CharterActionError('Nothing was sent.', 'cancelled')
  }

  /**
   * The identity's charter key of `role`, as private key bytes (the caller
   * zeroes them), in this order (lib/moderation-charters/charter-keys.ts):
   *
   * 1. the one this tab holds for this sign-in;
   * 2. v2 from the session's messaging key, when it is the key on chain (no prompt);
   * 3. with `create` and none of the role on chain: v2 from the session's
   *    messaging key once it is the identity's current anchor key, added in
   *    an IdentityUpdate the wallet signs (`dashpay://sign`) or a MASTER key
   *    typed in signs; without such a messaging key, v1 from the MASTER key
   *    typed in, which also signs the update;
   * 4. otherwise the sheet asks for what it was made from: the recovery
   *    phrase (where this build takes one), the messaging or MASTER key, or
   *    the charter key itself.
   */
  async charterKey(identityId: string, role: CharterRole, { create, session }: { create: boolean; session?: CharterSession }): Promise<Uint8Array> {
    const generation = session ?? this.session()
    const keysGeneration = this.keysGeneration
    this.assertSameSession(generation, identityId)
    const identity = await fetchIdentity(identityId)
    // Cancelled while the identity was read: the old account's keys are never asked for.
    this.assertSameSession(generation, identityId)
    const onChain = latestCharterKey(identity.publicKeys, role) ?? null
    const onChainData = onChain ? keyData(onChain) : null
    const held = heldCharterKey(identityId, role)
    if (held && onChainData && keyMatches(held, onChainData)) return held
    held?.fill(0)
    /** Now on the account: kept for the sign-in it was found or added in while this page lasts, even when the view that asked has moved on. */
    const keep = (key: Uint8Array): Uint8Array => {
      try {
        if (this.keysGeneration === keysGeneration && this.signInHolds(generation, identityId)) holdCharterKey(identityId, role, key)
        this.assertSameSession(generation, identityId)
        return key
      } catch (error) {
        key.fill(0)
        throw error
      }
    }
    const anchorId = messagingAnchorId()
    if (onChainData && anchorId) {
      const messaging = getEncryptionKeyBytes(identityId)
      if (messaging) {
        const derived = deriveCharterKeyV2(messaging, identityId, anchorId, role)
        messaging.fill(0)
        if (keyMatches(derived, onChainData)) return keep(derived)
        derived.fill(0)
      }
    }
    if (!onChain && !create) {
      throw new CharterActionError(role === 'leader' ? "This account has no charter key, so join messages can't be read here." : 'Set up your charter key first.', 'refused')
    }
    if (!onChain) {
      if (!crossTabLocks()) throw new CharterActionError(IDENTITY_UPDATE_UNLOCKED, 'refused')
      return keep(await this.createCharterKey(identityId, role, identity, generation))
    }
    const phraseOffered = recoveryPhraseOffered(getConfiguredNetwork())
    const prompt: KeyPrompt = {
      title: 'Unlock your charter key',
      why: (role === 'leader' ? 'Join messages are encrypted to your charter key.' : 'Your join message is encrypted with your charter key.')
        + (phraseOffered
          ? " Enter your wallet's recovery phrase, the messaging key or MASTER key your charter key was made from, or the charter key itself."
          : ' Enter the messaging key or MASTER key your charter key was made from, or the charter key itself.')
        + ' It stays in this tab only.',
      label: phraseOffered ? 'Recovery phrase or key' : 'Key',
      check: async (typed) => {
        try {
          const unlocked = await this.unlockTyped(typed, identityId, role, onChainData as Uint8Array)
          if (unlocked) {
            unlocked.fill(0)
            return null
          }
          return "That doesn't unlock this account's charter key."
        } catch (error) {
          return keyInputError(error)
        }
      },
    }
    const input = await this.askWithPrompt(identityId, prompt, generation)
    const key = await this.unlockTyped(input, identityId, role, onChainData as Uint8Array)
    if (!key) throw new CharterActionError("That key doesn't fit this account.", 'refused')
    return keep(key)
  }

  /** Asks the wallet sheet with `prompt`, which `endActions` closes. */
  private async askInWallet(identityId: string, prompt: WalletSignPrompt, generation: CharterSession): Promise<WalletSignOutcome> {
    this.openWalletPrompt = prompt
    try {
      return await askWallet(identityId, prompt, generation.epoch)
    } finally {
      if (this.openWalletPrompt === prompt) this.openWalletPrompt = null
    }
  }

  /** Asks the shared sheet with `prompt`, which `endActions` closes; resolves to what its check accepted. */
  private async askWithPrompt(identityId: string, prompt: KeyPrompt, generation: CharterSession): Promise<string> {
    this.openPrompt = prompt
    let input: string
    try {
      input = await askForKey(identityId, prompt, generation.epoch)
    } finally {
      if (this.openPrompt === prompt) this.openPrompt = null
    }
    this.assertSameSession(generation, identityId)
    return input
  }

  /**
   * The charter key matching `onChainData` that `typed` gives, or null: the
   * charter key itself (or the CLI key file), a messaging key (v2), a MASTER
   * key, rotated out or not (v1), or, where this build takes one, a recovery
   * phrase (each messaging key it holds for the anchor, and its MASTER key).
   */
  private async unlockTyped(typed: string, identityId: string, role: CharterRole, onChainData: Uint8Array): Promise<Uint8Array | null> {
    const anchorId = messagingAnchorId()
    if (looksLikeRecoveryPhrase(typed)) {
      if (!recoveryPhraseOffered(getConfiguredNetwork())) throw new Error('Paste a key instead.')
      // Read through identityService: the candidate walk compares numeric purposes.
      const info = await identityService.getIdentity(identityId, { fresh: true })
      if (!info) throw new Error("Your account couldn't be read. Try again in a moment.")
      return phraseCharterKey(typed, { identityId, anchorId, role, identityKeys: info.publicKeys, onChainData })
    }
    const bytes = readPrivateKeyInput(typed)
    try {
      return matchCharterKey(bytes, { identityId, anchorId, role, onChainData })
    } finally {
      bytes.fill(0)
    }
  }

  /**
   * Adds the identity's first charter key of `role` and returns its private
   * key (step 3 of {@link charterKey}).
   */
  private async createCharterKey(identityId: string, role: CharterRole, identity: Identity, generation: CharterSession): Promise<Uint8Array> {
    const anchorId = messagingAnchorId()
    const messaging = anchorId ? await currentMessagingKey(identityId) : null
    const isMaster = (wif: string) => matchIdentityKey(wif, identity.publicKeys, {
      network: keyNetwork(), purpose: KeyPurpose.AUTHENTICATION, allowedSecurityLevels: [SecurityLevel.MASTER],
    }).ok
    const askMaster = (why: string) => this.askWithPrompt(identityId, {
      title: 'Set up your charter key',
      why,
      label: 'MASTER key',
      check: async (typed) => {
        try {
          return isMaster(asWif(typed)) ? null : "That isn't this account's MASTER key."
        } catch (error) {
          return keyInputError(error)
        }
      },
    }, generation)
    const intro = role === 'leader' ? 'Members encrypt their join messages to a charter key on your account.' : 'Your join message is encrypted with a charter key on your account.'
    if (messaging && anchorId) {
      const key = deriveCharterKeyV2(messaging, identityId, anchorId, role)
      messaging.fill(0)
      try {
        if (walletOffered() && await this.addCharterKeyInWallet(identityId, role, key, generation) === 'added') return key
        const typed = await askMaster(`${intro} Yappr adds it once, signed with your MASTER key, which stays in this tab only and is never stored.`)
        await this.addCharterKey(identityId, role, readPrivateKeyInput(typed), key, generation, identity.revision)
        return key
      } catch (error) {
        key.fill(0)
        throw error
      }
    }
    const typed = await askMaster(`${intro} Yappr makes it from your MASTER key and adds it once, signed with that key, which stays in this tab only and is never stored.`)
    const master = readPrivateKeyInput(typed)
    const key = deriveCharterKey(master, identityId, role)
    try {
      await this.addCharterKey(identityId, role, master, key, generation, identity.revision)
      return key
    } catch (error) {
      key.fill(0)
      throw error
    }
  }

  /**
   * Hands the IdentityUpdate adding `key` as the charter key of `role` to the
   * wallet (`dashpay://sign`, the wallet signs with the MASTER key) and waits
   * for it on the identity. 'fallback' when a MASTER key is to be typed in
   * instead. Closing the sheet leaves the request signable: the key is
   * derived, so once the wallet approves, the next try finds it on the
   * account and unlocks it with no prompt.
   */
  private async addCharterKeyInWallet(identityId: string, role: CharterRole, key: Uint8Array, generation: CharterSession): Promise<'added' | 'fallback'> {
    const { purpose, documentType } = CHARTER_KEYS[role]
    const isOurs = (candidate: IdentityPublicKey) => isCharterKey(candidate, purpose, documentType) && keyMatches(key, keyData(candidate))
    const prompt: WalletSignPrompt = {
      title: WALLET_TITLES['charter-key'],
      why: walletWhy('charter-key'),
      uri: async () => withIdentityUpdateLock(identityId, async () => {
        this.assertSameSession(generation, identityId)
        const identity = await identityForUpdate(identityId)
        if (!identity) throw new Error('the identity could not be read')
        const current = latestCharterKey(identity.publicKeys, role)
        if (current && !isOurs(current)) throw new CharterActionError(CHARTER_KEY_TAKEN, 'refused')
        const { transitionBytes } = await buildUnsignedDocumentTypeKeyTransition({
          identity, privateKey: key, purpose: purpose === 'DECRYPTION' ? 'decryption' : 'encryption', contractId: CHARTERS_CONTRACT_ID, documentType,
        })
        return walletSignUri(transitionBytes, walletSignExpiry())
      }),
      check: async () => {
        const sdk = await getEvoSdk()
        const fresh = await sdk.identities.fetch(identityId)
        if (!fresh) return 'pending'
        const current = latestCharterKey(fresh.publicKeys, role)
        if (current && isOurs(current)) {
          noteProvedIdentityRevision(identityId, fresh.revision)
          return 'landed'
        }
        return current ? 'dead' : 'pending'
      },
      fallback: 'Enter your MASTER key instead',
    }
    const outcome = await this.askInWallet(identityId, prompt, generation)
    if (outcome === 'landed') return 'added'
    if (outcome === 'dead') throw new CharterActionError(CHARTER_KEY_TAKEN, 'refused')
    if (outcome === 'fallback') {
      this.assertSameSession(generation, identityId)
      return 'fallback'
    }
    throw new CharterActionError(WALLET_KEY_MAY_STILL_ADD, 'uncertain')
  }

  private async addCharterKey(
    identityId: string,
    role: CharterRole,
    master: Uint8Array,
    charterKey: Uint8Array,
    generation: CharterSession,
    seenRevision: bigint | number | undefined,
  ): Promise<void> {
    // The MASTER key's bytes are zeroed whatever throws, from the first line on.
    try {
      await withIdentityUpdateLock(identityId, async () => {
        const sdk = await getEvoSdk()
        const w = await wasmModule()
        const { purpose, documentType } = CHARTER_KEYS[role]
        const isOurs = (key: IdentityPublicKey) => isCharterKey(key, purpose, documentType) && keyMatches(charterKey, keyData(key))
        /** Reads under the lock (at least as fresh as `floor`) and adds the key on that base unless the role has one. */
        const attempt = async (floor: bigint | number | undefined): Promise<{ on: number } | { accepted: number } | { error: unknown; base: number }> => {
          const identity = await identityForUpdate(identityId, floor).catch((error: unknown) => {
            if (error instanceof Error && error.message === STALE_IDENTITY_ERROR) throw new CharterActionError(STALE_IDENTITY_ERROR, 'refused')
            throw error
          })
          if (!identity) throw new CharterActionError("Your account couldn't be read. Try again in a moment.", 'refused')
          // A session forgotten meanwhile adds no key (and pays no fee). Nothing below awaits until the update.
          this.assertSameSession(generation, identityId)
          const base = Number(identity.revision ?? 0)
          // The role's current key, as charterKey picks it: added from somewhere else meanwhile, it is used only when it is this one.
          const current = latestCharterKey(identity.publicKeys, role)
          if (current && isOurs(current)) return { on: base }
          if (current) throw new CharterActionError(CHARTER_KEY_TAKEN, 'refused')
          const keyId = identity.publicKeys.reduce((max, key) => Math.max(max, key.keyId), 0) + 1
          const publicKey = secp256k1.getPublicKey(charterKey, true)
          const signer = new w.IdentitySigner()
          const masterKey = w.PrivateKey.fromWIF(privateKeyToWif(master, keyNetwork()))
          // The new key signs its own ownership proof.
          const newKey = w.PrivateKey.fromWIF(privateKeyToWif(charterKey, keyNetwork()))
          try {
            signer.addKey(masterKey)
            signer.addKey(newKey)
            // The SDK signs and sends inside this one call: a sign-out during it can no longer stop it (checked just above).
            await sdk.identities.update({ identity, addPublicKeys: [charterKeyInCreation(w, { keyId, purpose, documentType, publicKey })], signer })
            return { accepted: base + 1 }
          } catch (error) {
            return { error, base }
          } finally {
            signer.free()
            masterKey.free()
            newKey.free()
          }
        }
        let outcome = await attempt(seenRevision)
        // A revision or key id refusal is definite even when its code was lost; of the stale-base refusals only a nonce one may hide a landed update.
        const mayHaveLanded = (error: unknown) => isStaleIdentityBaseRefusal(error) ? isIdentityNonceConflictError(error) : sentWriteOutcomeUnknown(error)
        // Whether the first attempt may have landed, so a refused retry is read back rather than reported.
        let firstUnknown = false
        // Refused for a base another update had moved past: once more from a fresh read, for this session only.
        // Platform takes one update per revision, so the retry can't land a second key beside the first.
        if ('error' in outcome && isStaleIdentityBaseRefusal(outcome.error) && this.isLive(generation, identityId)) {
          logger.warn('charters: adding the charter key was refused for a stale base; retrying on a fresh read', extractErrorMessage(outcome.error))
          // A nonce refusal says nothing about the revision; a revision or key id refusal says the chain is (most likely) past it.
          const floor = isIdentityNonceConflictError(outcome.error) ? outcome.base : outcome.base + 1
          const first = outcome.error
          const retry = await attempt(floor).catch((error: unknown) => {
            if (error instanceof CharterActionError && error.message === CHARTER_KEY_TAKEN) throw error
            // Nothing more was sent: the first attempt settles as it would have without a retry.
            logger.warn('charters: the charter key retry sent nothing', extractErrorMessage(error))
            return null
          })
          if (retry) {
            outcome = retry
            firstUnknown = mayHaveLanded(first)
          }
        }
        if ('on' in outcome) {
          noteProvedIdentityRevision(identityId, outcome.on)
          return
        }
        if ('accepted' in outcome) {
          // Accepted: the next update (any tab) waits for a read at this revision even when the readback below lags.
          noteProvedIdentityRevision(identityId, outcome.accepted)
        } else if (!firstUnknown && !mayHaveLanded(outcome.error)) {
          throw charterActionError('charter-key', outcome.error)
        } else {
          logger.warn('charters: adding the charter key reported no verdict; checking the identity', extractErrorMessage(outcome.error))
        }
        for (let attempt = 0; attempt < PROOF_ATTEMPTS; attempt++) {
          const fresh = await sdk.identities.fetch(identityId).catch(() => undefined)
          if (fresh?.publicKeys.some(isOurs)) {
            noteProvedIdentityRevision(identityId, fresh.revision)
            return
          }
          await sleep(PROOF_PAUSE_MS)
        }
        throw new CharterActionError(CHARTER_UNCERTAIN_MESSAGE, 'uncertain')
      })
    } finally {
      master.fill(0)
    }
  }

  // ---- writes -----------------------------------------------------------------

  /**
   * Signs (once) and files one charters create in `slot`, then proves it,
   * resolving to the document id. The slot (owner, type, what it is for) holds
   * at most one signed create, stored in localStorage (the one source of truth
   * for every tab) until it is proved or known dead:
   *
   * - a definite refusal drops it;
   * - an outcome without a verdict keeps it, and the next try (in any tab)
   *   broadcasts exactly the same bytes, never a new transition under a new nonce;
   * - it is dropped as dead only on proof (`stateTransitionService.settleCreate`:
   *   its nonce consumed, gap-aware, and the document proved absent at that
   *   height or later); a read that fails or lags proves nothing;
   * - proved landed, it becomes a landed marker for 15 minutes, so a retry
   *   from a tab whose reads still lag is answered from it and signs nothing;
   * - an application (with its 0.5 DASH deposit) lives in the contest, not in
   *   document storage, and is NEVER declared dead here: it stays uncertain
   *   until it shows in the contest or the seat. Only the leader's deliberate
   *   "Clear and start over" ({@link abandonApplication}) frees its slot;
   * - a try with different contents while one may still land is refused,
   *   and one landed with different contents is reported as such, so an edit
   *   after a timeout can never file a second proposal or pay a second deposit,
   *   nor be reported filed when the earlier version was.
   *
   * Every look at the slot, every signature and every broadcast happens under
   * the identity's write lock on the charters contract (Web Locks: shared by
   * every tab; where the browser has none, a queue in this tab only), and
   * nonces come from the shared coordinator (`identity-nonce.ts`) like every
   * other write this browser signs. Only the prompts (a charter key, a signing
   * key) come before the lock, and only when a new create must be signed.
   */
  private file(action: CharterAction, input: {
    ownerId: string
    type: CharterDocumentType
    /** The document's data, built only when a new create is signed (never for a resend). */
    data: () => Promise<Record<string, unknown>>
    /** What the create is for: a second create there waits for this one. */
    slot: string
    /** What it says, to tell a retry from a changed write. */
    fingerprint: string
    /** The session of the action this write belongs to ({@link session}); this one's when not given. */
    session?: CharterSession
    targetContractId?: string
    fund?: boolean
    /**
     * Re-checks, right before a new create is signed (after every prompt and wait), that it may still be
     * filed; throws when not. It runs under the cross-tab write lock, so its reads hold other writes back.
     */
    beforeSigning?: () => Promise<void>
  }): Promise<string> {
    const key = `${input.ownerId}:${input.type}:${input.slot}`
    const running = this.inFlight.get(key)
    if (running) {
      if (running.fingerprint !== input.fingerprint) return Promise.reject(charterActionError(action, new CharterActionError(STILL_SENDING, 'uncertain')))
      return running.work
    }
    const work = this.fileOnce(action, key, input).catch((error: unknown) => {
      throw charterActionError(action, error)
    }).finally(() => this.inFlight.delete(key))
    this.inFlight.set(key, { fingerprint: input.fingerprint, work })
    return work
  }

  private async fileOnce(action: CharterAction, key: string, input: Parameters<CharterService['file']>[1]): Promise<string> {
    const { ownerId, type, fingerprint, targetContractId = '', fund = false } = input
    // Leaving the page, signing out or switching account cancels whatever this write has not yet signed.
    const generation = input.session ?? this.session()
    const sdk = await getEvoSdk()
    const w = await wasmModule()
    const lock = <T>(work: () => Promise<T>) => withIdentityWriteLock(ownerId, CHARTERS_CONTRACT_ID, work)
    // True when proved there, false when proved absent, null when the read failed (which proves nothing).
    const exists = (signed: SignedCharterCreate) => charterStepExists(w, sdk, signed, targetContractId).catch(() => null)
    /** Landed, proved dead, or still unknown. An application is never proved dead here. */
    const settle = async (entry: PendingCreate): Promise<'landed' | 'dead' | null> => {
      const { signed } = entry
      if (await exists(signed) === true) return 'landed'
      if (type === 'electedCharter') return null
      const outcome = await stateTransitionService.settleCreate({
        contractId: CHARTERS_CONTRACT_ID, documentType: type, ownerId, documentId: signed.id, nonce: BigInt(signed.nonce), transition: signed.bytes,
      }, { mayResend: () => !entry.unsigned && this.isLive(generation, ownerId) }) // proof only once the session is over, and for the wallet's bytes
      if (outcome === 'landed') return 'landed'
      if (outcome === 'not-recorded') return 'dead'
      // A wallet request for a document an owner holds only one of: once it has long stopped being signable and
      // the document is not there, it is let go (a late copy would be refused as a duplicate).
      if (entry.unsigned && UNIQUE_PER_OWNER.has(type) && (entry.walletUntil ?? 0) * 1000 + WALLET_GRACE_MS < Date.now()) return 'dead'
      return null
    }
    const uncertain = () => new CharterActionError(type === 'electedCharter' ? APPLICATION_MAY_STILL_LAND : CHARTER_UNCERTAIN_MESSAGE, 'uncertain')

    /**
     * Under the lock: settles what the slot holds now (always read from
     * storage, so another tab's newer entry is never dropped for an older one).
     * A landed entry resolves to its id when it says what this write says;
     * one that says something else is reported as filed in its earlier version.
     */
    type Slot = { kind: 'landed'; id: string } | { kind: 'dead'; entry: PendingCreate } | { kind: 'empty' } | { kind: 'pending'; entry: PendingCreate }
    const resolveSlot = async (): Promise<Slot> => {
      const stored = loadSlot(key)
      if (!stored) return { kind: 'empty' }
      if (isLanded(stored)) {
        // A team change can be undone from another browser or the CLI: its marker answers only on proof.
        const reversible = type === 'addedModerator' || type === 'removedModerator'
        if (isRecent(stored) && !reversible) {
          if (stored.fingerprint !== fingerprint) throw new CharterActionError(EARLIER_VERSION_FILED, 'refused')
          return { kind: 'landed', id: stored.landed }
        }
        // An older marker: the same write again is the filed one. A proposal can never be deleted and is
        // not unique per target, so its marker stays authoritative (an absence read could be stale);
        // anything else is proved still there first. A different write is a new one.
        if (stored.fingerprint === fingerprint && type === 'submittedCharter') return { kind: 'landed', id: stored.landed }
        if (stored.fingerprint !== fingerprint && isRecent(stored)) throw new CharterActionError(EARLIER_VERSION_FILED, 'refused')
        if (stored.fingerprint === fingerprint) {
          const there = await charterStepExists(w, sdk, { id: stored.landed, type, owner: ownerId }, targetContractId).catch(() => null)
          if (there === true) return { kind: 'landed', id: stored.landed }
          if (there === null) throw new CharterActionError("Your earlier submission couldn't be checked. Try again in a moment.", 'refused')
        }
        // Kept until a new create is actually signed (which overwrites it): a new write that is cancelled
        // or refused must leave the earlier one's marker for its own retry.
        return { kind: 'empty' }
      }
      const outcome = await settle(stored)
      if (outcome === 'landed') {
        const id = this.proved(ownerId, key, stored)
        if (stored.fingerprint !== fingerprint) throw new CharterActionError(EARLIER_VERSION_FILED, 'refused')
        return { kind: 'landed', id }
      }
      if (outcome === 'dead') {
        // A wallet request let go unsigned may have spent no nonce; the mark stays past it either way.
        this.release(ownerId, key, stored, !stored.unsigned)
        return { kind: 'dead', entry: stored }
      }
      if (stored.fingerprint !== fingerprint) throw type === 'electedCharter' ? uncertain() : new CharterActionError(MAY_STILL_LAND, 'uncertain')
      return { kind: 'pending', entry: stored }
    }

    /** Under the lock: broadcasts the entry's signed bytes; a definite refusal drops it. */
    /** `fresh`: these bytes are sent for the first time (a refusal is then their verdict); otherwise a resend. */
    const send = async (entry: PendingCreate, fresh: boolean): Promise<PendingCreate> => {
      // A resend waits for the lock too: a session forgotten meanwhile sends nothing (the bytes stay stored).
      this.assertSameSession(generation, ownerId)
      try {
        await sdk.stateTransitions.broadcastAndWait(w.StateTransition.fromBytes(entry.signed.bytes))
      } catch (error) {
        // A verdict on these bytes drops them. "Already in the mempool or chain",
        // a nonce clash (these bytes may have executed on an earlier try) and a
        // lost connection are not verdicts: prove the document instead.
        if (!isAlreadyExistsError(error) && !sentWriteOutcomeUnknown(error)) {
          // A resend's refusal speaks for a node now, not for the first send, which may have landed
          // (say, a node behind on its funding). Where a second signature could file a duplicate (a
          // proposal, an application) the entry stays until settling proves what happened; reasons and
          // join requests are unique per owner, so their entry goes as before.
          // Even a first send's refusal may come after the SDK's own retries, one of which may have
          // landed, so for these it is never a verdict: the way out is the deliberate "Clear and start over".
          // A stateless refusal (isStatelessRefusal) drops them only once their nonce is proved unused: a node
          // of another version may refuse what another one took. A read that fails proves nothing.
          if (type === 'submittedCharter' || type === 'electedCharter') {
            if (isStatelessRefusal(error, { fresh }) && await charterNonceConsumed(sdk, ownerId, entry.signed.nonce).then((used) => used === false, () => false)) {
              this.release(ownerId, key, entry, false)
              throw error
            }
            const reason = charterActionError(action, error).message
            throw new CharterActionError(fresh
              ? `This may still go through; the network refused it just now: ${reason}`
              : `An earlier try may still go through; the network refused to resend it just now: ${reason}`, 'uncertain')
          }
          // Refused at execution (paid), its nonce is spent; refused at broadcast, it is not.
          this.release(ownerId, key, entry, await charterNonceConsumed(sdk, ownerId, entry.signed.nonce).catch(() => false))
          throw error
        }
        logger.warn(`charters: ${type} ${entry.signed.id} reported no verdict; checking for it`, extractErrorMessage(error))
      }
      return entry
    }

    // One lock for a resend; a new create first leaves it for its prompts, then takes it again. Settling
    // can rebroadcast stored bytes, so a session forgotten while waiting for either lock settles nothing.
    // (The final settle below takes no lock-time check: it is proof-only once the session is forgotten,
    // through settleCreate's mayResend, and what it may rebroadcast while the session lasts, this call's
    // create or another tab's stored one, is the same signed bytes under the same nonce.)
    /** A stored entry: the wallet's is shown to the wallet again (it is never broadcast from here), any other is resent. */
    const resume = (entry: PendingCreate) => (entry.unsigned ? Promise.resolve(entry) : send(entry, false))
    const first = await lock(async () => {
      this.assertSameSession(generation, ownerId)
      const slot = await resolveSlot()
      if (slot.kind === 'landed') return slot.id
      return slot.kind === 'pending' ? resume(slot.entry) : null
    })
    if (typeof first === 'string') return first

    let sending = first
    if (!sending) {
      const fresh = { data: await input.data(), signing: await this.localSigningKey(ownerId, generation) }
      const second = await lock(async () => {
        // Storage again: another tab may have signed, proved or dropped this slot meanwhile.
        this.assertSameSession(generation, ownerId)
        const slot = await resolveSlot()
        if (slot.kind === 'landed') return slot.id
        if (slot.kind === 'pending') return resume(slot.entry)
        this.assertSameSession(generation, ownerId)
        const { current: tip, value: nonce } = await awaitNonce(ownerId, CHARTERS_CONTRACT_ID, allocateNonce)
        this.assertSameSession(generation, ownerId)
        // The nonce read above stays this write's while the re-check reads the network: the lock holds every
        // write from this browser off it (one from another device would get this one refused, never doubled).
        // After every wait (prompts, lock, earlier transitions settling), right before the transition is built.
        await input.beforeSigning?.().catch((error: unknown) => {
          if (error instanceof CharterActionError) throw error
          logger.warn('charters: the eligibility re-check failed; nothing signed', extractErrorMessage(error))
          throw new CharterActionError("Nothing was sent: the election couldn't be read. Try again in a moment.", 'refused')
        })
        this.assertSameSession(generation, ownerId)
        const signing = fresh.signing
        let created: PendingCreate
        if (signing) {
          const privateKey = w.PrivateKey.fromWIF(signing.wif)
          try {
            const signed = await signCharterCreate(w, sdk, { type, ownerId, data: fresh.data, nonce, privateKey, identityKey: signing.identityKey, fund })
            // The builder reads the network (the contest fund): nothing signed for a forgotten session is kept or sent.
            this.assertSameSession(generation, ownerId)
            created = { signed, fingerprint, reservation: reserveNonce(ownerId, CHARTERS_CONTRACT_ID, nonce, tip, key) }
          } finally {
            privateKey.free()
          }
        } else {
          const unsigned = await buildCharterCreate(w, sdk, { type, ownerId, data: fresh.data, nonce, fund })
          this.assertSameSession(generation, ownerId)
          // Reserved for good as soon as the wallet may see it: a wallet may sign it until its request expires.
          created = { signed: { ...unsigned, hash: '' }, fingerprint, reservation: reserveNonce(ownerId, CHARTERS_CONTRACT_ID, nonce, tip, key), unsigned: true }
        }
        // Stored before the broadcast (or before the wallet sees it), or not sent at all: a reload or another tab must find these bytes.
        if (!savePendingCreate(key, created)) {
          releaseNonce(ownerId, CHARTERS_CONTRACT_ID, created.reservation)
          throw new CharterActionError(NONCE_STORE_ERROR, 'refused')
        }
        return created.unsigned ? created : send(created, true)
      })
      if (typeof second === 'string') return second
      sending = second
    }

    if (sending.unsigned) {
      const approved = await this.approveInWallet(action, key, sending, generation, { lock, exists, send })
      if (typeof approved === 'string') return approved
      sending = approved
    }

    const proving = sending
    for (let attempt = 0; attempt < PROOF_ATTEMPTS; attempt++) {
      if (await exists(proving.signed) === true) return lock(async () => this.proved(ownerId, key, proving))
      await sleep(PROOF_PAUSE_MS)
    }
    // The slot may now hold another tab's newer create: its verdict is not this one's unless this one is proved.
    const last = await lock(resolveSlot).catch(async (error: unknown) => {
      if (await exists(proving.signed) === true) return { kind: 'landed', id: proving.signed.id } as const
      throw error
    })
    if (last.kind === 'landed') return last.id
    // "Wasn't recorded" only when this very call proved this very create dead.
    if (last.kind === 'dead' && last.entry.reservation.id === proving.reservation.id) {
      throw new CharterActionError("This wasn't recorded. Check, then try again.", 'refused')
    }
    if (last.kind !== 'pending') {
      // Freed by another tab (which may have proved it landed), or replaced: only a proof answers.
      if (await exists(proving.signed) === true) return proving.signed.id
    }
    throw uncertain()
  }

  /**
   * Whether an application for `targetContractId` signed in this browser may
   * still go through (stored, not yet proved): the page then offers "Check the
   * election" and the deliberate {@link abandonApplication}.
   */
  hasPendingApplication(ownerId: string, targetContractId: string): boolean {
    return hasPendingCreate(`${ownerId}:electedCharter:${targetContractId}`)
  }

  /**
   * Whether a proposal for `targetContractId` signed in this browser may still
   * go through (stored, not yet proved): the form then offers the deliberate
   * {@link abandonProposal}.
   */
  hasPendingProposal(ownerId: string, targetContractId: string): boolean {
    return hasPendingCreate(`${ownerId}:submittedCharter:${targetContractId}`)
  }

  /**
   * The leader's deliberate way out of a proposal stuck uncertain (its resend
   * refused over and over, say): frees its slot so a new one can be signed.
   * The earlier one may still execute, so the form asks for confirmation that
   * a second, permanent proposal may follow.
   */
  async abandonProposal(ownerId: string, targetContractId: string): Promise<void> {
    await abandonSlot(ownerId, `${ownerId}:submittedCharter:${targetContractId}`)
  }

  /**
   * The leader's deliberate way out of an application stuck uncertain: frees
   * its slot so a new one can be signed. The earlier one may still execute, so
   * the page asks for confirmation that a second application and deposit may
   * follow. Nothing else ever clears an application's slot.
   */
  async abandonApplication(ownerId: string, targetContractId: string): Promise<void> {
    await abandonSlot(ownerId, `${ownerId}:electedCharter:${targetContractId}`)
  }

  /** Drops a slot's signed create (only while storage still holds it), telling the nonce coordinator whether its nonce is spent. */
  private release(ownerId: string, key: string, entry: PendingCreate, spent: boolean): void {
    forgetPendingCreate(key, entry)
    releaseNonce(ownerId, CHARTERS_CONTRACT_ID, entry.reservation, spent ? BigInt(entry.signed.nonce) : undefined)
  }

  /** A create proved landed: its slot keeps a landed marker for a while (see {@link LandedCreate}), its nonce is spent. */
  private proved(ownerId: string, key: string, entry: PendingCreate): string {
    markLanded(key, entry)
    releaseNonce(ownerId, CHARTERS_CONTRACT_ID, entry.reservation, BigInt(entry.signed.nonce))
    return entry.signed.id
  }

  /**
   * Files a reason; resolves to its id. Codes are unique per owner, so a
   * reason this owner already filed with the same code and text (an earlier
   * try that landed unseen) is reused.
   */
  async fileReason(ownerId: string, reason: { code: string; label: string; description?: string }, { session }: { session?: CharterSession } = {}): Promise<string> {
    const data = { code: reason.code, label: reason.label.trim(), ...(reason.description?.trim() ? { description: reason.description.trim() } : {}) }
    try {
      return await this.file('reason', { ownerId, type: 'reason', data: async () => data, slot: data.code, fingerprint: JSON.stringify(data), session })
    } catch (error) {
      if (!(error instanceof CharterActionError) || error.code !== 40105) throw error
      const same = (await this.ownReasons(ownerId)).find((own) => own.code === data.code && own.label === data.label && (own.description ?? '') === (data.description ?? ''))
      if (same) return same.id
      throw error
    }
  }

  /**
   * Files the proposal (`submittedCharter`); resolves to its id. `stillOpen`
   * re-checks that no team holds the seat right before a new proposal is
   * signed (a resend of one already signed skips it).
   */
  async submitProposal(ownerId: string, terms: {
    targetContractId: string
    description: string
    reasonIds: readonly string[]
    moderatorsShare: number
    rewardSplit: RewardSplit
  }, { stillOpen, session }: { stillOpen?: () => Promise<void>; session?: CharterSession } = {}): Promise<string> {
    const w = await wasmModule()
    const data = {
      targetContractId: charterIdBytes(w, terms.targetContractId),
      description: terms.description,
      reasons: terms.reasonIds.map((id) => charterIdBytes(w, id)),
      moderatorsShare: terms.moderatorsShare,
      rewardSplit: { ...terms.rewardSplit },
    }
    const fingerprint = JSON.stringify({ ...terms, reasonIds: [...terms.reasonIds] })
    return this.file('proposal', { ownerId, type: 'submittedCharter', data: async () => data, slot: terms.targetContractId, fingerprint, beforeSigning: stillOpen, session })
  }

  /** Asks to join a proposal's team, with a message only its leader can read; resolves to the request's id. */
  async requestToJoin(ownerId: string, submittedCharterId: string, message: string, { session }: { session?: CharterSession } = {}): Promise<string> {
    const generation = session ?? this.session()
    // Built (and its charter key asked for) only when a new request is signed: a request
    // already signed, maybe sent, is resent as it is, its message encrypted then.
    const data = async (): Promise<Record<string, unknown>> => {
      const memberKey = await this.charterKey(ownerId, 'member', { create: true, session: generation })
      try {
        const sdk = await getEvoSdk()
        const w = await wasmModule()
        const writer = await fetchIdentity(ownerId)
        const writerEncryptionKey = w.PrivateKey.fromWIF(privateKeyToWif(memberKey, keyNetwork()))
        try {
          const join = await sdk.moderationCharters.buildJoinRequest({ submittedCharterId, message, writer, writerEncryptionKey })
          try {
            // Keep the SDK's encryption envelope and key ids; the create derives its own system fields.
            return Object.fromEntries(Object.entries(join.toObject() as Record<string, unknown>).filter(([name]) => !name.startsWith('$')))
          } finally {
            join.free()
          }
        } finally {
          writerEncryptionKey.free()
        }
      } finally {
        memberKey.fill(0)
      }
    }
    // The message tells a retry from an edited request: hashed, so its text is never stored.
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`yappr/join-request:${ownerId}:${submittedCharterId}:${message}`)))
    const fingerprint = `${submittedCharterId}:${bytesToBase64(digest)}`
    return this.file('join', { ownerId, type: 'joinRequest', data, slot: submittedCharterId, fingerprint, session: generation })
  }

  /**
   * Files the application (`electedCharter`) for `proposal` with `members`,
   * paying the 0.5 DASH contest deposit; resolves to its id. `stillEligible`
   * re-checks the election (window open, no seat, not applied, balance) right
   * before a new application is signed, after the key prompt and any wait
   * for another tab's write; a resend of one already signed skips it.
   * `session` binds it to the action that began it (before its own reads).
   */
  async fileApplication(
    ownerId: string, proposal: CharterProposal, targetContractId: string, members: readonly string[],
    { stillEligible, session }: { stillEligible?: () => Promise<void>; session?: CharterSession } = {},
  ): Promise<string> {
    const w = await wasmModule()
    const data = {
      targetContractId: charterIdBytes(w, targetContractId),
      submittedCharterId: charterIdBytes(w, proposal.id),
      members: members.map((id) => charterIdBytes(w, id)),
    }
    // One application per target: a changed member list waits for an earlier try to resolve.
    return this.file('application', { ownerId, type: 'electedCharter', data: async () => data, slot: targetContractId,
      fingerprint: `${proposal.id}:${[...members].sort().join(',')}`, targetContractId, fund: true, beforeSigning: stillEligible, session })
  }

  /** Adds a member from the proposal's join requests to the seated team. */
  async addMember(ownerId: string, seated: { electedCharterId: string; submittedCharterId: string }, memberId: string): Promise<string> {
    const w = await wasmModule()
    const data = {
      electedCharterId: charterIdBytes(w, seated.electedCharterId),
      submittedCharterId: charterIdBytes(w, seated.submittedCharterId),
      memberId: charterIdBytes(w, memberId),
    }
    const slot = `${seated.electedCharterId}:${memberId}`
    return this.file('add-member', { ownerId, type: 'addedModerator', data: async () => data, slot, fingerprint: slot })
  }

  /** Takes an elected member off the seated team. */
  async removeMember(ownerId: string, electedCharterId: string, memberId: string): Promise<string> {
    const w = await wasmModule()
    const data = { electedCharterId: charterIdBytes(w, electedCharterId), memberId: charterIdBytes(w, memberId) }
    const slot = `${electedCharterId}:${memberId}`
    return this.file('remove-member', { ownerId, type: 'removedModerator', data: async () => data, slot, fingerprint: slot })
  }

  /**
   * {@link undoTeamChange} through the wallet: the delete is built once under
   * a nonce reserved for good, its signature empty, and handed to the wallet
   * (`dashpay://sign`); the write is done once the document is gone. "Enter a
   * key instead" signs those same bytes. `shown` runs once the wallet may see
   * the request (from then on the delete may go through).
   */
  private async undoInWallet(ownerId: string, type: 'addedModerator' | 'removedModerator', documentId: string, generation: CharterSession, shown: () => void): Promise<void> {
    const sdk = await getEvoSdk()
    const w = await wasmModule()
    const gone = async () => !(await sdk.documents.get(CHARTERS_CONTRACT_ID, type, documentId))
    const built = await withIdentityWriteLock(ownerId, CHARTERS_CONTRACT_ID, async () => {
      this.assertSameSession(generation, ownerId)
      const { current: tip, value: nonce } = await awaitNonce(ownerId, CHARTERS_CONTRACT_ID, allocateNonce)
      this.assertSameSession(generation, ownerId)
      const bytes = buildCharterDelete(w, sdk, { type, ownerId, documentId, nonce })
      // Reserved for good as soon as the wallet may see it: a wallet may sign it until its request expires.
      // Its own scope: a later undo of the same change (say, after a reload left this one open) takes a nonce past it
      // instead of waiting on it. The two are deletes of one document, so at most one can land.
      return { bytes, nonce, reservation: reserveNonce(ownerId, CHARTERS_CONTRACT_ID, nonce, tip, `wallet:${type}:${documentId}`) }
    })
    shown()
    const prompt: WalletSignPrompt = {
      title: WALLET_TITLES['undo-team-change'],
      why: walletWhy('undo-team-change'),
      uri: async () => walletSignUri(built.bytes, walletSignExpiry()),
      check: async () => (await gone() ? 'landed' : 'pending'),
      fallback: 'Enter a key instead',
    }
    const outcome = await this.askInWallet(ownerId, prompt, generation)
    if (outcome === 'landed') {
      releaseNonce(ownerId, CHARTERS_CONTRACT_ID, built.reservation, built.nonce)
      return
    }
    if (outcome !== 'fallback') {
      // Left to the wallet, which may still sign it: its nonce counts as spent (the floor goes past it, so nothing
      // new reuses it) rather than holding later writes back, as "Clear and start over" does for a create.
      releaseNonce(ownerId, CHARTERS_CONTRACT_ID, built.reservation, built.nonce)
      throw new CharterActionError(WALLET_MAY_STILL_SIGN, 'uncertain')
    }
    const signing = await this.signingKey(ownerId, generation)
    await withIdentityWriteLock(ownerId, CHARTERS_CONTRACT_ID, async () => {
      this.assertSameSession(generation, ownerId)
      if (await gone()) return
      const signed = signWith(w, built.bytes, signing).bytes
      try {
        await sdk.stateTransitions.broadcastAndWait(w.StateTransition.fromBytes(signed))
      } catch (error) {
        // The wallet's copy may have taken the nonce first; only the document's absence answers.
        if (!isAlreadyExistsError(error) && !isIdentityNonceConflictError(error) && !sentWriteOutcomeUnknown(error)) throw error
      }
    })
    for (let attempt = 0; attempt < PROOF_ATTEMPTS; attempt++) {
      if (await gone().catch(() => false)) {
        releaseNonce(ownerId, CHARTERS_CONTRACT_ID, built.reservation, built.nonce)
        return
      }
      await sleep(PROOF_PAUSE_MS)
    }
    throw new CharterActionError(CHARTER_UNCERTAIN_MESSAGE, 'uncertain')
  }

  /**
   * Deletes a team change: an addition (takes that member off) or a removal
   * (puts that elected member back). Its slot's landed marker goes with it,
   * so the same change made again is signed, not answered from the marker.
   */
  async undoTeamChange(ownerId: string, type: 'addedModerator' | 'removedModerator', change: { documentId: string; electedCharterId: string; memberId: string }): Promise<void> {
    const { documentId } = change
    const key = `${ownerId}:${type}:${change.electedCharterId}:${change.memberId}`
    const generation = this.session()
    let sent = false
    try {
      const local = await this.localSigningKey(ownerId, generation)
      if (!local) {
        await this.undoInWallet(ownerId, type, documentId, generation, () => { sent = true })
        return
      }
      const { wif, identityKey } = local
      const sdk = await getEvoSdk()
      const w = await wasmModule()
      // Past the precondition the coordinator has reserved a nonce: a session that ended since (while it
      // refreshed the SDK's nonce) stops with the step-up's cancellation, which it releases unspent. Any
      // other error would keep the reservation pending and hold every charters write back for its lifetime.
      const assertLive = () => { if (!this.isLive(generation, ownerId)) throw new CriticalKeyCancelledError() }
      const document = { id: documentId, ownerId, dataContractId: CHARTERS_CONTRACT_ID, documentTypeName: type }
      // The SDK picks this nonce itself unless the coordinator chooses one: it holds other writes off either. Queued
      // behind another write, a session forgotten meanwhile fails the precondition: nothing reserved or sent.
      await withSdkSignedWrite(ownerId, CHARTERS_CONTRACT_ID, async () => {
        assertLive()
        const signer = new w.IdentitySigner()
        const privateKey = w.PrivateKey.fromWIF(wif)
        try {
          signer.addKey(privateKey)
          sent = true
          // The SDK signs and sends inside this one call: a sign-out during it can no longer stop it (checked just above).
          await sdk.documents.delete({ document, identityKey, signer })
        } finally {
          signer.free()
          privateKey.free()
        }
      }, `${type}:${documentId}`, async () => this.isLive(generation, ownerId), async (nonce, sending) => {
        await chosenNonceWrites(sdk, ownerId, nonce, wif, identityKey, assertLive, () => { sending(); sent = true }).documents.delete({ document } as Parameters<typeof sdk.documents.delete>[0])
      })
    } catch (error) {
      if (error instanceof Error && error.message === WRITE_PRECONDITION_FAILED) throw new CharterActionError('Nothing was sent.', 'cancelled')
      throw charterActionError('undo-team-change', error)
    } finally {
      // Once the delete was sent, whatever its outcome: a stale "filed" is worse than a refused duplicate.
      if (sent) await withIdentityWriteLock(ownerId, CHARTERS_CONTRACT_ID, async () => {
        try {
          const stored = loadSlot(key)
          if (stored && isLanded(stored) && stored.landed === documentId) localStorage.removeItem(PENDING_PREFIX + key)
        } catch {
          // Storage blocked or unreadable: nothing of ours to drop.
        }
      })
    }
  }
}

export const charterService = new CharterService()
