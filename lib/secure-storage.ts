'use client'

import {
  createBrowserSecretStore,
  type BrowserStoredKeyType,
  type SecretRemoval,
} from 'platform-auth'
import { isLikelyWif, parsePrivateKey, privateKeyToWif } from '@/lib/crypto/wif'
import { scopedKey } from '@/lib/storage-scope'
import { keyNetwork } from '@/lib/constants'
import { appConnectEncryptionKey, hasAppConnectSession } from '@/lib/app-connect/memory-keys'
import { rememberedAnchorKey } from '@/lib/app-connect/anchor-key-mark'
import { isAppConnectBuild } from '@/lib/app-connect/config'
import { getPublicKey } from '@/lib/crypto/keys'
import { bytesToHex, hexToBytes } from '@/lib/bytes'
import { purgeRetiredSecrets } from '@/lib/auth/retired-secrets'
import { forgetCriticalKey } from '@/lib/auth/critical-key'
import { sha256 } from '@noble/hashes/sha2.js'

const SECRET_PREFIX = scopedKey('yappr_secure_')

const browserSecretStore = createBrowserSecretStore({
  prefix: SECRET_PREFIX,
  // Stored secrets are WIF-encoded, so this follows the key network: devnet reuses testnet's prefixes.
  network: keyNetwork(),
  crypto: {
    parsePrivateKey,
    privateKeyToWif,
    isLikelyWif,
  },
})

export type KeyType = BrowserStoredKeyType

// A vault data key an earlier build left behind is removed on the first page load.
if (typeof window !== 'undefined') {
  for (const storage of [() => localStorage, () => sessionStorage]) {
    try {
      purgeRetiredSecrets(storage(), SECRET_PREFIX)
    } catch {
      // Storage missing (the mobile engine has no sessionStorage) or blocked: nothing stored to remove.
    }
  }
}

export const {
  storePrivateKey,
  storeLoginKey,
  getLoginKeyBytes,
  clearLoginKey,
  storeEncryptionKey,
  clearEncryptionKey,
  storeEncryptionKeyType,
  clearEncryptionKeyType,
  storeTransferKey,
  getTransferKey,
  hasTransferKey,
  clearTransferKey,
} = browserSecretStore

/**
 * A raw login key kept for this tab only (sessionStorage): on App Connect
 * builds a CRITICAL key typed in by hand is never persisted. Its own prefix
 * keeps the secret store from migrating it into localStorage.
 */
const SESSION_ONLY_KEY_PREFIX = scopedKey('yappr_session_pk_')

/** Where sessionStorage is blocked the key is kept in memory instead, so it still signs until the tab closes. */
const sessionOnlyMemory = new Map<string, string>()

function normalizeWif(wif: string): string {
  return privateKeyToWif(parsePrivateKey(wif).privateKey, keyNetwork(), true)
}

export function storeSessionOnlyPrivateKey(identityId: string, wif: string): void {
  if (typeof window === 'undefined') return
  const record = normalizeWif(wif)
  try {
    sessionStorage.setItem(SESSION_ONLY_KEY_PREFIX + identityId, record)
    sessionOnlyMemory.delete(identityId)
  } catch {
    // The record already there (another key) would outrank the in-memory copy and
    // outlive a reload: it goes first, or nothing is stored and the sign-in fails.
    try {
      sessionStorage.removeItem(SESSION_ONLY_KEY_PREFIX + identityId)
    } catch {
      // Storage blocked outright: nothing durable is there to outrank the in-memory copy.
    }
    if (sessionStorageRecord(identityId) !== null) throw new Error('This browser could not keep your sign-in key')
    sessionOnlyMemory.set(identityId, record)
  }
  // Only now that this tab holds it is the persisted copy dropped. One the browser keeps would sign in
  // this key's place (getPrivateKey reads it first): the sign-in fails instead, holding neither.
  if (!browserSecretStore.clearPrivateKey(identityId).complete) {
    dropSessionOnlyRecord(identityId)
    throw new Error('This browser could not keep your sign-in key')
  }
}

function sessionStorageRecord(identityId: string): string | null {
  try {
    return sessionStorage.getItem(SESSION_ONLY_KEY_PREFIX + identityId)
  } catch {
    // Storage blocked: only the in-memory copy can exist.
    return null
  }
}

function getSessionOnlyRecord(identityId: string): string | null {
  if (typeof window === 'undefined') return null
  return sessionStorageRecord(identityId) ?? sessionOnlyMemory.get(identityId) ?? null
}


export function getPrivateKey(identityId: string): string | null {
  const record = getSessionOnlyRecord(identityId)
  // A tab signed in through a passkey before the tag was dropped keeps `passkey:<wif>` until it closes.
  return browserSecretStore.getPrivateKey(identityId) ?? (record?.startsWith('passkey:') ? record.slice('passkey:'.length) : record)
}

export function hasPrivateKey(identityId: string): boolean {
  return getPrivateKey(identityId) !== null
}

function removeSessionItem(name: string): void {
  try {
    sessionStorage.removeItem(name)
  } catch {
    // Blocked, or this one refused: the in-memory key and the other records still go.
  }
}

function dropSessionOnlyRecord(identityId: string): void {
  sessionOnlyMemory.delete(identityId)
  removeSessionItem(SESSION_ONLY_KEY_PREFIX + identityId)
}

/** Remote sign-out must destroy this tab's key without deleting a newer shared login. */
export function clearTabSecrets(identityId: string): void {
  dropSessionOnlyRecord(identityId)
  forgetCriticalKey(identityId)
  for (const kind of ['pk', 'ek', 'ek_type', 'tk', 'lk']) removeSessionItem(`${SECRET_PREFIX}${kind}_${identityId}`)
}

/** Removes the sign-in key wherever it is kept, and says whether any copy outlived the removal. */
export function clearPrivateKey(identityId: string): SecretRemoval {
  const hadSessionOnly = getSessionOnlyRecord(identityId) !== null
  clearTabSecrets(identityId)
  const persisted = browserSecretStore.clearPrivateKey(identityId)
  return {
    existed: persisted.existed || hadSessionOnly,
    complete: persisted.complete && getSessionOnlyRecord(identityId) === null,
  }
}

/**
 * The public key of each identity's stored encryption key, so the anchor check
 * below costs one point multiplication per stored key. Keyed by identity and a
 * hash of the stored WIF, so no private key is kept here.
 */
const storedPublicKeys = new Map<string, { fingerprint: string; publicKeyHex: string }>()

/**
 * The public key of the encryption key stored in this browser for
 * `identityId`, whether or not it may be used (public data: for confirming it
 * against the anchor key).
 */
export function storedEncryptionPublicKey(identityId: string): Uint8Array | null {
  const hex = storedEncryptionPublicKeyHex(identityId)
  return hex ? hexToBytes(hex) : null
}

function storedEncryptionPublicKeyHex(identityId: string): string | null {
  const wif = browserSecretStore.getEncryptionKey(identityId)
  if (!wif) return null
  const fingerprint = bytesToHex(sha256(new TextEncoder().encode(wif)))
  const cached = storedPublicKeys.get(identityId)
  if (cached?.fingerprint === fingerprint) return cached.publicKeyHex
  let publicKeyHex: string
  try {
    publicKeyHex = bytesToHex(getPublicKey(parsePrivateKey(wif).privateKey))
  } catch {
    return null
  }
  storedPublicKeys.set(identityId, { fingerprint, publicKeyHex })
  return publicKeyHex
}

/**
 * Whether a key stored in this browser may stand in for `identityId`'s
 * encryption key. On App Connect builds a wallet sign-in holds no raw login
 * key, and its only valid encryption key is the current anchor key from the
 * wallet (in memory, or nothing); a key left over from an earlier sign-in
 * must not be used in its place. A raw-key sign-in's stored key counts only
 * once this browser has confirmed it is the anchor key (anchor-key-mark.ts):
 * any other key would read and send messages no peer can match.
 */
function storedEncryptionKeyAllowed(identityId: string): boolean {
  if (!isAppConnectBuild()) return true
  // Decided by how this tab signed in, not by whatever an earlier sign-in left in storage.
  if (hasAppConnectSession(identityId) || getPrivateKey(identityId) === null) return false
  const confirmed = rememberedAnchorKey(identityId)
  return confirmed !== null && storedEncryptionPublicKeyHex(identityId) === confirmed
}

/**
 * The encryption key. An App Connect session's key (unwrapped into memory
 * from the key ring) comes first; otherwise the stored one, where allowed.
 */
export function getEncryptionKey(identityId: string): string | null {
  const sessionKey = appConnectEncryptionKey(identityId)
  if (sessionKey) return sessionKey
  return storedEncryptionKeyAllowed(identityId) ? browserSecretStore.getEncryptionKey(identityId) : null
}

export function getEncryptionKeyBytes(identityId: string): Uint8Array | null {
  const sessionKey = appConnectEncryptionKey(identityId)
  if (sessionKey) return parsePrivateKey(sessionKey).privateKey
  return storedEncryptionKeyAllowed(identityId) ? browserSecretStore.getEncryptionKeyBytes(identityId) : null
}

export function hasEncryptionKey(identityId: string): boolean {
  if (appConnectEncryptionKey(identityId) !== null) return true
  return storedEncryptionKeyAllowed(identityId) && browserSecretStore.hasEncryptionKey(identityId)
}

/** The wallet granted an App Connect session's key, so it counts as derived (not typed in). */
export function getEncryptionKeyType(identityId: string): KeyType | null {
  if (appConnectEncryptionKey(identityId)) return 'derived'
  return storedEncryptionKeyAllowed(identityId) ? browserSecretStore.getEncryptionKeyType(identityId) : null
}
