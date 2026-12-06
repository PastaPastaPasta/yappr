// A pool persona's messaging key on an App Connect build: the ENCRYPTION key bound to the
// build's anchor, derived from the persona's AUTHENTICATION/HIGH key (keyId 2) exactly as
// lib/crypto/derive-encryption-key.ts `deriveEncryptionKey` does, so the app recovers it by
// itself after a key sign-in and the peer unlocks with it. add-messaging-keys.mjs registers it.
//
//   node mobile/e2e/host/anchor-key.mjs <identities.json> <persona> <anchor id> <out file>
// writes the key as hex (mode 0600) and prints nothing.
import { createHash, hkdfSync } from 'node:crypto'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const INFO = 'yappr/app-connect/encryption-key/v1'

/** The anchor messaging key for `authHex` (64 hex) and `identityId`, as 64 lowercase hex. */
export function anchorKeyHex(authHex, identityId, anchorId) {
  if (!/^[0-9a-f]{64}$/i.test(authHex)) throw new Error('the auth key must be 64 hex characters')
  const salt = createHash('sha256').update(identityId, 'utf8').digest()
  return Buffer.from(hkdfSync('sha256', Buffer.from(authHex, 'hex'), salt, `${INFO}:${anchorId}`, 32)).toString('hex')
}

/**
 * The pool's personas. A pool that is not JSON fails with a fixed message: the parser's own
 * quotes the input, which holds keys, and CI masks the keys only once they have been read.
 */
export function readPool(pool) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(pool, 'utf8'))
  } catch (error) {
    throw new Error(error instanceof SyntaxError ? 'the persona pool is not valid JSON' : `the persona pool could not be read (${error?.code ?? 'error'})`)
  }
  return Array.isArray(parsed?.identities) ? parsed.identities : []
}

/** The persona's identity id and AUTHENTICATION/HIGH key hex from the pool. */
export function personaAuth(pool, index) {
  const persona = readPool(pool).find((p) => p.personaIdx === Number(index))
  const key = persona?.identityKeys?.find((k) => k.purpose?.toLowerCase() === 'authentication' && k.securityLevel?.toLowerCase() === 'high')
  if (!persona?.identityId || !/^[0-9a-f]{64}$/i.test(key?.privateKeyHex ?? '')) throw new Error(`persona ${index} has no identityId or authentication/high key`)
  return { identityId: persona.identityId, authHex: key.privateKeyHex }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [pool, index, anchorId, out] = process.argv.slice(2)
  if (!pool || !index || !anchorId || !out) {
    console.error('usage: anchor-key.mjs <identities.json> <persona> <anchor id> <out file>')
    process.exit(2)
  }
  try {
    const { identityId, authHex } = personaAuth(pool, index)
    // The mode applies only to a new file: narrow an existing one before the key goes in.
    if (existsSync(out)) chmodSync(out, 0o600)
    writeFileSync(out, anchorKeyHex(authHex, identityId, anchorId), { mode: 0o600 })
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
