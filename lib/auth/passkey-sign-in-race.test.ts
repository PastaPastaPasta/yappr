/**
 * Two sign-ins racing for one identity, at least one of them a passkey that
 * gives a moderator's CRITICAL key: the real auth controller, the real secret
 * store and the real hooks lib/auth/passkey-vault.ts runs inside the commit.
 * Only the identity read is held, so the order is the test's to choose.
 */
import bs58 from 'bs58'
import { sha256 } from '@noble/hashes/sha2.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PlatformAuthController, SupersededSignInError, type SecretStore } from 'platform-auth'
import { privateKeyToWif } from '@/lib/crypto/wif'
import { stubBrowserStorage } from '../test-storage'

vi.mock('@/lib/services/passkey-vault-service', () => ({ passkeyVaultService: {} }))
vi.mock('@/lib/app-connect/config', () => ({ appConnectPins: () => null, isAppConnectBuild: () => false }))
vi.mock('@/lib/app-connect/platform-port', () => ({ appConnectPlatformPort: {} }))
vi.mock('@/lib/app-connect/session-manager', () => ({ appConnectSessions: { current: () => null } }))
vi.mock('@/lib/app-connect/session-health', () => ({ primaryGroupKey: () => null }))
vi.mock('@/lib/app-connect/wallet-sign-in', () => ({ wipeGrant: () => undefined }))
vi.mock('@/lib/app-connect/yappr-request', () => ({ buildYapprAppConnectRequest: () => ({}) }))
vi.mock('@/lib/crypto/encryption-key-lookup', () => ({ resolveEncryptionPublicKey: () => null }))

const IDENTITY = bs58.encode(new Uint8Array(32).fill(7))
const wifOf = (label: string) => privateKeyToWif(sha256(new TextEncoder().encode(label)), 'testnet', true)
const FIRST = wifOf('first passkey CRITICAL key')
const SECOND = wifOf('second passkey CRITICAL key')

type Storage = typeof import('@/lib/secure-storage')

/** A controller whose key store is this tab's session-only record (a CRITICAL key on an App Connect build). */
function controllerOver(storage: Storage, identityRead: () => Promise<void>, storeFails = false) {
  return new PlatformAuthController({
    network: 'testnet',
    sessionStore: { getSession: () => null, setSession: () => undefined, clearSession: () => undefined },
    secretStore: {
      hasPrivateKey: async () => true,
      storePrivateKey: async (identityId: string, wif: string) => {
        if (storeFails) throw new Error('could not yield to the raw key')
        storage.storeSessionOnlyPrivateKey(identityId, wif)
      },
    } as unknown as SecretStore,
    identity: {
      getIdentity: async (identityId: string) => {
        await identityRead()
        return { id: identityId, balance: 1, publicKeys: [] }
      },
      getBalance: async () => 1,
    },
    features: { balanceRefresh: false, postLoginTasks: false, autoDeriveEncryptionKey: false },
  })
}

/** Identity reads that wait, in call order, until the test lets each one through. */
function heldReads() {
  const gates: (() => void)[] = []
  let calls = 0
  return {
    read: () => {
      const index = calls
      calls += 1
      return new Promise<void>((resolve) => { gates[index] = resolve })
    },
    release: (index: number) => {
      const gate = gates[index]
      if (!gate) throw new Error(`identity read ${index} has not started`)
      gate()
    },
  }
}

const passkeyHooks = async (wif: string) => {
  const { rawKeyStoreHooks } = await import('./passkey-vault')
  return rawKeyStoreHooks({ kind: 'raw-key', identityId: IDENTITY, signInWif: wif, messagingWif: null, critical: true })
}

let storage: Storage

beforeEach(async () => {
  stubBrowserStorage()
  vi.stubGlobal('window', { location: { hostname: 'localhost' } })
  vi.resetModules()
  storage = await import('@/lib/secure-storage')
})

afterEach(() => vi.unstubAllGlobals())

/** Lets the pending sign-in reach its commit. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('a superseded passkey CRITICAL sign-in', () => {
  it('leaves a winning passkey sign-in\'s tagged key exactly as it stored it', async () => {
    const reads = heldReads()
    const controller = controllerOver(storage, reads.read)

    const loser = controller.loginWithAuthKey(IDENTITY, FIRST, { since: controller.sessionEpoch(), ...await passkeyHooks(FIRST) })
    const winner = controller.loginWithAuthKey(IDENTITY, SECOND, { since: controller.sessionEpoch(), ...await passkeyHooks(SECOND) })
    reads.release(1)
    await winner
    expect(storage.getPrivateKeyRecord(IDENTITY)).toEqual({ wif: SECOND, fromPasskey: true })

    reads.release(0)
    await expect(loser).rejects.toBeInstanceOf(SupersededSignInError)
    expect(storage.getPrivateKeyRecord(IDENTITY)).toEqual({ wif: SECOND, fromPasskey: true })
  })

  it('never tags a winning sign-in that typed in the same key, then or later', async () => {
    const reads = heldReads()
    const controller = controllerOver(storage, reads.read)

    const loser = controller.loginWithAuthKey(IDENTITY, FIRST, { since: controller.sessionEpoch(), ...await passkeyHooks(FIRST) })
    // The same CRITICAL key typed in by hand (no passkey) wins the race.
    const winner = controller.loginWithAuthKey(IDENTITY, FIRST, { since: controller.sessionEpoch() })
    reads.release(1)
    await winner
    reads.release(0)
    await expect(loser).rejects.toBeInstanceOf(SupersededSignInError)
    expect(storage.getPrivateKeyRecord(IDENTITY)).toEqual({ wif: FIRST, fromPasskey: false })

    // Nothing the loser expected is left over to tag the next store of that key.
    const again = heldReads()
    const next = controllerOver(storage, again.read).loginWithAuthKey(IDENTITY, FIRST)
    await flush()
    again.release(0)
    await next
    expect(storage.getPrivateKeyRecord(IDENTITY)).toEqual({ wif: FIRST, fromPasskey: false })
  })

  it('is tagged when it is the one that wins', async () => {
    const reads = heldReads()
    const controller = controllerOver(storage, reads.read)

    const winner = controller.loginWithAuthKey(IDENTITY, FIRST, { since: controller.sessionEpoch(), ...await passkeyHooks(FIRST) })
    await flush()
    reads.release(0)
    await winner
    expect(storage.getPrivateKeyRecord(IDENTITY)).toEqual({ wif: FIRST, fromPasskey: true })
  })
})

describe('a passkey CRITICAL sign-in whose key store fails', () => {
  it('leaves nothing expected to tag the same key typed in next', async () => {
    const reads = heldReads()
    const failing = controllerOver(storage, reads.read, true).loginWithAuthKey(IDENTITY, FIRST, { since: 0, ...await passkeyHooks(FIRST) })
    await flush()
    reads.release(0)
    await expect(failing).rejects.toThrow('could not yield to the raw key')

    const again = heldReads()
    const typed = controllerOver(storage, again.read).loginWithAuthKey(IDENTITY, FIRST)
    await flush()
    again.release(0)
    await typed
    expect(storage.getPrivateKeyRecord(IDENTITY)).toEqual({ wif: FIRST, fromPasskey: false })
  })
})
