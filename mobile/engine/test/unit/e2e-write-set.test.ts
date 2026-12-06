import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseEnv } from 'node:util'
import bs58 from 'bs58'
import { YAPPR_APP_SCHEMES } from '@/lib/app-connect/callback-channel'
import { deriveEncryptionKey } from '@/lib/crypto/derive-encryption-key'
import { VARIANTS } from '../../../app/src/variants'
import buildConfig from '../../build-config.cjs'
import { WRITE_ENV_FILES, peerSkipReason, writeEnv, writeEnvFile, writeSuiteSkipReason } from '../contract/write/env'
import { anchorKeyHex, personaAuth } from '../../../e2e/host/anchor-key.mjs'

const root = path.resolve(__dirname, '../../../..')
const { variantConfig } = buildConfig

describe('the mobile write suite\'s testnet set (.env.testnet-e2e)', () => {
  const saved = { file: process.env.E2E_ENV_FILE, pool: process.env.YAPPR_SAKURA_IDENTITIES }
  afterEach(() => {
    for (const [key, value] of [['E2E_ENV_FILE', saved.file], ['YAPPR_SAKURA_IDENTITIES', saved.pool]] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  it('builds the e2e engine from it through the release validator, apart from the release set', () => {
    const file = parseEnv(readFileSync(path.join(root, '.env.testnet-e2e'), 'utf8'))
    const release = parseEnv(readFileSync(path.join(root, '.env.testnet'), 'utf8'))
    const config = variantConfig(root, 'e2e')
    for (const [key, value] of Object.entries(file).filter(([key]) => key.startsWith('NEXT_PUBLIC_'))) {
      expect(config.env[key]).toBe(value)
    }
    expect(config.webBasePath).toBe('/e2e')
    expect(config.networkKey).not.toBe(variantConfig(root, 'testnet').networkKey)
    for (const key of ['NEXT_PUBLIC_YAPPR_CONTRACT_ID', 'NEXT_PUBLIC_APP_CONNECT_APP_ID', 'NEXT_PUBLIC_APP_CONNECT_GROUP_ID', 'NEXT_PUBLIC_YAPPR_DM_V5_CONTRACT_ID']) {
      expect(config.env[key]).not.toBe(release[key])
    }
  })

  it('lets every app variant, e2e included, start a wallet sign-in with its own scheme', () => {
    const schemes: readonly string[] = YAPPR_APP_SCHEMES
    for (const { scheme } of Object.values(VARIANTS)) expect(schemes).toContain(scheme)
  })

  it('writes against devnet or the e2e set only, never the release set', () => {
    expect(WRITE_ENV_FILES).toEqual(['.env.devnet', '.env.testnet-e2e'])
    delete process.env.E2E_ENV_FILE
    expect(writeEnvFile()).toBe('.env.devnet')
    process.env.E2E_ENV_FILE = '.env.testnet-e2e'
    expect(writeEnv().NEXT_PUBLIC_YAPPR_CONTRACT_ID).toBe('2t8D4GKrixvbqCxRBLovAY8V64T4u4qgseTykM1pu7Pp')
    delete process.env.YAPPR_SAKURA_IDENTITIES
    expect(peerSkipReason()).toMatch(/YAPPR_SAKURA_IDENTITIES is not set/)
    process.env.YAPPR_SAKURA_IDENTITIES = '/nonexistent/pool.json'
    expect(peerSkipReason()).toBeNull()
    // The contract write suite stays on sakura: its sessions, slots and DM keys are devnet's.
    expect(writeSuiteSkipReason()).toMatch(/runs on sakura \(\.env\.devnet\) only/)
    for (const file of ['.env.testnet', '.env.testing', '../.env.testnet-e2e']) {
      process.env.E2E_ENV_FILE = file
      expect(() => writeEnvFile()).toThrow(/writes never go to the release set/)
    }
  })

  it('derives each persona\'s messaging key as lib does for the anchor', () => {
    const auth = Uint8Array.from({ length: 32 }, (_, i) => i + 1)
    const identityId = bs58.encode(Uint8Array.from({ length: 32 }, (_, i) => 200 - i))
    const anchorId = 'AdnD68vRjBnb6YQbaske8seHmMWjN1LCa4C5hhnaC37d'
    const expected = Buffer.from(deriveEncryptionKey(auth, identityId, anchorId)).toString('hex')
    expect(anchorKeyHex(Buffer.from(auth).toString('hex'), identityId, anchorId)).toBe(expected)
    expect(anchorKeyHex(Buffer.from(auth).toString('hex'), identityId, '757znpKeVUw1HTrtKsxLt2LtJxtHpfH7A9KgoYRKxuCj')).not.toBe(expected)
  })

  it('reads a persona\'s identity and HIGH key from the pool, and refuses one without them', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'e2e-pool-'))
    try {
      const pool = path.join(dir, 'pool.json')
      writeFileSync(pool, JSON.stringify({ network: 'testnet', identities: [
        { personaIdx: 90, identityId: 'id90', identityKeys: [{ keyId: 2, purpose: 'authentication', securityLevel: 'high', privateKeyHex: 'ab'.repeat(32) }] },
        { personaIdx: 91, identityId: 'id91', identityKeys: [{ keyId: 4, purpose: 'encryption', securityLevel: 'medium', privateKeyHex: 'cd'.repeat(32) }] },
      ] }))
      expect(personaAuth(pool, 90)).toEqual({ identityId: 'id90', authHex: 'ab'.repeat(32) })
      expect(() => personaAuth(pool, 91)).toThrow('persona 91 has no identityId or authentication/high key')
      expect(() => personaAuth(pool, 92)).toThrow('persona 92')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
