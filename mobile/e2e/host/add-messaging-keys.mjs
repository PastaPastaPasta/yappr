// One-time setup for the write suite on an App Connect set: gives each pool persona its
// messaging key (anchor-key.mjs), an ENCRYPTION/MEDIUM key bound to the env file's anchor,
// signed with the persona's MASTER key. Messages on an App Connect build count only that key.
// A persona that has it already is left alone; one with another current anchor key is an
// error (the app would then ask for a key nobody holds). Prints ids and public keys only.
//
//   NETWORK=testnet node mobile/e2e/host/add-messaging-keys.mjs <identities.json> <env file> <persona>...
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import * as secp from '@noble/secp256k1'
import { ContractBounds, IdentityPublicKeyInCreation, IdentitySigner } from '@dashevo/evo-sdk'
import { connectSdk, network } from '../../../scripts/sdk-env.mjs'
import { wifFromHex } from '../../../scripts/seed/seed-lib.mjs'
import { anchorKeyHex, personaAuth, readPool } from './anchor-key.mjs'

const [pool, envFile, ...personas] = process.argv.slice(2)
if (!pool || !envFile || personas.length === 0) {
  console.error('usage: add-messaging-keys.mjs <identities.json> <env file> <persona>...')
  process.exit(2)
}
// The sets run.sh writes to (mobile/engine/test/contract/write/env.ts WRITE_ENV_FILES), never the release set.
const WRITE_ENV_FILES = ['.env.devnet', '.env.testnet-e2e']
const repo = fileURLToPath(new URL('../../../', import.meta.url))
if (!WRITE_ENV_FILES.some((file) => resolve(envFile) === resolve(repo, file))) throw new Error(`${envFile} is not the repo's ${WRITE_ENV_FILES.join(' or ')}; keys never go to the release set`)
const env = parseEnv(readFileSync(envFile, 'utf8'))
const anchorId = env.NEXT_PUBLIC_APP_CONNECT_APP_ID
if (!anchorId) throw new Error(`${envFile} names no App Connect anchor (NEXT_PUBLIC_APP_CONNECT_APP_ID)`)
if (network() !== env.NEXT_PUBLIC_NETWORK) throw new Error(`NETWORK is ${network()}, but ${envFile} is for ${env.NEXT_PUBLIC_NETWORK}`)

const masterHex = (index) => {
  const persona = readPool(pool).find((p) => p.personaIdx === Number(index))
  const key = persona?.identityKeys?.find((k) => k.purpose?.toLowerCase() === 'authentication' && k.securityLevel?.toLowerCase() === 'master')
  if (!key) throw new Error(`persona ${index} has no MASTER key in the pool`)
  return key.privateKeyHex
}
// Every ENCRYPTION key bound to the anchor, disabled ones included.
const anchorKeys = (identity) => identity.publicKeys
  .map((key) => key.toJSON())
  .filter((key) => key.purpose === 1 && key.type === 0 && key.contractBounds?.$type === 'singleContract' && key.contractBounds.id === anchorId)
// The newest anchor key, which Platform's latest pointer names: messages work only when it is enabled.
const newestKey = (keys) => [...keys].sort((a, b) => b.id - a.id)[0]
const pubHex = (key) => Buffer.from(key.data, 'base64').toString('hex')

const sdk = await connectSdk()
let failed = false
for (const index of personas) {
  const { identityId, authHex } = personaAuth(pool, index)
  const privateHex = anchorKeyHex(authHex, identityId, anchorId)
  const publicHex = Buffer.from(secp.getPublicKey(Buffer.from(privateHex, 'hex'), true)).toString('hex')
  let identity = await sdk.identities.fetch(identityId)
  const newest = newestKey(anchorKeys(identity))
  if (newest?.disabledAt) {
    // Platform keeps a disabled key's record and never brings it back: messages need a new rotation.
    console.error(`persona ${index} (${identityId}): the newest anchor key for ${anchorId} (${newest.id}) is disabled; not ready`)
    failed = true
    continue
  }
  if (newest && pubHex(newest) === publicHex) {
    console.log(`persona ${index} (${identityId}): has its messaging key for ${anchorId} already (key ${newest.id})`)
    continue
  }
  if (newest) {
    console.error(`persona ${index} (${identityId}): another key (${newest.id}) is current for ${anchorId}; not adding a second`)
    failed = true
    continue
  }
  const keyId = Math.max(...identity.publicKeys.map((key) => key.keyId)) + 1
  const signer = new IdentitySigner()
  for (const hex of [masterHex(index), privateHex]) signer.addKeyFromWif(wifFromHex(hex))
  const key = new IdentityPublicKeyInCreation({
    keyId, purpose: 'encryption', securityLevel: 'medium', keyType: 'ecdsa_secp256k1', isReadOnly: false,
    data: Uint8Array.from(Buffer.from(publicHex, 'hex')), signature: new Uint8Array(0), contractBounds: ContractBounds.SingleContract(anchorId),
  })
  try {
    await sdk.identities.update({ identity, signer, addPublicKeys: [key] })
  } catch (error) {
    // A confirmation timeout can follow an update that landed: the read-back decides.
    console.error(`persona ${index}: update reported ${String(error?.message ?? error).slice(0, 200)}`)
  }
  let landed = false
  for (let attempt = 0; attempt < 10 && !landed; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 3000))
    identity = await sdk.identities.fetch(identityId)
    const now = newestKey(anchorKeys(identity))
    landed = now !== undefined && !now.disabledAt && pubHex(now) === publicHex
  }
  console.log(`persona ${index} (${identityId}): messaging key ${landed ? `added as key ${keyId}` : 'NOT on the identity'} (${publicHex})`)
  if (!landed) failed = true
}
process.exit(failed ? 1 : 0)
