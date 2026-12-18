/**
 * Charter keys: the keys join requests (and resignation requests) are
 * encrypted between. A leader holds a DECRYPTION key bound to the charters
 * contract's `submittedCharter` type, a member an ENCRYPTION key bound to its
 * `joinRequest` type (rules.mjs `CHARTER_KEYS`).
 *
 * Yappr derives a charter key, so the same secret gives back the same key in
 * any browser and nothing has to be saved:
 *
 * - v2 (`deriveCharterKeyV2`): from the identity's messaging key, the private
 *   key of its anchor-bound ENCRYPTION key, which a wallet sign-in, a recovery
 *   phrase and "Set up messaging" all hand the app. A wallet session never
 *   sees the MASTER key, so this is the key it adds (through `dashpay://sign`)
 *   and unlocks again on any device without a prompt.
 * - v1 (`deriveCharterKey`): from the MASTER key, for a session without a
 *   messaging key, and for keys added that way before v2.
 *
 * A charter key made elsewhere (the release CLI writes random ones to a key
 * file) is given as is. Charter keys never rotate: after a rotation of the
 * messaging key a v2 key is unlocked with the old messaging key, the recovery
 * phrase, or the charter key itself.
 *
 * Every private key here lives in this module's memory only: never in
 * localStorage, sessionStorage or IndexedDB, never logged, gone on reload,
 * sign-out or a switch of account (`forgetCharterKeys`).
 */
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import * as secp256k1 from '@noble/secp256k1'
import { criticalKeySession } from '@/lib/auth/critical-key'
import { bytesEqual } from '@/lib/bytes'
import { parsePrivateKey } from '@/lib/crypto/wif'
import bs58 from 'bs58'
import { CHARTERS_CONTRACT_ID, CHARTER_KEYS } from './rules.mjs'

export type CharterRole = keyof typeof CHARTER_KEYS

const INFO = 'yappr/charter-key/v1'
const INFO_V2 = 'yappr/charter-key/v2'

/** The charter key of `role` that `masterPrivateKey` gives `identityId`. */
export function deriveCharterKey(masterPrivateKey: Uint8Array, identityId: string, role: CharterRole): Uint8Array {
  if (masterPrivateKey.length !== 32) throw new Error('A master key is 32 bytes')
  const { purpose, documentType } = CHARTER_KEYS[role]
  const salt = sha256(new TextEncoder().encode(identityId))
  // A scalar outside the curve's order (about 1 in 2^128) moves on to the next counter.
  for (let counter = 0; ; counter++) {
    const key = hkdf(sha256, masterPrivateKey, salt, new TextEncoder().encode(`${INFO}:${purpose}:${documentType}:${counter}`), 32)
    if (secp256k1.utils.isValidSecretKey(key)) return key
  }
}

/**
 * The v2 charter key of `role` that `messagingPrivateKey` (the private key of
 * the identity's ENCRYPTION key bound to the anchor `anchorId`) gives
 * `identityId`: HKDF-SHA256 salted with SHA-256("yappr/charter-key/v2" ‖
 * identity id ‖ anchor id) and labelled with the charters contract, the key's
 * purpose and its document type. Pinned by a test vector: a change strands
 * every v2 key on chain.
 */
export function deriveCharterKeyV2(messagingPrivateKey: Uint8Array, identityId: string, anchorId: string, role: CharterRole): Uint8Array {
  if (messagingPrivateKey.length !== 32) throw new Error('A messaging key is 32 bytes')
  const { purpose, documentType } = CHARTER_KEYS[role]
  const identity = bs58.decode(identityId)
  const anchor = bs58.decode(anchorId)
  if (identity.length !== 32 || anchor.length !== 32) throw new Error('An identity or contract id is 32 bytes')
  const label = new TextEncoder().encode(INFO_V2)
  const saltInput = new Uint8Array(label.length + 64)
  saltInput.set(label)
  saltInput.set(identity, label.length)
  saltInput.set(anchor, label.length + 32)
  const salt = sha256(saltInput)
  for (let counter = 0; ; counter++) {
    const key = hkdf(sha256, messagingPrivateKey, salt, new TextEncoder().encode(`${INFO_V2}:${CHARTERS_CONTRACT_ID}:${purpose}:${documentType}:${counter}`), 32)
    if (secp256k1.utils.isValidSecretKey(key)) return key
  }
}

/**
 * The private key in what someone typed or pasted: a WIF, 64 hex digits, or
 * the release CLI's key file (`{ "identityKeys": [{ "privateKeyWif": … }] }`).
 * Throws a plain message when it holds none.
 */
export function readPrivateKeyInput(input: string): Uint8Array {
  const trimmed = input.trim()
  if (trimmed.startsWith('{')) {
    let wif: unknown
    try {
      wif = (JSON.parse(trimmed) as { identityKeys?: Array<{ privateKeyWif?: unknown }> }).identityKeys?.[0]?.privateKeyWif
    } catch {
      throw new Error('That key file could not be read.')
    }
    if (typeof wif !== 'string') throw new Error('That key file holds no key.')
    return readPrivateKeyInput(wif)
  }
  try {
    return parsePrivateKey(trimmed).privateKey
  } catch {
    throw new Error('That is not a private key. Paste it as shown in your wallet (it starts with c, 9, X or 7) or as 64 hex digits.')
  }
}

/** Whether `privateKey`'s public key is `publicKey` (33 bytes, compressed). */
export function keyMatches(privateKey: Uint8Array, publicKey: Uint8Array): boolean {
  try {
    return bytesEqual(secp256k1.getPublicKey(privateKey, true), publicKey)
  } catch {
    return false
  }
}

/** Each held charter key with the sign-in it was unlocked in: any sign-in or sign-out since ends it. */
const held = new Map<string, { key: Uint8Array; session: number }>()
const slot = (identityId: string, role: CharterRole) => `${identityId}:${role}`

/** Holds `identityId`'s charter key of `role` for this tab and this sign-in. The caller has matched it to the identity. */
export function holdCharterKey(identityId: string, role: CharterRole, privateKey: Uint8Array): void {
  forgetCharterKey(slot(identityId, role))
  held.set(slot(identityId, role), { key: privateKey.slice(), session: criticalKeySession() })
}

/** The charter key of `role` this tab holds for `identityId` in this sign-in, if any (unchecked against the chain). */
export function heldCharterKey(identityId: string, role: CharterRole): Uint8Array | null {
  const entry = held.get(slot(identityId, role))
  if (!entry) return null
  // Unlocked in an earlier sign-in (a sign-out since, even one still cleaning up): never used again.
  if (entry.session !== criticalKeySession()) {
    forgetCharterKey(slot(identityId, role))
    return null
  }
  return entry.key.slice()
}

function forgetCharterKey(name: string): void {
  held.get(name)?.key.fill(0)
  held.delete(name)
}

/** Drops every charter key this tab holds, or only `identityId`'s. */
export function forgetCharterKeys(identityId?: string): void {
  for (const name of [...held.keys()]) {
    if (identityId && !name.startsWith(`${identityId}:`)) continue
    forgetCharterKey(name)
  }
}

/**
 * The charter key matching `onChainData` that the typed private key `bytes`
 * gives, or null: `bytes` as the charter key itself, as a messaging key (v2,
 * when the build has an anchor), or as a MASTER key, rotated out or not (v1).
 * A fresh copy the caller zeroes; `bytes` is left as it is.
 */
export function matchCharterKey(bytes: Uint8Array, { identityId, anchorId, role, onChainData }: {
  identityId: string
  anchorId: string | null
  role: CharterRole
  onChainData: Uint8Array
}): Uint8Array | null {
  if (keyMatches(bytes, onChainData)) return bytes.slice()
  const derivations = [
    ...(anchorId ? [() => deriveCharterKeyV2(bytes, identityId, anchorId, role)] : []),
    () => deriveCharterKey(bytes, identityId, role),
  ]
  for (const derive of derivations) {
    const derived = derive()
    if (keyMatches(derived, onChainData)) return derived
    derived.fill(0)
  }
  return null
}
