import type { AppConnectGrant } from 'platform-auth'
import { IDENTITY_ID, nextGrant } from './grants'

/** Every chain read and wallet exchange the auth provider would make, answered offline. */

const router = { push: () => {}, replace: () => {}, back: () => {}, prefetch: () => {}, refresh: () => {} }
export function useRouter() {
  return router
}
export function usePathname() {
  return window.location.pathname
}
export function useSearchParams() {
  return new URLSearchParams(window.location.search)
}

const offline = async (): Promise<never> => {
  throw new Error('Not available in the offline auth fixture')
}

export const evoSdkService = {
  initialize: async () => {},
}
export const getEvoSdk = offline

const identity = { id: IDENTITY_ID, balance: 1_000_000, publicKeys: [] }
export const identityService = {
  getIdentity: async (identityId: string) => (identityId === IDENTITY_ID ? identity : null),
  getBalance: async () => ({ confirmed: identity.balance, total: identity.balance }),
  clearCache: () => {},
}

export const dpnsService = {
  resolveUsername: async (identityId: string) => (identityId === IDENTITY_ID ? 'renewer' : null),
  hasCachedAbsence: () => false,
  resolveIdentity: async () => null,
  clearCache: () => {},
}

export const keyExchangeService = { getResponse: offline }
export const buildUnsignedKeyRegistrationTransition = offline
export const checkKeysRegistered = offline

/** The session manager's startup and hourly checks find nothing to reconcile. */
export const appConnectPlatformPort = {
  getIdentityFresh: async () => null,
  remainingBudgets: async () => new Map(),
  contractKeys: async () => [],
}

/**
 * Stands in for the wallet's QR exchange: each click is one grant the wallet
 * approved, handed to the renew dialog exactly as the real panel would.
 */
export function AppConnectLoginPanel({ onGrant, identityHint }: { onGrant: (grant: AppConnectGrant) => Promise<unknown>; onComplete: () => void; identityHint?: string }) {
  const approve = () => {
    onGrant(nextGrant(identityHint ?? IDENTITY_ID)).catch((error: unknown) => {
      window.renewalErrors.push(error instanceof Error ? error.message : String(error))
    })
  }
  return <button type="button" data-testid="wallet-approve" onClick={approve}>Approve in wallet</button>
}
