/**
 * Unlocking a charter key from the wallet's recovery phrase, on builds that
 * take one (`recoveryPhraseOffered`): every messaging key the phrase holds for
 * the anchor (rotations 0', 1', … while each is on the identity in any state,
 * and the pre-DIP path off mainnet: `messagingKeyCandidates`) gives a v2
 * candidate, and the MASTER key of each of the phrase's first identity
 * indexes that is on the identity, enabled or not, a v1 one. Every key derived
 * here is wiped but the match handed back.
 */
import bs58 from 'bs58'
import { keyNetwork } from '@/lib/constants'
import { bytesEqual, normalizeBytes } from '@/lib/bytes'
import { hash160 } from '@/lib/crypto/hash'
import { APP_KEY_PURPOSE, IDENTITY_GAP_LIMIT, MASTER_KEY_INDEX, appEncryptionKeyPath, identityAuthKeyPath, legacyAppEncryptionKeyPath, type Dip13Key } from '@/lib/crypto/dip13'
import { messagingKeyCandidates } from '@/lib/auth/recovery-phrase'
import type { EncryptionKeyCandidate } from '@/lib/crypto/encryption-key-lookup'
import { deriveCharterKey, deriveCharterKeyV2, keyMatches, type CharterRole } from './charter-keys'

export async function phraseCharterKey(phrase: string, { identityId, anchorId, role, identityKeys, onChainData }: {
  identityId: string
  anchorId: string | null
  role: CharterRole
  /** The identity's keys as identityService reads them (numeric purposes, as the candidate walk expects). */
  identityKeys: readonly EncryptionKeyCandidate[]
  onChainData: Uint8Array
}): Promise<Uint8Array | null> {
  const { openRecoveryPhrase } = await import('@/lib/auth/recovery-phrase-sign-in')
  const wallet = await openRecoveryPhrase(phrase)
  const network = keyNetwork()
  const derived: Dip13Key[] = []
  try {
    if (anchorId) {
      const identityBytes = bs58.decode(identityId)
      const anchorBytes = bs58.decode(anchorId)
      const candidates = messagingKeyCandidates(
        (rotation) => wallet.derive(appEncryptionKeyPath(network, identityBytes, anchorBytes, APP_KEY_PURPOSE.ENCRYPTION, rotation)),
        network === 'mainnet' ? null : () => wallet.derive(legacyAppEncryptionKeyPath(network, identityBytes, anchorBytes)),
        identityKeys,
        anchorId,
      )
      derived.push(...candidates)
      for (const candidate of candidates) {
        const key = deriveCharterKeyV2(candidate.privateKey, identityId, anchorId, role)
        if (keyMatches(key, onChainData)) return key
        key.fill(0)
      }
    }
    const onIdentity = identityKeys.map((key) => normalizeBytes(key.data)).filter((data): data is Uint8Array => data !== null)
    for (let identityIndex = 0; identityIndex < IDENTITY_GAP_LIMIT * 4; identityIndex++) {
      const master = wallet.derive(identityAuthKeyPath(network, identityIndex, MASTER_KEY_INDEX))
      derived.push(master)
      const hash = hash160(master.publicKey)
      if (!onIdentity.some((data) => bytesEqual(data, master.publicKey) || bytesEqual(data, hash))) continue
      const key = deriveCharterKey(master.privateKey, identityId, role)
      if (keyMatches(key, onChainData)) return key
      key.fill(0)
    }
    return null
  } finally {
    for (const key of derived) key.privateKey.fill(0)
  }
}
