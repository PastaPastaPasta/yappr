import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth/active-identity', () => ({ currentIdentityId: () => 'alice' }))
vi.mock('@/lib/constants', async (importActual) => ({ ...(await importActual<typeof import('@/lib/constants')>()), getConfiguredNetwork: () => 'testnet' }))
vi.mock('./config', () => ({ appConnectPins: () => ({ appId: '8mjmcXmfLyFAX6BkawQbiuWUaNXyN3T7cSKTdTXhpDVU' }) }))

import { parseSignUri } from 'platform-auth'
import {
  WALLET_SIGN_LIFETIME_SECONDS,
  askWallet,
  closeWalletSign,
  currentWalletSignRequest,
  settleWalletSignRequest,
  subscribeWalletSignRequests,
  walletSignAvailable,
  walletSignExpiry,
  walletSignUri,
  type WalletSignPrompt,
} from './wallet-sign'

const prompt = (title = 'Approve'): WalletSignPrompt => ({ title, why: 'why', uri: async () => 'dashpay://sign', check: async () => 'pending' })
let unsubscribe: (() => void) | null = null
afterEach(() => {
  unsubscribe?.()
  unsubscribe = null
})

describe('the wallet sign request', () => {
  it('builds a testnet request for the anchor that a wallet parses back, signable for 55 minutes', () => {
    const now = Date.UTC(2026, 11, 18)
    const expiresAt = walletSignExpiry(now)
    expect(expiresAt).toBe(now / 1000 + WALLET_SIGN_LIFETIME_SECONDS)
    const parsed = parseSignUri(walletSignUri(new Uint8Array([6, 0, 1]), expiresAt))
    expect(parsed).toMatchObject({ network: 'testnet', expiresAt, appId: '8mjmcXmfLyFAX6BkawQbiuWUaNXyN3T7cSKTdTXhpDVU' })
    expect(parsed.callbackUrl).toBeUndefined()
  })

  it('shows one request at a time and settles it with what the sheet saw', async () => {
    unsubscribe = subscribeWalletSignRequests(() => {})
    expect(walletSignAvailable()).toBe(true)
    const first = askWallet('alice', prompt('first'), 0)
    const shown = currentWalletSignRequest()
    expect(shown?.prompt.title).toBe('first')
    const second = askWallet('alice', prompt('second'), 0)
    // A newer request closes the one before it.
    await expect(first).resolves.toBe('closed')
    if (!shown) throw new Error('no request shown')
    settleWalletSignRequest(shown, 'landed')
    const next = currentWalletSignRequest()
    expect(next?.prompt.title).toBe('second')
    if (!next) throw new Error('no second request shown')
    settleWalletSignRequest(next, 'fallback')
    await expect(second).resolves.toBe('fallback')
    expect(currentWalletSignRequest()).toBeNull()
  })

  it('closes a request when the action that asked goes, or the last sheet unmounts', async () => {
    unsubscribe = subscribeWalletSignRequests(() => {})
    const mine = prompt()
    const asked = askWallet('alice', mine, 0)
    closeWalletSign((open) => open !== mine)
    expect(currentWalletSignRequest()).not.toBeNull()
    closeWalletSign((open) => open === mine)
    await expect(asked).resolves.toBe('closed')
    const again = askWallet('alice', prompt(), 0)
    unsubscribe()
    unsubscribe = null
    await expect(again).resolves.toBe('closed')
    expect(walletSignAvailable()).toBe(false)
  })
})
