import type { AppConnectGrant } from 'platform-auth'

/** Synthetic identity and key bytes: never an identity on any network, never funded. */
export const IDENTITY_ID = '29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2'
const GROUP_ID = 'DrNB3VwKSv2zz1E7beNKFVMzyavhD2Nn1L6Lhz3K9ivR'

let keyId = 10

/** The next grant the wallet approves: a fresh group key, with a higher id than every earlier one. */
export function nextGrant(identityId: string): AppConnectGrant {
  keyId += 1
  return {
    identityId,
    authKeys: [{
      role: 'contractGroup',
      bindingIndex: 0,
      privateKey: new Uint8Array(32).fill(keyId),
      key: {
        id: keyId,
        type: 0,
        purpose: 0,
        securityLevel: 2,
        data: new Uint8Array(33).fill(2),
        bounds: { kind: 'contractGroup', groupId: GROUP_ID },
        totalBudget: 1_000_000_000n,
        expiresAt: Date.now() + 30 * 24 * 60 * 60_000,
      },
      remainingBudget: 1_000_000_000n,
    }],
    encryptionKeys: [],
  }
}
