import { useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { AuthProvider, useAuth } from '@/contexts/auth-context'
import { AppConnectSessionNotices } from '@/components/auth/app-connect-session-notices'
import { appConnectSessions, useAppConnectStatus } from '@/lib/app-connect/session-manager'
import type { KeyRingBackend } from '@/lib/app-connect/key-ring-store'
import { APP_CONNECT_RENEWED_EVENT, useRenewModal } from '@/hooks/use-renew-modal'
import { IDENTITY_ID, nextGrant } from './grants'

interface StoredRing {
  session: { identityId: string; authKeys: Array<{ keyId: number }> }
}

/**
 * The key ring in memory, as the mobile engine keeps it in secure storage.
 * While `holdSaves` is on, each grant's write waits until the test lets it
 * through or fails it, so a renewal stays "being stored" for as long as the test needs.
 */
function memoryKeyRing() {
  const data = new Map<string, unknown>()
  const held: Array<(written: boolean) => void> = []
  const control = { holdSaves: false, held }
  const backend: KeyRingBackend = {
    get: async <T,>(key: string) => data.get(key) as T | undefined,
    put: async (key, value) => {
      data.set(key, structuredClone(value))
    },
    delete: async (key) => {
      data.delete(key)
    },
    deleteIf: async (key, predicate) => {
      if (!data.has(key) || !predicate(data.get(key))) return false
      data.delete(key)
      return true
    },
    updateIf: async (key, predicate, next) => {
      if (!data.has(key) || !predicate(data.get(key))) return false
      data.set(key, structuredClone(next(data.get(key))))
      return true
    },
    putIf: async (key, predicate, value) => {
      if (control.holdSaves && key.startsWith('session:')) {
        const written = await new Promise<boolean>((resolve) => held.push(resolve))
        if (!written) throw new Error('The key ring write failed')
      }
      if (predicate(data.get(key))) data.set(key, structuredClone(value))
      return data.get(key)
    },
  }
  const storedKeyId = () => {
    for (const [key, value] of data) {
      if (key.startsWith('session:')) return (value as StoredRing).session.authKeys[0]?.keyId ?? null
    }
    return null
  }
  return { backend, control, storedKeyId }
}

const ring = memoryKeyRing()
appConnectSessions.useKeyRingBackend(ring.backend)

interface HarnessState {
  user: string | null
  renewing: string | null
  signedOutByWallet: boolean
  activeKeyId: number | null
  storedKeyId: number | null
  heldSaves: number
  renewed: number
  /** Whether the session was ever signed out after the first sign-in. */
  signedOutEver: boolean
}

declare global {
  interface Window {
    renewalErrors: string[]
    authHarness: {
      signIn: () => Promise<void>
      openRenew: () => void
      holdSaves: (on: boolean) => void
      releaseSave: () => void
      failSave: () => void
      revoke: () => Promise<void>
      state: () => HarnessState
    }
  }
}

window.renewalErrors = []
let renewed = 0
let signedIn = false
let signedOutEver = false
window.addEventListener(APP_CONNECT_RENEWED_EVENT, () => {
  renewed += 1
})

/** Lets the oldest held key ring write go through (`written`) or fail. */
function settleSave(written: boolean): void {
  const settle = ring.control.held.shift()
  if (!settle) throw new Error('No key ring write is waiting')
  settle(written)
}

function Harness() {
  const { controller, loginWithAppConnect } = useAuth()
  useEffect(() => {
    const unsubscribe = controller.subscribe((state) => {
      if (state.user) signedIn = true
      else if (signedIn) signedOutEver = true
    })
    window.authHarness = {
      signIn: async () => {
        await loginWithAppConnect(nextGrant(IDENTITY_ID))
      },
      openRenew: () => useRenewModal.getState().open(),
      holdSaves: (on) => {
        ring.control.holdSaves = on
      },
      releaseSave: () => settleSave(true),
      failSave: () => settleSave(false),
      revoke: async () => {
        const session = appConnectSessions.current(IDENTITY_ID)
        if (!session) throw new Error('No App Connect session to revoke')
        await appConnectSessions.signOutRevoked(session)
      },
      state: () => {
        const status = useAppConnectStatus.getState()
        return {
          user: controller.getState().user?.identityId ?? null,
          renewing: status.renewing,
          signedOutByWallet: status.signedOutByWallet,
          activeKeyId: appConnectSessions.current(IDENTITY_ID)?.authKeys[0]?.keyId ?? null,
          storedKeyId: ring.storedKeyId(),
          heldSaves: ring.control.held.length,
          renewed,
          signedOutEver,
        }
      },
    }
    return unsubscribe
  }, [controller, loginWithAppConnect])
  return <p data-testid="harness-ready">Auth fixture ready</p>
}

const root = document.getElementById('root')
if (!root) throw new Error('Component fixture root is missing')
createRoot(root).render(
  <AuthProvider>
    <Harness />
    <AppConnectSessionNotices />
  </AuthProvider>,
)
