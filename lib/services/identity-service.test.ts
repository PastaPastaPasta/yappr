/**
 * A fresh identity read skips the minute-long cache and refreshes it: a key
 * rotated on chain is seen at once by the caller that asks for it fresh.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { fetch, byPublicKeyHash, byNonUniquePublicKeyHash } = vi.hoisted(() => ({
  fetch: vi.fn(), byPublicKeyHash: vi.fn(), byNonUniquePublicKeyHash: vi.fn(),
}))
const update = vi.hoisted(() => vi.fn())
const updateLock = vi.hoisted(() => ({ held: Promise.resolve(), refused: false, onRelease: null as (() => void) | null }))
const storage = vi.hoisted(() => {
  const items = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', {
    value: { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => { items.set(key, value) } },
    configurable: true,
  })
  return items
})
vi.mock('./evo-sdk-service', () => ({ getEvoSdk: async () => ({ identities: { fetch, update, byPublicKeyHash, byNonUniquePublicKeyHash } }) }))
vi.mock('@/lib/identity-write-lock', () => ({
  crossTabLocks: () => (updateLock.refused ? undefined : {}),
  withIdentityUpdateLock: async (_identityId: string, run: () => Promise<unknown>) => {
    if (updateLock.refused) throw new Error('no cross-tab lock')
    await updateLock.held
    try {
      return await run()
    } finally {
      updateLock.onRelease?.()
    }
  },
}))
vi.mock('./signer-service', () => ({ signerService: { createSigner: async () => ({ addKey() {}, free() {}, keyCount: 2 }) } }))
vi.mock('@/lib/retry-utils', () => ({ sleep: async () => {} }))
vi.mock('@dashevo/wasm-sdk', () => ({
  ContractBounds: { SingleContract: () => ({}) },
  IdentityPublicKeyInCreation: class {},
  PrivateKey: { fromHex: () => ({ free() {} }) },
  Identifier: class {},
}))

import { STALE_IDENTITY_ERROR, identityForUpdate, identityService, noteProvedIdentityRevision } from './identity-service'
import { getConfiguredNetwork } from '@/lib/constants'
import { getPublicKey } from '@/lib/crypto/keys'

const IDENTITY = '11111111111111111111111111111112'
const identityWithKey = (data: string, disabledAt?: number) => ({
  toJSON: () => ({ id: IDENTITY, balance: 1, revision: 1, publicKeys: [{ id: 2, type: 0, purpose: 1, securityLevel: 2, data, ...(disabledAt ? { disabledAt } : {}) }] }),
})

beforeEach(() => {
  fetch.mockReset()
  byPublicKeyHash.mockReset()
  byNonUniquePublicKeyHash.mockReset().mockRejectedValue(new Error('no proof in result'))
  update.mockReset()
  storage.clear()
  updateLock.onRelease = null
  identityService.clearCache()
})

describe('identityService.getIdentity', () => {
  it('reads past the cache when asked fresh, and caches what it read', async () => {
    fetch.mockResolvedValueOnce(identityWithKey('old'))
    expect((await identityService.getIdentity(IDENTITY))?.publicKeys[0].data).toBe('old')

    // The key is rotated on chain: a cached read still answers the old one.
    fetch.mockResolvedValueOnce(identityWithKey('old', 5))
    expect((await identityService.getIdentity(IDENTITY))?.publicKeys[0].disabledAt).toBeUndefined()
    expect(fetch).toHaveBeenCalledTimes(1)

    expect((await identityService.getIdentity(IDENTITY, { fresh: true }))?.publicKeys[0].disabledAt).toBe(5)
    expect(fetch).toHaveBeenCalledTimes(2)
    // The fresh answer replaced the cached one.
    expect((await identityService.getIdentity(IDENTITY))?.publicKeys[0].disabledAt).toBe(5)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('throws on a failed fresh read rather than answer from the cache', async () => {
    fetch.mockResolvedValueOnce(identityWithKey('old'))
    await identityService.getIdentity(IDENTITY)
    fetch.mockRejectedValueOnce(new Error('DAPI unavailable'))
    await expect(identityService.getIdentity(IDENTITY, { fresh: true })).rejects.toThrow('DAPI unavailable')
  })
})

describe('identityService.getIdentityIdByMasterKeyHash', () => {
  const hash = new Uint8Array(20)

  it('answers the identity holding the unique key', async () => {
    byPublicKeyHash.mockResolvedValueOnce({ id: { toBase58: () => IDENTITY } })
    await expect(identityService.getIdentityIdByMasterKeyHash(hash)).resolves.toBe(IDENTITY)
  })

  it('answers none for an unheld key without reading the non-unique index', async () => {
    byPublicKeyHash.mockResolvedValueOnce(undefined)
    await expect(identityService.getIdentityIdByMasterKeyHash(hash)).resolves.toBeNull()
    expect(byNonUniquePublicKeyHash).not.toHaveBeenCalled()
  })

  it('still throws a failed unique read', async () => {
    byPublicKeyHash.mockRejectedValueOnce(new Error('DAPI unavailable'))
    await expect(identityService.getIdentityIdByMasterKeyHash(hash)).rejects.toThrow('DAPI unavailable')
  })
})

describe('identityService.addEncryptionKey', () => {
  it('sends nothing where the update lock refuses (no Web Locks), as charter keys do', async () => {
    updateLock.refused = true
    try {
      await expect(identityService.addEncryptionKey(IDENTITY, new Uint8Array(32).fill(1), 'master-wif'))
        .resolves.toEqual({ success: false, error: 'no cross-tab lock' })
    } finally {
      updateLock.refused = false
    }
    expect(fetch).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
  })

  it('sends nothing for an add cancelled while it waited behind another update', async () => {
    let release!: () => void
    updateLock.held = new Promise<void>((resolve) => { release = resolve })
    let closed = false
    const added = identityService.addEncryptionKey(IDENTITY, new Uint8Array(32).fill(1), 'master-wif', undefined, { cancelled: () => closed })
    await Promise.resolve()
    closed = true
    release()
    await expect(added).resolves.toEqual({ success: false, cancelled: true })
    expect(fetch).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
  })

  it('publishes the revision a later read proves before releasing the lock when the update\'s answer is lost', async () => {
    const encryptionKey = new Uint8Array(32).fill(1)
    const master = { keyId: 0, purpose: 0, securityLevel: 0, keyType: 0, data: new Uint8Array(33) }
    const before = { revision: 3n, publicKeys: [master], toJSON: () => ({ revision: 3 }) }
    const after = { revision: 4n, publicKeys: [master, { keyId: 1, purpose: 1, securityLevel: 2, keyType: 0, data: getPublicKey(encryptionKey) }] }
    fetch.mockResolvedValueOnce(before).mockResolvedValueOnce(before).mockResolvedValue(after)
    update.mockRejectedValue(new Error('Request timed out'))
    vi.spyOn(identityService, 'validateKeySecurityLevel').mockResolvedValueOnce({ isValid: true, keyId: 0, securityLevel: 0 })
    const revisionKey = `yappr:identity-revision:${getConfiguredNetwork()}:${IDENTITY}`
    let floorAtRelease: string | null = null
    updateLock.onRelease = () => { floorAtRelease = localStorage.getItem(revisionKey) }
    await expect(identityService.addEncryptionKey(IDENTITY, encryptionKey, 'master-wif')).resolves.toEqual({ success: true, keyId: 1 })
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(floorAtRelease).toBe('4')
  })

  it('records the revision of a later read that confirms a key every locked read missed', async () => {
    const encryptionKey = new Uint8Array(32).fill(1)
    const master = { keyId: 0, purpose: 0, securityLevel: 0, keyType: 0, data: new Uint8Array(33) }
    const before = { revision: 3n, publicKeys: [master], toJSON: () => ({ revision: 3 }) }
    const after = { revision: 4n, publicKeys: [master, { keyId: 1, purpose: 1, securityLevel: 2, keyType: 0, data: getPublicKey(encryptionKey) }] }
    fetch.mockResolvedValue(before)
    update.mockRejectedValue(new Error('Request timed out'))
    vi.spyOn(identityService, 'validateKeySecurityLevel').mockResolvedValueOnce({ isValid: true, keyId: 0, securityLevel: 0 })
    const revisionKey = `yappr:identity-revision:${getConfiguredNetwork()}:${IDENTITY}`
    await expect(identityService.addEncryptionKey(IDENTITY, encryptionKey, 'master-wif')).resolves.toMatchObject({ success: false })
    expect(fetch).toHaveBeenCalledTimes(6)
    expect(localStorage.getItem(revisionKey)).toBeNull()
    await expect(identityService.recordKeyRevision(IDENTITY, getPublicKey(encryptionKey))).resolves.toBe(false)
    expect(localStorage.getItem(revisionKey)).toBeNull()
    fetch.mockResolvedValue(after)
    await expect(identityService.recordKeyRevision(IDENTITY, getPublicKey(encryptionKey))).resolves.toBe(true)
    expect(localStorage.getItem(revisionKey)).toBe('4')
  })
})

describe('identityService.addEncryptionKey refused for a stale base', () => {
  const encryptionKey = new Uint8Array(32).fill(1)
  const ours = getPublicKey(encryptionKey)
  const master = { keyId: 0, purpose: 0, securityLevel: 0, keyType: 0, data: new Uint8Array(33) }
  const at = (revision: number, ...keys: object[]) => ({ revision: BigInt(revision), publicKeys: [master, ...keys], toJSON: () => ({ revision }) })
  const encryptionKeyOf = (keyId: number, data: Uint8Array) => ({ keyId, purpose: 1, securityLevel: 3, keyType: 0, data })
  const nonceTaken = () => Object.assign(new Error(`Identity ${IDENTITY} is trying to set an invalid identity nonce. The current identity nonce is 4, we are setting 4, error is nonce already present at tip`), { code: 40204 })
  const revisionTaken = () => Object.assign(new Error(`Identity ${IDENTITY} has invalid revision. The current revision is 4`), { code: 40203 })
  const revisionKey = () => `yappr:identity-revision:${getConfiguredNetwork()}:${IDENTITY}`
  const add = (options: { cancelled?: () => boolean } = {}) => identityService.addEncryptionKey(IDENTITY, encryptionKey, 'master-wif', undefined, options)
  let validate: { mockRestore: () => void }

  beforeEach(() => {
    validate = vi.spyOn(identityService, 'validateKeySecurityLevel').mockResolvedValue({ isValid: true, keyId: 0, securityLevel: 0 })
  })
  afterEach(() => validate.mockRestore())

  it('retries once on a fresh read after a nonce another update took, and records the retry\'s revision', async () => {
    fetch.mockResolvedValue(at(3))
    update.mockRejectedValueOnce(nonceTaken()).mockResolvedValueOnce(undefined)
    await expect(add()).resolves.toEqual({ success: true, keyId: 1 })
    expect(update).toHaveBeenCalledTimes(2)
    expect(localStorage.getItem(revisionKey())).toBe('4')
  })

  it('waits out a lagging node after a revision refusal and builds on the fresher identity with the next key id', async () => {
    const other = { keyId: 1, purpose: 0, securityLevel: 2, keyType: 0, data: new Uint8Array(33).fill(7) }
    fetch.mockResolvedValueOnce(at(3)).mockResolvedValueOnce(at(3)).mockResolvedValue(at(4, other))
    update.mockRejectedValueOnce(revisionTaken()).mockResolvedValueOnce(undefined)
    await expect(add()).resolves.toEqual({ success: true, keyId: 2 })
    expect(update).toHaveBeenCalledTimes(2)
    expect(update.mock.calls[1][0].identity.revision).toBe(4n)
    expect(localStorage.getItem(revisionKey())).toBe('5')
  })

  it('sends nothing more when the fresh read already shows this key', async () => {
    fetch.mockResolvedValueOnce(at(3)).mockResolvedValue(at(4, encryptionKeyOf(1, ours)))
    update.mockRejectedValueOnce(nonceTaken())
    await expect(add()).resolves.toEqual({ success: true, keyId: 1 })
    expect(update).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem(revisionKey())).toBe('4')
  })

  it('reads back rather than refuses when the first attempt may have landed and the retry is refused', async () => {
    fetch.mockResolvedValueOnce(at(3)).mockResolvedValueOnce(at(3)).mockResolvedValue(at(4, encryptionKeyOf(1, ours)))
    update.mockRejectedValueOnce(nonceTaken()).mockRejectedValueOnce(revisionTaken())
    await expect(add()).resolves.toEqual({ success: true, keyId: 1 })
    expect(update).toHaveBeenCalledTimes(2)
    expect(localStorage.getItem(revisionKey())).toBe('4')
  })

  it('reports two definite refusals without reading back', async () => {
    fetch.mockResolvedValueOnce(at(3)).mockResolvedValue(at(4))
    update.mockRejectedValue(revisionTaken())
    await expect(add()).resolves.toMatchObject({ success: false, error: expect.stringContaining('invalid revision') })
    expect(update).toHaveBeenCalledTimes(2)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('recognizes this key on the retry even beside another encryption key added from elsewhere', async () => {
    const elsewhere = encryptionKeyOf(1, new Uint8Array(33).fill(9))
    fetch.mockResolvedValueOnce(at(3)).mockResolvedValue(at(5, elsewhere, encryptionKeyOf(6, ours)))
    update.mockRejectedValueOnce(nonceTaken())
    await expect(add()).resolves.toEqual({ success: true, keyId: 6 })
    expect(update).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem(revisionKey())).toBe('5')
  })

  it('refuses as before when the fresh read shows another encryption key', async () => {
    fetch.mockResolvedValueOnce(at(3)).mockResolvedValue(at(4, encryptionKeyOf(1, new Uint8Array(33).fill(9))))
    update.mockRejectedValueOnce(revisionTaken())
    await expect(add()).resolves.toEqual({ success: false, error: 'Identity already has an encryption key' })
    expect(update).toHaveBeenCalledTimes(1)
  })

  it('settles the first refusal as before when the retry cannot read past the base', async () => {
    fetch.mockResolvedValue(at(3))
    update.mockRejectedValueOnce(revisionTaken())
    await expect(add()).resolves.toMatchObject({ success: false, error: expect.stringContaining('invalid revision') })
    expect(update).toHaveBeenCalledTimes(1)
  })

  it('does not retry once the caller backed out', async () => {
    let closed = false
    fetch.mockResolvedValue(at(3))
    update.mockImplementationOnce(async () => { closed = true; throw revisionTaken() })
    await expect(add({ cancelled: () => closed })).resolves.toMatchObject({ success: false })
    expect(update).toHaveBeenCalledTimes(1)
  })

  it('reads back only a usable messaging key, never a disabled one with the same data', async () => {
    const disabled = { ...encryptionKeyOf(1, ours), disabledAt: 5 }
    fetch.mockResolvedValueOnce(at(3, disabled)).mockResolvedValue(at(4, disabled))
    update.mockRejectedValueOnce(nonceTaken()).mockRejectedValueOnce(Object.assign(new Error('Identity public key data already exists'), { code: 40206 }))
    await expect(add()).resolves.toMatchObject({ success: false })
    expect(update).toHaveBeenCalledTimes(2)
    expect(localStorage.getItem(revisionKey())).toBeNull()
  })

  it('reports a retry cancelled before it sent anything as cancelled after a definite refusal', async () => {
    let closed = false
    fetch.mockResolvedValueOnce(at(3)).mockImplementation(async () => { closed = true; return at(4) })
    update.mockRejectedValueOnce(revisionTaken())
    await expect(add({ cancelled: () => closed })).resolves.toEqual({ success: false, cancelled: true })
    expect(update).toHaveBeenCalledTimes(1)
  })

  it('retries no other refusal', async () => {
    fetch.mockResolvedValue(at(3))
    update.mockRejectedValueOnce(Object.assign(new Error('Identity public key with id 1 already exists'), { code: 40206 }))
    await expect(add()).resolves.toMatchObject({ success: false })
    expect(update).toHaveBeenCalledTimes(1)
  })
})

describe('identityService.recordKeyRevision', () => {
  const encryptionKey = new Uint8Array(32).fill(1)
  const withKey = (revision: bigint) => ({
    revision,
    publicKeys: [{ keyId: 1, purpose: 1, securityLevel: 2, keyType: 0, data: getPublicKey(encryptionKey) }],
  })
  const revisionKey = () => `yappr:identity-revision:${getConfiguredNetwork()}:${IDENTITY}`

  it('reads and records only once it holds the update lock', async () => {
    let release!: () => void
    updateLock.held = new Promise<void>((resolve) => { release = resolve })
    fetch.mockResolvedValue(withKey(4n))
    const recorded = identityService.recordKeyRevision(IDENTITY, getPublicKey(encryptionKey))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(fetch).not.toHaveBeenCalled()
    expect(localStorage.getItem(revisionKey())).toBeNull()
    release()
    await expect(recorded).resolves.toBe(true)
    expect(localStorage.getItem(revisionKey())).toBe('4')
    updateLock.held = Promise.resolve()
  })

  it('never lowers a floor another update recorded meanwhile', async () => {
    localStorage.setItem(revisionKey(), '9')
    fetch.mockResolvedValue(withKey(8n))
    await expect(identityService.recordKeyRevision(IDENTITY, getPublicKey(encryptionKey))).resolves.toBe(true)
    expect(localStorage.getItem(revisionKey())).toBe('9')
  })

  it('records nothing where the update lock is unavailable, but still answers whether the read had the key', async () => {
    updateLock.refused = true
    try {
      fetch.mockResolvedValue(withKey(4n))
      await expect(identityService.recordKeyRevision(IDENTITY, getPublicKey(encryptionKey))).resolves.toBe(true)
    } finally {
      updateLock.refused = false
    }
    expect(localStorage.getItem(revisionKey())).toBeNull()
  })
})

describe('identityForUpdate', () => {
  // The floor a tab keeps in memory lasts as long as the module: each case takes an identity of its own.
  let identities = 0
  const freshIdentity = () => {
    const id = `1111111111111111111111111111111${String.fromCharCode(51 + identities++)}`
    return { id, revisionKey: `yappr:identity-revision:${getConfiguredNetwork()}:${id}` }
  }
  const noteWithStorageFull = (id: string, revision: number) => {
    const setItem = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new DOMException('Storage is full', 'QuotaExceededError') })
    try {
      noteProvedIdentityRevision(id, revision)
    } finally {
      setItem.mockRestore()
    }
  }

  it('still waits for a revision this tab proved when storage refused to keep it', async () => {
    const { id, revisionKey } = freshIdentity()
    noteWithStorageFull(id, 5)
    expect(localStorage.getItem(revisionKey)).toBeNull()
    fetch.mockResolvedValueOnce({ revision: 4n }).mockResolvedValueOnce({ revision: 4n }).mockResolvedValue({ revision: 5n })
    await expect(identityForUpdate(id)).resolves.toMatchObject({ revision: 5n })
    expect(fetch).toHaveBeenCalledTimes(3)
    // No read reaches it: refused as stale rather than built on the lagging one.
    fetch.mockReset().mockResolvedValue({ revision: 4n })
    await expect(identityForUpdate(id)).rejects.toThrow(STALE_IDENTITY_ERROR)
  })

  it('waits for the newer floor this tab kept over an older one in storage', async () => {
    const { id, revisionKey } = freshIdentity()
    localStorage.setItem(revisionKey, '3')
    noteWithStorageFull(id, 4)
    expect(localStorage.getItem(revisionKey)).toBe('3')
    fetch.mockResolvedValueOnce({ revision: 3n }).mockResolvedValue({ revision: 4n })
    await expect(identityForUpdate(id)).resolves.toMatchObject({ revision: 4n })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('takes a newer floor another tab stored over the one this tab kept', async () => {
    const { id, revisionKey } = freshIdentity()
    noteWithStorageFull(id, 7)
    localStorage.setItem(revisionKey, '8')
    fetch.mockResolvedValueOnce({ revision: 7n }).mockResolvedValue({ revision: 8n })
    await expect(identityForUpdate(id)).resolves.toMatchObject({ revision: 8n })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('hands a floor it kept in memory to storage once storage takes it again', () => {
    const { id, revisionKey } = freshIdentity()
    noteWithStorageFull(id, 10)
    noteProvedIdentityRevision(id, 10)
    expect(localStorage.getItem(revisionKey)).toBe('10')
  })

  it('never hands other tabs an older floor than the one it kept in memory once storage takes writes again', () => {
    const { id, revisionKey } = freshIdentity()
    noteWithStorageFull(id, 10)
    // A lagging read proves an older revision after storage recovered: the kept floor goes out, not the older one.
    noteProvedIdentityRevision(id, 5)
    expect(localStorage.getItem(revisionKey)).toBe('10')
  })
})
