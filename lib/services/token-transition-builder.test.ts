/**
 * QA D-01 review finding on wallet requests: the nonce is reserved only once
 * the unsigned bytes exist, so a build that throws holds nothing back, and a
 * request abandoned before its QR went up can be discarded, under the write
 * lock like every other change to the shared reservation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const sdk = vi.hoisted(() => ({ identities: { contractNonce: vi.fn() } }))
vi.mock('./evo-sdk-service', () => ({ getEvoSdk: async () => sdk }))
// Earlier wallet requests are read before each payment (`wallet-receipts.test.ts`, #950); not here.
vi.mock('./wallet-receipts', () => ({ settleReceipts: async () => [] }))
vi.mock('./token-service', () => ({ tokenService: { getTokenId: async () => 'token' } }))
// A no-op that spends a nonce (#777): by default it gets no verdict.
const voidNonce = vi.hoisted(() => vi.fn<(ownerId: string, contractId: string, nonce: bigint) => Promise<'voided' | 'taken'>>())
vi.mock('./nonce-void', () => ({ voidNonce, VoidNotSentError: class extends Error {} }))
vi.mock('@dashevo/wasm-sdk', () => ({
  Identifier: class { constructor(readonly id: string) {} },
  TokenBaseTransition: class { constructor(readonly options: unknown) {} },
  TokenTransition: class { constructor(readonly inner: unknown) {} },
  TokenTransferTransition: class { constructor(readonly options: unknown) {} },
  BatchedTransition: class { constructor(readonly inner: unknown) {} },
  BatchTransition: {
    fromBatchedTransitions: () => ({ toStateTransition: () => ({ setIdentityContractNonce: () => undefined, toBytes: () => new Uint8Array([7]) }) }),
  },
}))

const storage = new Map<string, string>()
// Writes to keys starting with this fail, as a full or blocked store would.
const failing = { prefix: null as string | null }
vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    if (failing.prefix !== null && key.startsWith(failing.prefix)) throw new DOMException('quota', 'QuotaExceededError')
    storage.set(key, value)
  },
  removeItem: (key: string) => { storage.delete(key) },
})

import { TokenTransferTransition } from '@dashevo/wasm-sdk'
import { YAPPR_CONTRACT_ID } from '../constants'
import { NONCE_STORE_ERROR, PAYMENT_PENDING_ERROR, PENDING_WRITE_ERROR } from '@/lib/error-utils'
import { withIdentityWriteLock } from '@/lib/identity-write-lock'
import { WALLET_TOKEN_SCOPE, allocateNonce, loadReceipts, awaitNonce, loadReservation, releaseNonce, reserveNonce, withSdkSignedWrite, stillPending } from './identity-nonce'
import { buildUnsignedTokenBatch } from './token-transition-builder'

// A fresh identity per test: this module's floors and released entries live in memory.
let owner = 0
let OWNER = ''

beforeEach(() => {
  OWNER = `owner-${++owner}`
  storage.clear()
  failing.prefix = null
  sdk.identities.contractNonce.mockResolvedValue(BigInt(100))
  voidNonce.mockReset().mockRejectedValue(new Error('transport error: Failed to fetch'))
})

afterEach(() => { vi.useRealTimers() })

async function settle<T>(promise: Promise<T>) {
  const outcome = promise.then(value => ({ value }), (error: unknown) => ({ error }))
  await vi.runAllTimersAsync()
  return outcome
}

const build = () => buildUnsignedTokenBatch('test', OWNER, base => new TokenTransferTransition({ base, recipientId: 'recipient', amount: BigInt(1) }), (nonce) => ({ kind: 'transfer' as const, nonce, to: 'recipient', amount: BigInt(1) }))

describe('a wallet request after a lost SDK-signed payment (#604)', () => {
  it('spends the nonce the lost payment may still take before building, even once a later write left it missing behind the tip', async () => {
    vi.useFakeTimers()
    // A payment the SDK signed at tip 100 lost its answer: it may carry 101. A minute later it holds nothing back.
    await settle(withSdkSignedWrite(OWNER, YAPPR_CONTRACT_ID, async () => { throw new Error('transport error: grpc error: Failed to fetch') }))
    vi.setSystemTime(Date.now() + 2 * 60 * 1000)
    // A create landed at 102 past it: 101 is missing, and still admitted.
    sdk.identities.contractNonce.mockResolvedValue(BigInt(102) | (BigInt(1) << BigInt(40)))
    voidNonce.mockImplementation(async () => { sdk.identities.contractNonce.mockResolvedValue(BigInt(102)); return 'voided' })
    const request = await settle(build())
    expect(voidNonce.mock.calls.map(([, , nonce]) => nonce)).toEqual([BigInt(101)])
    expect(request).toMatchObject({ value: { nonce: BigInt(103) } })
  })

  it('spends it when the lost payment lapses while the build waits on it', async () => {
    vi.useFakeTimers()
    await settle(withSdkSignedWrite(OWNER, YAPPR_CONTRACT_ID, async () => { throw new Error('transport error: grpc error: Failed to fetch') }))
    // The build starts 55 s later, while the lost payment still holds payments back; it lapses during the wait.
    vi.setSystemTime(Date.now() + 55 * 1000)
    voidNonce.mockImplementation(async () => { sdk.identities.contractNonce.mockResolvedValue(BigInt(101)); return 'voided' })
    const request = await settle(build())
    expect(voidNonce.mock.calls.map(([, , nonce]) => nonce)).toEqual([BigInt(101)])
    expect(request).toMatchObject({ value: { nonce: BigInt(102) } })
  })

  it('spends a second lost payment that lapses while the build waits, after spending the first', async () => {
    vi.useFakeTimers()
    const lost = async () => { throw new Error('transport error: grpc error: Failed to fetch') }
    // A payment lost at tip 100 may carry 101; a write past it landed at 102, leaving 101 missing.
    await settle(withSdkSignedWrite(OWNER, YAPPR_CONTRACT_ID, lost))
    vi.setSystemTime(Date.now() + 2 * 60 * 1000)
    const chosen = vi.fn(async (nonce: bigint) => {
      sdk.identities.contractNonce.mockResolvedValue(nonce | (BigInt(1) << BigInt(40)))
      return 'sent'
    })
    expect(await settle(withSdkSignedWrite(OWNER, YAPPR_CONTRACT_ID, async () => 'sdk', undefined, undefined, chosen))).toEqual({ value: 'sent' })
    expect(chosen).toHaveBeenCalledWith(BigInt(102), expect.any(Function), expect.any(Function))
    // A tab on an earlier build let the SDK sign another write past it, and lost its answer too; the build starts 55 s later.
    reserveNonce(OWNER, YAPPR_CONTRACT_ID, null, await sdk.identities.contractNonce())
    vi.setSystemTime(Date.now() + 55 * 1000)
    voidNonce.mockImplementation(async (_owner: string, _contract: string, nonce: bigint) => {
      sdk.identities.contractNonce.mockResolvedValue(nonce === BigInt(101) ? BigInt(102) : nonce)
      return 'voided'
    })
    const request = await settle(build())
    expect(voidNonce.mock.calls.map(([, , nonce]) => nonce)).toEqual([BigInt(101), BigInt(103)])
    expect(request).toMatchObject({ value: { nonce: BigInt(104) } })
  })

  it('leaves a live create\'s nonce alone when a lagging node shows the floor ahead of the tip', async () => {
    vi.useFakeTimers()
    // A create at 101 is unconfirmed and still live; one at 102 was proved, raising the floor to 102.
    reserveNonce(OWNER, YAPPR_CONTRACT_ID, BigInt(101), BigInt(100))
    releaseNonce(OWNER, YAPPR_CONTRACT_ID, reserveNonce(OWNER, YAPPR_CONTRACT_ID, BigInt(102), BigInt(100)), BigInt(102))
    voidNonce.mockImplementation(async () => { sdk.identities.contractNonce.mockResolvedValue(BigInt(102) | (BigInt(1) << BigInt(40))); return 'taken' })
    const request = await settle(build())
    expect(voidNonce.mock.calls.map(([, , nonce]) => nonce)).toEqual([BigInt(102)])
    expect(request).toMatchObject({ value: { nonce: BigInt(103) } })
  })

  it('spends the rest of a lost payment\'s range once another device takes one nonce of it, before requesting past it', async () => {
    vi.useFakeTimers()
    // A create refused at broadcast left the mark at 101: the lost payment may carry 101 or 102.
    releaseNonce(OWNER, YAPPR_CONTRACT_ID, reserveNonce(OWNER, YAPPR_CONTRACT_ID, BigInt(101), BigInt(100)))
    await settle(withSdkSignedWrite(OWNER, YAPPR_CONTRACT_ID, async () => { throw new Error('transport error: grpc error: Failed to fetch') }))
    // Another device takes 101 at once: a request at 103 could pay beside the lost payment at 102.
    sdk.identities.contractNonce.mockResolvedValue(BigInt(101))
    voidNonce.mockImplementation(async () => { sdk.identities.contractNonce.mockResolvedValue(BigInt(102)); return 'voided' })
    const request = await settle(build())
    expect(voidNonce.mock.calls.map(([, , nonce]) => nonce)).toEqual([BigInt(102)])
    expect(request).toMatchObject({ value: { nonce: BigInt(103) } })
  })

  it('builds nothing while a nonce it spent still reads unspent', async () => {
    vi.useFakeTimers()
    await settle(withSdkSignedWrite(OWNER, YAPPR_CONTRACT_ID, async () => { throw new Error('transport error: grpc error: Failed to fetch') }))
    vi.setSystemTime(Date.now() + 2 * 60 * 1000)
    // The no-op lands, but every node read still shows tip 100.
    voidNonce.mockResolvedValue('voided')
    expect(await settle(build())).toEqual({ error: new Error(PENDING_WRITE_ERROR) })
    expect(voidNonce.mock.calls.map(([, , nonce]) => nonce)).toEqual([BigInt(101)])
    expect(loadReceipts(OWNER, YAPPR_CONTRACT_ID)).toEqual([])
  })

  it('builds nothing when that nonce cannot be spent', async () => {
    vi.useFakeTimers()
    await settle(withSdkSignedWrite(OWNER, YAPPR_CONTRACT_ID, async () => { throw new Error('transport error: grpc error: Failed to fetch') }))
    vi.setSystemTime(Date.now() + 2 * 60 * 1000)
    expect(await settle(build())).toEqual({ error: new Error(PENDING_WRITE_ERROR) })
    expect(loadReceipts(OWNER, YAPPR_CONTRACT_ID)).toEqual([])
  })
})

describe('displayed wallet QR reservations (#777)', () => {
  it.each(['this tab', 'reload', 'second tab'])('allows another write with a separate nonce after abandonment in %s', async (context) => {
    vi.useFakeTimers()
    await build()
    vi.setSystemTime(Date.now() + 60 * 60 * 1000)
    let write = withSdkSignedWrite
    if (context !== 'this tab') {
      vi.resetModules()
      write = (await import('./identity-nonce')).withSdkSignedWrite
    }
    const sdkWrite = vi.fn(async () => 'sdk')
    const chosen = vi.fn(async (nonce: bigint) => {
      sdk.identities.contractNonce.mockResolvedValue(nonce | (BigInt(1) << (BigInt(40) + nonce - BigInt(102))))
      return `sent ${nonce}`
    })
    const startedAt = Date.now()
    expect(await settle(write(OWNER, YAPPR_CONTRACT_ID, sdkWrite, undefined, undefined, chosen))).toEqual({ value: 'sent 102' })
    expect(Date.now()).toBe(startedAt)
    expect(sdkWrite).not.toHaveBeenCalled()
    expect(chosen).toHaveBeenCalledWith(BigInt(102), expect.any(Function), expect.any(Function))
    expect(loadReservation(OWNER, YAPPR_CONTRACT_ID)?.pending.map(p => p.nonce)).toEqual([BigInt(101)])
    if (context === 'second tab') {
      expect(await settle(withSdkSignedWrite(OWNER, YAPPR_CONTRACT_ID, sdkWrite, undefined, undefined, chosen))).toEqual({ value: 'sent 103' })
      expect(chosen.mock.calls.map(([nonce]) => nonce)).toEqual([BigInt(102), BigInt(103)])
    }
  })

  it('keeps a scanned QR safe to sign later without reusing its nonce', async () => {
    vi.useFakeTimers()
    await build()
    const chosen = vi.fn(async (nonce: bigint) => {
      sdk.identities.contractNonce.mockResolvedValue(nonce | (BigInt(1) << (BigInt(40) + nonce - BigInt(102))))
      return `sent ${nonce}`
    })
    const sdkWrite = vi.fn(async () => 'sdk')
    await settle(withSdkSignedWrite(OWNER, YAPPR_CONTRACT_ID, sdkWrite, undefined, undefined, chosen))
    // The app's 102 landed, but 101 is still a gap and the wallet can broadcast it.
    const missing101 = BigInt(102) | (BigInt(1) << BigInt(40))
    sdk.identities.contractNonce.mockResolvedValue(missing101)
    expect(stillPending(missing101, loadReservation(OWNER, YAPPR_CONTRACT_ID))).toHaveLength(1)
    await settle(withSdkSignedWrite(OWNER, YAPPR_CONTRACT_ID, sdkWrite, undefined, undefined, chosen))
    expect(chosen.mock.calls.map(([nonce]) => nonce)).toEqual([BigInt(102), BigInt(103)])
    // Now the wallet signs 101, and proof shows every nonce through 103 consumed.
    sdk.identities.contractNonce.mockResolvedValue(BigInt(103))
    expect(stillPending(BigInt(103), loadReservation(OWNER, YAPPR_CONTRACT_ID))).toEqual([])
    expect((await build()).bytes).toEqual(new Uint8Array([7]))
    expect(loadReservation(OWNER, YAPPR_CONTRACT_ID)?.pending.map(p => p.nonce)).toEqual([BigInt(104)])
  })

  it('does not sign anything when the proof read fails', async () => {
    vi.useFakeTimers()
    await build()
    sdk.identities.contractNonce.mockRejectedValue(new Error('proof unavailable'))
    const chosen = vi.fn(async () => 'sent')
    const sdkWrite = vi.fn(async () => 'sdk')
    expect(await settle(withSdkSignedWrite(OWNER, YAPPR_CONTRACT_ID, sdkWrite, undefined, undefined, chosen))).toEqual({ error: new Error('proof unavailable') })
    expect(chosen).not.toHaveBeenCalled()
    expect(sdkWrite).not.toHaveBeenCalled()
    expect(loadReservation(OWNER, YAPPR_CONTRACT_ID)?.pending).toHaveLength(1)
  })
})

describe('a second wallet payment QR (#929)', () => {
  it.each(['this tab', 'another tab'])('is not built in %s while the first may still execute', async tab => {
    vi.useFakeTimers()
    await build()
    let buildAgain = build
    if (tab === 'another tab') {
      vi.resetModules()
      const fresh = await import('./token-transition-builder')
      buildAgain = () => fresh.buildUnsignedTokenBatch('test', OWNER, base => new TokenTransferTransition({ base, recipientId: 'recipient', amount: BigInt(1) }), (nonce) => ({ kind: 'transfer' as const, nonce, to: 'recipient', amount: BigInt(1) }))
    }
    expect(await settle(buildAgain())).toEqual({ error: new Error(PAYMENT_PENDING_ERROR) })
    expect(loadReservation(OWNER, YAPPR_CONTRACT_ID)?.pending.map(p => p.nonce)).toEqual([BigInt(101)])
  })

  it('is built once the first falls out of the nonce window', async () => {
    vi.useFakeTimers()
    await build()
    sdk.identities.contractNonce.mockResolvedValue(BigInt(125) | (BigInt(1) << BigInt(40 + 23)))
    expect(await settle(build())).toEqual({ error: new Error(PAYMENT_PENDING_ERROR) })
    sdk.identities.contractNonce.mockResolvedValue(BigInt(126))
    expect(await settle(build())).toMatchObject({ value: { bytes: new Uint8Array([7]) } })
    expect(loadReservation(OWNER, YAPPR_CONTRACT_ID)?.pending.map(p => p.nonce)).toEqual([BigInt(127)])
  })
})

describe('the last nonce Drive accepts', () => {
  it('is never taken by a QR, which stays pending as long as a wallet may sign it, so a create can still use it', async () => {
    vi.useFakeTimers()
    // 23 requests cancelled before their QR went up left the mark at 123 with nothing pending.
    releaseNonce(OWNER, YAPPR_CONTRACT_ID, reserveNonce(OWNER, YAPPR_CONTRACT_ID, BigInt(123), BigInt(100), WALLET_TOKEN_SCOPE))
    expect(await settle(build())).toEqual({ error: new Error(PENDING_WRITE_ERROR) })
    expect(loadReservation(OWNER, YAPPR_CONTRACT_ID)?.pending).toEqual([])
    expect(await settle(awaitNonce(OWNER, YAPPR_CONTRACT_ID, allocateNonce).then(({ value }) => value))).toEqual({ value: BigInt(124) })
  })
})

describe('buildUnsignedTokenBatch', () => {
  it('reserves nothing when the build throws', async () => {
    await expect(buildUnsignedTokenBatch('test', OWNER, () => { throw new Error('bad amount') }, (nonce) => ({ kind: 'transfer' as const, nonce, to: 'recipient', amount: BigInt(1) }))).rejects.toThrow('bad amount')
    expect(loadReservation(OWNER, YAPPR_CONTRACT_ID)).toBeNull()
  })

  it('reserves the nonce of a built request until it is discarded', async () => {
    const request = await buildUnsignedTokenBatch('test', OWNER, (base) => new TokenTransferTransition({ base, recipientId: 'recipient', amount: BigInt(1) }), (nonce) => ({ kind: 'transfer' as const, nonce, to: 'recipient', amount: BigInt(1) }))
    expect(request.bytes).toEqual(new Uint8Array([7]))
    expect(loadReservation(OWNER, YAPPR_CONTRACT_ID)?.pending.map((p) => p.nonce)).toEqual([BigInt(101)])

    await request.discard()
    expect(loadReservation(OWNER, YAPPR_CONTRACT_ID)?.pending).toEqual([])
  })

  it('discards under the write lock, so it cannot overwrite a reservation another write is making', async () => {
    const request = await buildUnsignedTokenBatch('test', OWNER, (base) => new TokenTransferTransition({ base, recipientId: 'recipient', amount: BigInt(1) }), (nonce) => ({ kind: 'transfer' as const, nonce, to: 'recipient', amount: BigInt(1) }))
    let finishWrite = () => {}
    const held = withIdentityWriteLock(OWNER, YAPPR_CONTRACT_ID, () => new Promise<void>((resolve) => { finishWrite = resolve }))

    const discarded = request.discard()
    await new Promise((resolve) => setTimeout(resolve, 0))
    // Still held by the other write: the discard has not touched storage yet.
    expect(loadReservation(OWNER, YAPPR_CONTRACT_ID)?.pending).toHaveLength(1)

    finishWrite()
    await held
    await discarded
    expect(loadReservation(OWNER, YAPPR_CONTRACT_ID)?.pending).toEqual([])
  })
})

describe('wallet request receipts (#950)', () => {
  it('keeps a receipt naming what the request pays, from before its QR exists', async () => {
    const request = await build()
    expect(request.payment).toEqual({ kind: 'transfer', nonce: BigInt(101), to: 'recipient', amount: BigInt(1) })
    expect(loadReceipts(OWNER, YAPPR_CONTRACT_ID)).toEqual([{ nonce: BigInt(101), payment: request.payment }])
  })

  it('shows no QR, and holds nothing, when the receipt cannot be stored', async () => {
    failing.prefix = 'yappr:wallet-receipts:'
    await expect(build()).rejects.toThrow(NONCE_STORE_ERROR)
    expect(loadReservation(OWNER, YAPPR_CONTRACT_ID)?.pending).toEqual([])
  })

  it('drops the receipt with the reservation when a request is discarded before it was shown', async () => {
    const request = await build()
    await request.discard()
    expect(loadReceipts(OWNER, YAPPR_CONTRACT_ID)).toEqual([])
    expect(loadReservation(OWNER, YAPPR_CONTRACT_ID)?.pending).toEqual([])
  })
})
