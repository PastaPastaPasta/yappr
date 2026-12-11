// Test-only boundaries: no identity lookup or state transition is real.
import { useSyncExternalStore } from 'react'
import { getEncryptionKey, getEncryptionKeyType } from '@/lib/secure-storage'
import { scopedKey } from '@/lib/storage-scope'

export const DUMMY_IDENTITY = 'component-test-identity'
// WIF for public scalar 1. Never use with an actual identity or funds.
const EXPECTED_WIF = 'cMahea7zqjxrtgAbB7LSGbcQUr1uX1ojuat9jZodMN87JcbXMTcA'
// WIF for public scalar 2, standing in for a key left behind by an earlier session.
const STALE_WIF = 'cMahea7zqjxrtgAbB7LSGbcQUr1uX1ojuat9jZodMN87K7XCyj5v'
const storageKey = scopedKey(`yappr_secure_ek_${DUMMY_IDENTITY}`)
const typeStorageKey = scopedKey(`yappr_secure_ek_type_${DUMMY_IDENTITY}`)
const scenario = new URLSearchParams(window.location.search).get('scenario')
const user = { identityId: DUMMY_IDENTITY }
const state = {
  enabled: false,
  statusReads: 0,
  enableCalls: 0,
  storageWriteFailures: 0,
}

// The stale-key scenario seeds a different key for this identity first, so the swallowed
// write failure leaves a non-null readback that does not match the accepted key.
// Every scenario starts with a leftover 'derived' type label from an earlier session.
localStorage.setItem(typeStorageKey, JSON.stringify('derived'))
if (scenario === 'stale-key') {
  localStorage.setItem(storageKey, JSON.stringify(STALE_WIF))
}
// The prefilled-derived scenario already holds the accepted key under its 'derived' label,
// as it would for a wallet or login-key user whose key was derived at sign-in.
if (scenario === 'prefilled-derived' || scenario === 'wallet') {
  localStorage.setItem(storageKey, JSON.stringify(EXPECTED_WIF))
}

if (scenario === 'storage-failure' || scenario === 'stale-key') {
  const originalSetItem = Storage.prototype.setItem
  Storage.prototype.setItem = function (key: string, value: string) {
    if (this === localStorage && key === storageKey) {
      state.storageWriteFailures += 1
      throw new DOMException('Synthetic key write failure', 'QuotaExceededError')
    }
    originalSetItem.call(this, key, value)
  }
}

export function snapshot() {
  const stored = getEncryptionKey(DUMMY_IDENTITY)
  return {
    ...state,
    keyAbsent: stored === null,
    hasCanonicalLocalKey: stored === EXPECTED_WIF,
    hasStaleLocalKey: stored === STALE_WIF,
    hasPersistedCanonicalKey: localStorage.getItem(storageKey) === JSON.stringify(EXPECTED_WIF),
    keyType: getEncryptionKeyType(DUMMY_IDENTITY),
  }
}

// The payment-modal fixture switches accounts through this; every other fixture keeps the one user.
let signedIn: { identityId: string } | null = user
/** The auth controller's session epoch: a sign-in or sign-out moves it on at once, before React sees the user change. */
let epoch = 0
const controller = { sessionEpoch: () => epoch }
const authListeners = new Set<() => void>()
const subscribeAuth = (listener: () => void) => {
  authListeners.add(listener)
  return () => { authListeners.delete(listener) }
}
const refreshBalance = async () => {}
declare global {
  interface Window {
    switchAuthUser?: (identityId: string) => void
    /** A sign-out starting: the controller's epoch moves; React still shows the user until `signOutAuthUser`. */
    moveAuthEpoch?: () => number
    signOutAuthUser?: () => void
  }
}
window.switchAuthUser = (identityId) => {
  signedIn = { identityId }
  authListeners.forEach((listener) => listener())
}
window.moveAuthEpoch = () => {
  epoch += 1
  return epoch
}
window.signOutAuthUser = () => {
  epoch += 1
  signedIn = null
  authListeners.forEach((listener) => listener())
}

export function useAuth() {
  return { user: useSyncExternalStore(subscribeAuth, () => signedIn), refreshBalance, controller }
}

// Stored per feed on chain; the settings card reads them off the feed, never constants.
const feed = { feed: 1, createdAt: 1700000000000, treeCapacity: 4096, maxKeyGeneration: 4095, keyId: 2 }
export const privateFeedService = {
  getOverview: async () => {
    state.statusReads += 1
    return state.enabled ? { feed, feeds: [feed], followers: [], keyGeneration: 1, keyRotated: false } : null
  },
  enablePrivateFeed: async () => {
    state.enableCalls += 1
    state.enabled = true
    return { success: true }
  },
}
export const adoptUnfinishedMove = async () => 0
export const usePrivateFeedMove = () => null
export { identityService, STALE_IDENTITY_ERROR } from './encryption-key-modal-mocks'
export const validateEncryptionKey = async () => ({
  isValid: true,
  privateKey: Uint8Array.from({ length: 32 }, (_, index) => index === 31 ? 1 : 0),
})
export const useEncryptionKeyModal = () => ({ open: () => undefined })
export const RenewPrivateFeedDialog = () => null
export const AddEncryptionKeyModal = () => null

export { blogService, blogPostService } from './blog-management-mocks'

export const useWalletSession = () => scenario === 'wallet'
export const WalletEncryptionKeyPrompt = () => null
