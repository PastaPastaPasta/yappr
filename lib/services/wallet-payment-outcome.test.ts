/**
 * A wallet payment request is proved paid or not from its own nonce (#950):
 * the token-history document a token transition leaves has an id derived from
 * that nonce, so it can be read directly, and its absence counts only when
 * proved at a height no lower than the read that showed the nonce spent.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import bs58 from 'bs58'
import { createHash } from 'node:crypto'

const sdk = vi.hoisted(() => ({
  identities: { contractNonceWithProof: vi.fn() },
  documents: { getWithProof: vi.fn() },
}))
vi.mock('./evo-sdk-service', () => ({ getEvoSdk: async () => sdk }))
const TOKEN_ID = vi.hoisted(() => '4ruoZxmzzDnfUw2XrHaUw7nmd15NQS6pK4VKhP6zjDmd')
vi.mock('./token-service', () => ({ tokenService: { getTokenId: async () => TOKEN_ID } }))
const keepsHistory = vi.hoisted(() => ({ value: true }))
vi.mock('@/lib/contract-topology', () => ({ yappKeepsHistory: () => keepsHistory.value }))

import { Document, PlatformVersion, ensureInitialized } from '@dashevo/evo-sdk'
import { earlierRequestOutcome, recordIsPayment, walletPaymentOutcome, walletPaymentRecordId, type PurchasePayment, type TransferPayment } from './wallet-payment-outcome'

const OWNER = bs58.encode(new Uint8Array(32).fill(2))
const RECIPIENT = bs58.encode(new Uint8Array(32).fill(3))
const n = (value: number) => BigInt(value)

const tip: TransferPayment = { kind: 'transfer', nonce: n(101), to: RECIPIENT, amount: n(5), note: 'tip:post:abc' }
const purchase: PurchasePayment = { kind: 'directPurchase', nonce: n(101), amount: n(100), cost: n(100_000) }
const tipRecord = { tokenId: TOKEN_ID, toIdentityId: RECIPIENT, amount: n(5), publicNote: 'tip:post:abc' }
const purchaseRecord = { tokenId: TOKEN_ID, tokenAmount: n(100), purchaseCost: n(100_000) }

/** Platform at `tip`, proved at `height`. */
const nonceAt = (tipNonce: number, height: number) => sdk.identities.contractNonceWithProof.mockResolvedValue({ data: n(tipNonce), metadata: { height: BigInt(height) } })
const docAt = (data: Record<string, unknown> | undefined, height: number) => ({ data: data && { toObject: () => data }, metadata: { height: BigInt(height) } })

async function settle<T>(promise: Promise<T>): Promise<T> {
  const result = promise
  await vi.runAllTimersAsync()
  return result
}

beforeAll(async () => {
  await ensureInitialized()
})

beforeEach(() => {
  sdk.identities.contractNonceWithProof.mockReset()
  sdk.documents.getWithProof.mockReset()
  keepsHistory.value = true
  vi.useFakeTimers()
})

describe('walletPaymentRecordId', () => {
  /** rs-dpp `generate_document_id_v0`: sha256d(contract ‖ owner ‖ type name ‖ entropy), written out independently. */
  const idV0 = (contract: Uint8Array, owner: Uint8Array, type: string, entropy: Uint8Array) => {
    const preimage = Buffer.concat([contract, owner, Buffer.from(type), entropy])
    return bs58.encode(createHash('sha256').update(createHash('sha256').update(preimage).digest()).digest())
  }

  it('reads the v0 layout the same way wasm-dpp2 derives it before protocol 14', () => {
    const entropy = new Uint8Array(32).fill(7)
    const wasm = Document.generateId('history_transfer', OWNER, TOKEN_ID, entropy, null, new PlatformVersion(13))
    expect(idV0(bs58.decode(TOKEN_ID), bs58.decode(OWNER), 'history_transfer', entropy)).toBe(bs58.encode(wasm))
  })

  it('is the v0 id of "history_<type>" under the token, with the nonce as 8 big-endian bytes (rs-drive historical_document_id)', () => {
    for (const kind of ['transfer', 'directPurchase'] as const) {
      const expected = idV0(bs58.decode(TOKEN_ID), bs58.decode(OWNER), `history_${kind}`, new Uint8Array([0, 0, 0, 1, 2, 3, 4, 5]))
      expect(walletPaymentRecordId(TOKEN_ID, OWNER, kind, n(0x0102030405))).toBe(expected)
    }
  })

  it('differs by nonce and by kind', () => {
    const ids = new Set([
      walletPaymentRecordId(TOKEN_ID, OWNER, 'transfer', n(101)),
      walletPaymentRecordId(TOKEN_ID, OWNER, 'transfer', n(102)),
      walletPaymentRecordId(TOKEN_ID, OWNER, 'directPurchase', n(101)),
    ])
    expect(ids.size).toBe(3)
  })
})

describe('recordIsPayment', () => {
  it('matches a tip on recipient, amount and note', () => {
    expect(recordIsPayment(tip, tipRecord)).toBe(true)
    expect(recordIsPayment(tip, { ...tipRecord, amount: n(6) })).toBe(false)
    expect(recordIsPayment(tip, { ...tipRecord, publicNote: undefined })).toBe(false)
    expect(recordIsPayment({ ...tip, note: undefined }, { ...tipRecord, publicNote: undefined })).toBe(true)
    expect(recordIsPayment(tip, { ...tipRecord, toIdentityId: OWNER })).toBe(false)
  })

  it('matches a purchase on amount, at the price charged, which can be below the cap the request agreed to', () => {
    expect(recordIsPayment(purchase, purchaseRecord)).toBe(true)
    expect(recordIsPayment(purchase, { ...purchaseRecord, purchaseCost: n(60_000) })).toBe(true)
    expect(recordIsPayment(purchase, { ...purchaseRecord, purchaseCost: n(100_001) })).toBe(false)
    expect(recordIsPayment(purchase, { ...purchaseRecord, tokenAmount: n(99) })).toBe(false)
  })

  it('proves nothing from a record whose fields cannot be read', () => {
    expect(recordIsPayment(tip, { ...tipRecord, amount: 'many' })).toBeNull()
    expect(recordIsPayment(tip, { ...tipRecord, toIdentityId: undefined })).toBeNull()
    expect(recordIsPayment(purchase, { ...purchaseRecord, purchaseCost: undefined })).toBeNull()
  })
})

describe('walletPaymentOutcome', () => {
  it('is open, without reading any record, while its nonce can still execute', async () => {
    nonceAt(100, 50)
    expect(await settle(walletPaymentOutcome(OWNER, tip))).toBe('open')
    expect(sdk.documents.getWithProof).not.toHaveBeenCalled()
  })

  it('is paid when the record its nonce leaves names this request', async () => {
    nonceAt(101, 50)
    sdk.documents.getWithProof.mockResolvedValue(docAt(purchaseRecord, 49))
    expect(await settle(walletPaymentOutcome(OWNER, purchase))).toBe('paid')
    expect(sdk.documents.getWithProof).toHaveBeenCalledWith(expect.any(String), 'directPurchase', walletPaymentRecordId(TOKEN_ID, OWNER, 'directPurchase', n(101)))
  })

  it('is not paid when another transition of the owner took its nonce', async () => {
    nonceAt(101, 50)
    sdk.documents.getWithProof.mockResolvedValue(docAt({ ...tipRecord, amount: n(1) }, 50))
    expect(await settle(walletPaymentOutcome(OWNER, tip))).toBe('not-paid')
  })

  it('is not paid when its record is proved absent at the height that showed the nonce spent, or later', async () => {
    nonceAt(101, 50)
    sdk.documents.getWithProof.mockResolvedValue(docAt(undefined, 50))
    expect(await settle(walletPaymentOutcome(OWNER, tip))).toBe('not-paid')
  })

  it('is not paid once its nonce fell out of the window behind the tip without executing', async () => {
    // 24 behind with its missing bit still set: never consumed, never admissible again.
    sdk.identities.contractNonceWithProof.mockResolvedValue({ data: n(125) | (BigInt(1) << BigInt(40 + 23)), metadata: { height: BigInt(50) } })
    sdk.documents.getWithProof.mockResolvedValue(docAt(undefined, 50))
    expect(await settle(walletPaymentOutcome(OWNER, tip))).toBe('not-paid')
  })

  it('stays unknown while every absence comes from a node behind the one that showed the nonce spent', async () => {
    nonceAt(101, 50)
    sdk.documents.getWithProof.mockResolvedValue(docAt(undefined, 49))
    expect(await settle(walletPaymentOutcome(OWNER, tip))).toBe('unknown')
    expect(sdk.documents.getWithProof).toHaveBeenCalledTimes(3)
  })

  it('finds the record once a node catches up', async () => {
    nonceAt(101, 50)
    sdk.documents.getWithProof.mockResolvedValueOnce(docAt(undefined, 49)).mockResolvedValueOnce(docAt(tipRecord, 51))
    expect(await settle(walletPaymentOutcome(OWNER, tip))).toBe('paid')
  })

  it('is paid when the purchase was charged less than its cap', async () => {
    nonceAt(101, 50)
    sdk.documents.getWithProof.mockResolvedValue(docAt({ ...purchaseRecord, purchaseCost: n(50_000) }, 50))
    expect(await settle(walletPaymentOutcome(OWNER, purchase))).toBe('paid')
  })

  it('stays unknown when its record cannot be read as a payment', async () => {
    nonceAt(101, 50)
    sdk.documents.getWithProof.mockResolvedValue(docAt({ ...tipRecord, amount: 'many' }, 50))
    expect(await settle(walletPaymentOutcome(OWNER, tip))).toBe('unknown')
  })

  it('stays unknown when a read fails', async () => {
    sdk.identities.contractNonceWithProof.mockRejectedValue(new Error('transport error'))
    expect(await settle(walletPaymentOutcome(OWNER, tip))).toBe('unknown')
  })

  it('never proves anything on a cut that keeps no history', async () => {
    keepsHistory.value = false
    nonceAt(101, 50)
    sdk.documents.getWithProof.mockResolvedValue(docAt(undefined, 50))
    expect(await settle(walletPaymentOutcome(OWNER, tip))).toBe('unknown')
    expect(sdk.documents.getWithProof).not.toHaveBeenCalled()
  })
})

describe('earlierRequestOutcome', () => {
  it('is paid when a transfer or a purchase took the nonce', async () => {
    nonceAt(101, 50)
    sdk.documents.getWithProof.mockImplementation(async (_contract: string, kind: string) => docAt(kind === 'directPurchase' ? purchaseRecord : undefined, 50))
    expect(await settle(earlierRequestOutcome(OWNER, n(101)))).toBe('paid')
  })

  it('is not paid only when neither record exists', async () => {
    nonceAt(101, 50)
    sdk.documents.getWithProof.mockResolvedValue(docAt(undefined, 50))
    expect(await settle(earlierRequestOutcome(OWNER, n(101)))).toBe('not-paid')
    expect(sdk.documents.getWithProof).toHaveBeenCalledTimes(2)
  })

  it('stays unknown while one kind is proved only from behind', async () => {
    nonceAt(101, 50)
    sdk.documents.getWithProof.mockImplementation(async (_contract: string, kind: string) => docAt(undefined, kind === 'transfer' ? 50 : 49))
    expect(await settle(earlierRequestOutcome(OWNER, n(101)))).toBe('unknown')
  })
})
