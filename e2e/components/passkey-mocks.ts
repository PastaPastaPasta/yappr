// Stands in for lib/auth/passkey-vault in the passkey fixtures. By default each
// enrolment step resolves once the test releases it, so a test can look at the
// dialog while the browser's passkey sheet would be open. A test can replace
// any step through `window.passkeyMock` (see PasskeyMock) to choose what the
// vault answers and when.
// The real module is aliased to this one here, so its error class is restated rather than re-exported;
// each stand-in is typed as the real export, so a changed signature fails the type check.
import type * as Vault from '../../lib/auth/passkey-vault'

export type { PasskeyEntryView, PasskeyErrorCode, PasskeyRenewal, PendingPasskey } from '../../lib/auth/passkey-vault'

export class PasskeyVaultError extends Error {
  constructor(readonly code: Vault.PasskeyErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'PasskeyVaultError'
  }
}

/** The vault steps the passkey dialogs and Settings call, each replaceable by a test. */
interface Steps {
  passkeysOffered: typeof Vault.passkeysOffered
  walletPasskeysPossible: typeof Vault.walletPasskeysPossible
  pendingEnrolmentFor: typeof Vault.pendingEnrolmentFor
  forgetPendingEnrolments: typeof Vault.forgetPendingEnrolments
  listPasskeys: typeof Vault.listPasskeys
  passkeyEligibility: typeof Vault.passkeyEligibility
  abandonPasskeyEnrolment: typeof Vault.abandonPasskeyEnrolment
  startPasskeyEnrolment: typeof Vault.startPasskeyEnrolment
  finishPasskeyEnrolment: typeof Vault.finishPasskeyEnrolment
  checkPendingEnrolment: typeof Vault.checkPendingEnrolment
  confirmPendingEnrolment: typeof Vault.confirmPendingEnrolment
  updatePasskeys: typeof Vault.updatePasskeys
  removePasskeys: typeof Vault.removePasskeys
  removeAllPasskeys: typeof Vault.removeAllPasskeys
}

interface PasskeyMock {
  steps: Steps
  /** How often each step was called. */
  calls: Partial<Record<keyof Steps, number>>
  /** The enrolment the default `pendingEnrolmentFor` reports as still settling. */
  pending: Vault.PendingPasskey | null
  /** Resolves once the test calls `release(name)`. */
  wait: (name: string) => Promise<void>
  release: (name: string) => void
  /** A passkey as Settings lists it. */
  entry: (entryId: string, overrides?: Partial<Vault.PasskeyEntryView>) => Vault.PasskeyEntryView
  PasskeyVaultError: typeof PasskeyVaultError
}

declare global {
  interface Window {
    /** Finishes the passkey sheet the dialog is waiting on. */
    releasePasskeySheet?: () => void
    passkeyMock: PasskeyMock
  }
}

function sheet<T>(value: T): Promise<T> {
  return new Promise((resolve) => {
    window.releasePasskeySheet = () => {
      window.releasePasskeySheet = undefined
      resolve(value)
    }
  })
}

const waiting = new Map<string, (() => void)[]>()

const mock: PasskeyMock = {
  steps: {
    passkeysOffered: () => true,
    walletPasskeysPossible: () => true,
    pendingEnrolmentFor: () => mock.pending,
    forgetPendingEnrolments: () => {},
    listPasskeys: async () => [],
    passkeyEligibility: async () => null,
    abandonPasskeyEnrolment: async () => {},
    startPasskeyEnrolment: ({ identityId }) => sheet({ identityId, credentialId: new Uint8Array([1]), createPrf: null }),
    finishPasskeyEnrolment: () => sheet(undefined),
    checkPendingEnrolment: async () => 'saved',
    confirmPendingEnrolment: async () => 'saved',
    updatePasskeys: async () => ({ updated: 0, failed: 0 }),
    removePasskeys: async () => ({ removed: 0, failed: 0 }),
    removeAllPasskeys: async () => ({ removed: 0, failed: 0 }),
  },
  calls: {},
  pending: null,
  wait: (name) => new Promise((resolve) => waiting.set(name, [...waiting.get(name) ?? [], resolve])),
  release: (name) => {
    const resolvers = waiting.get(name) ?? []
    waiting.delete(name)
    resolvers.forEach((resolve) => resolve())
  },
  entry: (entryId, overrides = {}) => ({
    entryId,
    credentialId: entryId,
    marker: `${entryId}.00`,
    addedAt: Date.UTC(2026, 10, 1),
    updatedAt: Date.UTC(2026, 10, 1),
    thisDevice: false,
    needsUpdate: false,
    name: null,
    ...overrides,
  }),
  PasskeyVaultError,
}
window.passkeyMock = mock

const count = (name: keyof Steps) => { mock.calls[name] = (mock.calls[name] ?? 0) + 1 }

export const passkeysOffered: typeof Vault.passkeysOffered = () => mock.steps.passkeysOffered()
export const walletPasskeysPossible: typeof Vault.walletPasskeysPossible = () => mock.steps.walletPasskeysPossible()
export const pendingEnrolmentFor: typeof Vault.pendingEnrolmentFor = (identityId) => mock.steps.pendingEnrolmentFor(identityId)
export const forgetPendingEnrolments: typeof Vault.forgetPendingEnrolments = () => {
  count('forgetPendingEnrolments')
  mock.steps.forgetPendingEnrolments()
}
export const listPasskeys: typeof Vault.listPasskeys = (identityId) => {
  count('listPasskeys')
  return mock.steps.listPasskeys(identityId)
}
export const passkeyEligibility: typeof Vault.passkeyEligibility = (identityId) => mock.steps.passkeyEligibility(identityId)
export const abandonPasskeyEnrolment: typeof Vault.abandonPasskeyEnrolment = (pending) => {
  count('abandonPasskeyEnrolment')
  return mock.steps.abandonPasskeyEnrolment(pending)
}
export const startPasskeyEnrolment: typeof Vault.startPasskeyEnrolment = (user) => {
  count('startPasskeyEnrolment')
  return mock.steps.startPasskeyEnrolment(user)
}
export const finishPasskeyEnrolment: typeof Vault.finishPasskeyEnrolment = (pending, stillWanted) => {
  count('finishPasskeyEnrolment')
  return mock.steps.finishPasskeyEnrolment(pending, stillWanted)
}
export const checkPendingEnrolment: typeof Vault.checkPendingEnrolment = (pending) => {
  count('checkPendingEnrolment')
  return mock.steps.checkPendingEnrolment(pending)
}
export const confirmPendingEnrolment: typeof Vault.confirmPendingEnrolment = (pending) => {
  count('confirmPendingEnrolment')
  return mock.steps.confirmPendingEnrolment(pending)
}
export const updatePasskeys: typeof Vault.updatePasskeys = (identityId, entryIds) => {
  count('updatePasskeys')
  return mock.steps.updatePasskeys(identityId, entryIds)
}
export const removePasskeys: typeof Vault.removePasskeys = (identityId, entryIds) => {
  count('removePasskeys')
  return mock.steps.removePasskeys(identityId, entryIds)
}
export const removeAllPasskeys: typeof Vault.removeAllPasskeys = (identityId) => {
  count('removeAllPasskeys')
  return mock.steps.removeAllPasskeys(identityId)
}
