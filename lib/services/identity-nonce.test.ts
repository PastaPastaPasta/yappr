/**
 * Nonce bookkeeping (QA D-01, #644): an SDK-signed write must never run while
 * a transition this browser signed may still execute (the polling budget used
 * to lapse into the write); nothing may take a nonce while an SDK-signed
 * transition may still execute; a lost answer stops holding writes back as
 * soon as Platform shows the transition landed; the mark and the floor never
 * go down; and nothing is signed unless its reservation is stored where every
 * tab sees it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const sdk = vi.hoisted(() => ({
  identities: { contractNonce: vi.fn() },
  wasm: { refreshIdentityNonce: vi.fn(async () => undefined) },
}))
const sdkLoads = vi.hoisted(() => ({ count: 0, failAt: -1 }))
vi.mock('./evo-sdk-service', () => ({
  getEvoSdk: async () => {
    if (sdkLoads.count++ === sdkLoads.failAt) throw new Error('SDK unavailable')
    return sdk
  },
}))
// Earlier wallet requests are read before each payment (`wallet-receipts.test.ts`, #950); not here.
vi.mock('./wallet-receipts', () => ({ settleReceipts: async () => [] }))
vi.mock('@dashevo/evo-sdk', () => ({ Identifier: class { constructor(readonly id: string) {} } }))
// A no-op that spends a stuck nonce (#777): by default it gets no verdict and consumes nothing.
const voidNonce = vi.hoisted(() => vi.fn<(ownerId: string, contractId: string, nonce: bigint) => Promise<'voided' | 'taken'>>())
const VoidNotSentError = vi.hoisted(() => class VoidNotSentError extends Error {
  constructor(readonly reason: unknown) { super(String(reason)) }
})
vi.mock('./nonce-void', () => ({ voidNonce, VoidNotSentError }))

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

import { CriticalKeyCancelledError } from '@/lib/auth/critical-key'
import { NONCE_STORE_ERROR, PAYMENT_PENDING_ERROR, PENDING_WRITE_ERROR } from '@/lib/error-utils'
import { identityContractNonceConsumed, lastAcceptedNonce, nonceAdmissible } from '@/lib/nonce-rules.mjs'
import { WALLET_TOKEN_SCOPE, ChosenWriteNotSentError, cancelWalletRequests, WRITE_PRECONDITION_FAILED, allocateNonce, awaitNonce, awaitPaymentNonce, blocksAllocation, loadReservation, releaseNonce, reserveNonce, holdWalletRequest, settlePendingWrites, stillPending, withSdkSignedWrite } from './identity-nonce'

const n = (value: number) => BigInt(value)
const PENDING_STORE = NONCE_STORE_ERROR
const MINUTE = 60 * 1000
let owner = 0
let OWNER = ''
const CONTRACT = 'contract'

beforeEach(() => {
  storage.clear()
  storageFull.value = false
  // A fresh identity per test: this tab's in-memory copies are module state.
  OWNER = `owner-${++owner}`
  sdk.identities.contractNonce.mockReset()
  sdkLoads.count = 0
  sdkLoads.failAt = -1
  voidNonce.mockReset()
  voidNonce.mockRejectedValue(new Error('transport error: Failed to fetch'))
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

async function settle<T>(promise: Promise<T>) {
  const outcome = promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error })
  )
  await vi.runAllTimersAsync()
  return outcome
}

const runSdkWrite = (write: () => Promise<string>) => settle(withSdkSignedWrite(OWNER, CONTRACT, write))

/** The nonce the next create gets, as `createDocument` asks for it. */
const nextCreateNonce = () => settle(awaitNonce(OWNER, CONTRACT, allocateNonce).then(({ value }) => value))

/** An SDK-signed write sent with Platform at `tip`, whose answer was lost after the broadcast. */
async function lostAnswer(tip: number) {
  sdk.identities.contractNonce.mockResolvedValue(n(tip))
  const outcome = await runSdkWrite(async () => { throw new Error('transport error: grpc error: Failed to fetch') })
  expect(outcome.ok).toBe(false)
  expect(loadReservation(OWNER, CONTRACT)?.pending).toHaveLength(1)
}

/**
 * A tab still running the staging build (665149cc) reserving a create: its
 * serializer, as shipped, keeps id, nonce, expiresAt, the SDK range and scope,
 * and drops every other field; its `stillPending` never expires a known nonce.
 */
function stagingTabReserve(ownerId: string, contractId: string, nonce: bigint, current: bigint) {
  const key = `yappr:nonce-reservation:${ownerId}:${contractId}`
  const parsed = JSON.parse(storage.get(key) ?? '{"mark":"0","floor":"0","pending":[]}') as {
    mark: string; floor?: string
    pending: { id: string; nonce: string | null; signedAfter?: string; signedAtMost?: string; expiresAt: number | null; scope?: string }[]
  }
  const tip = current & ((BigInt(1) << BigInt(40)) - BigInt(1))
  const pending = parsed.pending.filter(p => p.nonce !== null ? !identityContractNonceConsumed(current, p.nonce) : p.expiresAt === null || p.expiresAt > Date.now())
  const mark = BigInt(parsed.mark) > nonce ? BigInt(parsed.mark) : nonce
  const serialize = (p: (typeof pending)[number]) => ({
    id: p.id, nonce: p.nonce, expiresAt: p.expiresAt,
    ...(p.signedAfter !== undefined && p.signedAtMost !== undefined ? { signedAfter: p.signedAfter, signedAtMost: p.signedAtMost } : {}),
    ...(p.scope !== undefined ? { scope: p.scope } : {}),
  })
  storage.set(key, JSON.stringify({
    mark: mark.toString(), floor: parsed.floor ?? tip.toString(),
    pending: [...pending.map(serialize), { id: `staging-${nonce}`, nonce: nonce.toString(), expiresAt: null }],
  }))
}

describe('reservation scope', () => {
  it('stores and reads back what a transition writes, and leaves it absent when unnamed', () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100), 'pollr-vote:p1')
    reserveNonce(OWNER, CONTRACT, n(102), n(100))

    const [scoped, unscoped] = loadReservation(OWNER, CONTRACT)?.pending ?? []
    expect(scoped).toMatchObject({ nonce: n(101), scope: 'pollr-vote:p1' })
    expect(unscoped).not.toHaveProperty('scope')
  })
})

describe('withSdkSignedWrite', () => {
  it('lets an abandoned wallet QR stay reserved while a later write uses a separate nonce, even after an hour', async () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100), WALLET_TOKEN_SCOPE)
    vi.setSystemTime(Date.now() + 60 * MINUTE)
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const sdkWrite = vi.fn(async () => 'sdk')
    const chosenWrite = vi.fn(async (nonce: bigint) => {
      sdk.identities.contractNonce.mockResolvedValue(nonce | (BigInt(1) << BigInt(40)))
      return `sent ${nonce}`
    })

    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, sdkWrite, undefined, undefined, chosenWrite))).toEqual({ ok: true, value: 'sent 102' })
    expect(sdkWrite).not.toHaveBeenCalled()
    expect(chosenWrite).toHaveBeenCalledWith(n(102), expect.any(Function))
    expect(loadReservation(OWNER, CONTRACT)?.pending.map(p => p.nonce)).toEqual([n(101)])
  })

  describe.each(['this tab', 'another tab'])('app write ordering in %s', (context) => {
    const target = `moderation:${CONTRACT}:identity:target`
    it.each([
      ['the same target', target, target],
      ['an unscoped pending app write', undefined, target],
      ['an unscoped new app write', target, undefined],
      ['two unscoped app writes', undefined, undefined],
    ])('holds a later write behind %s without allocating', async (_label, earlierScope, laterScope) => {
      reserveNonce(OWNER, CONTRACT, n(101), n(100), WALLET_TOKEN_SCOPE)
      sdk.identities.contractNonce.mockResolvedValue(n(100))
      const lostClearWarnings = new Error('transport error: Failed to fetch')
      expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', earlierScope, undefined, async (_nonce, sending) => { sending(); throw lostClearWarnings })))
        .toEqual({ ok: false, error: lostClearWarnings })
      // Long past any lifetime: the clear was sent, so only its nonce being used ends it.
      await vi.advanceTimersByTimeAsync(10 * MINUTE)
      const before = loadReservation(OWNER, CONTRACT)
      expect(before?.pending.map(p => p.nonce)).toEqual([n(101), n(102)])
      let write = withSdkSignedWrite
      if (context === 'another tab') {
        vi.resetModules()
        write = (await import('./identity-nonce')).withSdkSignedWrite
      }
      const sdkWrite = vi.fn(async () => 'sdk')
      const warn = vi.fn(async () => 'warned')
      const startedAt = Date.now()
      expect(await settle(write(OWNER, CONTRACT, sdkWrite, laterScope, undefined, warn)))
        .toEqual({ ok: false, error: new Error(PENDING_WRITE_ERROR) })
      expect(Date.now() - startedAt).toBe(10_000)
      expect(sdkWrite).not.toHaveBeenCalled()
      expect(warn).not.toHaveBeenCalled()
      // Dormant, so its nonce was offered to a no-op first; that got no verdict and consumed nothing.
      expect(voidNonce).toHaveBeenCalledWith(OWNER, CONTRACT, n(102))
      expect(loadReservation(OWNER, CONTRACT)).toEqual(before)

      // The delayed clear can still land; only after that may the new warn start.
      sdk.identities.contractNonce.mockResolvedValue(n(102) | (BigInt(1) << BigInt(40)))
      expect(await settle(write(OWNER, CONTRACT, sdkWrite, laterScope, undefined, warn))).toEqual({ ok: true, value: 'warned' })
      expect(warn).toHaveBeenCalledWith(n(103), expect.any(Function))
    })

    it('bypasses a pending chosen write on a different target after the normal wait', async () => {
      reserveNonce(OWNER, CONTRACT, n(101), n(100), WALLET_TOKEN_SCOPE)
      reserveNonce(OWNER, CONTRACT, n(102), n(100), target)
      sdk.identities.contractNonce.mockResolvedValue(n(100))
      let write = withSdkSignedWrite
      if (context === 'another tab') {
        vi.resetModules()
        write = (await import('./identity-nonce')).withSdkSignedWrite
      }
      const sdkWrite = vi.fn(async () => 'sdk')
      const chosen = vi.fn(async () => 'sent')
      const startedAt = Date.now()
      expect(await settle(write(OWNER, CONTRACT, sdkWrite, `${target}-other`, undefined, chosen))).toEqual({ ok: true, value: 'sent' })
      expect(Date.now() - startedAt).toBe(10_000)
      expect(sdkWrite).not.toHaveBeenCalled()
      expect(chosen).toHaveBeenCalledWith(n(103), expect.any(Function))
      expect(loadReservation(OWNER, CONTRACT)?.pending.map(p => p.nonce)).toEqual([n(101), n(102), n(103)])
    })
  })

  it('keeps a chosen nonce pending after a snapshot answer until chain consumption is proved', async () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100), WALLET_TOKEN_SCOPE)
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const chosen = vi.fn(async (_nonce: bigint, sending: () => void) => { sending(); return 'snapshot' })
    await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', undefined, undefined, chosen))
    await vi.advanceTimersByTimeAsync(10 * MINUTE)
    expect(stillPending(n(100), loadReservation(OWNER, CONTRACT)).map(p => p.nonce)).toEqual([n(101), n(102)])
    expect(stillPending(n(102) | (BigInt(1) << BigInt(40)), loadReservation(OWNER, CONTRACT)).map(p => p.nonce)).toEqual([n(101)])
  })

  it('retains a chosen nonce when the read after its answer fails', async () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100), WALLET_TOKEN_SCOPE)
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', undefined, undefined, async (_nonce, sending) => { sending(); sdk.identities.contractNonce.mockRejectedValue(new Error('proof unavailable')); return 'sent' }))).toEqual({ ok: true, value: 'sent' })
    await vi.advanceTimersByTimeAsync(10 * MINUTE)
    expect(stillPending(n(100), loadReservation(OWNER, CONTRACT)).map(p => p.nonce)).toEqual([n(101), n(102)])
  })

  it('releases unsent allocations without exhausting the window on repeated preparation failures', async () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100), WALLET_TOKEN_SCOPE)
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const failure = new Error('could not prepare')
    const unsent = new ChosenWriteNotSentError(failure)
    const chosen = vi.fn(async () => { throw unsent })
    for (let attempt = 0; attempt < 30; attempt++) {
      expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', undefined, undefined, chosen))).toEqual({ ok: false, error: unsent })
      expect(loadReservation(OWNER, CONTRACT)).toMatchObject({ mark: n(101), pending: [{ nonce: n(101) }] })
    }
    expect(chosen.mock.calls).toHaveLength(30)
    expect(await nextCreateNonce()).toEqual({ ok: true, value: n(102) })
  })

  it('holds writes back for no longer than a minute after a page dies while preparing a chosen write', async () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100), WALLET_TOKEN_SCOPE)
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    let started = () => {}
    const preparing = new Promise<void>(resolve => { started = resolve })
    let abandon = () => {}
    const unsent = new ChosenWriteNotSentError(new Error('page closed'))
    // The page closes during preparation: the write never answers and nothing is signed.
    const write = withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', undefined, undefined, () => {
      started()
      return new Promise<string>((_resolve, reject) => { abandon = () => reject(unsent) })
    })
    await preparing
    const reservation = loadReservation(OWNER, CONTRACT)
    expect(reservation?.pending.map(p => p.nonce)).toEqual([n(101), n(102)])
    expect(stillPending(n(100), reservation, Date.now() + 2 * MINUTE).map(p => p.nonce)).toEqual([n(101)])
    // Ends the write, so its heartbeat stops before the next test runs.
    abandon()
    expect(await settle(write)).toEqual({ ok: false, error: unsent })
  })

  it.each([
    ['at tip 100', n(100), 100, 124],
    ['before the identity first wrote to the contract', undefined, 0, 23],
  ])('leaves the last slot in the nonce window to creates through repeated definitive refusals %s', async (_label, current, tip, last) => {
    reserveNonce(OWNER, CONTRACT, n(tip + 1), current, WALLET_TOKEN_SCOPE)
    sdk.identities.contractNonce.mockResolvedValue(current)
    const refusal = new Error('state transition broadcast error: code=40101 DocumentNotFoundError')
    const refused = vi.fn<(nonce: bigint) => Promise<string>>(async () => { throw refusal })
    for (let attempt = 0; attempt < 30; attempt++) {
      await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', 'target:a', undefined, refused))
    }
    expect(refused.mock.calls.map(([nonce]) => nonce)).toEqual(Array.from({ length: last - tip - 2 }, (_, i) => n(tip + 2 + i)))
    expect(loadReservation(OWNER, CONTRACT)?.mark).toBe(n(last - 1))
    expect(await nextCreateNonce()).toEqual({ ok: true, value: n(last) })
  })

  it.each([
    ['this tab', false],
    ['another tab', false],
    ['another tab, after a later write landed past it', true],
  ])('keeps a later write to the same target in %s waiting on a sent chosen write whose answer was lost, however long ago', async (context, landedPast) => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100), WALLET_TOKEN_SCOPE)
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const lost = new Error('transport error: grpc error: Failed to fetch')
    const clear = vi.fn<(nonce: bigint, sending: () => void) => Promise<string>>(async (_nonce, sending) => { sending(); throw lost })
    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', 'target:a', undefined, clear))).toEqual({ ok: false, error: lost })
    expect(clear).toHaveBeenCalledWith(n(102), expect.any(Function))
    const warn = vi.fn<(nonce: bigint, sending: () => void) => Promise<string>>(async (_nonce, sending) => { sending(); return 'warned' })
    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', 'target:b', undefined, warn))).toEqual({ ok: true, value: 'warned' })
    expect(warn).toHaveBeenLastCalledWith(n(103), expect.any(Function))
    await vi.advanceTimersByTimeAsync(10 * MINUTE)
    // 103 landed past 102, which never showed up: 102 may still fill its gap.
    if (landedPast) sdk.identities.contractNonce.mockResolvedValue(n(103) | (BigInt(1) << BigInt(40)))
    let write = withSdkSignedWrite
    if (context !== 'this tab') {
      vi.resetModules()
      write = (await import('./identity-nonce')).withSdkSignedWrite
    }
    warn.mockClear()
    expect(await settle(write(OWNER, CONTRACT, async () => 'sdk', 'target:a', undefined, warn))).toEqual({ ok: false, error: new Error(PENDING_WRITE_ERROR) })
    expect(warn).not.toHaveBeenCalled()
    expect(loadReservation(OWNER, CONTRACT)?.pending.filter(p => p.nonce === n(102))).toMatchObject([{ expiresAt: null, scope: 'target:a' }])
    // Once 102 can no longer execute, nothing is pending and the same target goes, past every nonce this browser signed.
    sdk.identities.contractNonce.mockResolvedValue(n(103))
    expect(await settle(write(OWNER, CONTRACT, async () => 'sdk', 'target:a', undefined, warn))).toEqual({ ok: true, value: 'warned' })
    expect(warn).toHaveBeenLastCalledWith(n(104), expect.any(Function))
  })

  it('keeps a local payment off a sent chosen write\'s nonce, in a fresh tab and however long ago, until Platform shows it consumed', async () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100), WALLET_TOKEN_SCOPE)
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const lost = new Error('transport error: grpc error: Failed to fetch')
    const edit = vi.fn<(nonce: bigint, sending: () => void) => Promise<string>>(async (_nonce, sending) => { sending(); throw lost })
    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', undefined, undefined, edit))).toEqual({ ok: false, error: lost })
    expect(edit).toHaveBeenCalledWith(n(102), expect.any(Function))
    // The wallet pays QR 101; the edit at 102 never shows up.
    sdk.identities.contractNonce.mockResolvedValue(n(101))
    await vi.advanceTimersByTimeAsync(10 * MINUTE)
    vi.resetModules()
    const fresh = await import('./identity-nonce')
    // The SDK signs one past the tip it reads: 102, which the edit may still take.
    const payment = vi.fn(async () => 'paid')
    expect(await settle(fresh.withSdkSignedWrite(OWNER, CONTRACT, payment))).toEqual({ ok: false, error: new Error(PENDING_WRITE_ERROR) })
    // Past it, with 102 still able to fill its gap, it still waits: nothing tells the SDK which nonce to avoid.
    sdk.identities.contractNonce.mockResolvedValue(n(103) | (BigInt(1) << BigInt(40)))
    expect(await settle(fresh.withSdkSignedWrite(OWNER, CONTRACT, payment))).toEqual({ ok: false, error: new Error(PENDING_WRITE_ERROR) })
    expect(payment).not.toHaveBeenCalled()
    sdk.identities.contractNonce.mockResolvedValue(n(103))
    expect(await settle(fresh.withSdkSignedWrite(OWNER, CONTRACT, payment))).toEqual({ ok: true, value: 'paid' })
  })

  it('keeps a sent chosen write pending until its nonce is consumed, whether or not its page lives, and a wallet QR for as long as it could execute', async () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100), WALLET_TOKEN_SCOPE)
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    let sent = () => {}
    const sending = new Promise<void>(resolve => { sent = resolve })
    let abandon = () => {}
    const unsent = new ChosenWriteNotSentError(new Error('page closed'))
    const write = withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', 'target:a', undefined, (_nonce, sending) => {
      sending()
      sent()
      return new Promise<string>((_resolve, reject) => { abandon = () => reject(unsent) })
    })
    await sending
    await vi.advanceTimersByTimeAsync(60 * MINUTE)
    const reservation = loadReservation(OWNER, CONTRACT)
    expect(stillPending(n(100), reservation).map(p => p.nonce)).toEqual([n(101), n(102)])
    // Had the page closed after sending, it would hold on all the same.
    expect(stillPending(n(100), reservation, Date.now() + 30 * 24 * 60 * MINUTE).map(p => p.nonce)).toEqual([n(101), n(102)])
    expect(stillPending(n(124) | (BigInt(1) << BigInt(40 + 22)), reservation, Date.now() + 30 * 24 * 60 * MINUTE).map(p => p.nonce)).toEqual([n(101)])
    abandon()
    await settle(write)
  })

  it('sends nothing when its reservation lapsed before the broadcast: another tab may have moved past it', async () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100), WALLET_TOKEN_SCOPE)
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const broadcast = vi.fn()
    const key = `yappr:nonce-reservation:${OWNER}:${CONTRACT}`
    const stalled = vi.fn<(nonce: bigint, sending: () => void) => Promise<string>>(async (nonce, sending) => {
      // This page stalled past its lifetime, and another tab dropped the expired entry.
      const stored = JSON.parse(storage.get(key) ?? '{}') as { pending: { nonce: string | null }[] }
      storage.set(key, JSON.stringify({ ...stored, pending: stored.pending.filter(p => p.nonce !== nonce.toString()) }))
      try { sending() } catch (error) { throw new ChosenWriteNotSentError(error) }
      broadcast()
      return 'sent'
    })
    const outcome = await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', 'target:a', undefined, stalled))
    expect(outcome.ok).toBe(false)
    expect(outcome.ok ? undefined : outcome.error).toBeInstanceOf(ChosenWriteNotSentError)
    expect(broadcast).not.toHaveBeenCalled()
    expect(loadReservation(OWNER, CONTRACT)?.pending.map(p => p.nonce)).toEqual([n(101)])
  })

  it('sends nothing when this page stalled past its lifetime before the broadcast, though its heartbeat fires again', async () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100), WALLET_TOKEN_SCOPE)
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const broadcast = vi.fn()
    const stalled = vi.fn<(nonce: bigint, sending: () => void) => Promise<string>>(async (_nonce, sending) => {
      // Timers throttled: the clock passes the lifetime before the heartbeat runs, and then it runs.
      vi.setSystemTime(Date.now() + 2 * MINUTE)
      await vi.advanceTimersByTimeAsync(MINUTE / 4)
      try { sending() } catch (error) { throw new ChosenWriteNotSentError(error) }
      broadcast()
      return 'sent'
    })
    const outcome = await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', 'target:a', undefined, stalled))
    expect(outcome.ok ? undefined : outcome.error).toBeInstanceOf(ChosenWriteNotSentError)
    expect(broadcast).not.toHaveBeenCalled()
    expect(loadReservation(OWNER, CONTRACT)).toMatchObject({ mark: n(101), pending: [{ nonce: n(101) }] })
  })

  it('never lowers the mark below a nonce another tab took after this write\'s reservation lapsed', async () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100), WALLET_TOKEN_SCOPE)
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    vi.resetModules()
    const other = await import('./identity-nonce')
    const lapsed = vi.fn<(nonce: bigint, sending: () => void) => Promise<string>>(async (_nonce, sending) => {
      vi.setSystemTime(Date.now() + 2 * MINUTE)
      // Another tab, past this one's lifetime, reserves a create at 103.
      other.reserveNonce(OWNER, CONTRACT, n(103), n(100))
      try { sending() } catch (error) { throw new ChosenWriteNotSentError(error) }
      return 'sent'
    })
    const outcome = await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', 'target:a', undefined, lapsed))
    expect(outcome.ok ? undefined : outcome.error).toBeInstanceOf(ChosenWriteNotSentError)
    expect(loadReservation(OWNER, CONTRACT)).toMatchObject({ mark: n(103), pending: [{ nonce: n(101) }, { nonce: n(103) }] })
  })

  it('keeps the evidence of a send through a tab running the staging build, which rewrites the reservation in its own format', async () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100), WALLET_TOKEN_SCOPE)
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const lost = new Error('transport error: grpc error: Failed to fetch')
    const clear = vi.fn<(nonce: bigint, sending: () => void) => Promise<string>>(async (_nonce, sending) => { sending(); throw lost })
    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', 'target:a', undefined, clear))).toEqual({ ok: false, error: lost })
    await vi.advanceTimersByTimeAsync(2 * MINUTE)
    // A staging tab reserves a create at 103: it reads, drops what it sees settled, and writes back what it knows.
    stagingTabReserve(OWNER, CONTRACT, n(103), n(100))
    await vi.advanceTimersByTimeAsync(10 * MINUTE)
    // The wallet pays QR 101, so only the lost clear can hold the payment.
    sdk.identities.contractNonce.mockResolvedValue(n(101))
    vi.resetModules()
    const fresh = await import('./identity-nonce')
    expect(fresh.loadReservation(OWNER, CONTRACT)?.pending.map(p => [p.nonce, p.expiresAt])).toEqual([[n(101), null], [n(102), null], [n(103), null]])
    const warn = vi.fn(async () => 'warned')
    expect(await settle(fresh.withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', 'target:a', undefined, warn))).toEqual({ ok: false, error: new Error(PENDING_WRITE_ERROR) })
    const payment = vi.fn(async () => 'paid')
    expect(await settle(fresh.withSdkSignedWrite(OWNER, CONTRACT, payment))).toEqual({ ok: false, error: new Error(PENDING_WRITE_ERROR) })
    expect(warn).not.toHaveBeenCalled()
    expect(payment).not.toHaveBeenCalled()
  })

  it('holds app writes behind an unscoped chosen write lost with a QR open until its nonce leaves the window, but never creates (#777)', async () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100), WALLET_TOKEN_SCOPE)
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const lost = new Error('transport error: grpc error: Failed to fetch')
    const claim = vi.fn<(nonce: bigint, sending: () => void) => Promise<string>>(async (_nonce, sending) => { sending(); throw lost })
    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', undefined, undefined, claim))).toEqual({ ok: false, error: lost })
    await vi.advanceTimersByTimeAsync(30 * 24 * 60 * MINUTE)
    const next = vi.fn<(nonce: bigint, sending: () => void) => Promise<string>>(async (nonce, sending) => { sending(); return `sent ${nonce}` })
    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', undefined, undefined, next))).toEqual({ ok: false, error: new Error(PENDING_WRITE_ERROR) })
    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', 'target:b', undefined, next))).toEqual({ ok: false, error: new Error(PENDING_WRITE_ERROR) })
    expect(next).not.toHaveBeenCalled()
    expect(await nextCreateNonce()).toEqual({ ok: true, value: n(103) })
    // Creates landing past it carry it out of Drive's window; the QR's 101 goes with it.
    sdk.identities.contractNonce.mockResolvedValue(n(126))
    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', undefined, undefined, next))).toEqual({ ok: true, value: 'sent 127' })
  })

  it('signs the top of the range an SDK-signed write would be recorded with when nothing is pending, never a nonce a lagging node shows free (#604)', async () => {
    sdk.wasm.refreshIdentityNonce.mockClear()
    const entry = reserveNonce(OWNER, CONTRACT, n(102), n(100))
    releaseNonce(OWNER, CONTRACT, entry)
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const chosen = vi.fn(async () => {
      // Recorded as the SDK's own write would be: its range, its lifetime, never marked sent.
      expect(loadReservation(OWNER, CONTRACT)?.pending).toMatchObject([{ nonce: null, signedAfter: n(102), signedAtMost: n(103), expiresAt: expect.any(Number) }])
      return 'sent'
    })
    const sdkWrite = vi.fn(async () => 'sdk')
    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, sdkWrite, undefined, undefined, chosen))).toEqual({ ok: true, value: 'sent' })
    expect(chosen).toHaveBeenCalledWith(n(103), expect.any(Function))
    expect(sdkWrite).not.toHaveBeenCalled()
    expect(sdk.wasm.refreshIdentityNonce).not.toHaveBeenCalled()
    expect(loadReservation(OWNER, CONTRACT)?.pending).toEqual([])
  })

  it('lets a lost write it signed that way hold writes back only for the SDK lifetime, and never spends its nonce on a no-op', async () => {
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const lost = new Error('transport error: grpc error: Failed to fetch')
    const dropped = vi.fn(async (_nonce: bigint, sending: () => void) => { sending(); throw lost })
    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', undefined, undefined, dropped))).toEqual({ ok: false, error: lost })
    expect(dropped).toHaveBeenCalledWith(n(101), expect.any(Function))
    expect(loadReservation(OWNER, CONTRACT)?.pending).toMatchObject([{ nonce: null, signedAtMost: n(101), expiresAt: expect.any(Number) }])
    vi.setSystemTime(Date.now() + MINUTE + 1)
    // A later write to any target goes ahead, past the nonce the lost one may still take.
    const next = vi.fn(async () => 'sent')
    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', undefined, undefined, next))).toEqual({ ok: true, value: 'sent' })
    expect(next).toHaveBeenCalledWith(n(102), expect.any(Function))
    expect(voidNonce).not.toHaveBeenCalled()
  })

  it('keeps a lost write it signed that way pending until its own nonce is consumed, not another below it', async () => {
    const entry = reserveNonce(OWNER, CONTRACT, n(101), n(100))
    releaseNonce(OWNER, CONTRACT, entry)
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const lost = new Error('transport error: grpc error: Failed to fetch')
    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', undefined, undefined, async (_nonce: bigint, sending: () => void) => { sending(); throw lost }))).toEqual({ ok: false, error: lost })
    // 101 is consumed (another device), 102 is not: the write that signed 102 may still execute.
    expect(stillPending(n(101), loadReservation(OWNER, CONTRACT)).map(p => p.signedAtMost)).toEqual([n(102)])
    expect(stillPending(n(102), loadReservation(OWNER, CONTRACT))).toEqual([])
  })

  it('releases its reservation when the SDK cannot be loaded before it signs', async () => {
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    // The nonce read loads it first; the second load, for the SDK's own signature, fails.
    sdkLoads.failAt = 1
    const payment = vi.fn(async () => 'paid')
    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, payment))).toEqual({ ok: false, error: new Error('SDK unavailable') })
    expect(payment).not.toHaveBeenCalled()
    expect(loadReservation(OWNER, CONTRACT)?.pending).toEqual([])
  })

  it('releases the nonce of a write that failed before its broadcast, and answers a cancelled step-up as cancelled', async () => {
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const unsent = new ChosenWriteNotSentError(new Error('unavailable'))
    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', undefined, undefined, async () => { throw unsent }))).toEqual({ ok: false, error: unsent })
    expect(loadReservation(OWNER, CONTRACT)?.pending).toEqual([])
    const cancelled = new CriticalKeyCancelledError()
    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', undefined, undefined, async () => { throw new ChosenWriteNotSentError(cancelled) }))).toEqual({ ok: false, error: cancelled })
    expect(loadReservation(OWNER, CONTRACT)?.pending).toEqual([])
  })

  it('lets the SDK sign when nothing is pending and the only nonce left to choose is the last one Drive accepts', async () => {
    const entry = reserveNonce(OWNER, CONTRACT, lastAcceptedNonce(n(100)) - n(1), n(100))
    releaseNonce(OWNER, CONTRACT, entry)
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const chosen = vi.fn(async () => 'sent')
    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', undefined, undefined, chosen))).toEqual({ ok: true, value: 'sdk' })
    expect(chosen).not.toHaveBeenCalled()
  })

  it('keeps an uncertain chosen write reserved but releases one Platform refused', async () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100), WALLET_TOKEN_SCOPE)
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', 'target:a', undefined, async (_nonce, sending) => { sending(); throw new Error('lost answer') }))
    await vi.advanceTimersByTimeAsync(10 * MINUTE)
    expect(stillPending(n(100), loadReservation(OWNER, CONTRACT)).map(p => p.nonce)).toEqual([n(101), n(102)])
    const refusal = new Error('state transition broadcast error: code=40101 DocumentNotFoundError')
    const refused = vi.fn(async () => { throw refusal })
    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', 'target:b', undefined, refused))).toEqual({ ok: false, error: refusal })
    expect(refused).toHaveBeenCalledWith(n(103), expect.any(Function))
    expect(loadReservation(OWNER, CONTRACT)?.pending.map(p => p.nonce)).toEqual([n(101), n(102)])
  })

  it('waits for earlier writes to settle, then signs past them', async () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100))
    sdk.identities.contractNonce.mockResolvedValueOnce(n(100)).mockResolvedValue(n(101))
    const chosen = vi.fn(async () => 'chosen')
    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', undefined, undefined, chosen))).toEqual({ ok: true, value: 'chosen' })
    expect(chosen).toHaveBeenCalledOnce()
    expect(chosen).toHaveBeenCalledWith(n(102), expect.any(Function))
  })

  it('bypasses unrelated writes once the conflicting write settles on the final poll', async () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100), 'target:a')
    reserveNonce(OWNER, CONTRACT, n(102), n(100), 'target:b')
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    setTimeout(() => sdk.identities.contractNonce.mockResolvedValue(n(101)), 10_000)
    const chosen = vi.fn(async () => 'chosen')
    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', 'target:a', undefined, chosen)))
      .toEqual({ ok: true, value: 'chosen' })
    expect(chosen).toHaveBeenCalledWith(n(103), expect.any(Function))
  })

  it('does not bypass an unknown SDK nonce or reuse a full window of outstanding known nonces', async () => {
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const sdkWrite = vi.fn(async () => 'sdk')
    const chosen = vi.fn(async () => 'chosen')
    reserveNonce(OWNER, CONTRACT, null, n(100), 'target:a')
    expect((await settle(withSdkSignedWrite(OWNER, CONTRACT, sdkWrite, 'target:b', undefined, chosen))).ok).toBe(false)
    storage.clear()
    for (let nonce = 101; nonce <= 124; nonce++) reserveNonce(OWNER, CONTRACT, n(nonce), n(100))
    expect((await settle(withSdkSignedWrite(OWNER, CONTRACT, sdkWrite, undefined, undefined, chosen))).ok).toBe(false)
    expect(sdkWrite).not.toHaveBeenCalled()
    expect(chosen).not.toHaveBeenCalled()
  })

  it('does not run the write while a nonce this browser signed is still ahead of Platform, however long it waits', async () => {
    // A create signed 101 and came back unconfirmed; Platform stays at 100.
    reserveNonce(OWNER, CONTRACT, n(101), n(100))
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const write = vi.fn(async () => 'sent')

    const outcome = await runSdkWrite(write)

    expect(write).not.toHaveBeenCalled()
    expect(outcome).toEqual({ ok: false, error: new Error(PENDING_WRITE_ERROR) })
    expect(loadReservation(OWNER, CONTRACT)).toMatchObject({ mark: n(101), pending: [{ nonce: n(101) }] })
  })

  it('never lowers the mark when several nonces are outstanding', async () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100))
    reserveNonce(OWNER, CONTRACT, n(102), n(100))
    reserveNonce(OWNER, CONTRACT, n(103), n(100))
    sdk.identities.contractNonce.mockResolvedValue(n(100))

    await runSdkWrite(async () => 'sent')

    expect(loadReservation(OWNER, CONTRACT)?.mark).toBe(n(103))
    expect(loadReservation(OWNER, CONTRACT)?.pending).toHaveLength(3)
  })

  it('sends and reserves nothing when its precondition fails under the lock', async () => {
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const write = vi.fn(async () => 'sent')
    const outcome = await settle(withSdkSignedWrite(OWNER, CONTRACT, write, undefined, async () => false))

    expect(outcome).toEqual({ ok: false, error: new Error(WRITE_PRECONDITION_FAILED) })
    expect(write).not.toHaveBeenCalled()
    expect(loadReservation(OWNER, CONTRACT)?.pending ?? []).toEqual([])
  })

  it('checks its precondition only once earlier transitions have settled', async () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100))
    sdk.identities.contractNonce.mockResolvedValueOnce(n(100)).mockResolvedValue(n(101))
    const seen: bigint[] = []
    const precondition = vi.fn(async () => {
      seen.push(await sdk.identities.contractNonce(OWNER, CONTRACT))
      return true
    })

    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sent', undefined, precondition))).toEqual({ ok: true, value: 'sent' })
    // Called once, after Platform showed the earlier nonce consumed.
    expect(precondition).toHaveBeenCalledTimes(1)
    expect(seen).toEqual([n(101)])
  })

  it('runs once Platform shows the pending nonce consumed', async () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100))
    sdk.identities.contractNonce.mockResolvedValueOnce(n(100)).mockResolvedValue(n(101))
    const write = vi.fn(async () => 'sent')

    const outcome = await runSdkWrite(write)

    expect(outcome).toEqual({ ok: true, value: 'sent' })
    expect(write).toHaveBeenCalledTimes(1)
    expect(loadReservation(OWNER, CONTRACT)?.pending).toEqual([])
  })

  it('keeps an SDK write pending when it is refused as too far in future: a node behind may be the one answering', async () => {
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const refused = await runSdkWrite(async () => {
      throw { code: 40204, name: 'Protocol', message: 'Identity x is trying to set an invalid identity nonce. The current identity nonce is 76, we are setting 101, error is nonce too far in future' }
    })
    expect(refused.ok).toBe(false)
    expect(loadReservation(OWNER, CONTRACT)?.pending).toHaveLength(1)
  })

  it('releases a write whose step-up key session ended before it signed: nothing was sent', async () => {
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const outcome = await runSdkWrite(async () => { throw new CriticalKeyCancelledError() })
    expect(outcome.ok).toBe(false)
    // Nothing was signed, so no nonce counts as spent: the floor stays where Platform is.
    const reservation = loadReservation(OWNER, CONTRACT)
    expect(reservation?.pending ?? []).toEqual([])
    expect(reservation?.floor ?? n(100)).toBe(n(100))
  })

  it.each(['InvalidArgument', 'SerializationError', 'IdentityNonceNotFound', 'Protocol'])(
    'releases an SDK %s failure before broadcast without counting its nonce spent', async (name) => {
      sdk.identities.contractNonce.mockResolvedValue(n(100))
      const failure = Object.assign(new Error('SDK could not build the write'), { name, code: -1 })
      expect(await runSdkWrite(async () => { throw failure })).toEqual({ ok: false, error: failure })
      expect(loadReservation(OWNER, CONTRACT)).toMatchObject({ floor: n(100), pending: [] })
      const nextWrite = vi.fn(async () => 'sent')
      expect(await runSdkWrite(nextWrite)).toEqual({ ok: true, value: 'sent' })
      expect(nextWrite).toHaveBeenCalledOnce()
    }
  )

  it('releases an SDK write refused because its nonce is already present', async () => {
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    await runSdkWrite(async () => {
      throw { code: 40204, message: 'Identity x is trying to set an invalid identity nonce. The current identity nonce is 101, we are setting 101, error is nonce already present at tip' }
    })
    expect(loadReservation(OWNER, CONTRACT)?.pending).toEqual([])
  })

  it('counts a refusal Platform does not show as having taken the last nonce it may carry: it may have been paid', async () => {
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const refused = await runSdkWrite(async () => { throw { code: 40106, message: 'Document X has invalid revision' } })
    expect(refused.ok).toBe(false)
    // Refused before or after it executed: nothing tells, so the floor goes to the top of its range.
    expect(loadReservation(OWNER, CONTRACT)).toMatchObject({ floor: n(101), pending: [] })
  })

  it('counts the nonce an SDK write took as spent once it is confirmed', async () => {
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    expect(await runSdkWrite(async () => 'sent')).toEqual({ ok: true, value: 'sent' })
    expect(loadReservation(OWNER, CONTRACT)).toMatchObject({ mark: n(101), floor: n(101), pending: [] })
  })
})

describe('an SDK-signed write whose answer was lost (#644)', () => {
  it('records the nonces the SDK may have signed, and the last of them as the mark', async () => {
    await lostAnswer(100)
    expect(loadReservation(OWNER, CONTRACT)).toMatchObject({ mark: n(101), pending: [{ nonce: null, signedAfter: n(100), signedAtMost: n(101) }] })
  })

  it('settles whichever nonce the SDK signed, from the tip or past its own last one, when the mark is ahead', async () => {
    // A create refused at broadcast left the mark at 101 with Platform at 100.
    releaseNonce(OWNER, CONTRACT, reserveNonce(OWNER, CONTRACT, n(101), n(100)))
    expect(loadReservation(OWNER, CONTRACT)).toMatchObject({ mark: n(101), floor: n(100) })

    await lostAnswer(100)
    expect(loadReservation(OWNER, CONTRACT)?.pending[0]).toMatchObject({ signedAfter: n(100), signedAtMost: n(102) })
    // A fresh SDK signs 101; one whose last nonce was 101 signs 102, leaving 101 missing.
    expect(stillPending(n(101), loadReservation(OWNER, CONTRACT))).toEqual([])
    expect(stillPending(n(102) | (BigInt(1) << BigInt(40)), loadReservation(OWNER, CONTRACT))).toEqual([])
    // Nothing of it shows yet.
    expect(stillPending(n(100), loadReservation(OWNER, CONTRACT))).toHaveLength(1)
    // And nothing this browser builds takes either.
    expect(allocateNonce(n(100), loadReservation(OWNER, CONTRACT), Date.now() + 2 * MINUTE)).toBe(n(103))
  })

  it('takes a nonce past the mark, not one the SDK picks, while a node is behind an earlier write of this browser', async () => {
    // W1 is refused with Platform at 100: this tab's SDK signed 101, which nothing took; nothing shows it, so the floor counts it.
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    await runSdkWrite(async () => { throw { code: 40106, message: 'Document X has invalid revision' } })
    expect(loadReservation(OWNER, CONTRACT)).toMatchObject({ mark: n(101), floor: n(101) })

    // W2 (another tab, whose SDK would sign 101 off that node) reads 100: it takes 102 itself.
    const sdkWrite = vi.fn(async () => 'sdk')
    const chosen = vi.fn(async (_nonce: bigint, sending: () => void) => { sending(); sdk.identities.contractNonce.mockResolvedValue(n(102) | (BigInt(1) << BigInt(40))); return 'sent' })
    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, sdkWrite, undefined, undefined, chosen))).toEqual({ ok: true, value: 'sent' })
    expect(sdkWrite).not.toHaveBeenCalled()
    expect(chosen).toHaveBeenCalledWith(n(102), expect.any(Function))
    expect(loadReservation(OWNER, CONTRACT)).toMatchObject({ mark: n(102), floor: n(102), pending: [] })
  })

  it('spends nothing on a nonce past a lagging node\'s tip that another node shows consumed, then lets the SDK sign', async () => {
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    await runSdkWrite(async () => { throw { code: 40106, message: 'Document X has invalid revision' } })
    // A payment (no builder) reads a node at 100; the no-op for 101 gets no verdict, and the read back shows 101 consumed.
    sdk.identities.contractNonce.mockResolvedValueOnce(n(100)).mockResolvedValue(n(101))
    const next = vi.fn(async () => 'sent')
    expect(await runSdkWrite(next)).toEqual({ ok: true, value: 'sent' })
    expect(voidNonce.mock.calls.map(([, , nonce]) => nonce)).toEqual([n(101)])
    expect(next).toHaveBeenCalledOnce()
  })

  it('keeps a floor it raised when localStorage refused to store it', async () => {
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const outcome = settle(withSdkSignedWrite(OWNER, CONTRACT, async () => {
      storageFull.value = true
      return 'sent'
    }))
    expect(await outcome).toEqual({ ok: true, value: 'sent' })
    storageFull.value = false
    // Stored: floor 100 and the entry; read back: neither the entry nor the lower floor.
    expect(loadReservation(OWNER, CONTRACT)).toMatchObject({ floor: n(101), pending: [] })
    expect(reserveNonce(OWNER, CONTRACT, null, n(100))).toMatchObject({ signedAfter: n(101) })
  })

  it('counts a refusal as spent when Platform shows it took a nonce (a paid error)', async () => {
    sdk.identities.contractNonce.mockResolvedValueOnce(n(100)).mockResolvedValue(n(101))
    await runSdkWrite(async () => { throw { code: 40106, message: 'Document X has invalid revision' } })
    expect(loadReservation(OWNER, CONTRACT)).toMatchObject({ floor: n(101), pending: [] })
  })

  it('counts a confirmation Platform does not show yet as having taken the last nonce it may carry', async () => {
    // A refused create left the mark at 101, so the SDK may sign 101 or 102.
    releaseNonce(OWNER, CONTRACT, reserveNonce(OWNER, CONTRACT, n(101), n(100)))
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    expect(await runSdkWrite(async () => 'sent')).toEqual({ ok: true, value: 'sent' })
    expect(loadReservation(OWNER, CONTRACT)?.floor).toBe(n(102))
  })

  it('does not take a node catching up on an earlier nonce for the one a refusal took', async () => {
    // 101 confirmed; the next write reads a node still at 100, and is refused (paid) at 102.
    releaseNonce(OWNER, CONTRACT, reserveNonce(OWNER, CONTRACT, n(101), n(100)), n(101))
    sdk.identities.contractNonce.mockResolvedValueOnce(n(100)).mockResolvedValue(n(101))
    await runSdkWrite(async () => { throw { code: 40106, message: 'Document X has invalid revision' } })
    // The reads only ever show 101: 102 counts as taken.
    expect(loadReservation(OWNER, CONTRACT)?.floor).toBe(n(102))
  })

  it('keeps holding writes back while the SDK is still at work, however long it takes', async () => {
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const slow = withSdkSignedWrite(OWNER, CONTRACT, () => new Promise<string>((resolve) => setTimeout(() => resolve('sent'), 3 * MINUTE)))
    await vi.advanceTimersByTimeAsync(2 * MINUTE)
    expect(stillPending(n(100), loadReservation(OWNER, CONTRACT))).toHaveLength(1)
    await vi.runAllTimersAsync()
    expect(await slow).toBe('sent')
  })

  it('counts the nonces of a write whose page closed mid-write as spent once it expires', () => {
    // W1 reserved at 100 (it may take 101), and its page closed before any answer.
    reserveNonce(OWNER, CONTRACT, null, n(100))
    vi.setSystemTime(Date.now() + MINUTE + 1)
    // Another tab, reading a node still at 100, reserves W2.
    expect(reserveNonce(OWNER, CONTRACT, null, n(100))).toMatchObject({ signedAfter: n(101), signedAtMost: n(102) })
    // W1 landing late at 101 does not settle W2.
    expect(stillPending(n(101), loadReservation(OWNER, CONTRACT))).toHaveLength(1)
    expect(stillPending(n(102), loadReservation(OWNER, CONTRACT))).toEqual([])
  })

  it('counts its minute from when the answer was lost, however long the SDK took to lose it', async () => {
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const slow = () => new Promise<string>((_, reject) => setTimeout(() => reject(new Error('transport error: Failed to fetch')), 70_000))
    expect((await runSdkWrite(slow)).ok).toBe(false)
    const lostAt = Date.now()
    expect(stillPending(n(100), loadReservation(OWNER, CONTRACT), lostAt + MINUTE - 1)).toHaveLength(1)
    expect(stillPending(n(100), loadReservation(OWNER, CONTRACT), lostAt + MINUTE + 1)).toEqual([])
  })

  it('holds every write back while Platform does not show the nonce after that tip consumed', async () => {
    await lostAnswer(100)
    const next = vi.fn(async () => 'sent')

    expect(await runSdkWrite(next)).toEqual({ ok: false, error: new Error(PENDING_WRITE_ERROR) })
    expect(next).not.toHaveBeenCalled()
    expect(await nextCreateNonce()).toEqual({ ok: false, error: new Error(PENDING_WRITE_ERROR) })
    expect(allocateNonce(n(100), loadReservation(OWNER, CONTRACT))).toBeNull()
  })

  it('lets every later write go once it landed: a replace, a delete, a create, a token action', async () => {
    await lostAnswer(100)
    // It landed at 101.
    sdk.identities.contractNonce.mockResolvedValue(n(101))
    const next = vi.fn(async () => 'sent')

    expect(await nextCreateNonce()).toEqual({ ok: true, value: n(102) })
    expect(await runSdkWrite(next)).toEqual({ ok: true, value: 'sent' })
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('lets the write that follows wait the few seconds a node takes to show it landed', async () => {
    await lostAnswer(100)
    sdk.identities.contractNonce.mockResolvedValueOnce(n(100)).mockResolvedValueOnce(n(100)).mockResolvedValue(n(101))
    expect(await runSdkWrite(async () => 'sent')).toEqual({ ok: true, value: 'sent' })
  })

  it('is settled when another transition took that nonce: it can no longer execute', async () => {
    await lostAnswer(100)
    // Tip 103 with 101 among the missing (bit 40 + (103 - 101 - 1)): 101 is not consumed.
    const withMissing101 = n(103) | (BigInt(1) << BigInt(41))
    expect(stillPending(withMissing101, loadReservation(OWNER, CONTRACT))).toHaveLength(1)
    expect(stillPending(n(103), loadReservation(OWNER, CONTRACT))).toEqual([])
  })

  it('stops holding writes back after a minute when Platform never shows that nonce, and nothing built takes it', async () => {
    await lostAnswer(100)
    const later = Date.now() + MINUTE + 1
    expect(stillPending(n(100), loadReservation(OWNER, CONTRACT), later)).toEqual([])
    // Past the nonce it may still carry, should it execute late.
    expect(allocateNonce(n(100), loadReservation(OWNER, CONTRACT), later)).toBe(n(102))
  })

  it('never lets the SDK sign a nonce a lost write may still take once it stopped holding writes back (#604)', async () => {
    await lostAnswer(100)
    vi.setSystemTime(Date.now() + MINUTE + 1)
    // Another tab: its SDK knows nothing of the lost write, and would sign 101 off a tip of 100.
    vi.resetModules()
    const fresh = await import('./identity-nonce')
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const sdkWrite = vi.fn(async () => 'sdk')
    const chosen = vi.fn(async (_nonce: bigint, sending: () => void) => { sending(); sdk.identities.contractNonce.mockResolvedValue(n(102) | (BigInt(1) << BigInt(40))); return 'sent' })
    expect(await settle(fresh.withSdkSignedWrite(OWNER, CONTRACT, sdkWrite, undefined, undefined, chosen))).toEqual({ ok: true, value: 'sent' })
    expect(sdkWrite).not.toHaveBeenCalled()
    expect(chosen).toHaveBeenCalledWith(n(102), expect.any(Function))
    expect(voidNonce).not.toHaveBeenCalled()
    // Once the tip is past every nonce it may carry, the next write still signs past every nonce this browser signed.
    expect(await settle(fresh.withSdkSignedWrite(OWNER, CONTRACT, sdkWrite, undefined, undefined, chosen))).toEqual({ ok: true, value: 'sent' })
    expect(chosen).toHaveBeenLastCalledWith(n(103), expect.any(Function))
    expect(sdkWrite).not.toHaveBeenCalled()
  })

  it('spends the nonce a lost write may still take on a no-op before a payment, so the two can never both execute (#604)', async () => {
    await lostAnswer(100)
    vi.setSystemTime(Date.now() + MINUTE + 1)
    vi.resetModules()
    const fresh = await import('./identity-nonce')
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    voidNonce.mockImplementation(async (_o, _c, nonce) => { sdk.identities.contractNonce.mockResolvedValue(nonce); return 'voided' })
    const payment = vi.fn(async () => 'paid')
    expect(await settle(fresh.withSdkSignedWrite(OWNER, CONTRACT, payment))).toEqual({ ok: true, value: 'paid' })
    expect(voidNonce.mock.calls.map(([, , nonce]) => nonce)).toEqual([n(101)])
    expect(voidNonce.mock.invocationCallOrder[0]).toBeLessThan(payment.mock.invocationCallOrder[0])
  })

  it('sends a payment nowhere when the nonce a lost write may still take cannot be spent first', async () => {
    await lostAnswer(100)
    vi.setSystemTime(Date.now() + MINUTE + 1)
    voidNonce.mockRejectedValue(new VoidNotSentError('no key'))
    const payment = vi.fn(async () => 'paid')
    expect(await runSdkWrite(payment)).toEqual({ ok: false, error: new Error(PENDING_WRITE_ERROR) })
    // No verdict, and nothing shows it consumed: still not sent.
    voidNonce.mockRejectedValue(new Error('transport error: Failed to fetch'))
    expect(await runSdkWrite(payment)).toEqual({ ok: false, error: new Error(PENDING_WRITE_ERROR) })
    expect(payment).not.toHaveBeenCalled()
  })

  it('spends a gap of several nonces lowest first, and a gap spent part way stays a gap for the next payment', async () => {
    // A chosen write at 101 was refused, so the mark is 101; then an SDK-signed write lost its answer at tip 100: it may carry 101 or 102.
    const refused = reserveNonce(OWNER, CONTRACT, n(101), n(100))
    releaseNonce(OWNER, CONTRACT, refused)
    await lostAnswer(100)
    expect(loadReservation(OWNER, CONTRACT)?.pending[0]).toMatchObject({ signedAfter: n(100), signedAtMost: n(102) })
    vi.setSystemTime(Date.now() + MINUTE + 1)
    vi.resetModules()
    const fresh = await import('./identity-nonce')
    const payment = vi.fn(async () => 'paid')

    // The no-op at 101 lands, the one at 102 can't be sent: nothing is paid.
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    voidNonce.mockImplementationOnce(async () => { sdk.identities.contractNonce.mockResolvedValue(n(101)); return 'voided' })
      .mockRejectedValueOnce(new VoidNotSentError('offline'))
    expect(await settle(fresh.withSdkSignedWrite(OWNER, CONTRACT, payment))).toEqual({ ok: false, error: new Error(PENDING_WRITE_ERROR) })
    expect(payment).not.toHaveBeenCalled()
    expect(voidNonce.mock.calls.map(([, , nonce]) => nonce)).toEqual([n(101), n(102)])

    // Another tab reads 101: 102 is still one the lost write may hold, so it is spent before the SDK signs.
    vi.resetModules()
    const later = await import('./identity-nonce')
    voidNonce.mockReset().mockImplementation(async (_o, _c, nonce) => { sdk.identities.contractNonce.mockResolvedValue(nonce); return nonce === n(102) ? 'taken' : 'voided' })
    expect(await settle(later.withSdkSignedWrite(OWNER, CONTRACT, payment))).toEqual({ ok: true, value: 'paid' })
    expect(voidNonce.mock.calls.map(([, , nonce]) => nonce)).toEqual([n(102)])
  })

  it('spends nothing and sends nothing when the floor of a gap cannot be stored first', async () => {
    await lostAnswer(100)
    vi.setSystemTime(Date.now() + MINUTE + 1)
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    storageFull.value = true
    const payment = vi.fn(async () => 'paid')
    expect(await runSdkWrite(payment)).toEqual({ ok: false, error: new Error(PENDING_STORE) })
    expect(voidNonce).not.toHaveBeenCalled()
    expect(payment).not.toHaveBeenCalled()
  })

  it('spends a lost write\'s nonce left missing behind the tip before a payment, once later writes went past it (#604)', async () => {
    await lostAnswer(100)
    vi.setSystemTime(Date.now() + MINUTE + 1)
    vi.resetModules()
    const fresh = await import('./identity-nonce')
    // Another tab's write takes 102 past it; Platform then shows 102 with 101 missing, which the lost write may still fill.
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const missing101 = n(102) | (BigInt(1) << BigInt(40))
    const chosen = vi.fn(async (_nonce: bigint, sending: () => void) => { sending(); sdk.identities.contractNonce.mockResolvedValue(missing101); return 'sent' })
    expect(await settle(fresh.withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', undefined, undefined, chosen))).toEqual({ ok: true, value: 'sent' })
    expect(voidNonce).not.toHaveBeenCalled()

    // A payment: the tip is past the floor, but 101 is still open, so it is spent before the SDK signs 103.
    voidNonce.mockImplementation(async () => { sdk.identities.contractNonce.mockResolvedValue(n(102)); return 'voided' })
    let tip = 102
    const payment = vi.fn(async () => { sdk.identities.contractNonce.mockResolvedValue(n(++tip)); return 'paid' })
    expect(await settle(fresh.withSdkSignedWrite(OWNER, CONTRACT, payment))).toEqual({ ok: true, value: 'paid' })
    expect(voidNonce.mock.calls.map(([, , nonce]) => nonce)).toEqual([n(101)])
    expect(voidNonce.mock.invocationCallOrder[0]).toBeLessThan(payment.mock.invocationCallOrder[0])
    // Nothing is left to spend: the next payment goes straight to the SDK.
    expect(await settle(fresh.withSdkSignedWrite(OWNER, CONTRACT, payment))).toEqual({ ok: true, value: 'paid' })
    expect(voidNonce).toHaveBeenCalledOnce()
  })

  it('spends the rest of a lost write\'s range before a payment once another device takes one nonce of it (#604)', async () => {
    // A create refused at broadcast left the mark at 101: the SDK may sign 101 or 102.
    releaseNonce(OWNER, CONTRACT, reserveNonce(OWNER, CONTRACT, n(101), n(100)))
    await lostAnswer(100)
    // Another device takes 101 within the minute: the lost write may still execute at 102.
    sdk.identities.contractNonce.mockResolvedValue(n(101))
    voidNonce.mockImplementation(async () => { sdk.identities.contractNonce.mockResolvedValue(n(102)); return 'voided' })
    const payment = vi.fn(async () => { sdk.identities.contractNonce.mockResolvedValue(n(103)); return 'paid' })
    expect(await runSdkWrite(payment)).toEqual({ ok: true, value: 'paid' })
    expect(voidNonce.mock.calls.map(([, , nonce]) => nonce)).toEqual([n(102)])
    expect(voidNonce.mock.invocationCallOrder[0]).toBeLessThan(payment.mock.invocationCallOrder[0])
  })

  it('spends no no-op on a gap a node too far behind cannot admit to its end', async () => {
    // Floor 130 off lost writes; the node reports 100, so 125 to 130 are past what Drive admits from it.
    storage.set(`yappr:nonce-reservation:${OWNER}:${CONTRACT}`, JSON.stringify({ mark: '130', floor: '130', pending: [] }))
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    voidNonce.mockResolvedValue('voided')
    const payment = vi.fn(async () => 'paid')
    expect(await runSdkWrite(payment)).toEqual({ ok: false, error: new Error(PENDING_WRITE_ERROR) })
    expect(voidNonce).not.toHaveBeenCalled()
    expect(payment).not.toHaveBeenCalled()
  })

  it('spends each gap nonce at most once per write', async () => {
    await lostAnswer(100)
    vi.setSystemTime(Date.now() + MINUTE + 1)
    // Each no-op lands, but every node read still lags at 100.
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    voidNonce.mockResolvedValue('voided')
    const payment = vi.fn(async () => 'paid')
    expect(await runSdkWrite(payment)).toEqual({ ok: false, error: new Error(PENDING_WRITE_ERROR) })
    expect(voidNonce).toHaveBeenCalledOnce()
    expect(payment).not.toHaveBeenCalled()
  })

  it('chooses one past the floor when the floor is ahead of the mark and a node lags behind it', async () => {
    // Settled at tip 105 with the mark at 101; the next read comes from a node still at 104.
    storage.set(`yappr:nonce-reservation:${OWNER}:${CONTRACT}`, JSON.stringify({ mark: '101', floor: '105', pending: [] }))
    sdk.identities.contractNonce.mockResolvedValue(n(104))
    const sdkWrite = vi.fn(async () => 'sdk')
    const chosen = vi.fn(async (_nonce: bigint, sending: () => void) => { sending(); return 'sent' })
    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, sdkWrite, undefined, undefined, chosen))).toEqual({ ok: true, value: 'sent' })
    expect(chosen).toHaveBeenCalledWith(n(106), expect.any(Function))
    expect(sdkWrite).not.toHaveBeenCalled()
  })

  it('never chooses a nonce at or below one counted spent, even when the mark is too far ahead for Drive', async () => {
    // Floor 105 off an expired lost write; the node reports 100, and one past the mark (131) is more than Drive admits.
    storage.set(`yappr:nonce-reservation:${OWNER}:${CONTRACT}`, JSON.stringify({ mark: '130', floor: '105', pending: [] }))
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const sdkWrite = vi.fn(async () => 'sdk')
    const chosen = vi.fn(async () => 'sent')
    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, sdkWrite, undefined, undefined, chosen))).toEqual({ ok: false, error: new Error(PENDING_WRITE_ERROR) })
    expect(chosen).not.toHaveBeenCalled()
    expect(sdkWrite).not.toHaveBeenCalled()
  })

  it('takes a nonce past the mark, not a tip a lagging node reports behind this browser\'s own writes', async () => {
    // A replace confirmed with Platform at 100: it took 101.
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    expect(await runSdkWrite(async () => 'sent')).toEqual({ ok: true, value: 'sent' })
    expect(loadReservation(OWNER, CONTRACT)?.floor).toBe(n(101))

    // The next one reads a node still at 100: the SDK would sign 101 off it.
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const sdkWrite = vi.fn(async () => 'sdk')
    const lost = new Error('transport error: grpc error: Failed to fetch')
    const chosen = vi.fn(async (_nonce: bigint, sending: () => void) => { sending(); throw lost })
    expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, sdkWrite, undefined, undefined, chosen))).toEqual({ ok: false, error: lost })
    expect(sdkWrite).not.toHaveBeenCalled()
    expect(chosen).toHaveBeenCalledWith(n(102), expect.any(Function))
    // Its nonce is known: only 102 settles it.
    expect(stillPending(n(101), loadReservation(OWNER, CONTRACT))).toHaveLength(1)
    expect(stillPending(n(102), loadReservation(OWNER, CONTRACT))).toEqual([])
  })

  it('takes the floor from creates that took their nonce, but not from one refused at broadcast', () => {
    const confirmed = reserveNonce(OWNER, CONTRACT, n(101), n(100))
    releaseNonce(OWNER, CONTRACT, confirmed, n(101))
    expect(loadReservation(OWNER, CONTRACT)?.floor).toBe(n(101))

    const refused = reserveNonce(OWNER, CONTRACT, n(102), n(100))
    releaseNonce(OWNER, CONTRACT, refused)
    expect(loadReservation(OWNER, CONTRACT)).toMatchObject({ mark: n(102), floor: n(101) })
    // An SDK-signed write now signs past 101, the nonce Platform has executed, and at most past the mark.
    expect(reserveNonce(OWNER, CONTRACT, null, n(100))).toMatchObject({ signedAfter: n(101), signedAtMost: n(103) })
  })

  it('reads an entry stored without its range (or with the missing-revision bits) as one that only expires', async () => {
    await lostAnswer(100)
    const [key] = [...storage.keys()]
    const stored = JSON.parse(storage.get(key) ?? '{}') as { floor?: string; pending: Record<string, unknown>[] }
    delete stored.floor
    for (const p of stored.pending) {
      delete p.signedAtMost
      p.signedAfter = ((BigInt(1) << BigInt(45)) | n(100)).toString()
    }
    storage.set(key, JSON.stringify(stored))
    vi.resetModules()
    const reloaded = await import('./identity-nonce')

    const reservation = reloaded.loadReservation(OWNER, CONTRACT)
    expect(reservation?.floor).toBe(n(0))
    expect(reservation?.pending[0]).not.toHaveProperty('signedAfter')
    expect(reloaded.stillPending(n(105), reservation)).toHaveLength(1)
    expect(reloaded.stillPending(n(105), reservation, Date.now() + 2 * MINUTE)).toEqual([])
  })

  it('is seen by every tab, and settled by every tab once it landed', async () => {
    await lostAnswer(100)
    vi.resetModules()
    const otherTab = await import('./identity-nonce')
    expect(otherTab.allocateNonce(n(100), otherTab.loadReservation(OWNER, CONTRACT))).toBeNull()
    expect(otherTab.allocateNonce(n(101), otherTab.loadReservation(OWNER, CONTRACT))).toBe(n(102))
  })
})

describe('settlePendingWrites', () => {
  it('keeps a lapsed SDK-signed write while a nonce it may take is still open, so the next payment spends it (#604)', async () => {
    await lostAnswer(100)
    vi.setSystemTime(Date.now() + MINUTE + 1)
    // A create landed at 102: 101 is missing behind the tip.
    sdk.identities.contractNonce.mockResolvedValue(n(102) | (BigInt(1) << BigInt(40)))
    expect(await settle(settlePendingWrites(OWNER, CONTRACT))).toEqual({ ok: true, value: 0 })
    expect(loadReservation(OWNER, CONTRACT)?.pending).toMatchObject([{ nonce: null, signedAfter: n(100), signedAtMost: n(101) }])
    voidNonce.mockImplementation(async () => { sdk.identities.contractNonce.mockResolvedValue(n(102)); return 'voided' })
    let tip = 102
    const payment = vi.fn(async () => { sdk.identities.contractNonce.mockResolvedValue(n(++tip)); return 'paid' })
    expect(await runSdkWrite(payment)).toEqual({ ok: true, value: 'paid' })
    expect(voidNonce.mock.calls.map(([, , nonce]) => nonce)).toEqual([n(101)])
    expect(voidNonce.mock.invocationCallOrder[0]).toBeLessThan(payment.mock.invocationCallOrder[0])
  })

  it('drops what Platform shows can no longer execute and keeps the rest', async () => {
    await lostAnswer(100)
    reserveNonce(OWNER, CONTRACT, n(102), n(100))
    sdk.identities.contractNonce.mockResolvedValue(n(101))

    expect(await settle(settlePendingWrites(OWNER, CONTRACT))).toEqual({ ok: true, value: 1 })
    expect(loadReservation(OWNER, CONTRACT)?.pending.map((p) => p.nonce)).toEqual([n(102)])
  })

  it('drops nothing when the nonce cannot be read: a failure proves nothing', async () => {
    await lostAnswer(100)
    sdk.identities.contractNonce.mockRejectedValue(new Error('no available addresses'))

    expect(await settle(settlePendingWrites(OWNER, CONTRACT))).toEqual({ ok: true, value: 0 })
    expect(loadReservation(OWNER, CONTRACT)?.pending).toHaveLength(1)
  })

  it('reads nothing when nothing is pending', async () => {
    expect(await settle(settlePendingWrites(OWNER, CONTRACT))).toEqual({ ok: true, value: 0 })
    expect(sdk.identities.contractNonce).not.toHaveBeenCalled()
  })
})

describe('a transition whose nonce is known (a create, a wallet request)', () => {
  it('stays pending, however long ago, until Platform shows its nonce consumed', async () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100))
    vi.setSystemTime(Date.now() + 60 * MINUTE)
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const write = vi.fn(async () => 'sent')

    const blocked = await runSdkWrite(write)

    expect(write).not.toHaveBeenCalled()
    expect(blocked).toEqual({ ok: false, error: new Error(PENDING_WRITE_ERROR) })
    expect(allocateNonce(n(100), loadReservation(OWNER, CONTRACT))).toBe(n(102))

    sdk.identities.contractNonce.mockResolvedValue(n(101))
    expect(await runSdkWrite(write)).toEqual({ ok: true, value: 'sent' })
  })

  it('never holds back a create, whose nonce goes past it', async () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100))
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    expect(await nextCreateNonce()).toEqual({ ok: true, value: n(102) })
  })

  it('counts as a live wallet request only while its own nonce may still execute', async () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100), WALLET_TOKEN_SCOPE)
    reserveNonce(OWNER, CONTRACT, n(102), n(100))
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    expect(await settle(holdWalletRequest(OWNER, CONTRACT, n(101)))).toEqual({ ok: true, value: 'live' })
    // An app write holds 102: a request there is not shown.
    expect(await settle(holdWalletRequest(OWNER, CONTRACT, n(102)))).toEqual({ ok: true, value: 'held' })
    sdk.identities.contractNonce.mockResolvedValue(n(101))
    expect(await settle(holdWalletRequest(OWNER, CONTRACT, n(101)))).toEqual({ ok: true, value: 'gone' })
  })

  it('stays live through a read from a node behind the one it was issued against', async () => {
    reserveNonce(OWNER, CONTRACT, n(123), n(100), WALLET_TOKEN_SCOPE)
    for (const tip of [100, 98, 100]) {
      sdk.identities.contractNonce.mockResolvedValue(n(tip))
      expect(await settle(holdWalletRequest(OWNER, CONTRACT, n(123)))).toEqual({ ok: true, value: 'live' })
    }
  })

  it('is gone at the edge of the window, where Drive refuses it, though it stays reserved', async () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100), WALLET_TOKEN_SCOPE)
    const behind = (distance: number) => n(101 + distance) | (BigInt(1) << BigInt(40 + distance - 1))
    sdk.identities.contractNonce.mockResolvedValue(behind(23))
    expect(await settle(holdWalletRequest(OWNER, CONTRACT, n(101)))).toEqual({ ok: true, value: 'live' })
    sdk.identities.contractNonce.mockResolvedValue(behind(24))
    expect(await settle(holdWalletRequest(OWNER, CONTRACT, n(101)))).toEqual({ ok: true, value: 'gone' })
    expect(stillPending(behind(24), loadReservation(OWNER, CONTRACT)).map(p => p.nonce)).toEqual([n(101)])
  })

  describe('a shown request whose reservation this browser lost (#950)', () => {
    beforeEach(() => {
      reserveNonce(OWNER, CONTRACT, n(101), n(100), WALLET_TOKEN_SCOPE)
      storage.clear()
      sdk.identities.contractNonce.mockResolvedValue(n(100))
    })

    it('is reserved again before it is shown, so no other payment goes out beside it', async () => {
      expect(await settle(holdWalletRequest(OWNER, CONTRACT, n(101)))).toEqual({ ok: true, value: 'live' })
      expect(loadReservation(OWNER, CONTRACT)?.pending).toMatchObject([{ nonce: n(101), scope: WALLET_TOKEN_SCOPE }])
      expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'paid'))).toEqual({ ok: false, error: new Error(PAYMENT_PENDING_ERROR) })
      expect(await nextCreateNonce()).toEqual({ ok: true, value: n(102) })
    })

    it('is not shown beside another open wallet request, but is reserved again so cancelling the open requests cancels it too', async () => {
      reserveNonce(OWNER, CONTRACT, n(102), n(100), WALLET_TOKEN_SCOPE)
      expect(await settle(holdWalletRequest(OWNER, CONTRACT, n(101)))).toEqual({ ok: true, value: 'held' })
      expect(loadReservation(OWNER, CONTRACT)?.pending.map(p => p.nonce)).toEqual([n(102), n(101)])
      const voided = new Set<bigint>()
      voidNonce.mockImplementation(async (_owner, _contract, nonce) => {
        voided.add(nonce)
        // 102 alone leaves 101 missing behind the tip; both leave nothing missing.
        sdk.identities.contractNonce.mockResolvedValue(!voided.has(n(102)) ? n(101) : voided.has(n(101)) ? n(102) : n(102) | (BigInt(1) << BigInt(40)))
        return 'voided'
      })
      expect(await settle(cancelWalletRequests(OWNER, CONTRACT))).toEqual({ ok: true, value: { outcome: 'cancelled', spent: [], cancelled: [n(102), n(101)] } })
      expect(voidNonce.mock.calls.map(([, , nonce]) => nonce).sort()).toEqual([n(101), n(102)])
    })

    it('is not reserved again while an SDK-signed write is pending, whose range it may fall in', async () => {
      reserveNonce(OWNER, CONTRACT, null, n(100))
      expect(await settle(holdWalletRequest(OWNER, CONTRACT, n(101)))).toEqual({ ok: true, value: 'held' })
      expect(loadReservation(OWNER, CONTRACT)?.pending.map(p => p.nonce)).toEqual([null])
    })

    it('is not reserved again on a read that puts it past the window ahead', async () => {
      sdk.identities.contractNonce.mockResolvedValue(n(70))
      expect(await settle(holdWalletRequest(OWNER, CONTRACT, n(101)))).toEqual({ ok: true, value: 'held' })
      expect(loadReservation(OWNER, CONTRACT)).toBeNull()
    })

    it('is gone once its nonce is consumed', async () => {
      sdk.identities.contractNonce.mockResolvedValue(n(101))
      expect(await settle(holdWalletRequest(OWNER, CONTRACT, n(101)))).toEqual({ ok: true, value: 'gone' })
      expect(loadReservation(OWNER, CONTRACT)).toBeNull()
    })
  })
})

describe('allocateNonce', () => {
  it('goes past every nonce this browser chose, whether or not it executed, and whatever a lagging node reports', () => {
    const entry = reserveNonce(OWNER, CONTRACT, n(101), n(100))
    releaseNonce(OWNER, CONTRACT, entry)
    expect(allocateNonce(n(99), loadReservation(OWNER, CONTRACT))).toBe(n(102))
  })

  it('does not treat a pending nonce as settled because a lagging node reports a lower tip', () => {
    reserveNonce(OWNER, CONTRACT, n(105), n(104))
    expect(stillPending(n(100), loadReservation(OWNER, CONTRACT))).toHaveLength(1)
    expect(stillPending(n(105), loadReservation(OWNER, CONTRACT))).toHaveLength(0)
  })

  it('refuses to hand out a nonce when the only one Drive accepts may still be taken by a pending transition', () => {
    for (let nonce = 101; nonce <= 124; nonce++) reserveNonce(OWNER, CONTRACT, n(nonce), n(100))
    expect(allocateNonce(n(100), loadReservation(OWNER, CONTRACT))).toBeNull()
  })

  it('falls back to the one after the tip once nothing signed may still execute', () => {
    const entries = []
    for (let nonce = 101; nonce <= 124; nonce++) entries.push(reserveNonce(OWNER, CONTRACT, n(nonce), n(100)))
    for (const entry of entries) releaseNonce(OWNER, CONTRACT, entry)
    expect(allocateNonce(n(100), loadReservation(OWNER, CONTRACT))).toBe(n(101))
  })
})

describe('localStorage, the one store every tab shares', () => {
  it('is where a reservation lives: another tab (a fresh module) sees it and goes past it', async () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100))
    vi.resetModules()
    const otherTab = await import('./identity-nonce')
    expect(otherTab.allocateNonce(n(100), otherTab.loadReservation(OWNER, CONTRACT))).toBe(n(102))
  })

  it('refuses to reserve when it cannot store, so nothing is signed that another tab could not see', () => {
    storageFull.value = true
    expect(() => reserveNonce(OWNER, CONTRACT, n(101), n(100))).toThrow(PENDING_STORE)
    storageFull.value = false
    expect(loadReservation(OWNER, CONTRACT)).toBeNull()
  })

  it('does not run an SDK-signed write it cannot record as pending', async () => {
    storageFull.value = true
    sdk.identities.contractNonce.mockResolvedValue(n(100))
    const write = vi.fn(async () => 'sent')

    const outcome = await runSdkWrite(write)

    expect(write).not.toHaveBeenCalled()
    expect(outcome).toEqual({ ok: false, error: new Error(NONCE_STORE_ERROR) })
  })

  it('never brings a released entry back when the release could not be stored', () => {
    reserveNonce(OWNER, CONTRACT, n(101), n(100))
    const entry = reserveNonce(OWNER, CONTRACT, null, n(100))
    storageFull.value = true
    releaseNonce(OWNER, CONTRACT, entry)
    storageFull.value = false
    expect(loadReservation(OWNER, CONTRACT)?.pending.map((p) => p.nonce)).toEqual([n(101)])
    // Past 102 too: the SDK may have signed it.
    expect(allocateNonce(n(100), loadReservation(OWNER, CONTRACT))).toBe(n(103))
  })

  it('gives every pending entry its own id, even on the same clock tick in two tabs, so releasing one never releases another', async () => {
    vi.setSystemTime(1_000_000)
    vi.resetModules()
    const tabA = await import('./identity-nonce')
    vi.resetModules()
    const tabB = await import('./identity-nonce')
    const first = tabA.reserveNonce(OWNER, CONTRACT, n(101), n(100))
    const second = tabB.reserveNonce(OWNER, CONTRACT, n(102), n(100))
    expect(second.id).not.toBe(first.id)
    tabB.releaseNonce(OWNER, CONTRACT, second)
    expect(tabA.loadReservation(OWNER, CONTRACT)?.pending.map((p) => p.nonce)).toEqual([n(101)])
  })
})

describe('a nonce spent on a no-op (#777)', () => {
  /** The no-op lands: Platform now shows `nonce` filled in. */
  const voidLands = (raw: bigint) => async () => {
    sdk.identities.contractNonce.mockResolvedValue(raw)
    return 'voided' as const
  }
  const payment = () => settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'paid'))

  describe('a wallet QR shown, then closed without paying', () => {
    beforeEach(() => {
      reserveNonce(OWNER, CONTRACT, n(101), n(100), WALLET_TOKEN_SCOPE)
      sdk.identities.contractNonce.mockResolvedValue(n(100))
    })

    it('is never spent on its own, however long ago, and holds a new payment back', async () => {
      vi.setSystemTime(Date.now() + 60 * MINUTE)
      expect(await payment()).toEqual({ ok: false, error: new Error(PAYMENT_PENDING_ERROR) })
      expect(voidNonce).not.toHaveBeenCalled()
    })

    it('is cancelled by spending its nonce, after which a new payment goes out at a later nonce', async () => {
      voidNonce.mockImplementation(voidLands(n(101)))
      expect(await settle(cancelWalletRequests(OWNER, CONTRACT))).toEqual({ ok: true, value: { outcome: 'cancelled', spent: [], cancelled: [n(101)] } })
      expect(voidNonce).toHaveBeenCalledWith(OWNER, CONTRACT, n(101))
      expect(loadReservation(OWNER, CONTRACT)).toMatchObject({ mark: n(101), floor: n(101), pending: [] })
      expect(await nextCreateNonce()).toEqual({ ok: true, value: n(102) })
      expect(await payment()).toEqual({ ok: true, value: 'paid' })
    })

    it('reports a payment the wallet already broadcast, and never builds a second request beside it', async () => {
      // The wallet's transition took the nonce first: the no-op is refused with it already present.
      voidNonce.mockImplementation(async () => {
        sdk.identities.contractNonce.mockResolvedValue(n(101))
        return 'taken'
      })
      expect(await settle(cancelWalletRequests(OWNER, CONTRACT))).toEqual({ ok: true, value: { outcome: 'executed', spent: [n(101)], cancelled: [] } })
      expect(loadReservation(OWNER, CONTRACT)?.pending).toEqual([])
      expect(await nextCreateNonce()).toEqual({ ok: true, value: n(102) })
    })

    it('says it may have paid when the nonce is consumed but the no-op got no verdict', async () => {
      voidNonce.mockImplementation(async () => {
        sdk.identities.contractNonce.mockResolvedValue(n(101))
        throw new Error('transport error: Failed to fetch')
      })
      expect(await settle(cancelWalletRequests(OWNER, CONTRACT))).toEqual({ ok: true, value: { outcome: 'unknown', spent: [n(101)], cancelled: [] } })
      expect(loadReservation(OWNER, CONTRACT)?.pending).toEqual([])
    })

    it('stays open, and keeps holding payments, while nothing shows its nonce consumed', async () => {
      expect(await settle(cancelWalletRequests(OWNER, CONTRACT))).toEqual({ ok: true, value: { outcome: 'open', spent: [], cancelled: [] } })
      expect(loadReservation(OWNER, CONTRACT)?.pending.map(p => p.nonce)).toEqual([n(101)])
      expect(await payment()).toEqual({ ok: false, error: new Error(PAYMENT_PENDING_ERROR) })
    })

    it('does not claim the wallet paid when a retry finds its own earlier no-op at the nonce', async () => {
      // The first no-op lands, but every read is from a node still behind it.
      voidNonce.mockResolvedValueOnce('voided')
      expect(await settle(cancelWalletRequests(OWNER, CONTRACT))).toEqual({ ok: true, value: { outcome: 'open', spent: [], cancelled: [] } })
      voidNonce.mockResolvedValueOnce('taken')
      expect(await settle(cancelWalletRequests(OWNER, CONTRACT))).toEqual({ ok: true, value: { outcome: 'unknown', spent: [n(101)], cancelled: [] } })
    })

    it('says it may have paid, and never that it was cancelled, when the wallet used its nonce before the click', async () => {
      sdk.identities.contractNonce.mockResolvedValue(n(101))
      expect(await settle(cancelWalletRequests(OWNER, CONTRACT))).toEqual({ ok: true, value: { outcome: 'unknown', spent: [n(101)], cancelled: [] } })
      expect(voidNonce).not.toHaveBeenCalled()
      expect(loadReservation(OWNER, CONTRACT)?.pending).toEqual([])
    })

    it('says it may have paid when no request is stored any more (another tab settled it)', async () => {
      sdk.identities.contractNonce.mockResolvedValue(n(101))
      await settle(settlePendingWrites(OWNER, CONTRACT))
      expect(await settle(cancelWalletRequests(OWNER, CONTRACT))).toEqual({ ok: true, value: { outcome: 'unknown', spent: [], cancelled: [] } })
    })

    it('stays open at once, without reading the nonce back, when the no-op could not be sent', async () => {
      voidNonce.mockRejectedValue(new VoidNotSentError(new Error('no signing key')))
      sdk.identities.contractNonce.mockClear()
      expect(await settle(cancelWalletRequests(OWNER, CONTRACT))).toEqual({ ok: true, value: { outcome: 'open', spent: [], cancelled: [] } })
      expect(sdk.identities.contractNonce).toHaveBeenCalledOnce()
      // Never sent, so a later "already present" is the wallet's own.
      voidNonce.mockImplementation(async () => {
        sdk.identities.contractNonce.mockResolvedValue(n(101))
        return 'taken'
      })
      expect(await settle(cancelWalletRequests(OWNER, CONTRACT))).toEqual({ ok: true, value: { outcome: 'executed', spent: [n(101)], cancelled: [] } })
    })

    it('drops a request at the far edge of the window behind the tip without sending anything', async () => {
      sdk.identities.contractNonce.mockResolvedValue(n(125) | (BigInt(1) << BigInt(40 + 23)))
      expect(await settle(cancelWalletRequests(OWNER, CONTRACT))).toEqual({ ok: true, value: { outcome: 'cancelled', spent: [], cancelled: [n(101)] } })
      expect(voidNonce).not.toHaveBeenCalled()
      expect(loadReservation(OWNER, CONTRACT)?.pending).toEqual([])
    })

    it('leaves app writes that are not wallet requests alone', async () => {
      reserveNonce(OWNER, CONTRACT, n(102), n(100))
      voidNonce.mockImplementation(voidLands(n(100) | (BigInt(1) << BigInt(40))))
      // Platform at 102 with 101 filled in behind it would be the no-op; here only 101 is asked for.
      await settle(cancelWalletRequests(OWNER, CONTRACT))
      expect(voidNonce.mock.calls.map(([, , nonce]) => nonce)).toEqual([n(101)])
    })
  })

  describe('a create broadcast, then timed out with no verdict', () => {
    beforeEach(() => {
      // As createDocument leaves it: reserved right before the broadcast, never shown consumed.
      reserveNonce(OWNER, CONTRACT, n(101), n(100))
      sdk.identities.contractNonce.mockResolvedValue(n(100))
    })

    it('holds a later replace or delete back for a minute, without spending its nonce', async () => {
      vi.setSystemTime(Date.now() + 30 * 1000)
      const write = vi.fn(async () => 'sent')
      expect(await runSdkWrite(write)).toEqual({ ok: false, error: new Error(PENDING_WRITE_ERROR) })
      expect(write).not.toHaveBeenCalled()
      expect(voidNonce).not.toHaveBeenCalled()
    })

    it('then has its nonce spent on a no-op, and the write goes ahead', async () => {
      vi.setSystemTime(Date.now() + MINUTE)
      voidNonce.mockImplementation(voidLands(n(101)))
      const write = vi.fn(async () => 'unliked')
      expect(await runSdkWrite(write)).toEqual({ ok: true, value: 'unliked' })
      expect(voidNonce).toHaveBeenCalledWith(OWNER, CONTRACT, n(101))
      expect(write).toHaveBeenCalledOnce()
      expect(loadReservation(OWNER, CONTRACT)?.pending).toEqual([])
    })

    it('is left alone while a wallet request holds the payment back anyway', async () => {
      reserveNonce(OWNER, CONTRACT, n(102), n(100), WALLET_TOKEN_SCOPE)
      vi.setSystemTime(Date.now() + MINUTE)
      expect(await payment()).toEqual({ ok: false, error: new Error(PAYMENT_PENDING_ERROR) })
      expect(voidNonce).not.toHaveBeenCalled()
    })

    it('is left alone by a write to a different target, which goes past it', async () => {
      const key = `yappr:nonce-reservation:${OWNER}:${CONTRACT}`
      const stored = JSON.parse(storage.get(key) ?? '{}') as { pending: { scope?: string }[] }
      for (const entry of stored.pending) entry.scope = 'target-a'
      storage.set(key, JSON.stringify(stored))
      vi.setSystemTime(Date.now() + MINUTE)
      const chosen = vi.fn(async () => 'sent')
      expect(await settle(withSdkSignedWrite(OWNER, CONTRACT, async () => 'sdk', 'target-b', undefined, chosen))).toEqual({ ok: true, value: 'sent' })
      expect(voidNonce).not.toHaveBeenCalled()
      expect(chosen).toHaveBeenCalledWith(n(102), expect.any(Function))
    })

    it('lets a payment go ahead too', async () => {
      vi.setSystemTime(Date.now() + MINUTE)
      voidNonce.mockImplementation(voidLands(n(101)))
      expect(await payment()).toEqual({ ok: true, value: 'paid' })
    })

    it('goes ahead once the late create took the nonce first', async () => {
      vi.setSystemTime(Date.now() + MINUTE)
      voidNonce.mockImplementation(async () => {
        sdk.identities.contractNonce.mockResolvedValue(n(101))
        return 'taken'
      })
      expect(await runSdkWrite(async () => 'sent')).toEqual({ ok: true, value: 'sent' })
      expect(loadReservation(OWNER, CONTRACT)?.pending).toEqual([])
    })

    it('stays pending, and holds the write back, when the no-op shows nothing consumed', async () => {
      vi.setSystemTime(Date.now() + MINUTE)
      const write = vi.fn(async () => 'sent')
      expect(await runSdkWrite(write)).toEqual({ ok: false, error: new Error(PENDING_WRITE_ERROR) })
      expect(voidNonce).toHaveBeenCalledOnce()
      expect(write).not.toHaveBeenCalled()
      expect(loadReservation(OWNER, CONTRACT)?.pending.map(p => p.nonce)).toEqual([n(101)])
    })

    it('counts one an older build stored without a send time from when this tab first saw it', async () => {
      const key = `yappr:nonce-reservation:${OWNER}:${CONTRACT}`
      const stored = JSON.parse(storage.get(key) ?? '{}') as { pending: { sentAt?: number }[] }
      for (const entry of stored.pending) delete entry.sentAt
      storage.set(key, JSON.stringify(stored))
      vi.setSystemTime(Date.now() + 60 * MINUTE)
      expect(await runSdkWrite(async () => 'sent')).toEqual({ ok: false, error: new Error(PENDING_WRITE_ERROR) })
      expect(voidNonce).not.toHaveBeenCalled()
      vi.setSystemTime(Date.now() + MINUTE)
      voidNonce.mockImplementation(voidLands(n(101)))
      expect(await runSdkWrite(async () => 'sent')).toEqual({ ok: true, value: 'sent' })
    })
  })

  describe('a window filled by creates that timed out with no verdict', () => {
    /** Creates at 101 through `last`, sent with Platform at 100 and never shown consumed. */
    const fill = (last: number) => {
      for (let nonce = 101; nonce <= last; nonce++) reserveNonce(OWNER, CONTRACT, n(nonce), n(100))
      sdk.identities.contractNonce.mockResolvedValue(n(100))
    }
    const voidsLand = () => voidNonce.mockImplementation(async (_owner, _contract, nonce) => {
      sdk.identities.contractNonce.mockResolvedValue(nonce)
      return 'voided'
    })
    const nextCreate = () => settle(awaitNonce(OWNER, CONTRACT, allocateNonce, blocksAllocation).then(({ value }) => value))
    /** The nonce a QR payment gets, as `buildUnsignedTokenBatch` asks for it. */
    const nextPayment = () => settle(awaitPaymentNonce(OWNER, CONTRACT, (tip, reservation) => {
      const allocated = allocateNonce(tip, reservation)
      return allocated !== null && nonceAdmissible(tip, allocated) && allocated !== lastAcceptedNonce(tip) ? allocated : null
    }, blocksAllocation).then(({ value }) => value))

    it('holds the next create back for a minute, without spending anything', async () => {
      fill(124)
      vi.setSystemTime(Date.now() + 30 * 1000)
      expect(await nextCreate()).toEqual({ ok: false, error: new Error(PENDING_WRITE_ERROR) })
      expect(voidNonce).not.toHaveBeenCalled()
    })

    it('then spends their nonces on no-ops, and the next create goes past them', async () => {
      fill(124)
      vi.setSystemTime(Date.now() + MINUTE)
      voidsLand()
      expect(await nextCreate()).toEqual({ ok: true, value: n(125) })
      expect(voidNonce).toHaveBeenCalledTimes(24)
      expect(loadReservation(OWNER, CONTRACT)?.pending).toEqual([])
    })

    it('lets a QR payment go ahead too', async () => {
      fill(123)
      vi.setSystemTime(Date.now() + MINUTE)
      voidsLand()
      expect(await nextPayment()).toEqual({ ok: true, value: n(124) })
      expect(voidNonce).toHaveBeenCalledTimes(23)
    })

    it('spends nothing while an SDK-signed write holds the create back anyway', async () => {
      fill(124)
      vi.setSystemTime(Date.now() + MINUTE)
      reserveNonce(OWNER, CONTRACT, null, n(100))
      expect(await nextCreate()).toEqual({ ok: false, error: new Error(PENDING_WRITE_ERROR) })
      expect(voidNonce).not.toHaveBeenCalled()
    })
  })
})
