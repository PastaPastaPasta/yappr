// Stands in for the token, tip and nonce services in the payment-modal fixture: no
// transition is built or sent. Each wallet request built, each local payment and each
// balance or tip-history read goes through `paymentTest`, so a test can steer them.
import type { SentTipMatch } from '../../lib/services/tip-history-service'
import { EARLIER_PAYMENT_PAID_ERROR, EarlierPaymentNoticeError, PAYMENT_PENDING_ERROR } from '../../lib/error-utils'

interface Deferred<T> { promise: Promise<T>; resolve: (value: T) => void }
function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

type Outcome = 'paid' | 'not-paid' | 'open' | 'unknown'

/** The earlier request the "went through" notice is about. */
const NOTICE_NONCE = BigInt(55)

const state = {
  balance: BigInt(1000),
  /** Where a shown request stands when it is shown again (`holdWalletRequest`), and what its nonce proves. */
  hold: 'live' as 'live' | 'held' | 'gone',
  outcome: 'open' as Outcome,
  outcomeReads: 0,
  heldOutcome: null as Deferred<Outcome> | null,
  /** What a request another modal showed, known only by its nonce, proves once cancelled. */
  earlierOutcome: 'not-paid' as Outcome,
  /** The nonces a cancel reports taken before its no-op ('executed' or 'unknown'); null: the last request built. */
  cancelSpent: null as bigint[] | null,
  builds: [] as { kind: 'purchase' | 'tip'; ownerId: string }[],
  localPayments: 0,
  balanceReads: 0,
  heldBalance: null as Deferred<bigint> | null,
  heldTipCheck: null as Deferred<{ success: boolean; error?: string }> | null,
  /** What cancelling an earlier wallet request shows, and how often it was asked for. */
  cancelOutcome: 'cancelled' as 'cancelled' | 'executed' | 'unknown' | 'open',
  cancels: 0,
  /** A new request is refused as held back by another open one. */
  buildHeld: false,
  /** Requests are refused while an earlier one that went through has not been acknowledged (#950). */
  earlierPaid: false,
  acknowledged: 0,
  /** The next build waits for `releaseBuild` (a payment's write lock reading earlier requests). */
  heldBuild: null as Deferred<void> | null,
  /** Nonces of shown requests a modal forgot once it showed their outcome. */
  forgotten: [] as bigint[],
  /** Nonces of requests a cancel found taken, whose receipts are still unread. */
  taken: [] as bigint[],
  /** What the cancel notice last asked to have read again. */
  lastReviewed: [] as bigint[],
  /** Another tab forgets what a cancel found taken before this tab reviews it. */
  dropTakenOnCancel: false,
  /** The next local purchase answers only on `releaseBuy`. */
  heldBuy: null as Deferred<{ success: boolean; error?: string; errorCode?: string; heldNonces?: bigint[] }> | null,
}

declare global {
  interface Window {
    paymentTest: {
      state: typeof state
      holdNextBalance: () => void
      releaseBalance: (value: number) => void
      holdNextTipCheck: () => void
      releaseTipCheck: (success: boolean) => void
      holdNextBuy: () => void
      releaseBuy: (error: string) => void
      holdNextBuild: () => void
      releaseBuild: () => void
      holdNextOutcome: () => void
      releaseOutcome: (outcome: Outcome) => void
    }
  }
}

window.paymentTest = {
  state,
  holdNextBalance: () => { state.heldBalance = deferred() },
  releaseBalance: (value) => { state.heldBalance?.resolve(BigInt(value)); state.heldBalance = null },
  holdNextTipCheck: () => { state.heldTipCheck = deferred() },
  releaseTipCheck: (success) => { state.heldTipCheck?.resolve(success ? { success } : { success, error: 'Not found yet.' }); state.heldTipCheck = null },
  holdNextBuy: () => { state.heldBuy = deferred() },
  releaseBuy: (error) => { state.heldBuy?.resolve({ success: false, error, errorCode: 'NETWORK_ERROR', heldNonces: [NOTICE_NONCE] }); state.heldBuy = null },
  holdNextBuild: () => { state.heldBuild = deferred() },
  releaseBuild: () => { state.heldBuild?.resolve(); state.heldBuild = null },
  holdNextOutcome: () => { state.heldOutcome = deferred() },
  releaseOutcome: (outcome) => { state.heldOutcome?.resolve(outcome); state.heldOutcome = null },
}

const request = (kind: 'purchase' | 'tip', ownerId: string, amount: bigint, to = '') => {
  if (state.buildHeld) throw new Error(PAYMENT_PENDING_ERROR)
  if (state.earlierPaid) throw new EarlierPaymentNoticeError(EARLIER_PAYMENT_PAID_ERROR, [NOTICE_NONCE])
  state.builds.push({ kind, ownerId })
  const nonce = BigInt(100 + state.builds.length)
  const payment = kind === 'tip'
    ? { kind: 'transfer' as const, nonce, to, amount }
    : { kind: 'directPurchase' as const, nonce, amount, cost: amount * BigInt(1000) }
  return { bytes: new Uint8Array([kind === 'tip' ? 2 : 1, state.builds.length]), nonce, discard: async () => {}, payment }
}

export const MIN_YAPP_PURCHASE = BigInt(100)
export const tokenService = {
  getBalance: async (): Promise<bigint> => {
    state.balanceReads++
    return state.heldBalance ? state.heldBalance.promise : state.balance
  },
  getPricePerToken: async () => BigInt(1000),
  canSignTokenTransitions: async () => false,
  buyYapp: async () => {
    state.localPayments++
    if (state.heldBuy) return state.heldBuy.promise
    return { success: false, error: 'Needs a key', errorCode: 'NEEDS_CRITICAL_KEY' }
  },
}

export const buildUnsignedDirectPurchaseTransition = async (ownerId: string, amount: bigint) => {
  if (state.heldBuild) await state.heldBuild.promise
  return request('purchase', ownerId, amount)
}
export const buildUnsignedYappTipTransition = async (ownerId: string, recipientId: string, amount: bigint) => request('tip', ownerId, amount, recipientId)
export const holdWalletRequest = async () => state.hold
export const forgetWalletRequests = async (...[, , nonces]: [string, string, bigint[]]) => {
  // The notice an earlier paid request raised was shown: it stops holding payments back.
  if (nonces.includes(NOTICE_NONCE)) {
    state.acknowledged++
    state.earlierPaid = false
  }
  state.forgotten.push(...nonces)
  state.taken = state.taken.filter(nonce => !nonces.includes(nonce))
}
/** The last request built (this modal's own, `outcome`) and every one a cancel found taken (`earlierOutcome`). */
export const reviewEarlierRequests = async (...[, , reviewed = []]: [string, string, bigint[]?]) => {
  state.lastReviewed = reviewed
  const result = { paid: [] as bigint[], maybe: [] as bigint[], live: [] as bigint[], unknown: [] as bigint[] }
  const own = state.builds.length > 0 ? BigInt(100 + state.builds.length) : null
  const sort = (nonce: bigint, outcome: Outcome) => {
    if (outcome === 'paid') result.paid.push(nonce)
    else if (outcome === 'open') result.live.push(nonce)
    else if (outcome === 'unknown') result.unknown.push(nonce)
  }
  const earlier = state.heldOutcome ? await state.heldOutcome.promise : state.earlierOutcome
  if (own !== null && !state.forgotten.includes(own)) sort(own, state.outcome)
  // A reviewed request whose receipt went (another tab showed it) is read again.
  for (const nonce of reviewed) if (nonce !== own && !state.taken.includes(nonce)) state.taken.push(nonce)
  for (const nonce of state.taken.filter(other => other !== own)) sort(nonce, earlier)
  if (earlier === 'not-paid') state.taken = state.taken.filter(nonce => nonce === own)
  return result
}
export const walletPaymentOutcome = async (): Promise<Outcome> => {
  state.outcomeReads++
  return state.heldOutcome ? state.heldOutcome.promise : state.outcome
}
export const earlierRequestOutcome = async (): Promise<Outcome> => (state.heldOutcome ? state.heldOutcome.promise : state.earlierOutcome)
export const cancelWalletRequests = async () => {
  state.cancels++
  if (state.cancelOutcome !== 'open') state.hold = 'gone'
  // A request the no-op took never paid.
  if (state.cancelOutcome === 'cancelled') state.outcome = 'not-paid'
  const spent = state.cancelSpent ?? (state.cancelOutcome === 'executed' || state.cancelOutcome === 'unknown' ? [BigInt(100 + state.builds.length)] : [])
  if (!state.dropTakenOnCancel) state.taken.push(...spent.filter(nonce => !state.taken.includes(nonce)))
  return { outcome: state.cancelOutcome, spent, cancelled: state.cancelOutcome === 'cancelled' ? [BigInt(100 + state.builds.length)] : [] }
}

export const CREDITS_PER_DASH = 100_000_000_000
export const MIN_TIP_CREDITS = 100_000
export const tipService = {
  formatDash: (dash: number) => `${dash} DASH`,
  creditsToDash: (credits: number) => credits / CREDITS_PER_DASH,
  dashToCredits: (dash: number) => Math.round(dash * CREDITS_PER_DASH),
  validateYappTip: () => null,
  tipMatch: (recipientId: string, amount: bigint): SentTipMatch => ({ recipientId, amount } as unknown as SentTipMatch),
  tipNoteFor: () => undefined,
  confirmYappTip: async () => (state.heldTipCheck ? state.heldTipCheck.promise : { success: false, error: 'Not found yet.' }),
  sendYappTipLocal: async () => {
    state.localPayments++
    return { success: true }
  },
  sendTip: async () => ({ success: false, error: 'Not used here' }),
}

export const tipHistoryService = { getTipsSent: async () => [], clearCache: () => {} }
export const matchesSentTip = () => false
export const unifiedProfileService = { getPaymentUris: async () => [] }
