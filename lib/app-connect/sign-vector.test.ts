/**
 * The `dashpay://sign` interop vector (docs/APP_CONNECT_PROFILE.md, "`dashpay://sign` vector"):
 * a real unsigned IdentityUpdate, built by the app's own builder from fixed
 * inputs, and the exact URI it travels in. Wallets check that they parse the
 * URI to these bytes and decode the transition; the app checks it builds both.
 */
import { readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import * as w from '@dashevo/evo-sdk'
import bs58 from 'bs58'
import { sha256 } from '@noble/hashes/sha2.js'
import { buildSignUri, parseSignUri } from 'platform-auth'
import { bytesToHex, hexToBytes } from '@/lib/bytes'
import { getPublicKey } from '@/lib/crypto/keys'
import { CHARTERS_CONTRACT_ID } from '@/lib/moderation-charters/rules.mjs'
import { unsignedAddKeysTransitionBytes } from '@/lib/services/identity-update-builder'

const fixture = JSON.parse(readFileSync(new URL('../../vendor/platform-auth/src/app-connect/sign-vector.json', import.meta.url), 'utf8'))
const seed = (label: string) => sha256(new TextEncoder().encode(`dash sign vector/${label}`))

beforeAll(async () => {
  await w.ensureInitialized()
})

/** The vector, from its labels alone. */
async function buildVector() {
  const identityId = bs58.encode(seed('identity'))
  const charterKey = seed('charter key')
  const transition = await unsignedAddKeysTransitionBytes(w, {
    identityId, revision: 1n, nonce: 1n,
    keys: [{
      keyId: 6, purpose: 'decryption', securityLevel: 'medium', keyType: 'ecdsa_secp256k1', data: getPublicKey(charterKey), proofPrivateKey: charterKey,
      boundToDocumentType: { contractId: CHARTERS_CONTRACT_ID, documentType: 'submittedCharter' },
    }],
  })
  const inputs = { identityId, revision: 1, identityNonce: 1, keyId: 6, charterPrivateKey: bytesToHex(charterKey), network: 'testnet' as const,
    expiresAt: 1798761600, appId: bs58.encode(seed('app id')), callbackUrl: 'https://yap.pr/moderation-teams/?contract=social' }
  const uri = buildSignUri({ transition, network: inputs.network, expiresAt: inputs.expiresAt, appId: inputs.appId, callbackUrl: inputs.callbackUrl })
  return { inputs, transition: bytesToHex(transition), uri }
}

describe('the dashpay://sign vector', () => {
  it('is what the app builds from its inputs', async () => {
    expect(await buildVector()).toEqual(fixture)
  })

  it('matches the vector published in docs/APP_CONNECT_PROFILE.md', () => {
    const doc = readFileSync(new URL('../../docs/APP_CONNECT_PROFILE.md', import.meta.url), 'utf8')
    const block = doc.match(/<!-- sign-vector -->\s*```json\n([\s\S]*?)\n```/)
    if (!block) throw new Error('the profile must embed the sign vector after <!-- sign-vector -->')
    expect(JSON.parse(block[1])).toEqual(fixture)
  })

  it('carries an unsigned IdentityUpdate that decodes, with the key it adds and its ownership proof', () => {
    const parsed = parseSignUri(fixture.uri)
    expect(bytesToHex(parsed.transition)).toBe(fixture.transition)
    const st = w.StateTransition.fromBytes(hexToBytes(fixture.transition))
    expect(st.toBytes()).toEqual(hexToBytes(fixture.transition))
    expect(st.actionType).toBe('IdentityUpdate')
    expect(st.ownerId?.toBase58()).toBe(fixture.inputs.identityId)
    expect(st.identityNonce).toBe(BigInt(fixture.inputs.identityNonce))
    // Its own signature is empty: the wallet signs it.
    expect(st.signature ?? new Uint8Array(0)).toHaveLength(0)
    expect(parsed).toMatchObject({ network: 'testnet', expiresAt: fixture.inputs.expiresAt, appId: fixture.inputs.appId, callbackUrl: fixture.inputs.callbackUrl })
  })
})
