/**
 * Handing a write to the wallet with `dashpay://sign`
 * (docs/APP_CONNECT_PROFILE.md, "`dashpay://sign`"): the app builds the
 * transition, leaves its signature empty, and the wallet signs it with a key
 * it picks (the MASTER key for an IdentityUpdate, an unbound CRITICAL or HIGH
 * key for a charters document) and broadcasts it. Nothing comes back but a
 * status the app never relies on, so the app watches Platform for the write's
 * effect instead.
 *
 * One request at a time is shown, by the app-wide sheet
 * (components/auth/wallet-sign-sheet.tsx), which polls the caller's `check`
 * and settles with what happened: the write landed, the user chose to type a
 * key instead, or the sheet closed (the wallet may still sign the request
 * until it expires, so a caller keeps whatever it reserved for it).
 */
import { buildSignUri } from 'platform-auth'
import { getConfiguredNetwork } from '@/lib/constants'
import { liveSessionCheck } from '@/lib/auth/critical-key'
import { appConnectPins } from './config'

/** How long a request stays signable: the wallet refuses one more than an hour and 2 minutes ahead. */
export const WALLET_SIGN_LIFETIME_SECONDS = 55 * 60

/** The `dashpay://sign` URI of `transition` (its own signature empty), signable until `expiresAt` (Unix seconds). */
export function walletSignUri(transition: Uint8Array, expiresAt: number): string {
  const appId = appConnectPins()?.appId
  return buildSignUri({ transition, network: getConfiguredNetwork(), expiresAt, ...(appId ? { appId } : {}) })
}

/** When a request made now stops being signable, in Unix seconds. */
export function walletSignExpiry(now = Date.now()): number {
  return Math.floor(now / 1000) + WALLET_SIGN_LIFETIME_SECONDS
}

/** What the poll found: the write's effect is on Platform, it can no longer land, or neither yet. */
export type WalletSignCheck = 'landed' | 'dead' | 'pending'

export interface WalletSignPrompt {
  title: string
  /** What the wallet is asked to approve, in the user's words. */
  why: string
  /** Builds the request (it may read the network); called again by "Try again" once the last one expired. */
  uri: () => Promise<string>
  /** Polled while the sheet is open. */
  check: () => Promise<WalletSignCheck>
  /** The label of the "type a key instead" choice; none offered without one. */
  fallback?: string
}

/** How the sheet settled: the write landed, it can't land any more, a key is typed instead, or the sheet closed. */
export type WalletSignOutcome = 'landed' | 'dead' | 'fallback' | 'closed'

export interface WalletSignRequest {
  id: number
  identityId: string
  /** The sign-in it was asked in (`criticalKeySession`): the sheet closes once that ends. */
  session: number
  prompt: WalletSignPrompt
}

interface Pending {
  request: WalletSignRequest
  resolve: (outcome: WalletSignOutcome) => void
}

let pending: Pending | null = null
const listeners = new Set<() => void>()
let requests = 0

function notify(): void {
  listeners.forEach((listener) => listener())
}

function settle(outcome: WalletSignOutcome, request?: WalletSignRequest): void {
  const settled = pending
  if (!settled || (request && settled.request !== request)) return
  pending = null
  settled.resolve(outcome)
  notify()
}

/** For the sheet (useSyncExternalStore): subscribing also marks it mounted, so requests can be shown. */
export function subscribeWalletSignRequests(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) settle('closed')
  }
}

export function currentWalletSignRequest(): WalletSignRequest | null {
  return pending?.request ?? null
}

/** The sheet's verdict on `request`; ignored once that request is no longer open. */
export function settleWalletSignRequest(request: WalletSignRequest, outcome: WalletSignOutcome): void {
  settle(outcome, request)
}

/** Whether a sheet is mounted to show a request (the mobile engine has none). */
export function walletSignAvailable(): boolean {
  return listeners.size > 0
}

/**
 * Shows `prompt` for `identityId` and resolves to how it settled. Bound to
 * `session` (`criticalKeySession`): a sign-out or a switch of account closes
 * it ('closed'). Any request already open is closed first.
 */
export function askWallet(identityId: string, prompt: WalletSignPrompt, session: number): Promise<WalletSignOutcome> {
  liveSessionCheck(identityId, session)()
  settle('closed')
  return new Promise<WalletSignOutcome>((resolve) => {
    pending = { request: { id: ++requests, identityId, session, prompt }, resolve }
    notify()
  })
}

/** Closes the open request when `isOurs` recognises its prompt (the action that asked is gone). */
export function closeWalletSign(isOurs: (prompt: WalletSignPrompt) => boolean): void {
  if (pending && isOurs(pending.request.prompt)) settle('closed')
}
