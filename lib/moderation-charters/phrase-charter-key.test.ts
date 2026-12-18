/**
 * Unlocking a charter key from the recovery phrase: a v2 key made from a
 * messaging key the wallet has since rotated out is still found, and so is a
 * v1 key made from the phrase's MASTER key.
 */
import { sha256 } from '@noble/hashes/sha2.js'
import bs58 from 'bs58'
import { describe, expect, it, vi } from 'vitest'
import * as secp256k1 from '@noble/secp256k1'
import { KeyPurpose, KeyType } from '@/lib/crypto/identity-keys'
import { getPublicKey } from '@/lib/crypto/keys'
import { APP_KEY_PURPOSE, appEncryptionKeyPath, identityAuthKeyPath, type Dip13Key, type Dip13Wallet } from '@/lib/crypto/dip13'
import { deriveCharterKey, deriveCharterKeyV2 } from './charter-keys'

const ANCHOR = bs58.encode(new Uint8Array(32).fill(0x6b))
const IDENTITY = bs58.encode(new Uint8Array(32).fill(0x35))

/** Every path derives its own key: sha256 of the path is a valid scalar with overwhelming probability. */
const wallet: Dip13Wallet = {
  derive(path: string): Dip13Key {
    const privateKey = sha256(new TextEncoder().encode(path))
    return { privateKey, publicKey: getPublicKey(privateKey) }
  },
}

vi.mock('@/lib/constants', async (importActual) => ({ ...(await importActual<typeof import('@/lib/constants')>()), keyNetwork: () => 'testnet' }))
vi.mock('@/lib/auth/recovery-phrase-sign-in', () => ({ openRecoveryPhrase: async () => wallet }))

import { phraseCharterKey } from './phrase-charter-key'

const ids = { identity: bs58.decode(IDENTITY), anchor: bs58.decode(ANCHOR) }
const rotation = (n: number) => wallet.derive(appEncryptionKeyPath('testnet', ids.identity, ids.anchor, APP_KEY_PURPOSE.ENCRYPTION, n))
const master = (identityIndex: number) => wallet.derive(identityAuthKeyPath('testnet', identityIndex, 0))
const anchorKey = (id: number, key: Dip13Key, disabledAt?: number) => ({
  id, type: KeyType.ECDSA_SECP256K1, purpose: KeyPurpose.ENCRYPTION, data: key.publicKey,
  contractBounds: { $type: 'singleContract', id: ANCHOR }, ...(disabledAt ? { disabledAt } : {}),
})
const masterKey = (key: Dip13Key) => ({ id: 0, type: KeyType.ECDSA_SECP256K1, purpose: KeyPurpose.AUTHENTICATION, data: key.publicKey })
const onChain = (key: Uint8Array) => secp256k1.getPublicKey(key, true)
const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

describe('unlocking a charter key from the recovery phrase', () => {
  it('finds a v2 key whose messaging key was rotated out since', async () => {
    const identityKeys = [masterKey(master(0)), anchorKey(4, rotation(0), 1_700_000_000_000), anchorKey(5, rotation(1))]
    const made = deriveCharterKeyV2(rotation(0).privateKey, IDENTITY, ANCHOR, 'leader')
    const found = await phraseCharterKey(PHRASE, { identityId: IDENTITY, anchorId: ANCHOR, role: 'leader', identityKeys, onChainData: onChain(made) })
    expect(found).toEqual(made)
  })

  it("finds a v1 key made from the MASTER key of the phrase's identity, at whatever index", async () => {
    const identityKeys = [masterKey(master(2))]
    const made = deriveCharterKey(master(2).privateKey, IDENTITY, 'member')
    const found = await phraseCharterKey(PHRASE, { identityId: IDENTITY, anchorId: ANCHOR, role: 'member', identityKeys, onChainData: onChain(made) })
    expect(found).toEqual(made)
  })

  it('finds nothing for a charter key the phrase did not make', async () => {
    const identityKeys = [masterKey(master(0)), anchorKey(4, rotation(0))]
    const other = new Uint8Array(32).fill(3)
    expect(await phraseCharterKey(PHRASE, { identityId: IDENTITY, anchorId: ANCHOR, role: 'leader', identityKeys, onChainData: onChain(other) })).toBeNull()
  })
})
