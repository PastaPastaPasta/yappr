/**
 * A wallet payment request keeps a receipt from the moment its QR is built
 * until whether it paid has been read by its nonce and, when it did, shown
 * (#950): a wallet can pay long after the QR closed, and the reservation goes
 * with the next write, so a new payment must never go out without a word that
 * the earlier one went through.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const sdk = vi.hoisted(() => ({ identities: { contractNonce: vi.fn() } }))
vi.mock('./evo-sdk-service', () => ({ getEvoSdk: async () => sdk }))
type Outcome = 'paid' | 'not-paid' | 'open' | 'unknown'
const walletPaymentOutcome = vi.hoisted(() => vi.fn<(ownerId: string, payment: { nonce: bigint }) => Promise<Outcome>>(async () => 'not-paid'))
const earlierRequestOutcome = vi.hoisted(() => vi.fn<(ownerId: string, nonce: bigint) => Promise<Outcome>>(async () => 'not-paid'))
vi.mock('./wallet-payment-outcome', () => ({ walletPaymentOutcome, earlierRequestOutcome }))
const voidNonce = vi.hoisted(() => vi.fn<(ownerId: string, contractId: string, nonce: bigint) => Promise<'voided' | 'taken'>>())
vi.mock('./nonce-void', () => ({ voidNonce, VoidNotSentError: class extends Error {} }))

const storage = new Map<string, string>()
const storageFull = { value: false }
vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    if (storageFull.value) throw new DOMException('quota', 'QuotaExceededError')
    storage.set(key, value)
  },
  removeItem: (key: string) => { storage.delete(key) },
})

import { YAPPR_CONTRACT_ID } from '@/lib/constants'
import { EarlierPaymentNoticeError, EARLIER_PAYMENT_PAID_ERROR, EARLIER_PAYMENT_UNCHECKED_ERROR, EARLIER_PAYMENT_UNREADABLE_ERROR, NONCE_STORE_ERROR, PAYMENT_PENDING_ERROR } from '@/lib/error-utils'
import { WALLET_TOKEN_SCOPE, addReceipts, allocateNonce, awaitPaymentNonce, cancelWalletRequests, loadReceipts, loadReservation, reserveNonce } from './identity-nonce'
import { forgetWalletRequests, reviewEarlierRequests, settleReceipts } from './wallet-receipts'
import type { TransferPayment } from './wallet-payment-outcome'

const n = (value: number) => BigInt(value)
const YAPPR = YAPPR_CONTRACT_ID
let owner = 0
let OWNER = ''

const tip = (nonce: number): TransferPayment => ({ kind: 'transfer', nonce: n(nonce), to: 'recipient', amount: n(5) })

/** A tip QR shown at `nonce` with Platform at `nonce - 1`, as `buildUnsignedTokenBatch` leaves it. */
function showQr(nonce: number) {
  reserveNonce(OWNER, YAPPR, n(nonce), n(nonce - 1), WALLET_TOKEN_SCOPE)
  addReceipts(OWNER, YAPPR, [{ nonce: n(nonce), payment: tip(nonce) }])
}

/** The requests the last notice a payment raised is about (what a modal forgets once it shows it). */
let lastNotice: bigint[] = []
const settled = (promise: Promise<unknown>) => promise.then(() => 'ok', (error: Error) => {
  if (error instanceof EarlierPaymentNoticeError) lastNotice = error.nonces
  return error.message
})
/** A modal showed the last notice. */
const acknowledge = () => forgetWalletRequests(OWNER, YAPPR, lastNotice)

beforeEach(() => {
  storage.clear()
  storageFull.value = false
  OWNER = `owner-${++owner}`
  sdk.identities.contractNonce.mockReset()
  walletPaymentOutcome.mockReset()
  walletPaymentOutcome.mockResolvedValue('not-paid')
  earlierRequestOutcome.mockReset()
  earlierRequestOutcome.mockResolvedValue('not-paid')
  voidNonce.mockReset()
  voidNonce.mockRejectedValue(new Error('transport error: Failed to fetch'))
})

describe('a QR the wallet paid after it closed, whose reservation a later write dropped', () => {
  beforeEach(() => {
    showQr(101)
    // The wallet pays at 101; a create then reserves 102, dropping the spent request from pending.
    reserveNonce(OWNER, YAPPR, n(102), n(101))
    sdk.identities.contractNonce.mockResolvedValue(n(102))
  })

  it('keeps its receipt', () => {
    expect(loadReservation(OWNER, YAPPR)?.pending.map(p => p.nonce)).toEqual([n(102)])
    expect(loadReceipts(OWNER, YAPPR)).toEqual([{ nonce: n(101), payment: tip(101) }])
  })

  it('holds every payment back until its message has been shown, then lets the next one go', async () => {
    walletPaymentOutcome.mockResolvedValue('paid')
    expect(await settled(settleReceipts(OWNER, YAPPR))).toBe(EARLIER_PAYMENT_PAID_ERROR)
    expect(walletPaymentOutcome).toHaveBeenCalledWith(OWNER, tip(101))
    // A modal that never showed it (closed mid-check) acknowledged nothing: it is said again, without a lookup.
    walletPaymentOutcome.mockClear()
    expect(await settled(settleReceipts(OWNER, YAPPR))).toBe(EARLIER_PAYMENT_PAID_ERROR)
    expect(walletPaymentOutcome).not.toHaveBeenCalled()
    await acknowledge()
    expect(loadReceipts(OWNER, YAPPR)).toEqual([])
    expect(await settled(settleReceipts(OWNER, YAPPR))).toBe('ok')
  })

  it('forgets only the requests the shown notice named, not one a later unshown attempt found', async () => {
    walletPaymentOutcome.mockResolvedValue('paid')
    await settled(settleReceipts(OWNER, YAPPR))
    const shownByA = lastNotice
    expect(shownByA).toEqual([n(101)])
    // The wallet pays 102 too; attempt B finds both, and its modal closes before showing anything.
    showQr(102)
    reserveNonce(OWNER, YAPPR, n(103), n(102))
    sdk.identities.contractNonce.mockResolvedValue(n(103))
    await settled(settleReceipts(OWNER, YAPPR))
    expect(lastNotice).toEqual([n(101), n(102)])
    await forgetWalletRequests(OWNER, YAPPR, shownByA)
    expect(await settled(settleReceipts(OWNER, YAPPR))).toBe(EARLIER_PAYMENT_PAID_ERROR)
    expect(lastNotice).toEqual([n(102)])
  })

  it('acknowledges only what this tab announced, not one proved paid since', async () => {
    walletPaymentOutcome.mockResolvedValue('paid')
    await settled(settleReceipts(OWNER, YAPPR))
    addReceipts(OWNER, YAPPR, [{ nonce: n(99), payment: tip(99), paid: true }])
    await acknowledge()
    expect(loadReceipts(OWNER, YAPPR).map(r => r.nonce)).toEqual([n(99)])
  })

  it('is dropped, raising the floor, when another payment took its nonce or it never paid', async () => {
    showQr(103)
    sdk.identities.contractNonce.mockResolvedValue(n(103))
    expect(await settled(settleReceipts(OWNER, YAPPR))).toBe('ok')
    expect(loadReceipts(OWNER, YAPPR)).toEqual([])
    expect(loadReservation(OWNER, YAPPR)?.floor).toBeGreaterThanOrEqual(n(103))
  })

  it('holds payments back while whether it paid cannot be read, and keeps it', async () => {
    walletPaymentOutcome.mockResolvedValue('unknown')
    expect(await settled(settleReceipts(OWNER, YAPPR))).toBe(EARLIER_PAYMENT_UNCHECKED_ERROR)
    expect(loadReceipts(OWNER, YAPPR)).toHaveLength(1)
  })

  it('says once that it may have gone through after its record stays unreadable, then lets payments go', async () => {
    walletPaymentOutcome.mockResolvedValue('unknown')
    expect(await settled(settleReceipts(OWNER, YAPPR))).toBe(EARLIER_PAYMENT_UNCHECKED_ERROR)
    expect(await settled(settleReceipts(OWNER, YAPPR))).toBe(EARLIER_PAYMENT_UNCHECKED_ERROR)
    expect(await settled(settleReceipts(OWNER, YAPPR))).toBe(EARLIER_PAYMENT_UNREADABLE_ERROR)
    expect(await settled(settleReceipts(OWNER, YAPPR))).toBe(EARLIER_PAYMENT_UNREADABLE_ERROR)
    await acknowledge()
    expect(await settled(settleReceipts(OWNER, YAPPR))).toBe('ok')
  })

  it('never counts a failed nonce read towards giving up on it', async () => {
    sdk.identities.contractNonce.mockRejectedValue(new Error('deadline exceeded'))
    for (let attempt = 0; attempt < 5; attempt++) expect(await settled(settleReceipts(OWNER, YAPPR))).toBe(EARLIER_PAYMENT_UNCHECKED_ERROR)
  })

  it('says it could not check, keeping every receipt, when the nonce read fails', async () => {
    sdk.identities.contractNonce.mockRejectedValue(new Error('deadline exceeded'))
    expect(await settled(settleReceipts(OWNER, YAPPR))).toBe(EARLIER_PAYMENT_UNCHECKED_ERROR)
    expect(loadReceipts(OWNER, YAPPR)).toHaveLength(1)
  })

  it('survives a tab on an older build rewriting the reservation', async () => {
    const key = `yappr:nonce-reservation:${OWNER}:${YAPPR}`
    storage.set(key, JSON.stringify({ mark: '102', floor: '101', pending: [] }))
    walletPaymentOutcome.mockResolvedValue('paid')
    expect(await settled(settleReceipts(OWNER, YAPPR))).toBe(EARLIER_PAYMENT_PAID_ERROR)
  })

  it('holds a new wallet request back too, through awaitPaymentNonce', async () => {
    walletPaymentOutcome.mockResolvedValue('paid')
    expect(await settled(awaitPaymentNonce(OWNER, YAPPR, allocateNonce))).toBe(EARLIER_PAYMENT_PAID_ERROR)
  })

  it('is not read once a modal showed its outcome', async () => {
    await forgetWalletRequests(OWNER, YAPPR, [n(101)])
    walletPaymentOutcome.mockResolvedValue('paid')
    expect(await settled(settleReceipts(OWNER, YAPPR))).toBe('ok')
    expect(walletPaymentOutcome).not.toHaveBeenCalled()
  })
})

describe('a QR that can still execute', () => {
  it('is left to hold payments back as an open request, with no lookup', async () => {
    showQr(101)
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    expect(await settled(settleReceipts(OWNER, YAPPR))).toBe('ok')
    expect(walletPaymentOutcome).not.toHaveBeenCalled()
    vi.useFakeTimers()
    const held = settled(awaitPaymentNonce(OWNER, YAPPR, allocateNonce))
    await vi.runAllTimersAsync()
    vi.useRealTimers()
    expect(await held).toBe(PAYMENT_PENDING_ERROR)
  })

  it('is reserved again when its reservation was lost', async () => {
    showQr(101)
    storage.delete(`yappr:nonce-reservation:${OWNER}:${YAPPR}`)
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    expect(await reviewEarlierRequests(OWNER, YAPPR)).toEqual({ paid: [], maybe: [], live: [n(101)], unknown: [] })
    expect(loadReservation(OWNER, YAPPR)?.pending).toMatchObject([{ nonce: n(101), scope: WALLET_TOKEN_SCOPE }])
  })
})

describe('a QR the wallet pays while a payment waits behind it', () => {
  it('is read before anything is sent, and the payment is held back', async () => {
    showQr(101)
    // Open when the receipts are read, still open on the first wait, spent on the next.
    sdk.identities.contractNonce.mockResolvedValueOnce(n(100)).mockResolvedValueOnce(n(100)).mockResolvedValue(n(101))
    walletPaymentOutcome.mockResolvedValue('paid')
    vi.useFakeTimers()
    const held = settled(awaitPaymentNonce(OWNER, YAPPR, allocateNonce))
    await vi.runAllTimersAsync()
    vi.useRealTimers()
    expect(await held).toBe(EARLIER_PAYMENT_PAID_ERROR)
  })

  it('goes ahead once that QR is proved never to have paid', async () => {
    showQr(101)
    sdk.identities.contractNonce.mockResolvedValueOnce(n(100)).mockResolvedValueOnce(n(100)).mockResolvedValue(n(101))
    vi.useFakeTimers()
    const result = awaitPaymentNonce(OWNER, YAPPR, allocateNonce).then(({ value }) => value)
    await vi.runAllTimersAsync()
    vi.useRealTimers()
    expect(await result).toBe(n(102))
  })
})

describe('cancelling an open request', () => {
  it('drops the receipt of a request its no-op cancelled, with no lookup', async () => {
    showQr(101)
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    voidNonce.mockImplementation(async () => {
      sdk.identities.contractNonce.mockResolvedValue(n(101))
      return 'voided'
    })
    expect(await cancelWalletRequests(OWNER, YAPPR)).toEqual({ outcome: 'cancelled', spent: [], cancelled: [n(101)] })
    expect(loadReceipts(OWNER, YAPPR)).toEqual([])
    expect(await reviewEarlierRequests(OWNER, YAPPR)).toEqual({ paid: [], maybe: [], live: [], unknown: [] })
    expect(walletPaymentOutcome).not.toHaveBeenCalled()
  })

  it('keeps a receipt for each request before releasing any, so one found spent is still read', async () => {
    // A request an older build showed: reserved, with no receipt.
    reserveNonce(OWNER, YAPPR, n(101), n(100), WALLET_TOKEN_SCOPE)
    sdk.identities.contractNonce.mockResolvedValue(n(101))
    expect(await cancelWalletRequests(OWNER, YAPPR)).toEqual({ outcome: 'unknown', spent: [n(101)], cancelled: [] })
    expect(loadReceipts(OWNER, YAPPR)).toEqual([{ nonce: n(101) }])
    earlierRequestOutcome.mockResolvedValue('paid')
    // Only that a payment used its nonce is known, not that it was this one.
    expect(await reviewEarlierRequests(OWNER, YAPPR)).toEqual({ paid: [], maybe: [n(101)], live: [], unknown: [] })
    expect(earlierRequestOutcome).toHaveBeenCalledWith(OWNER, n(101))
  })

  it('releases nothing when the receipt cannot be stored', async () => {
    reserveNonce(OWNER, YAPPR, n(101), n(100), WALLET_TOKEN_SCOPE)
    sdk.identities.contractNonce.mockResolvedValue(n(101))
    storageFull.value = true
    expect(await settled(cancelWalletRequests(OWNER, YAPPR))).toBe(NONCE_STORE_ERROR)
    expect(loadReservation(OWNER, YAPPR)?.pending.map(p => p.nonce)).toEqual([n(101)])
  })
})

describe('a payment on another contract', () => {
  it('reads no receipts', async () => {
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    expect(await settled(awaitPaymentNonce(OWNER, 'other-contract', allocateNonce))).toBe('ok')
    expect(walletPaymentOutcome).not.toHaveBeenCalled()
  })
})

describe('requests without a receipt (#950)', () => {
  it('reads one an earlier build showed, still reserved, before the next payment, saying only that it may have gone through', async () => {
    reserveNonce(OWNER, YAPPR, n(101), n(100), WALLET_TOKEN_SCOPE)
    sdk.identities.contractNonce.mockResolvedValue(n(101))
    earlierRequestOutcome.mockResolvedValue('paid')
    expect(await settled(settleReceipts(OWNER, YAPPR))).toBe(EARLIER_PAYMENT_UNREADABLE_ERROR)
    expect(earlierRequestOutcome).toHaveBeenCalledWith(OWNER, n(101))
  })

  it('keeps a receipt when a later write drops one an earlier build showed', () => {
    reserveNonce(OWNER, YAPPR, n(101), n(100), WALLET_TOKEN_SCOPE)
    reserveNonce(OWNER, YAPPR, n(102), n(101))
    expect(loadReceipts(OWNER, YAPPR)).toEqual([{ nonce: n(101) }])
  })

  it('reads again a reviewed request whose receipt another tab dropped', async () => {
    sdk.identities.contractNonce.mockResolvedValue(n(101))
    earlierRequestOutcome.mockResolvedValue('paid')
    expect(await reviewEarlierRequests(OWNER, YAPPR, [n(101)])).toEqual({ paid: [], maybe: [n(101)], live: [], unknown: [] })
  })

  it('matches a reviewed request against the payment the notice still knows, so another payment at its nonce is not it', async () => {
    sdk.identities.contractNonce.mockResolvedValue(n(101))
    walletPaymentOutcome.mockResolvedValue('not-paid')
    earlierRequestOutcome.mockResolvedValue('paid')
    expect(await reviewEarlierRequests(OWNER, YAPPR, [n(101)], tip(101))).toEqual({ paid: [], maybe: [], live: [], unknown: [] })
    expect(walletPaymentOutcome).toHaveBeenCalledWith(OWNER, tip(101))
    walletPaymentOutcome.mockResolvedValue('paid')
    expect(await reviewEarlierRequests(OWNER, YAPPR, [n(101)], tip(101))).toEqual({ paid: [n(101)], maybe: [], live: [], unknown: [] })
  })
})

describe('a QR exactly 24 behind the tip, still reserved', () => {
  it('is read as unable to execute, not left open', async () => {
    showQr(101)
    sdk.identities.contractNonce.mockResolvedValue(n(125) | (BigInt(1) << BigInt(40 + 23)))
    expect(await reviewEarlierRequests(OWNER, YAPPR)).toEqual({ paid: [], maybe: [], live: [], unknown: [] })
    expect(walletPaymentOutcome).toHaveBeenCalledWith(OWNER, tip(101))
    expect(loadReservation(OWNER, YAPPR)?.pending).toEqual([])
  })
})

describe('one request paid and another unreadable', () => {
  it('says each in turn, acknowledging only what was said', async () => {
    showQr(101)
    showQr(102)
    reserveNonce(OWNER, YAPPR, n(103), n(102))
    sdk.identities.contractNonce.mockResolvedValue(n(103))
    walletPaymentOutcome.mockImplementation(async (_owner, payment) => (payment.nonce === n(101) ? 'paid' : 'unknown'))
    for (let read = 0; read < 3; read++) await settled(settleReceipts(OWNER, YAPPR))
    expect(await settled(settleReceipts(OWNER, YAPPR))).toBe(EARLIER_PAYMENT_PAID_ERROR)
    await acknowledge()
    expect(await settled(settleReceipts(OWNER, YAPPR))).toBe(EARLIER_PAYMENT_UNREADABLE_ERROR)
    await acknowledge()
    expect(await settled(settleReceipts(OWNER, YAPPR))).toBe('ok')
  })
})
