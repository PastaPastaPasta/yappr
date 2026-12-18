import { afterEach, describe, expect, it } from 'vitest'
import * as secp256k1 from '@noble/secp256k1'
import { bytesToHex } from '@/lib/bytes'
import { privateKeyToWif } from '@/lib/crypto/wif'
import { deriveCharterKey, deriveCharterKeyV2, forgetCharterKeys, heldCharterKey, holdCharterKey, keyMatches, matchCharterKey, readPrivateKeyInput } from './charter-keys'

/** v2 of the messaging key 0x09…09 for ID under the testnet anchor, checked against an independent HKDF (Python's hmac). */
const V2_LEADER = '2e3a32e0241d97afe3da4417d4009a2ede237752594048e99cde563180a9f25b'
const V2_MEMBER = '5b15c26d4318183b491b779cafbc684141acc473c35b54ca0c109dbef6fee13f'

const MASTER = new Uint8Array(32).fill(7)
const ID = '8dLEE3uH5S81Y3CL4zQdDGeXuyo8icn6YiJUPkpFo4GV'

afterEach(() => forgetCharterKeys())

describe('charter keys made from the MASTER key', () => {
  it('gives the same key for the same master, identity and role, and a different one otherwise', () => {
    const leader = deriveCharterKey(MASTER, ID, 'leader')
    expect(deriveCharterKey(MASTER, ID, 'leader')).toEqual(leader)
    expect(secp256k1.utils.isValidSecretKey(leader)).toBe(true)
    expect(deriveCharterKey(MASTER, ID, 'member')).not.toEqual(leader)
    expect(deriveCharterKey(MASTER, 'GwLJpB3EJr9yatYFsT9GEbQPrJ2GxVXYrqLHH3zVFk9n', 'leader')).not.toEqual(leader)
    expect(deriveCharterKey(new Uint8Array(32).fill(8), ID, 'leader')).not.toEqual(leader)
    // Never the master key itself.
    expect(leader).not.toEqual(MASTER)
  })

  it('pins the derivation, so a key made in one browser is the same in another', () => {
    expect(bytesToHex(deriveCharterKey(MASTER, ID, 'leader'))).toBe('8a6e893599d19e65ee118057f0d14b5bdb68b255d3f44deb0d26e92dfa139151')
    expect(bytesToHex(deriveCharterKey(MASTER, ID, 'member'))).toBe('13be3a684ac0dfe11b6b005fffbf22c94ab53634b72a339013ca27955485ddac')
  })

  it('refuses a master key that is not 32 bytes', () => {
    expect(() => deriveCharterKey(new Uint8Array(31), ID, 'leader')).toThrow('32 bytes')
  })
})

describe('reading a typed key', () => {
  it('reads a WIF, 64 hex digits, or the release CLI key file', () => {
    const wif = privateKeyToWif(MASTER, 'testnet')
    expect(readPrivateKeyInput(` ${wif} `)).toEqual(MASTER)
    expect(readPrivateKeyInput(bytesToHex(MASTER))).toEqual(MASTER)
    expect(readPrivateKeyInput(JSON.stringify({ identityId: ID, identityKeys: [{ id: 9, privateKeyWif: wif }] }))).toEqual(MASTER)
  })

  it('says plainly when there is no key in it', () => {
    expect(() => readPrivateKeyInput('hello')).toThrow('not a private key')
    expect(() => readPrivateKeyInput('{"identityKeys":[]}')).toThrow('holds no key')
    expect(() => readPrivateKeyInput('{not json')).toThrow('could not be read')
  })

  it('matches a private key to a compressed public key', () => {
    const key = deriveCharterKey(MASTER, ID, 'member')
    expect(keyMatches(key, secp256k1.getPublicKey(key, true))).toBe(true)
    expect(keyMatches(MASTER, secp256k1.getPublicKey(key, true))).toBe(false)
    expect(keyMatches(new Uint8Array(32), secp256k1.getPublicKey(key, true))).toBe(false)
  })
})

describe('keys held in this tab', () => {
  it('holds a copy per identity and role, and forgets it', () => {
    const key = deriveCharterKey(MASTER, ID, 'leader')
    holdCharterKey(ID, 'leader', key)
    key.fill(0)
    expect(heldCharterKey(ID, 'leader')).toEqual(deriveCharterKey(MASTER, ID, 'leader'))
    expect(heldCharterKey(ID, 'member')).toBeNull()
    holdCharterKey('other', 'member', MASTER)
    forgetCharterKeys(ID)
    expect(heldCharterKey(ID, 'leader')).toBeNull()
    expect(heldCharterKey('other', 'member')).not.toBeNull()
    forgetCharterKeys()
    expect(heldCharterKey('other', 'member')).toBeNull()
  })
})

describe('charter keys made from the messaging key (v2)', () => {
  const MESSAGING = new Uint8Array(32).fill(9)
  const ANCHOR = '8mjmcXmfLyFAX6BkawQbiuWUaNXyN3T7cSKTdTXhpDVU'

  it('pins the derivation: a change would strand every v2 key on chain', () => {
    expect(bytesToHex(deriveCharterKeyV2(MESSAGING, ID, ANCHOR, 'leader'))).toBe(V2_LEADER)
    expect(bytesToHex(deriveCharterKeyV2(MESSAGING, ID, ANCHOR, 'member'))).toBe(V2_MEMBER)
  })

  it('separates roles, identities, anchors and the MASTER-key derivation', () => {
    const leader = deriveCharterKeyV2(MESSAGING, ID, ANCHOR, 'leader')
    expect(secp256k1.utils.isValidSecretKey(leader)).toBe(true)
    expect(deriveCharterKeyV2(MESSAGING, 'GwLJpB3EJr9yatYFsT9GEbQPrJ2GxVXYrqLHH3zVFk9n', ANCHOR, 'leader')).not.toEqual(leader)
    expect(deriveCharterKeyV2(MESSAGING, ID, 'GwLJpB3EJr9yatYFsT9GEbQPrJ2GxVXYrqLHH3zVFk9n', 'leader')).not.toEqual(leader)
    expect(deriveCharterKey(MESSAGING, ID, 'leader')).not.toEqual(leader)
    expect(leader).not.toEqual(MESSAGING)
  })

  it('refuses a messaging key or an id of the wrong length', () => {
    expect(() => deriveCharterKeyV2(new Uint8Array(31), ID, ANCHOR, 'leader')).toThrow('32 bytes')
    expect(() => deriveCharterKeyV2(MESSAGING, '1111', ANCHOR, 'leader')).toThrow('32 bytes')
  })
})

describe('matching a typed key to the charter key on chain', () => {
  const ANCHOR = '8mjmcXmfLyFAX6BkawQbiuWUaNXyN3T7cSKTdTXhpDVU'
  const typed = new Uint8Array(32).fill(5)
  const onChain = (key: Uint8Array) => secp256k1.getPublicKey(key, true)

  it('takes the charter key itself, a messaging key (v2) or a MASTER key (v1), without asking which', () => {
    const v2 = deriveCharterKeyV2(typed, ID, ANCHOR, 'leader')
    const v1 = deriveCharterKey(typed, ID, 'leader')
    expect(matchCharterKey(typed, { identityId: ID, anchorId: ANCHOR, role: 'leader', onChainData: onChain(typed) })).toEqual(typed)
    expect(matchCharterKey(typed, { identityId: ID, anchorId: ANCHOR, role: 'leader', onChainData: onChain(v2) })).toEqual(v2)
    expect(matchCharterKey(typed, { identityId: ID, anchorId: ANCHOR, role: 'leader', onChainData: onChain(v1) })).toEqual(v1)
  })

  it('finds nothing for another key, and no v2 key on a build without an anchor', () => {
    const v2 = deriveCharterKeyV2(typed, ID, ANCHOR, 'leader')
    expect(matchCharterKey(typed, { identityId: ID, anchorId: ANCHOR, role: 'member', onChainData: onChain(v2) })).toBeNull()
    expect(matchCharterKey(typed, { identityId: ID, anchorId: null, role: 'leader', onChainData: onChain(v2) })).toBeNull()
    // The typed bytes are left as given.
    expect(typed).toEqual(new Uint8Array(32).fill(5))
  })
})
