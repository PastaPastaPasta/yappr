/**
 * Utility functions for error handling and message extraction.
 */
import { paymentIsChoosable } from '@/lib/payment-preference'
import { authorDeletesLeaveHoles, yappIsLocked, yappIsPausedForGood } from '@/lib/contract-topology'
import { MAX_ERROR_DEPTH, extractErrorMessage } from '@/lib/error-message'
import { isQuorumKeyUnavailableError } from '@/lib/quorum-gap'

export { extractErrorMessage } from '@/lib/error-message'
export { isQuorumKeyUnavailableError } from '@/lib/quorum-gap'

/**
 * The consensus error code an SDK error carries as a number, or null.
 *
 * From 4.2.0-beta.6 (platform#5112) `WasmSdkError.code` holds the consensus
 * code (`10422`, `40132`, ...) whenever the error is a consensus error, whether
 * Platform refused the transition or the SDK caught it before broadcast; it is
 * `-1` otherwise. Earlier SDKs, and a message rethrown as a plain `Error`,
 * carry only the prose, so every matcher below reads the prose first and takes
 * this as a second route. Consensus codes are five digits; smaller numbers
 * (gRPC statuses, DOMException codes) are never read as one.
 */
export function consensusCodeOf(error: unknown, depth: number = 0): number | null {
  if (typeof error !== 'object' || error === null || depth >= MAX_ERROR_DEPTH) return null
  const err = error as Record<string, unknown>
  let code: unknown
  try {
    code = err.code
  } catch {
    // A wasm error whose Rust side was already freed throws from its getters.
    code = undefined
  }
  if (typeof code === 'number' && Number.isInteger(code) && code >= 10000 && code < 100000) return code
  return consensusCodeOf(err.error, depth + 1) ?? consensusCodeOf(err.cause, depth + 1)
}

/**
 * The error's message, with its numeric consensus code appended as
 * ` (code=<n>)` when it has one and the message does not already label it.
 * For write paths that keep only a string (`StateTransitionResult.error`,
 * rethrown as `new Error(result.error)`): the labelled form is what
 * {@link hasConsensusCode} reads back, so the code survives the flattening.
 */
export function messageWithConsensusCode(error: unknown): string {
  const message = extractErrorMessage(error)
  const code = consensusCodeOf(error)
  if (code === null || new RegExp(`\\bcode"?\\s*[=:]\\s*${code}\\b`, 'i').test(message)) return message
  return `${message} (code=${code})`
}

/**
 * Checks if an error is a timeout error that might indicate success.
 * DAPI gateway often times out even when transactions succeed.
 */
export function isTimeoutError(error: unknown): boolean {
  // A consensus refusal carries its code (4.2.0-beta.6+) and is final, whatever
  // its prose says: never "the gateway timed out, the write may have landed".
  if (consensusCodeOf(error) !== null) return false
  // "expired" below is meant for a gateway deadline. A consensus refusal that
  // also says "expired" — a document past its time to live (40140), or an
  // identity key past its expiry — is final, and reading it as "may have
  // landed" would report a refused write as sent.
  if (isDocumentExpiredError(error) || isKeyExpiredError(error)) return false
  const msg = extractErrorMessage(error).toLowerCase()
  return (
    msg.includes('timeout') ||
    msg.includes('deadline') ||
    msg.includes('expired') ||
    msg.includes('timed out')
  )
}

/**
 * The answer to a sent transition could not be VERIFIED: the proof of its
 * result failed to check (the wasm-sdk's `Proof` errors, sakura's "invalid
 * quorum: Quorum not found in cache" while the quorum service lags a rotation),
 * or every node dropped out before answering. Such an error carries no
 * consensus code (-1), and the transition may well have executed: a moderation
 * whose proof failed had landed on sakura more than once. Never a verdict, so a
 * caller says "check again", not "failed".
 */
export function isUnverifiedOutcomeError(error: unknown): boolean {
  if (consensusCodeOf(error) !== null || isConsensusRefusal(error)) return false
  let name: unknown
  try {
    name = (error as { name?: unknown } | null)?.name
  } catch {
    name = undefined
  }
  if (typeof name === 'string' && UNVERIFIED_KINDS.has(name)) return true
  return /quorum key unavailable|quorum not found|invalid quorum|quorum source unavailable|context provider error|proof verification|invalid proved response|no available addresses/i.test(extractErrorMessage(error))
}

/** wasm-sdk `WasmSdkError` kinds (`name`) of an answer whose proof did not check. */
const UNVERIFIED_KINDS: ReadonlySet<string> = new Set(['Proof', 'InvalidProvedResponse', 'DriveProofError', 'ExecutionNotProved'])

/**
 * Errors raised while building or signing a write, before broadcasting
 * anything: a verdict that nothing was sent.
 */
const NOT_SENT_KINDS: ReadonlySet<string> = new Set([
  'Protocol', 'InvalidArgument', 'SerializationError', 'Config', 'InvalidCreditTransfer', 'NonceOverflow',
  'IdentityNonceNotFound', 'MissingDependency', 'NotImplemented', 'ChosenWriteNotSentError', 'CriticalKeyCancelledError',
])

/**
 * A write's outcome is unknown: its confirmation timed out, or the answer
 * could not be verified ({@link isUnverifiedOutcomeError}). It may have
 * landed, so it is neither a failure to report nor one to retry blindly: read
 * the chain first. Callers decide whether the error came after the write was
 * sent; before that, nothing went out.
 */
export function isOutcomeUnknownError(error: unknown): boolean {
  return isTimeoutError(error) || isUnverifiedOutcomeError(error)
}

/**
 * Whether an error from a write the SDK was already asked to send leaves its
 * outcome unknown: anything but Platform's verdict on it. A transport failure
 * may come after the broadcast went out, and a nonce refusal may be this very
 * transition having executed before an SDK re-broadcast of it. What the SDK
 * raises before it broadcasts (`NOT_SENT_KINDS`: its own protocol validation,
 * "Protocol error: …", such as a starter grant already claimed; a bad
 * argument; a nonce it could not get) is a verdict too. For writes that move money, where a second send is the
 * worst outcome, and for readbacks before a failure is reported.
 */
export function sentWriteOutcomeUnknown(error: unknown): boolean {
  if (isIdentityNonceConflictError(error)) return true
  if (isConsensusRefusal(error)) return false
  let name: unknown
  try {
    name = (error as { name?: unknown } | null)?.name
  } catch {
    name = undefined
  }
  if (typeof name === 'string' && NOT_SENT_KINDS.has(name)) return false
  return !/\bprotocol error:/i.test(extractErrorMessage(error))
}

/**
 * A lookup answered that the thing is not there ("not found", 404, "no
 * document"). A read that failed is not an answer: "Quorum not found in
 * cache" and every other unverified answer also say "not found", and reading
 * them as absence would report a landed write missing.
 */
export function isNotFoundAnswer(error: unknown): boolean {
  if (isUnverifiedOutcomeError(error)) return false
  const msg = extractErrorMessage(error).toLowerCase()
  return msg.includes('not found') || msg.includes('404') || msg.includes('no document')
}

/**
 * The SDK refused a query because the contract has no such document type (a
 * deployment registered before that type existed). It is a definite answer:
 * nobody can hold a document of a type the contract lacks.
 */
export function isMissingDocumentTypeError(error: unknown): boolean {
  return extractErrorMessage(error).toLowerCase().includes('document type not found')
}

/**
 * What a write whose outcome is unknown tells the user: it may have gone
 * through, so they check before sending it again.
 */
export const UNCONFIRMED_WRITE_MESSAGE = 'Dash Platform couldn\'t confirm this yet. It may have gone through, so check before trying again.'

/**
 * The DAPI gateway refused the request for volume (gRPC RESOURCE_EXHAUSTED,
 * "rate limited"). Transient: the same request goes through a moment later.
 */
export function isRateLimitedError(error: unknown): boolean {
  const msg = extractErrorMessage(error).toLowerCase()
  return msg.includes('rate limited') || msg.includes('resource has been exhausted') || msg.includes('resource_exhausted')
}

/**
 * Checks if an error indicates the state transition already exists
 * (in mempool, in chain, or nonce already used). These errors mean
 * the broadcast likely succeeded even though we didn't get confirmation.
 */
export function isAlreadyExistsError(error: unknown): boolean {
  // A numeric consensus code means Platform judged THIS transition and refused
  // it (40100 "Document ... is already present", 40204 "nonce already present
  // at tip"): final, not a sign that an earlier broadcast of it landed. The
  // mempool/chain duplicates this is for come from DAPI and carry no code.
  if (consensusCodeOf(error) !== null) return false
  const msg = extractErrorMessage(error).toLowerCase()
  return (
    msg.includes('already in mempool') ||
    msg.includes('already in chain') ||
    msg.includes('nonce already present') ||
    msg.includes('already exists')
  )
}

/**
 * Checks if Platform refused a transition for its identity contract nonce —
 * `InvalidIdentityNonceError`, state code **40204**: "Identity <id> is trying
 * to set an invalid identity nonce. … error is nonce already present at tip"
 * (or "in past", "too far in future", "too far in past"). Nothing executed and
 * nothing was charged; the same write under a fresh nonce goes through. The
 * usual cause is another write by the same identity, from another device,
 * that took the nonce first.
 */
export function isIdentityNonceConflictError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /invalididentitynonce|invalid identity nonce/i.test(msg) ||
    /nonce (already present|too far) /i.test(msg) ||
    hasConsensusCode(error, [40204])
  )
}

/**
 * Whether a 40204 refusal proves the refused nonce can never execute: it is
 * already present (at the tip or filled in behind it) or too far behind the
 * tip. "Too far in future" proves nothing of the kind: it comes from a node
 * behind the one that may already have admitted the same transition.
 */
export function isNonceSpentRefusal(error: unknown): boolean {
  return /nonce (already present|too far in past)/i.test(extractErrorMessage(error))
}

/**
 * Whether Platform refused an identity update for the base it was built on,
 * not for what it adds: another update took the revision first (40203
 * `InvalidIdentityRevisionError`, "Identity <id> has invalid revision"), took
 * the key id (40207 `DuplicatedIdentityPublicKeyIdStateError`, "Duplicated
 * public keys ids … found"), or took the identity nonce (40204, read from a
 * node behind that update). The same addition built on a fresh read may go
 * through. Neither a document's revision (40106) nor a key id repeated inside
 * the transition itself (10501, "public key ids") is one.
 */
export function isStaleIdentityBaseRefusal(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /invalididentityrevision|identity \S+ has invalid revision/i.test(msg) ||
    /duplicatedidentitypublickeyidstate|duplicated public keys ids/i.test(msg) ||
    hasConsensusCode(error, [40203, 40207]) ||
    isIdentityNonceConflictError(error)
  )
}

/**
 * Whether Platform gave a verdict on a transition: refused it (a consensus
 * error, at broadcast or as a paid error at execution) rather than leaving its
 * outcome unknown. A refused transition does not execute later.
 */
export function isConsensusRefusal(error: unknown): boolean {
  if (consensusCodeOf(error) !== null) return true
  const msg = extractErrorMessage(error)
  return (
    /state transition broadcast error/i.test(msg) ||
    /\bcode"?\s*[=:]\s*[1-4]\d{4}\b/.test(msg) ||
    isIdentityNonceConflictError(error)
  )
}

/**
 * What `stateTransitionService.createDocument` reports for a create whose
 * identity contract nonce Platform shows consumed while its document is proved
 * absent at the same height or later (QA D-01). It can never execute, so
 * nothing was written; but what consumed the nonce is unknown (another write by
 * the same identity, or this create refused as a paid error whose answer was
 * lost), so it is not a nonce clash to retry blindly.
 */
export const CREATE_NOT_RECORDED_ERROR = 'This was not saved: the network used its place without recording it. Check, then try again.'

/**
 * Why a write was not sent at all: a transition this browser signed earlier
 * has not been confirmed or refused, and could still take the nonce this one
 * would carry (QA D-01, `lib/services/identity-nonce.ts`). Trying again is
 * the way to check: the next attempt reads the chain and goes ahead as soon as
 * that transition shows landed or can no longer land (#644).
 */
export const PENDING_WRITE_ERROR = 'We couldn’t confirm an earlier change. This change hasn’t been sent. Check your recent activity before trying again.'

/**
 * A payment held back: a wallet payment request shown earlier may still go
 * through, and a second could pay twice. The payment modals offer to cancel it
 * (`components/token/open-payment-request.tsx`).
 */
export const PAYMENT_PENDING_ERROR = 'A payment request you started earlier is still open. If you approved it in your wallet, give it a moment. Otherwise, cancel it to continue.'

/**
 * A payment held back once: a wallet payment request shown earlier, whose QR
 * was closed, went through after all (#950). The next attempt goes ahead.
 */
export const EARLIER_PAYMENT_PAID_ERROR = 'Your earlier payment request went through. Check your balance before paying again.'

/**
 * A payment held back: whether a wallet payment request shown earlier went
 * through can't be read right now (#950).
 */
export const EARLIER_PAYMENT_UNCHECKED_ERROR = 'We couldn’t check yet whether your earlier payment request went through. Try again in a moment.'

/**
 * A payment held back once: a wallet payment request shown earlier can no
 * longer pay, and whether it did has stayed unreadable (#950).
 */
export const EARLIER_PAYMENT_UNREADABLE_ERROR = 'Your earlier payment request may have gone through. Check your balance before paying again.'

/**
 * {@link EARLIER_PAYMENT_PAID_ERROR} or {@link EARLIER_PAYMENT_UNREADABLE_ERROR},
 * carrying the requests it is about: once a modal shows it, exactly those stop
 * holding payments back, never one another attempt found since (#950).
 */
export class EarlierPaymentNoticeError extends Error {
  constructor(message: string, readonly nonces: bigint[]) {
    super(message)
    this.name = 'EarlierPaymentNoticeError'
  }
}

/** Shown once per earlier request, then it stops holding payments back (`wallet-receipts.ts`). */
export const EARLIER_PAYMENT_NOTICES: readonly string[] = [EARLIER_PAYMENT_PAID_ERROR, EARLIER_PAYMENT_UNREADABLE_ERROR]

/** Why a payment was held back without anything being sent, each shown to the user as it stands. */
export const HELD_PAYMENT_ERRORS: readonly string[] = [PAYMENT_PENDING_ERROR, EARLIER_PAYMENT_UNCHECKED_ERROR, ...EARLIER_PAYMENT_NOTICES]

/**
 * Why a write was not sent at all: this browser's storage would not record
 * its nonce as pending, so the next write (in this tab or another) could not
 * see it and might sign the same one (QA D-01, `lib/services/identity-nonce.ts`).
 */
export const NONCE_STORE_ERROR = 'This browser\'s storage is full or blocked, so this was not sent. Free up site storage, then try again.'

/**
 * Why a write that signs its own nonce was not sent: building it failed
 * before anything was broadcast (`ChosenWriteNotSentError`, a contract that
 * could not be read, say). Nothing went out; trying again is safe.
 */
export const CHOSEN_WRITE_NOT_SENT_ERROR = 'This change hasn’t been sent. Please try again.'

/**
 * Checks if an error from waitForResponse is a non-fatal verification
 * issue that should not fail an operation whose broadcast succeeded.
 * These are typically transient network/propagation issues (e.g. a newly
 * deployed contract not yet visible to the node handling the wait request).
 */
export function isNonFatalWaitError(error: unknown): boolean {
  const msg = extractErrorMessage(error).toLowerCase()
  // Only match the specific "unknown contract" propagation error.
  // Do NOT broadly match "document verification" or "drive error" —
  // those can indicate permanent rejections (wrong schema, bad signature, etc.).
  return msg.includes('unknown contract')
}

/**
 * Checks if an error indicates the signer lacks enough YAPP tokens to pay a
 * document's tokenCost (post/reply/like/repost). When true, the UI should
 * prompt the user to buy YAPP rather than show a generic failure.
 */
export function isInsufficientTokenError(error: unknown): boolean {
  const msg = extractErrorMessage(error).toLowerCase()
  return (
    msg.includes('identitydoesnothaveenoughtokenbalance') ||
    msg.includes('not have enough token') ||
    msg.includes('enough token balance') ||
    // Drive phrasing: "Identity X does not have enough balance for token Y:
    // required 10, actual 0, action: Document create token payment"
    msg.includes('enough balance for token') ||
    msg.includes('insufficient token') ||
    hasConsensusCode(error, [40700])
  )
}

/**
 * Checks if an error is Platform refusing a token payment because the token is
 * paused: `TokenIsPausedError`, state code **40711**. From 5.0.0-beta.3
 * (dashpay/platform#5325) this covers a document `tokenCost` too, refused as a
 * PAID error. Where YAPP is paused for good ({@link yappIsPausedForGood}) the
 * client plans credits, so a retry pays credits; elsewhere the token's owner
 * paused it, and the way out depends on whether the cost is optional.
 *
 * Drive phrasing (rs-dpp token_is_paused_error.rs): "Token X is paused."
 */
export function isTokenPausedError(error: unknown): boolean {
  const msg = extractErrorMessage(error).toLowerCase()
  return (
    msg.includes('tokenispaused') ||
    /\btoken \S+ is paused\b/.test(msg) ||
    hasConsensusCode(error, [40711])
  )
}

/**
 * Checks if an error is `TokenNotTransferableError`, state code **40726**
 * (5.0.0-beta.4): a transfer of a `transferable: false` token (v15's YAPP) was
 * refused (by the mempool, so unpaid), or a contract charging it was refused
 * registration.
 *
 * Drive phrasing (rs-dpp token_not_transferable_error.rs): "Token X is not
 * transferable, so <action> is refused".
 */
export function isTokenNotTransferableError(error: unknown): boolean {
  const msg = extractErrorMessage(error).toLowerCase()
  return (
    msg.includes('tokennottransferable') ||
    /\btoken \S+ is not transferable, so\b/.test(msg) ||
    hasConsensusCode(error, [40726])
  )
}

/**
 * Checks if an error indicates the signer's token account is frozen (suspended
 * by a token authority via a freeze action). Frozen accounts cannot spend YAPP,
 * so token payments fail — but buying more YAPP will NOT help. The UI should
 * explain the account is suspended rather than prompt a purchase.
 *
 * Drive phrasing: "Identity X account is frozen for token Y. Action attempted: Z"
 */
export function isFrozenBalanceError(error: unknown): boolean {
  const msg = extractErrorMessage(error).toLowerCase()
  // Match the frozen failure but NOT the "is not frozen for token" error that
  // destroyFrozen raises when the target account was never frozen.
  return (
    msg.includes('is frozen for token') ||
    msg.includes('identitytokenaccountfrozen') ||
    msg.includes('account frozen') ||
    hasConsensusCode(error, [40702])
  )
}

/**
 * Checks if an error indicates Platform refused a write because something the
 * document points at does not exist (or is not usable as a reference target).
 *
 * This is the `refersTo` family introduced with protocol v14. On the yappr v9
 * contract `follow.followingId` and `postMention.mentionedUserId` (v10:
 * `post.mentionedUserId`; v15: every element of `post.mentionedUserIds`)
 * declare `refersTo: { type: 'identity' }`, so following or mentioning an
 * identity that is not on chain is rejected by consensus instead of creating a
 * dangling document. A typed array's rejection names the element, e.g. "for
 * path mentionedUserIds[2]". The rejection is permanent: retrying cannot make
 * the target appear.
 *
 * Matches both the camel-cased consensus error names and the human phrasings
 * Drive renders, e.g. "referenced identity <id> not found for path followingId"
 * (ReferencedEntityNotFoundError, code 40120). The remaining members of the
 * family — 40121 ReferencedDocumentTypeNotFound, 40122
 * ReferencedDocumentTypeDeletable, 40123 ReferencedIdentityKeyNotFound, 40124
 * ReferencedIdentityKeyDisabled, 40125 ReferencedKeyIdPropertyInvalid — are
 * contract-authoring mistakes rather than user situations, but are matched too
 * so they never fall through to a retry.
 *
 * Testnet and sakura support these PV14 reference checks. The matchers use
 * rs-dpp's `#[error(...)]` formats in
 * `errors/consensus/state/document/referenced_*_error.rs`; the current social
 * battery (`scripts/verify-v10.mjs`) exercises reference rejections.
 */
export function isReferenceNotFoundError(error: unknown): boolean {
  // A reference whose target EXISTS but misses a declared requirement (40135,
  // "referenced contract <c> for path <p> does not meet ...") shares the
  // "referenced ... for path" phrasing below; it is not a dead target, and
  // treating it as one would have tombstone repair drop a live reference.
  // 40149 (a commitment another identity holds first) says "referenced document
  // <d> for path <p>" too, and its target is alive.
  if (
    isReferenceRequirementError(error) ||
    isReferencedDocumentTooYoungError(error) ||
    isReferencedDocumentPrecededError(error)
  ) return false
  const msg = extractErrorMessage(error).toLowerCase()
  return (
    msg.includes('referencedentitynotfound') ||
    msg.includes('referenceddocumenttypenotfound') ||
    msg.includes('referenceddocumenttypedeletable') ||
    msg.includes('referencedidentitykeynotfound') ||
    msg.includes('referencedidentitykeydisabled') ||
    msg.includes('referencedkeyidpropertyinvalid') ||
    // Every Drive phrasing in this family names the schema path the reference
    // was declared on: "referenced identity <id> not found for path <p>",
    // "referenced document type <t> not found in contract <c> for path <p>",
    // "referenced public key <k> of identity <i> not found/is disabled for path
    // <p>". Requiring "for path " as well as "referenced " keeps this from
    // swallowing the many unrelated "... not found" errors Platform can raise
    // for a missing document, contract or identity.
    (msg.includes('referenced ') && msg.includes(' for path ')) ||
    // ReferencedDocumentTypeDeletableError phrases it differently: "... a
    // permanentDocument reference at path <p> requires a document type with
    // canBeDeleted: false".
    msg.includes('requires a document type with canbedeleted') ||
    hasConsensusCode(error, [40120, 40121, 40122, 40123, 40124, 40125])
  )
}

/**
 * The schema path a `ReferencedEntityNotFoundError` (40120) names, or null.
 *
 * Drive builds the message from rs-dpp's `#[error("referenced {entity_type}
 * {entity_id} not found for path {path}")]`, where `path` is a key of the
 * document type's flattened properties — for Yappr's references a top-level
 * property name like `quotedPostId`. A caller that must clear a dead reference
 * needs to know WHICH one died: dropping a reference whose target is still
 * alive is a 40128 instead (the immutable check judges each removed property on
 * its own), so guessing is worse than not retrying.
 */
export function referencedPathFromError(error: unknown): string | null {
  // `$ownerId` for an ownerRefersTo gate, `members[2]` for a typed-array element (beta.4).
  const match = /\bfor path (\$?[A-Za-z0-9_.]+(?:\[\d+\])?)/.exec(extractErrorMessage(error))
  return match ? match[1] : null
}

/**
 * Checks whether Platform refused a write because a `refersTo` agreement pair
 * (`where` from 4.2.0-beta.7, `propertyAgreement` before it) disagreed with the
 * referenced document (ReferencedDocumentPropertyMismatch, state code 40127).
 * Only the trailing "(where on <path>)" / "(propertyAgreement on <path>)"
 * differs between the two, so the prose match below covers both.
 *
 * Two shapes reach here and they mean different things to a user:
 *
 * - a VALUE pair — the document repeated a referenced value that has since
 *   changed, or was built from a stale cache. Retrying with fresh data works.
 * - a WRITER GATE, where the referring side is `$ownerId`: the signer is not
 *   the identity the referenced document says may write this. Retrying never
 *   works, so {@link isWriteGateError} splits it out.
 *
 * Both are permanent for the transition as submitted and neither charges the
 * document's token cost.
 *
 * The numeric code is matched on word boundaries (as `isDuplicateVoteError`
 * does for 40105): an unbounded substring would also fire on a document id or a
 * credit amount that happens to contain those five digits.
 */
export function isPropertyAgreementError(error: unknown): boolean {
  return (
    /referenceddocumentpropertymismatch|does not agree with the referenced document|\b40127\b/i
      .test(extractErrorMessage(error)) ||
    hasConsensusCode(error, [40127])
  )
}

/**
 * Checks whether the 40127 above is a WRITER GATE rather than a value
 * disagreement: the contract binds the writer's `$ownerId` to a property of the
 * referenced document (`where: {"<its>": "$ownerId"}` from 4.2.0-beta.7), so
 * only one identity may write the document at all.
 *
 * Drive names the referring property in the message — "the document's $ownerId
 * does not agree with the referenced document's sellerId (where on orderId)" —
 * and `$ownerId` on the LEFT is what makes it a gate. Yappr uses
 * these for "only the store owner lists items in a store", "only the seller
 * posts order status updates" and "only the buyer reviews their own order".
 */
export function isWriteGateError(error: unknown): boolean {
  // A gate is a 40127 that ALSO names `$ownerId` as the referring side. The
  // error itself goes to the broader predicate so its numeric code counts.
  return isPropertyAgreementError(error) && /the document's \$ownerid does not agree/i.test(extractErrorMessage(error))
}

/**
 * Checks if an error is Platform refusing a REPLACE that touched a property
 * the document type freezes — `DocumentImmutablePropertyChangedError`, state
 * code **40128**, new in protocol v14 / Platform 4.2.0-beta.2.
 *
 * Contract v9 declares `immutable` lists on `post` and `reply` (language, the
 * tag, the quote graph, the embed triple, a reply's parent linkage, and
 * `deleted` as immutable-but-settable). "Touched" covers a changed value, a
 * newly added property AND one the replacement dropped, so the only way to
 * hit this from the app is a tombstone whose preserve set has drifted from
 * the contract — a permanent, code-level rejection that must never be retried
 * or read as a transient failure.
 *
 * Matches the consensus error name and Drive's rendered phrasing, "property
 * '<p>' of document <id> (type '<t>') is immutable and cannot be changed by a
 * replace" (rs-dpp `document_immutable_property_changed_error.rs`), plus the
 * numeric code where the SDK attaches it as a labelled field.
 *
 * The numeric alternative is deliberately anchored to a `code` label rather
 * than matched as a bare substring: "40128" occurs inside ordinary millisecond
 * timestamps and credit amounts, and a false positive here would both mislabel
 * an unrelated failure and stop {@link retryPostCreation} retrying something
 * genuinely transient. The optional quote covers the `JSON.stringify` fallback
 * in {@link extractErrorMessage}, which renders the field as `"code":40128`.
 */
export function isImmutablePropertyChangedError(error: unknown): boolean {
  const msg = extractErrorMessage(error).toLowerCase()
  return (
    msg.includes('documentimmutablepropertychanged') ||
    hasConsensusCode(error, [40128]) ||
    (msg.includes('is immutable') && msg.includes('replace'))
  )
}

/**
 * Whether the error carries one of `codes`: as the numeric `code` a beta.6+
 * SDK error has ({@link consensusCodeOf}), or as a labelled code in its message
 * (`code=41107`, `"code":41107`) — never the bare digits, since five-digit codes
 * occur inside timestamps and credit amounts.
 */
export function hasConsensusCode(error: unknown, codes: readonly number[]): boolean {
  const numeric = consensusCodeOf(error)
  if (numeric !== null && codes.includes(numeric)) return true
  const message = extractErrorMessage(error)
  return codes.some((code) => new RegExp(`\\bcode"?\\s*[=:]\\s*${code}\\b`, 'i').test(message))
}

/**
 * Checks if Platform refused a create because the document id the client
 * built does not match the one consensus derives — `InvalidDocumentTransitionIdError`,
 * basic code **10405**, made reachable by protocol 14 (Platform 4.2.0-beta.3,
 * platform#4859), where the id commits to the identity contract nonce of the
 * create transition.
 *
 * wasm-dpp2 derives that id for Yappr (`lib/document-id.ts`, beta.4+), so
 * hitting this means the nonce or the entropy on the transition disagree with
 * what was signed, or the SDK and the network run different platform
 * versions — a code-level bug, never a user situation. Permanent: the
 * same transition is refused every time, and a fresh attempt builds a fresh
 * one anyway. Drive's phrasing: "Invalid document transition id <id>, expected <id>".
 */
export function isInvalidDocumentIdError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /invaliddocumenttransitionid/i.test(msg) ||
    /invalid document transition id .* expected/i.test(msg) ||
    hasConsensusCode(error, [10405])
  )
}

/**
 * Checks if Platform refused a document action because contract moderation
 * bars the signer — new in protocol 14 (platform#4830):
 *
 * - **41107** `ContractUserBannedError` — "Identity X is banned on contract Y
 *   and can not act on its documents";
 * - **41108** `ContractUserSuspendedError` — "... is suspended on contract Y
 *   until T and can not act on its documents";
 * - **41114** `ContractModerationCounterpartyBarredError` — the OTHER party is
 *   barred: "Identity X is banned or suspended on contract Y and can not be the
 *   <role> of a document" (e.g. a transfer or purchase whose recipient is banned).
 *
 * Permanent for the signer (a suspension lifts on its own, but not by
 * retrying), and distinct from a frozen token account: buying YAPP does not
 * help and the message must not suggest it.
 */
export function isModerationBarredError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    isBarredFromContractError(error) ||
    /contractmoderationcounterpartybarred/i.test(msg) ||
    /is banned or suspended on contract .* and can not be the/i.test(msg) ||
    hasConsensusCode(error, [41114])
  )
}

/**
 * The SIGNER is barred: banned (41107) or suspended (41108) from the contract,
 * as opposed to the counterparty case above. The UI resolves the standing and
 * its recorded reason for exactly these two (`reportBarredWrite`); a refusal
 * is paid and bumps the nonce, so retrying is pointless.
 */
export function isBarredFromContractError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /contractuser(banned|suspended)/i.test(msg) ||
    /is (banned|suspended) (from|on) (this|the )?contract/i.test(msg) ||
    /is (banned|suspended) on contract .* and can not act on its documents/i.test(msg) ||
    hasConsensusCode(error, [41107, 41108])
  )
}

/**
 * Checks if Platform refused a write over WHO PAYS THE GAS — the contract-owner
 * sponsorship of token-paid document actions, new in protocol 14
 * (platform#4826):
 *
 * - **40129** `GasFeesPaidByNotAllowedError` — the transition asked for a payer
 *   the document type does not offer;
 * - **40130** `InconsistentGasFeesPaidByInBatchError` — one batch, two payers;
 * - **40222** `GasSponsorInsufficientBalanceError` — the sponsoring contract
 *   owner cannot cover the fee right now.
 *
 * The first two are client bugs; the third is a state the user cannot fix and
 * that a retry will not change on its own. All permanent for the transition.
 */
export function isGasPayerError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /gasfeespaidbynotallowed|inconsistentgasfeespaidbyinbatch|gassponsorinsufficientbalance/i.test(msg) ||
    /asks for gas fees paid by .* but the document type only offers/i.test(msg) ||
    /the gas of a batch is paid by one identity/i.test(msg) ||
    /sponsoring the gas has balance .* is required/i.test(msg) ||
    hasConsensusCode(error, [40129, 40130, 40222])
  )
}

/**
 * Checks if Platform refused a document action over its ACTION FEE agreement —
 * fees a document type charges to the contract owner and moderators, new in
 * protocol 14 (platform#4851, #4858):
 *
 * - **40132** `DocumentActionFeeAgreementNotSetError` — the type charges a fee
 *   and the transition carries no agreement;
 * - **40133** `DocumentActionFeeAgreementMismatchError` — the agreement names
 *   different amounts or pricing than the type declares;
 * - **40134** `DocumentActionFeeMultiplierNotToleratedError` — the network fee
 *   multiplier moved past the tolerance the agreement allowed.
 *
 * Social v9 charges post and reply creates a fee to the moderators pot, so
 * 40132/40133 mean the client and the deployed contract disagree about the
 * amounts — either the contract was re-cut under the client, or the agreement
 * was not attached. Permanent for the transition as built.
 */
export function isActionFeeAgreementError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    isFeeMultiplierNotToleratedError(error) ||
    /documentactionfeeagreementnotset|documentactionfeeagreementmismatch/i.test(msg) ||
    /charges an action fee of .* and the transition carries no action fee agreement/i.test(msg) ||
    /charges an action fee of .* but the transition agreed to/i.test(msg) ||
    isModeratorsShareMismatchError(error) ||
    hasConsensusCode(error, [40132, 40133])
  )
}

/**
 * **40139** `DocumentActionFeeModeratorsShareMismatchError` (4.2.0-beta.4,
 * platform#4971): on an ELECTED contract the moderators part of an action fee
 * is the seated charter's share of the declared amount, and the agreement named
 * something else — or a discount while no charter is seated. Drive only
 * checks the share when the agreement offers LESS than the declared amount;
 * Yappr always agrees to the full declared moderators fee
 * (`actionFeeAgreementOptions`), which is accepted with or without a seated
 * charter, so this means a discount was attempted.
 * Message: "Document <action> of type <t> declares a moderators fee of <n>
 * credits; the transition agreed to <m>, which is not ...".
 */
export function isModeratorsShareMismatchError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /documentactionfeemoderatorssharemismatch/i.test(msg) ||
    /declares a moderators fee of .* the transition agreed to/i.test(msg) ||
    hasConsensusCode(error, [40139])
  )
}

/**
 * The 40134 member of the family on its own: the agreement's amounts were
 * right, but the epoch fee multiplier rose past the tolerance the signer
 * allowed. Unlike 40132/40133 this is not a stale client — the write path
 * forgets the multiplier it knew and the NEXT attempt re-reads it.
 */
export function isFeeMultiplierNotToleratedError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /documentactionfeemultipliernottolerated/i.test(msg) ||
    /agreed to an action fee priced with a fee multiplier/i.test(msg) ||
    hasConsensusCode(error, [40134])
  )
}

/**
 * 40222 on its own: the contract owner the transition PREFERRED as gas
 * sponsor is short of credits. Under `preferContractOwner` (the only offer
 * Yappr asks for) the network falls back to the signer instead of raising
 * this, so seeing it means the signer's own credits could not cover the write
 * either, or the transition insisted (`contractOwner`), which Yappr never does.
 */
export function isGasSponsorShortError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /gassponsorinsufficientbalance/i.test(msg) ||
    /sponsoring the gas has balance .* is required/i.test(msg) ||
    hasConsensusCode(error, [40222])
  )
}

/**
 * `ReferencedDocumentTypeNotDeletableError`, state code **40131** (protocol 14,
 * platform#4860): a `refersTo: deletableDocument` declaration points at a
 * document type whose documents cannot be deleted. Purely a contract-authoring
 * mistake, matched so it never falls through to a retry; the message is
 * "documents of referenced document type <t> in contract <c> can not be
 * deleted; a deletableDocument reference at path <p> requires ...".
 */
export function isReferencedTypeNotDeletableError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /referenceddocumenttypenotdeletable/i.test(msg) ||
    /a deletabledocument reference at path .* requires a document type whose documents can be deleted/i.test(msg) ||
    hasConsensusCode(error, [40131])
  )
}

/**
 * `TokenOncePerIdentityDistributionAlreadyClaimedError`, state code **40722**
 * (protocol 14, platform#4827): the identity already took a once-per-identity
 * token grant. Reached when a YAPP faucet-style grant is claimed twice; the
 * second claim is refused for good, and the user simply already has the tokens.
 * Message: "Token claim error: identity '<i>' already claimed the
 * once-per-identity distribution of token '<t>' at <ms>".
 */
export function isOncePerIdentityAlreadyClaimedError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /tokenonceperidentitydistributionalreadyclaimed/i.test(msg) ||
    /already claimed the once-per-identity distribution/i.test(msg) ||
    hasConsensusCode(error, [40722])
  )
}

/**
 * **10421** `DocumentPropertyMaxBytesExceededError` (4.2.0-beta.4,
 * platform#4957): a string property is within its `maxLength` in characters
 * but over its `maxBytes` cap in UTF-8 — emoji and non-Latin scripts take up to
 * four bytes a character. The user can fix it by shortening the text.
 * Message: "Property <p> is <n> bytes in UTF-8, over its maxBytes of <m>".
 */
export function isPropertyMaxBytesError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /documentpropertymaxbytesexceeded/i.test(msg) ||
    /bytes in utf-8, over its maxbytes of/i.test(msg) ||
    hasConsensusCode(error, [10421])
  )
}

/**
 * The document-level rules protocol 14 added in beta.4, other than `maxBytes`:
 *
 * - **10419** `DocumentPropertyNotDistinctError` (`distinctFrom`, #4917) — two
 *   identifier properties the type declares distinct are equal (following
 *   yourself, tipping yourself): "Document type "<t>" property "<p>" must
 *   differ from "<q>", but the two values are equal";
 * - **10422** `DocumentPropertyConstraintViolatedError` (`propertyConstraints`,
 *   #4962) — an integer rule between two properties failed: "A document of
 *   type "<t>" breaks its propertyConstraints rule "<rule>": <why>".
 *
 * Both are basic errors and permanent for the document as built. Drive
 * refuses a 10422 as a paid error, so the copy never says nothing was charged.
 */
export function isDocumentPropertyRuleError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /documentpropertynotdistinct|documentpropertyconstraintviolated/i.test(msg) ||
    /must differ from .*, but the two values are equal/i.test(msg) ||
    /breaks its propertyconstraints rule/i.test(msg) ||
    hasConsensusCode(error, [10419, 10422])
  )
}

/**
 * **40147** `DocumentDeleteConstraintViolatedError` (5.0.0-beta.3): the
 * owner's delete of a document breaks a rule of its type's `deleteConstraints`,
 * judged on the stored document (a poll that already has votes, say). Only the
 * owner's delete is judged; moderators and a `ttl` delete as before. It is a
 * state error, so it is paid, and retrying cannot help while the stored state
 * holds. Message: 'Document <id> of type "<t>" can not be deleted: it breaks
 * its deleteConstraints rule "<rule>": <why>'.
 */
export function isDeleteConstraintError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /documentdeleteconstraintviolated/i.test(msg) ||
    /can not be deleted: it breaks its deleteconstraints rule/i.test(msg) ||
    hasConsensusCode(error, [40147])
  )
}

/**
 * The `propertyConstraints` rule a 10422 names ("breaks its
 * propertyConstraints rule "<rule>""), or null.
 */
export function brokenPropertyRule(error: unknown): string | null {
  return /propertyconstraints rule "([^"]+)"/i.exec(extractErrorMessage(error))?.[1] ?? null
}

/** The document type a 10422 names ('A document of type "<t>" breaks ...'), or null. */
function ruleDocumentType(error: unknown): string | null {
  return /document of type "([^"]+)" breaks/i.exec(extractErrorMessage(error))?.[1] ?? null
}

/** The social types {@link PROPERTY_RULE_COPY} speaks for; other contracts reuse rule names like `media`. */
const SOCIAL_RULE_TYPES: ReadonlySet<string> = new Set(['post', 'reply', 'report'])

/** The copy for a 10422 on a social post, reply or report, or null for any other rule. */
function propertyRuleCopy(error: unknown): string | null {
  const rule = brokenPropertyRule(error)
  const docType = ruleDocumentType(error)
  if (!rule || (docType !== null && !SOCIAL_RULE_TYPES.has(docType))) return null
  return PROPERTY_RULE_COPY.get(rule) ?? null
}

/**
 * What each social-contract rule's 10422 means to a user (v13 names, and the
 * v9-v12 names they replaced). Each is a client bug or a stale client rather
 * than something the user typed, so the copy says what went wrong, not how
 * to fix the input.
 */
const INCOMPLETE_PRIVATE = 'The private post was incomplete. Try again.'
const UNBLANK_TOMBSTONE = 'Deleting it failed: the network expects it emptied completely. Reload and try again.'
const OTHER_NEEDS_NOTE = 'Say what is wrong with it in the details.'
const PROPERTY_RULE_COPY: ReadonlyMap<string, string> = new Map([
  ['parentIsRoot', 'This reply named the wrong post owner. Reload the thread and reply again.'],
  ['media', 'The attached media did not match its details. Remove it, attach it again and retry.'],
  ['privateNoMedia', 'A private post can\'t carry a public media link.'],
  ['privateAllOrNone', INCOMPLETE_PRIVATE],
  ['private', INCOMPLETE_PRIVATE],
  ['notEmpty', 'A post needs some text, media, a quote or a poll.'],
  ['blankTombstone', UNBLANK_TOMBSTONE],
  ['tombstoneIsBlank', UNBLANK_TOMBSTONE],
  ['live', 'This post was missing its live marker. Reload the app and try again.'],
  ['oneTarget', 'A report names exactly one post, reply or profile.'],
  ['boxOnContent', 'A profile report can\'t carry private content.'],
  ['otherNote', OTHER_NEEDS_NOTE],
  ['otherHasNote', OTHER_NEEDS_NOTE],
  // v21: the composer asks first (lib/services/banned-tag-service.ts); this is the ban that landed in between.
  ['noBannedTags', 'The moderators have banned one of this post\'s tags. Remove it to post.'],
])

/** The 10419 (`distinctFrom`) member of {@link isDocumentPropertyRuleError}. */
function isPropertyNotDistinctError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /documentpropertynotdistinct/i.test(msg) ||
    /must differ from .*, but the two values are equal/i.test(msg) ||
    hasConsensusCode(error, [10419])
  )
}

/**
 * A `refersTo` whose target exists but does not satisfy what the reference
 * declares (4.2.0-beta.4) — contract-authoring or client-code mistakes, never a
 * dead target:
 *
 * - **40135** `ReferencedContractRequirementNotMetError` — "referenced contract
 *   <c> for path <p> does not meet the reference's requirement <f> <v>";
 * - **40136** `ReferencedIdentityKeyRequirementNotMetError` — "referenced public
 *   key <k> of identity <i> for <t>.<p> has <f> <v>, the reference requires <w>";
 * - **40137** `ReferencedDocumentLookupInvalidError` — "invalid refersTo findBy
 *   (<keys>) declared at <p>: ..." from 4.2.0-beta.7; "invalid refersTo lookup
 *   through index <i> declared at <p>: ..." before it;
 * - **40138** `ReferencedDocumentListInvalidError` — "invalid refersTo inList
 *   <l> declared at <p>: ..." from 4.2.0-beta.7; "invalid refersTo listElement
 *   into inList <l> ..." before it;
 *
 * Both phrasings are matched: testnet nodes still render the older ones.
 */
export function isReferenceRequirementError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /referencedcontractrequirementnotmet|referencedidentitykeyrequirementnotmet|referenceddocumentlookupinvalid|referenceddocumentlistinvalid/i.test(msg) ||
    /referenced contract .* does not meet the reference's requirement/i.test(msg) ||
    /referenced public key .* the reference requires/i.test(msg) ||
    /invalid refersto (findby \(|inlist |lookup through index|listelement into inlist)/i.test(msg) ||
    hasConsensusCode(error, [40135, 40136, 40137, 40138])
  )
}

/**
 * **40142** `ReferencedDocumentRequirementNotMetError` (4.2.0-beta.7, #5041):
 * "referenced document <d> for path <p> does not meet the reference's
 * requirement <f> <v>". Today the only requirement is `minimumAgeBlocks`: the
 * commitment a create reveals is too young. That is transient, since a few
 * blocks later the same write passes, so it is kept out of the permanent
 * {@link isReferenceRequirementError}. It shares the "referenced … for path"
 * phrasing of a dead target, so {@link isReferenceNotFoundError} excludes it.
 * No Yappr contract declares such a reference yet.
 */
function isReferencedDocumentTooYoungError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /referenceddocumentrequirementnotmet/i.test(msg) ||
    /referenced document .* does not meet the reference's requirement/i.test(msg) ||
    hasConsensusCode(error, [40142])
  )
}

/**
 * **40149** `ReferencedDocumentPrecededError` (5.0.0-beta.5, `chooseFirst`): a
 * commit-and-reveal create found the writer's commitment, but another identity
 * holds a valid commitment to the same value from an earlier block, so theirs
 * wins. Permanent: the earlier commitment never goes away (barring its `ttl`),
 * so retrying the same write cannot pass. Message: "referenced document <d> for
 * path <p> is preceded in its chooseFirst order by document <e>, a valid
 * commitment of another identity holding the same <property>". It shares the
 * "referenced ... for path" phrasing of a dead target, which
 * {@link isReferenceNotFoundError} does not match. No Yappr contract declares
 * `chooseFirst` yet.
 */
export function isReferencedDocumentPrecededError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /referenceddocumentpreceded/i.test(msg) ||
    /is preceded in its choosefirst order/i.test(msg) ||
    hasConsensusCode(error, [40149])
  )
}

/**
 * **40148** `ReferencedDocumentRuleReadInvalidError` (5.0.0-beta.5): a
 * `propertyConstraints` rule reads, through a `refersTo` into another
 * contract's document type (`{ referenced: [reference, field] }`), a field
 * that type can not give it. Raised at contract registration and update, so a
 * running client only meets it if a contract it depends on is changed under it.
 * A contract-authoring mistake, permanent. Message: "propertyConstraints rule
 * <r> of <t> reads through <ref>: <why>".
 */
export function isReferencedRuleReadInvalidError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /referenceddocumentrulereadinvalid/i.test(msg) ||
    /propertyconstraints rule .* of .* reads through /i.test(msg) ||
    hasConsensusCode(error, [40148])
  )
}

/**
 * **40307** `VoteChoiceNotAllowedForVotePollError` (#4959): a masternode vote
 * named a choice the poll does not offer. Yappr casts no masternode votes
 * today; matched so a future election client never retries it.
 * Message: "VotePoll <p> does not allow the vote choice <c>".
 */
function isVoteChoiceNotAllowedError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /votechoicenotallowedforvotepoll/i.test(msg) ||
    /does not allow the vote choice/i.test(msg) ||
    hasConsensusCode(error, [40307])
  )
}

/**
 * What a 41200 means to a user: on a `notYetUsable` contract (mainnet v13)
 * posts, replies, reports and profile changes open once masternodes elect the
 * first moderation team.
 */
export const POSTING_CLOSED_COPY = 'Posting opens when the first community moderators are elected. Until then posts, replies, reports and profile changes are closed.'

/**
 * What a 41200 means on each moderated contract. Storefront and blog elect
 * teams of their own, so each opens on its own schedule, and each refusal
 * names only what it closes.
 */
export const MODERATION_CLOSED_COPY = {
  social: POSTING_CLOSED_COPY,
  storefront: 'Stores open when the first community store moderators are elected. Until then, stores, listings and reviews can\'t be created or changed.',
  blog: 'Blogs open when the first community blog moderators are elected. Until then, blogs, posts and comments can\'t be created or changed.',
} as const
export type ModerationClosedProduct = keyof typeof MODERATION_CLOSED_COPY

/** The moderated types of each contract (pinned against the contract files by error-utils.test). */
const SOCIAL_MODERATED_TYPES: ReadonlySet<string> = new Set(['post', 'reply', 'report', 'yapprProfile'])
const STOREFRONT_MODERATED_TYPES: ReadonlySet<string> = new Set(['store', 'storeItem', 'storeReview', 'itemReview', 'report'])
const BLOG_MODERATED_TYPES: ReadonlySet<string> = new Set(['blog', 'blogPost', 'blogComment', 'report'])
const MODERATED_TYPES: ReadonlyArray<[ModerationClosedProduct, ReadonlySet<string>]> = [
  ['social', SOCIAL_MODERATED_TYPES], ['storefront', STOREFRONT_MODERATED_TYPES], ['blog', BLOG_MODERATED_TYPES],
]

/**
 * The product a 41200 names by its document type, or `fallback` when it names
 * none Yappr knows or one several contracts declare (`report`: social,
 * storefront v10 and blog v9 each take reports), which only the write's own
 * product tells apart.
 */
function closedProductOf(error: unknown, fallback: ModerationClosedProduct): ModerationClosedProduct {
  const type = /documents of type\s+["'`]?([A-Za-z0-9_]+)["'`]?\s+on contract/i.exec(extractErrorMessage(error))?.[1]
  if (!type) return fallback
  const products = MODERATED_TYPES.filter(([, types]) => types.has(type)).map(([product]) => product)
  return products.length === 1 ? products[0] : fallback
}

/**
 * The closed copy for a 41200, for the product whose type it refused (the
 * write's own product, `fallback`, when the message names no type), or null
 * when the error is something else.
 */
export function moderationClosedCopy(error: unknown, fallback: ModerationClosedProduct = 'social'): string | null {
  return isModerationNotYetSeatedError(error) ? MODERATION_CLOSED_COPY[closedProductOf(error, fallback)] : null
}

/**
 * **41200** `ContractModeratedDocumentTypeNotYetUsableError` (elected
 * moderation, #4886/#4952): the contract declares elected moderation with a
 * `notYetUsable` interim, and no team is seated yet, so every document
 * transition on a moderated type is refused, paid. A user situation that lifts
 * on its own once an election seats a team — not by retrying.
 * Message: "Documents of type <t> on contract <c> can not be used until a
 * moderation team is seated".
 */
export function isModerationNotYetSeatedError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /contractmoderateddocumenttypenotyetusable/i.test(msg) ||
    /can not be used until a moderation team is seated/i.test(msg) ||
    hasConsensusCode(error, [41200])
  )
}

/**
 * **40140** `DocumentExpiredError` (4.2.0-beta.5, platform#5007): the document's
 * type declares a `ttl`, and its `$createdAt` plus the ttl has passed, so it can
 * no longer be replaced, transferred, bought, repriced or restored by a
 * moderator. The platform deletes it after the block; its owner may still
 * delete it. Paid and permanent.
 * Message: "Document <id> of type "<t>" on contract <c> expired at <ms>, its
 * $createdAt plus the type's time to live, which block time <ms> is not before".
 */
export function isDocumentExpiredError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /documentexpirederror/i.test(msg) ||
    /expired at \d+, its \$createdat plus the type's time to live/i.test(msg) ||
    hasConsensusCode(error, [40140])
  )
}

/**
 * An identity key past its `expiresAt` (protocol 14, platform#4798): 20016
 * `PublicKeyExpiredError` when it signs, 40219 `IdentityPublicKeyAlreadyExpiredError`
 * when it is added already expired. Matched only so {@link isTimeoutError} never
 * reads either as a gateway deadline.
 */
function isKeyExpiredError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /publickeyexpired|identitypublickeyalreadyexpired/i.test(msg) ||
    /identity public key \d+ (is )?expired at/i.test(msg) ||
    hasConsensusCode(error, [20016, 40219])
  )
}

/**
 * A contested create (a contested DPNS name, a moderation election charter)
 * the contest would not take:
 *
 * - **40114** `DocumentContestNotPaidForError` — the create stated less than
 *   the fund to join. From 4.2.0-beta.5 (platform#5039, #5034) a contender
 *   states the MOST it pays (`contestFund`) and is charged the fund to join:
 *   0.1 DASH for a DPNS name, doubling once the contest holds 250 contenders and
 *   again every 50 more. A create naming no `contestFund` has the SDK read the
 *   fund just before signing, so this means others joined in between, or a
 *   caller-stated cap was too low. Message: "Contest for document <id> was not
 *   paid for, needs payment of <n> Credits".
 * - **40141** `DocumentContestMaximumContendersReachedError` (#5029) — the
 *   contest already holds 1,000 contenders. Message: "The vote poll <p> already
 *   has 1000 contenders, the most a contest accepts".
 *
 * Both are paid refusals of the transition as built. Permanent for automatic
 * retry (the signed transition's stated fund cannot change); a manual retry
 * builds a new transition, which the SDK prices at the current join fund.
 */
export function isContestFundError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    isContestFullError(error) ||
    /documentcontestnotpaidfor/i.test(msg) ||
    /contest for document .* was not paid for, needs payment of/i.test(msg) ||
    hasConsensusCode(error, [40114])
  )
}

/**
 * **40111** `DocumentContestNotJoinableError`: the contest opened longer ago than
 * its join window (a week on mainnet for DPNS; the target's `joinWindow` for a
 * moderation election), so no new contender may enter until it ends. Message:
 * "Document Contest for vote_poll <p> is not joinable <info>, it started <t> and
 * it is now <t>, and you can only join for <d>".
 */
export function isContestNotJoinableError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /documentcontestnotjoinable/i.test(msg) ||
    /document contest for vote_poll .* is not joinable/i.test(msg) ||
    hasConsensusCode(error, [40111])
  )
}

/** The 40141 member of {@link isContestFundError}: the contest is full, and paying more does not help. */
export function isContestFullError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /documentcontestmaximumcontendersreached/i.test(msg) ||
    /already has \d+ contenders, the most a contest accepts/i.test(msg) ||
    hasConsensusCode(error, [40141])
  )
}

/**
 * The fund in credits a 40114 says the contest needs, or null. A caller that
 * wants to offer "pay up to X" reads it from here.
 */
export function contestFundNeededFromError(error: unknown): bigint | null {
  const match = /needs payment of (\d+) credits/i.exec(extractErrorMessage(error))
  return match ? BigInt(match[1]) : null
}

/**
 * **10002** `SerializedObjectParsingError` for bytes left over after a state
 * transition — refused, unpaid, from protocol 14 at 4.2.0-beta.5 (platform#5011).
 * A transition built by the SDK or by `lib/manual-batch.ts` is exactly its
 * bytes (pinned in `manual-batch.test.ts`), so this is a code-level defect: a
 * cached transition whose bytes were padded or concatenated.
 * Message (drive-abci `decode_raw_state_transitions` v1 wraps the inner
 * message, without the ProtocolError prefix): "Parsing of serialized object
 * failed due to: unable to deserialize dpp::state_transition::StateTransition:
 * <n> bytes left over after the value".
 */
export function isTrailingBytesError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return /bytes left over after the value/i.test(msg)
}

/**
 * 10418 `ContestedDocumentsTemporarilyNotAllowedError` ("Contested documents are
 * not allowed until epoch 4. Current epoch is 0") is NO LONGER PRODUCED from
 * 4.2.0-beta.5 (platform#4995 removed the gate); rs-dpp keeps the variant so
 * older nodes still decode. Matched so a pre-beta.5 node's refusal gets its own
 * message ("not accepted yet") instead of raw prose. Permanent for automatic
 * retry: the gate lifts with the epoch or an upgrade, not by resending.
 */
export function isContestedDocumentsNotYetAllowedError(error: unknown): boolean {
  const msg = extractErrorMessage(error)
  return (
    /contesteddocumentstemporarilynotallowed/i.test(msg) ||
    /contested documents are not allowed until epoch/i.test(msg) ||
    hasConsensusCode(error, [10418])
  )
}

/**
 * What a refused MODERATION transition (ban, warn, delete, restore, fee claim,
 * or a charter write of the election flow) means, for the moderator client.
 * Null when the error is none of these. The codes are shared with ordinary
 * writes in two places — 40105 (a unique value taken) and 40111 (a contest
 * not joinable) — so only a caller that knows it sent a moderation or a
 * charter should ask.
 */
export type ModerationErrorKind =
  | 'NOT_MODERATOR'
  | 'NOT_MODERATED'
  | 'TARGET_PROTECTED'
  | 'TYPE_NOT_DELETABLE'
  | 'DELETE_WINDOW_ELAPSED'
  | 'NOT_WARNED'
  | 'WARNING_LIMIT'
  | 'NO_REMOVAL_RECORD'
  | 'RESTORE_WINDOW_ELAPSED'
  | 'RESTORE_HASH_MISMATCH'
  | 'ALREADY_RESTORED'
  | 'UNIQUE_VALUE_TAKEN'
  | 'NOT_YET_SEATED'
  | 'ABILITY_NOT_GRANTED'
  | 'ADDED_MODERATOR_LIMIT'
  | 'REASON_NOT_LISTED'
  | 'INVALID_REASON_DOCUMENTS'
  | 'CHARTER_INVALID'
  | 'CONTEST_NOT_JOINABLE'
  | 'FIELD_NOT_CHANGEABLE'
  | 'MODERATOR_FIELD'
  | 'NOTHING_TO_CHANGE'
  | 'NOT_SETTLED_DELETABLE'
  | 'TEAM_NOT_SEATED'
  | 'NOT_SETTLED'
  | 'TEAM_ACTION_NOT_FOUND'
  | 'TEAM_ACTION_ALREADY_SIGNED'
  | 'SETTLED_DELETION_NOT_RESTORABLE'
  | 'TEAM_ACTION_COMPLETED'
  | 'TEAM_ACTION_DOCUMENT_CHANGED'
  | 'TEAM_MEMBER_ADDED_AFTER_DOCUMENT'
  | 'ALREADY_BANNED'
  | 'NOT_BANNED'
  | 'NOT_SUSPENDED'
  | 'SUSPENSION_NOT_IN_FUTURE'
  | 'TARGET_NOT_FOUND'
  | 'SELF_TARGET'
  | 'REASON_TOO_LONG'

/** Each kind: its consensus codes and the prose Drive renders (rs-dpp `#[error]`, 4.2.0-beta.4 onwards; the identity-list kinds at the end from v5.0.0-beta.1). */
const MODERATION_ERRORS: ReadonlyArray<readonly [ModerationErrorKind, readonly number[], RegExp]> = [
  // 41101 IdentityNotContractModeratorError; 41113 ContractFeeClaimNotAllowedError.
  // On an elected contract with a seated team the interim moderators, the owner
  // among them, get 41101 too, and the interim team's pot claim gets 41113.
  ['NOT_MODERATOR', [41101, 41113], /identitynotcontractmoderator|contractfeeclaimnotallowed|is not the owner or a moderator of contract|is not a recipient of the .* fee pot/i],
  // 41100: the contract keeps no such list (or no moderation at all).
  ['NOT_MODERATED', [41100], /contractmoderationnotenabled|contract .* does not keep a /i],
  // 41102: the owner and the moderators can not be moderated, nor their documents deleted.
  ['TARGET_PROTECTED', [41102], /contractmoderationtargetnotallowed|is the owner or a moderator of contract .* and can not be moderated/i],
  ['TYPE_NOT_DELETABLE', [41115], /documenttypenotdeletablebymoderators|can not be deleted by moderators/i],
  ['DELETE_WINDOW_ELAPSED', [41116], /documentmoderationwindowelapsed|could be deleted by moderators for .* seconds after that/i],
  ['NOT_WARNED', [41117], /contractusernotwarned|carries no warning on contract/i],
  ['WARNING_LIMIT', [41118], /contractuserwarninglimitreached|warnings on contract .* the most it may at a time/i],
  ['NO_REMOVAL_RECORD', [41119], /contractdocumentremovalnotfound|keeps no record of a moderator's deletion/i],
  ['RESTORE_WINDOW_ELAPSED', [41120], /documentrestorewindowelapsed|could be restored by moderators for .* milliseconds after that/i],
  ['RESTORE_HASH_MISMATCH', [41121], /documentrestorehashmismatch|the document brought back for .* hashes to/i],
  ['ALREADY_RESTORED', [41122], /contractdocumentalreadyrestored|was already restored by .*: it is live/i],
  // A restore re-inserts the document; a unique value someone took meanwhile
  // refuses it. The election flow meets it as a charter for a seated target.
  ['UNIQUE_VALUE_TAKEN', [40105], /duplicateuniqueindex|has duplicate unique properties/i],
  ['NOT_YET_SEATED', [41200], /contractmoderateddocumenttypenotyetusable|can not be used until a moderation team is seated/i],
  ['ABILITY_NOT_GRANTED', [41201], /contractmoderationabilitynotgranted|does not give its seated team the .* ability/i],
  ['ADDED_MODERATOR_LIMIT', [41202], /moderationcharteraddedmoderatorlimitreached|already has the .* added moderators contract/i],
  ['REASON_NOT_LISTED', [41203], /moderationreasonnotlisted|which the proposal .* of its seated team does not list/i],
  // 10904: over 16 documents, one named twice, or a malformed reasonDocumentId.
  ['INVALID_REASON_DOCUMENTS', [10904], /invalidcontractmoderationreasondocuments|the documents a contract moderation reason cites are invalid/i],
  ['CHARTER_INVALID', [11000, 11001], /moderationchartermalformedfield|moderationcharterrewardsplitnotonehundred|of the moderation charter is malformed|reward split of .* it must sum to 100%/i],
  ['CONTEST_NOT_JOINABLE', [40111], /documentcontestnotjoinable|document contest for vote_poll .* is not joinable/i],
  // 4.2.0-beta.7 `moderatorAbilities.changeFields` (platform#5158):
  // 41123 a field the type does not keep for its moderators;
  ['FIELD_NOT_CHANGEABLE', [41123], /documentfieldnotchangeablebymoderators|of documents of type .* can not be changed by moderators/i],
  // 41124 a non-moderator writing a moderator field (a reporter pre-setting `status`);
  ['MODERATOR_FIELD', [41124], /documentmoderatorfieldnotwritable|only the moderators of contract .* write field/i],
  // 10905 a change naming no field, a `$` property, or only values already held.
  ['NOTHING_TO_CHANGE', [10905], /invalidcontractmoderationdocumentfields|the fields a moderator's document change sets are invalid/i],
  // 5.0.0-beta.1 settled deletion (`deleteWithin` + `deleteSettled`): past a
  // type's window (41116 above) only the seated team deletes, by proposal and
  // approvals. 41204 the type sets no `deleteSettled`;
  ['NOT_SETTLED_DELETABLE', [41204], /documenttypenotdeletableoncesettled|does not let the moderators delete a settled document/i],
  // 41205 no team is seated (the interim never deletes a settled document);
  ['TEAM_NOT_SEATED', [41205], /contractmoderationteamnotseated|has no seated moderation team/i],
  // 41206 a proposal for a document still within its window;
  ['NOT_SETTLED', [41206], /documentnotsettled|which block time .* is within: it is not settled/i],
  // 41207-41211 an approval of an action never proposed, one the signer
  // already approved, a team deletion a restore tries to undo, an action that
  // already ran, and one whose document changed since the proposal.
  ['TEAM_ACTION_NOT_FOUND', [41207], /contractteamactiondoesnotexist|no team action .* was proposed on contract/i],
  ['TEAM_ACTION_ALREADY_SIGNED', [41208], /contractteamactionalreadysigned|already approved team action/i],
  ['SETTLED_DELETION_NOT_RESTORABLE', [41209], /settleddeletionnotrestorable|a deletion the team agreed on is not restored/i],
  ['TEAM_ACTION_COMPLETED', [41210], /contractteamactionalreadycompleted|team action .* on contract .* already ran/i],
  ['TEAM_ACTION_DOCUMENT_CHANGED', [41211], /contractteamactiondocumentchanged|changed since team action .* proposed its deletion/i],
  // 5.0.0-beta.2 (platform#5260): with `approvals` above 1,
  // `approversPredateDocument` defaults to true, and then a member the leader
  // added counts only for documents created strictly AFTER its addition (an
  // addition in the same block does not count). Its proposal or approval of
  // an older document's deletion is a 41212. The leader and elected members
  // always count, and `approversPredateDocument: false` lifts the rule.
  ['TEAM_MEMBER_ADDED_AFTER_DOCUMENT', [41212], /contractteammemberaddedafterdocument|was added at \d+, not before document .* was created/i],
  // The identity lists (rs-dpp at v5.0.0-beta.1): 41103 a ban of a banned
  // identity, 41104 an unban of one that is not banned, 41105 an unsuspend of
  // one that is not suspended (a lapsed suspension is swept by the identity's
  // next write), 41106 a suspension ending at or before the block time, 41109
  // a target identity that does not exist.
  ['ALREADY_BANNED', [41103], /contractuseralreadybanned|is already banned on contract/i],
  ['NOT_BANNED', [41104], /contractusernotbanned|is not banned on contract/i],
  ['NOT_SUSPENDED', [41105], /contractusernotsuspended|is not suspended on contract/i],
  ['SUSPENSION_NOT_IN_FUTURE', [41106], /contractsuspensionnotinfuture|ends at \d+ which is not after the block time/i],
  ['TARGET_NOT_FOUND', [41109], /contractmoderationtargetnotfound|moderated on contract .* does not exist/i],
  // 10901 a moderator naming itself; 10903 a reason text over 1024 BYTES (a
  // multi-byte character counts more than one).
  ['SELF_TARGET', [10901], /contractmoderationselftarget|can not moderate itself/i],
  ['REASON_TOO_LONG', [10903], /contractmoderationreasontoolong|text of a contract moderation reason is \d+ bytes long/i],
]

export function classifyModerationError(error: unknown): ModerationErrorKind | null {
  const msg = extractErrorMessage(error)
  for (const [kind, codes, prose] of MODERATION_ERRORS) {
    if (prose.test(msg) || hasConsensusCode(error, codes)) return kind
  }
  return null
}

/**
 * 40105 (DuplicateUniqueIndexError): a unique index already holds this value.
 * On v10 that is a second quote or repost of the same target by one author
 * (`post.ownerAndQuotedPost`/`ownerAndQuotedReply`).
 */
export function isDuplicateUniqueIndexError(error: unknown): boolean {
  return classifyModerationError(error) === 'UNIQUE_VALUE_TAKEN'
}

/**
 * Every protocol-14 rejection above that is permanent for the transition as
 * built — the set `retryPostCreation` must never retry and `categorizeError`
 * must never present as transient. `isReferenceNotFoundError` and
 * `isImmutablePropertyChangedError` stay separate because they carry their own
 * user-facing messages and retry rules.
 */
export function isPermanentProtocol14Error(error: unknown): boolean {
  return (
    isInvalidDocumentIdError(error) ||
    isModerationBarredError(error) ||
    isTokenPausedError(error) ||
    isTokenNotTransferableError(error) ||
    isGasPayerError(error) ||
    isActionFeeAgreementError(error) ||
    isReferencedTypeNotDeletableError(error) ||
    isOncePerIdentityAlreadyClaimedError(error) ||
    isPropertyMaxBytesError(error) ||
    isDocumentPropertyRuleError(error) ||
    isDeleteConstraintError(error) ||
    isReferencedDocumentPrecededError(error) ||
    isReferencedRuleReadInvalidError(error) ||
    isReferenceRequirementError(error) ||
    isVoteChoiceNotAllowedError(error) ||
    isModerationNotYetSeatedError(error) ||
    isDocumentExpiredError(error) ||
    isContestFundError(error) ||
    isTrailingBytesError(error) ||
    isContestedDocumentsNotYetAllowedError(error)
  )
}

/**
 * Categorizes common Dash Platform errors and returns a user-friendly message.
 * `action` names what failed in the generic fallback ("Failed to <action>: …"),
 * so a message that could not be sent is not reported as a post.
 */
export function categorizeError(error: unknown, action = 'create post'): string {
  // Protocol-14 rejections, all permanent for the transition as built. Ordered
  // most-specific first; none may fall through to the "buy YAPP" or "network"
  // messages below, which would send the user chasing the wrong fix.
  if (isModerationBarredError(error)) {
    return 'Your account has been banned or suspended here by a moderator, so this action isn\'t allowed right now.'
  }
  if (isModerationNotYetSeatedError(error)) {
    return MODERATION_CLOSED_COPY[closedProductOf(error, 'social')]
  }
  if (isPropertyMaxBytesError(error)) {
    // maxLength counts characters and the UI enforces it; maxBytes counts
    // UTF-8, where an emoji or a non-Latin letter takes up to four.
    return 'This is too long for the network once emoji and special characters are counted. Shorten it and try again.'
  }
  // No "nothing was charged": Drive refuses a 10422 as a paid error
  // (platform batch/tests/document/property_constraints.rs).
  if (isPropertyNotDistinctError(error)) {
    return 'The network doesn\'t allow this combination: you can\'t do this to yourself.'
  }
  if (isDocumentPropertyRuleError(error)) {
    return propertyRuleCopy(error) ?? 'The network doesn\'t allow this combination of values. Check what you entered and try again.'
  }
  if (isDeleteConstraintError(error)) {
    // Paid, like the 10422 above, so no "nothing was charged".
    return 'This can\'t be deleted anymore.'
  }
  if (isReferencedDocumentPrecededError(error)) {
    return 'Someone else got there first, so this can\'t be completed.'
  }
  if (isReferencedRuleReadInvalidError(error)) {
    return 'This isn\'t available right now. Try again later.'
  }
  if (isOncePerIdentityAlreadyClaimedError(error)) {
    return 'You\'ve already claimed this — it can only be claimed once per account.'
  }
  if (isReferencedDocumentTooYoungError(error)) {
    return 'What this depends on was only just published. Wait a minute and try again.'
  }
  if (isGasSponsorShortError(error)) {
    // Only reachable for a transition that INSISTS on the contract owner; Yappr
    // always prefers, which falls back to the signer instead of raising this.
    // Kept so it never reads as "buy more YAPP" if that ever changes.
    return 'Yappr couldn\'t cover the network fee for this right now. Try again, or switch to paying in credits.'
  }
  if (isGasPayerError(error)) {
    return 'This action can\'t be paid for right now. Nothing was charged — try again later.'
  }
  if (isModeratorsShareMismatchError(error)) {
    // Not a stale client, so not "reload": the discounted moderators share did
    // not match what the seated charter takes. Paying the full fee always passes.
    return 'The moderator fee share didn\'t match what the seated moderation charter takes. Nothing was posted — try again at the full fee.'
  }
  if (isDocumentExpiredError(error)) {
    return 'This has expired and can no longer be changed. The network removes it shortly.'
  }
  if (isContestFullError(error)) {
    return 'Too many people are already competing for this, so the contest is closed to new entries.'
  }
  if (isContestFundError(error)) {
    return 'Joining this contest now costs more than was offered, because others joined first. Try again to pay the current amount.'
  }
  if (isContestedDocumentsNotYetAllowedError(error)) {
    return 'This network does not accept contested names yet. Try again later, or pick a name that is not contested.'
  }
  if (isFeeMultiplierNotToleratedError(error)) {
    return 'The network\'s fee level changed while this was being sent. Nothing was posted — try again.'
  }
  if (isIdentityNonceConflictError(error)) {
    return 'Another write from your account went out at the same moment, so this one was not saved. Try again.'
  }
  if ([CREATE_NOT_RECORDED_ERROR, PENDING_WRITE_ERROR, NONCE_STORE_ERROR].includes(extractErrorMessage(error))) {
    return extractErrorMessage(error)
  }
  if (isActionFeeAgreementError(error)) {
    return 'This app is out of date with the network\'s fee rules. Reload to get the latest version.'
  }
  if (
    isInvalidDocumentIdError(error) ||
    isTrailingBytesError(error) ||
    isReferencedTypeNotDeletableError(error) ||
    isReferenceRequirementError(error) ||
    isVoteChoiceNotAllowedError(error)
  ) {
    // Both are code-level defects, not user situations; say so rather than
    // dressing them up as something the user can act on.
    return 'Something went wrong building this action, so the network refused it. Nothing was charged. Please report this.'
  }

  // Permanent and specific, like the reference family below: no amount of
  // YAPP, retrying or reconnecting changes the outcome.
  if (isImmutablePropertyChangedError(error)) {
    return 'Part of this post can no longer be changed once it has been published.'
  }

  // A reference rejection is permanent and specific: say what is actually wrong
  // rather than offering YAPP or a retry.
  if (isReferenceNotFoundError(error)) {
    // A document target names its type: "referenced deletable document (own
    // contract, document type post) <id> not found for path quotedPostId".
    // Posts and replies are permanent for their owners on v9, so a missing one
    // was taken down by the contract's moderators. On v10 authors delete too.
    const documentType = /\breferenced \w+ document \([^)]*\bdocument type (\w+)/i.exec(extractErrorMessage(error))?.[1]
    if (documentType === 'post' || documentType === 'reply') {
      return authorDeletesLeaveHoles()
        ? `That ${documentType} was deleted, so this action can't be completed.`
        : `That ${documentType} was removed by the moderators, so this action can't be completed.`
    }
    if (documentType) return 'What this points to no longer exists on Dash Platform, so this action can\'t be completed.'
    return 'That account no longer exists on Dash Platform, so this action can\'t be completed.'
  }

  // Before the generic agreement message: a gate is about WHO is signing, and
  // telling that user to "try again" would be wrong.
  if (isWriteGateError(error)) {
    return 'Only the owner of this store, order or listing can do that.'
  }

  if (isPropertyAgreementError(error)) {
    return 'This is out of date — reload the page and try again.'
  }

  // A paused token can't pay at all, whatever the balance. Where it is paused
  // for good every write already plans credits, so trying again pays credits;
  // where its owner paused it, credits are the way out only on an optional cost.
  if (isTokenPausedError(error)) {
    if (yappIsPausedForGood()) return 'YAPP can\'t be spent right now. Try again to pay with credits instead.'
    return paymentIsChoosable('post')
      ? 'YAPP payments are paused right now. Switch to paying in credits in Settings.'
      : 'YAPP payments are paused right now, so this can\'t go through. Try again later.'
  }

  // Before the balance checks: no balance lets a non-transferable YAPP move.
  if (isTokenNotTransferableError(error)) {
    return 'YAPP can\'t be sent to other accounts or spent outside Yappr.'
  }

  // Check frozen before insufficient-balance: a frozen account can't spend even
  // with a positive balance, and buying more YAPP won't unfreeze it.
  if (isFrozenBalanceError(error)) {
    return 'Your account is suspended (frozen) and can\'t spend YAPP right now. Contact a moderator to be reinstated.'
  }

  if (isInsufficientTokenError(error)) {
    // Where the contract prices actions OPTIONALLY (v9), YAPP is not the only
    // way to act, and a balance that went stale between planning and signing
    // lands here: offering only to sell more would hide the free option. The
    // way out is read through the topology, so the advice never names one the
    // contract does not offer. Where YAPP is locked (v10 onwards) it cannot be
    // bought. Trying again pays credits: on v10–v13 (paused for good) YAPP is
    // never planned for a social write, and on v14 a balance below the cost
    // plans credits.
    if (yappIsLocked()) return 'You don\'t have enough YAPP. Try again to pay with credits instead.'
    return paymentIsChoosable('post')
      ? 'You don\'t have enough YAPP. Buy more, or switch to paying in credits in Settings.'
      : 'You don\'t have enough YAPP. Buy more to keep posting.'
  }

  const errorMessage = extractErrorMessage(error)

  // A proof the SDK had no quorum key to check (a rotation in progress): when
  // it is a write's result, the write may well have landed. Not the quorum
  // SERVICE being unreachable, which is the outage copy below.
  if (isQuorumKeyUnavailableError(error)) {
    return UNCONFIRMED_WRITE_MESSAGE
  }

  if (
    errorMessage.includes('no available addresses') ||
    errorMessage.includes('quorum source unavailable') ||
    errorMessage.includes('Missing response message')
  ) {
    return 'Dash Platform is temporarily unavailable. Please try again in a few moments.'
  }

  if (
    errorMessage.includes('Network') ||
    errorMessage.includes('connection') ||
    errorMessage.includes('timeout')
  ) {
    return 'Network error. Please check your connection and try again.'
  }

  if (
    errorMessage.includes('Private key not found') ||
    errorMessage.includes('Not logged in')
  ) {
    return 'Your session has expired. Please sign in again.'
  }

  return `Failed to ${action}: ${errorMessage}`
}
