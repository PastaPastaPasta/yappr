'use client'

import { logger } from '@/lib/logger'
import { bindCurrentIdentity } from '@/lib/auth/active-identity'
import { observeSignOut } from '@/lib/auth/cross-tab-sign-out'
import { clearRestrictionsOnIdentityChange } from '@/lib/auth/restriction-standing-reset'
import { bindCriticalKeySession, forgetCriticalKeysOnIdentityChange, holdCriticalKey } from '@/lib/auth/critical-key'
import { signInDestination } from '@/lib/auth/intent-destination'
import { bumpSessionGeneration } from '@/lib/auth/session-generation'
import { currentPagePath, currentReturnToParam, loginPageDestination, loginRoute, onLoginPage, signInReturnRoute } from '@/lib/auth/return-to'
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { Spinner } from '@/components/ui/spinner'
import { useRouter } from 'next/navigation'
import { PlatformAuthController, SupersededSignInError, type AppConnectGrant, type AuthUser as PlatformAuthUser, type PlatformAuthIntent } from 'platform-auth'
import type { CarriedPage } from '@/lib/app-connect/login-flow'
import { createYapprPlatformAuthDependencies } from '@/lib/auth/platform-auth-adapters'
import { keyNetwork } from '@/lib/constants'
import { keyValidationService } from '@/lib/services/key-validation-service'
import { usernamePromptClosed, useUsernameModal } from '@/hooks/use-username-modal'
import { useLoginModal } from '@/hooks/use-login-modal'
import { useAppStore } from '@/lib/store'
import { appConnectSessions, useAppConnectStatus } from '@/lib/app-connect/session-manager'
import { settleHeldRevoke, type HeldRevoke } from '@/lib/app-connect/held-revoke'
import { createWalletSignIn, wipeGrant } from '@/lib/app-connect/wallet-sign-in'
import { rawKeyStoreHooks, unlockWithPasskey, type PasskeyRenewal } from '@/lib/auth/passkey-vault'
import type { PhraseSession } from '@/lib/auth/recovery-phrase-sign-in'
import { adoptMessagingKey } from '@/lib/services/messaging-key-service'
import { usePasskeyPrompts, type SignInMethod } from '@/hooks/use-passkey-prompts'

/**
 * A sign-in finished (not a restore): the passkey prompts decide whether to
 * offer one or ask to update them, bound to the session `epoch` it left.
 */
function noteSignIn(intent: PlatformAuthIntent, method: SignInMethod, epoch: number): void {
  // A username prompt still means a signed-in session: the passkey dialogs wait for it to close.
  if (intent.kind !== 'logged-out') usePasskeyPrompts.getState().noteSignIn(intent.identityId, method, epoch)
}

export interface AuthUser {
  identityId: string
  balance: number
  dpnsUsername?: string
  publicKeys: Array<{
    id: number
    type: number
    purpose: number
    securityLevel: number
    security_level?: number
    disabledAt?: number
    data?: string | Uint8Array
  }>
}

interface AuthContextType {
  controller: PlatformAuthController
  user: AuthUser | null
  isLoading: boolean
  isAuthRestoring: boolean
  error: string | null
  /** Signs in with a typed-in key; refuses one that is not an enabled CRITICAL or HIGH authentication key of the identity. */
  login: (identityId: string, privateKey: string, options?: { skipUsernameCheck?: boolean }) => Promise<void>
  /**
   * Signs in with a verified App Connect grant (the user already confirmed the identity). Wipes the grant's keys.
   * `carried`: what the grant's request carried to the wallet's callback tab, applied by this sign-in alone.
   */
  loginWithAppConnect: (grant: AppConnectGrant, carried?: CarriedPage) => Promise<PlatformAuthIntent>
  /**
   * Signs in with a passkey: the browser's picker, then the session the passkey
   * holds (docs/PASSKEY_VAULT.md). Resolves null once signed in, or with the
   * identity whose wallet sign-in needs renewing first. Rejects with a
   * PasskeyVaultError when the passkey cannot sign in.
   */
  loginWithPasskey: () => Promise<PasskeyRenewal | null>
  /**
   * Signs in with the keys a recovery phrase derived (lib/auth/recovery-phrase-sign-in.ts):
   * the session is the one its sign-in key would make typed in, and its messaging key is
   * kept once that session is stored. `since`: the session epoch the phrase was entered on.
   */
  loginWithRecoveryPhrase: (session: PhraseSession, since: number, stillCurrent: () => boolean) => Promise<void>
  /** Replaces the signed-in identity's App Connect keys with a renewed grant from the same identity. */
  renewWithAppConnect: (grant: AppConnectGrant) => Promise<void>
  logout: () => Promise<void>
  updateDPNSUsername: (username: string) => void
  refreshDpnsUsernames: () => Promise<void>
  refreshBalance: () => Promise<void>
}

const AuthContext = createContext<AuthContextType | undefined>(undefined)

function AuthLoadingSpinner(): JSX.Element {
  return (
    <div className="flex items-center justify-center min-h-screen">
      <Spinner size="md" />
    </div>
  )
}

function toExternalUser(user: PlatformAuthUser | null): AuthUser | null {
  if (!user) return null

  return {
    identityId: user.identityId,
    balance: user.balance,
    dpnsUsername: user.username,
    publicKeys: user.publicKeys,
  }
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter()
  const controller = useMemo(() => new PlatformAuthController(createYapprPlatformAuthDependencies()), [])
  const [controllerState, setControllerState] = useState(() => controller.getState())

  useEffect(() => {
    const unbind = bindCurrentIdentity(() => controller.getState().user?.identityId ?? null)
    const unsubscribe = controller.subscribe(setControllerState)
    // Sign-out by any route, or a switch of account: the next one's restriction standing is read fresh.
    const unwatchRestrictions = clearRestrictionsOnIdentityChange(controller.getState(), (listener) => controller.subscribe(listener))
    // ...and no CRITICAL key held for the tab outlives the session it was given in.
    const unwatchCriticalKeys = forgetCriticalKeysOnIdentityChange(controller.getState(), (listener) => controller.subscribe(listener))
    const unbindCriticalKeySession = bindCriticalKeySession(() => controller.sessionEpoch())
    // ...and the session generation moves on, and a post card's hand-off to the thread page, which carries that viewer's marks, is dropped.
    let sessionIdentity = controller.getState().user?.identityId ?? null
    const unwatchSession = controller.subscribe((state) => {
      const next = state.user?.identityId ?? null
      if (next === sessionIdentity) return
      sessionIdentity = next
      bumpSessionGeneration()
      useAppStore.setState({ pendingPostNavigation: null })
    })
    return () => { unbind(); unsubscribe(); unwatchRestrictions(); unwatchCriticalKeys(); unbindCriticalKeySession(); unwatchSession() }
  }, [controller])

  /** A sign-out caused by a wallet revoke, while it runs: a grant adopted meanwhile waits for it. */
  const revokeLogout = useRef<Promise<void> | null>(null)

  /** Wallet sign-ins and renewals, one at a time and bound to the session they began on (#734). */
  const walletSignIn = useMemo(() => createWalletSignIn({
    controller,
    sessions: appConnectSessions,
    settled: async () => {
      await appConnectSessions.revocationSettled()
      await revokeLogout.current
    },
  }), [controller])
  /**
   * A revoke a renewal under way held back, with the session it was found on;
   * settled once that renewal ends, and dropped if another session replaced that one.
   */
  const deferredRevoke = useRef<HeldRevoke | null>(null)

  // The wallet revoked this browser's App Connect keys: end the session here too,
  // if this tab is still signed in as that identity.
  const signOutRevoked = useCallback((identityId: string) => {
    if (controller.getState().user?.identityId !== identityId) return
    // A newer grant for this identity became active while the old one was
    // being signed out (another tab renewed, or the renewal here landed): it stands.
    if (appConnectSessions.current(identityId)) {
      useAppConnectStatus.getState().dismissSignedOut()
      return
    }
    // The wallet disables the old keys before the renewal's grant arrives, so a
    // revoke found while this identity renews is that renewal: its outcome decides (#738).
    if (useAppConnectStatus.getState().renewing === identityId) {
      deferredRevoke.current = { identityId, epoch: controller.sessionEpoch() }
      return
    }
    // The page stays, as it does for a sign-out in another tab: a page that needs
    // an account goes on to /login?next=<it> (withAuth), so signing back in returns there.
    revokeLogout.current = controller.logout()
      .then(() => undefined)
      .catch((error) => logger.error('Auth: sign-out after a wallet revoke failed:', error))
  }, [controller])

  useEffect(() => {
    appConnectSessions.onSignedOut(signOutRevoked)
    // The renewal a revoke waited for ended, with a new grant or abandoned: settle the revoke now.
    const unsubscribe = useAppConnectStatus.subscribe((state, previous) => {
      const held = deferredRevoke.current
      if (!held) return
      const outcome = settleHeldRevoke(held, previous.renewing, state.renewing, controller.sessionEpoch())
      if (outcome === 'wait') return
      deferredRevoke.current = null
      if (outcome === 'sign-out') signOutRevoked(held.identityId)
      // A sign-in (say, with a typed key) or a sign-out since the revoke: its notice is out of date too.
      else useAppConnectStatus.getState().dismissSignedOut()
    })
    return () => {
      appConnectSessions.onSignedOut(null)
      unsubscribe()
    }
  }, [controller, signOutRevoked])

  useEffect(() => {
    controller.restoreSession().catch((error) => {
      logger.error('Auth: Failed to restore session:', error)
    })

    return () => {
      controller.dispose()
    }
  }, [controller])

  // Signed out in another tab: this tab's page stays too (see signOutRevoked).
  useEffect(() => observeSignOut(() => {
    controller.logoutLocally().then((signedOut) => {
      if (!signedOut || controller.getState().user) return
      useUsernameModal.getState().close()
      usePasskeyPrompts.getState().reset()
    })
      .catch((error: unknown) => logger.error('Auth: cross-tab sign-out failed:', error))
  }), [controller])

  /** `carried`: what a committing wallet sign-in's request carried to its callback tab; /login's own `next` wins. */
  const applyIntent = useCallback(async (intent: PlatformAuthIntent, carried?: CarriedPage): Promise<void> => {
    const next = signInDestination(intent)
    // Signed out: to sign in again, carrying this page (replaced, so Back doesn't land on a page that needs the account).
    if (next.kind === 'signed-out') {
      router.replace(loginRoute(signInReturnRoute() ?? ''))
      return
    }
    // Signed in on /login: on to the page that sent the visitor there, replacing /login, once
    // any username prompt is closed. The prompt itself doesn't navigate on /login.
    if (onLoginPage()) {
      // The username step only for an account still without one that skipped the prompt; a prompt shown here is that step.
      const stepPending = intent.kind === 'username-required' && next.kind !== 'username-prompt'
      const destination = loginPageDestination(currentReturnToParam(), stepPending ? carried : { returnTo: carried?.returnTo })
      const identityId = controller.getState().user?.identityId
      const epoch = controller.sessionEpoch()
      if (next.kind === 'username-prompt') useUsernameModal.getState().open(next.identityId)
      // Only while this sign-in's session stands: a later sign-in (even as the same account) leaves on its own terms.
      const leave = () => {
        if (onLoginPage() && identityId && controller.getState().user?.identityId === identityId && controller.sessionEpoch() === epoch) router.replace(destination)
      }
      usernamePromptClosed().then(leave, (error: unknown) => logger.error('Auth: leaving the sign-in page failed:', error))
      return
    }
    // Signed in from the sign-in sheet over any other page: the page stays mounted,
    // and what it shows for the viewer (marks, blocks, private posts) is read for the new one.
    if (next.kind === 'username-prompt') useUsernameModal.getState().open(next.identityId)
  }, [controller, router])

  /**
   * `since`: the session epoch the sign-in began on; any sign-in or sign-out
   * after it supersedes this one. Defaults to now.
   */
  const signInWithKey = useCallback(async (
    identityId: string,
    privateKey: string,
    options: { skipUsernameCheck?: boolean; since?: number; stillCurrent?: () => boolean; beforeStore?: () => void; afterStore?: () => void; storeFailed?: () => void } = {},
  ): Promise<PlatformAuthIntent> => {
    // Taken before the key check: a sign-in or sign-out while it runs supersedes this one.
    const since = options.since ?? controller.sessionEpoch()
    if (options.stillCurrent && !options.stillCurrent()) throw new SupersededSignInError()
    // The same rule restore and signing apply, on keys read fresh: a disabled or wrong-level key never starts a session.
    const check = await keyValidationService.validatePrivateKey(privateKey, identityId, keyNetwork(), { fresh: true })
    if (!check.isValid) throw new Error(check.error ?? 'This key cannot sign in to this account')
    const result = await controller.loginWithAuthKey(identityId, privateKey, { skipUsernameCheck: options.skipUsernameCheck, since, stillCurrent: options.stillCurrent, beforeStore: options.beforeStore, afterStore: options.afterStore, storeFailed: options.storeFailed })
    await applyIntent(result.intent)
    return result.intent
  }, [applyIntent, controller])

  const login = useCallback(async (identityId: string, privateKey: string, options: { skipUsernameCheck?: boolean } = {}) => {
    const intent = await signInWithKey(identityId, privateKey, options)
    noteSignIn(intent, 'key', controller.sessionEpoch())
  }, [controller, signInWithKey])

  const signInWithGrant = useCallback(async (grant: AppConnectGrant, since?: number, carried?: CarriedPage): Promise<PlatformAuthIntent> => {
    const result = await walletSignIn.signIn(grant, since)
    // Signed in again with the wallet: a "your wallet signed you out" notice from before it is out of date.
    useAppConnectStatus.getState().dismissSignedOut()
    await applyIntent(result.intent, carried)
    return result.intent
  }, [applyIntent, walletSignIn])

  const loginWithAppConnect = useCallback(async (grant: AppConnectGrant, carried?: CarriedPage) => {
    const intent = await signInWithGrant(grant, undefined, carried)
    noteSignIn(intent, 'wallet', controller.sessionEpoch())
    return intent
  }, [controller, signInWithGrant])

  const loginWithPasskey = useCallback(async (): Promise<PasskeyRenewal | null> => {
    // Taken before the passkey picker: a sign-in or sign-out while the passkey opens supersedes it.
    const since = controller.sessionEpoch()
    const unlocked = await unlockWithPasskey()
    switch (unlocked.kind) {
      case 'renew':
        return { identityId: unlocked.identityId, reason: unlocked.reason }
      case 'key-ring':
        if (controller.sessionEpoch() !== since) {
          wipeGrant(unlocked.grant)
          throw new SupersededSignInError()
        }
        noteSignIn(await signInWithGrant(unlocked.grant, since), 'passkey', controller.sessionEpoch())
        return null
      case 'raw-key': {
        // Its keys are stored only inside the commit that stores the sign-in key (rawKeyStoreHooks): a sign-out
        // or another sign-in meanwhile leaves nothing of this one behind.
        const intent = await signInWithKey(unlocked.identityId, unlocked.signInWif, { since, ...rawKeyStoreHooks(unlocked) })
        noteSignIn(intent, 'passkey', controller.sessionEpoch())
        return null
      }
    }
  }, [controller, signInWithGrant, signInWithKey])

  const loginWithRecoveryPhrase = useCallback(async (session: PhraseSession, since: number, stillCurrent: () => boolean) => {
    const { messagingKey, criticalWif } = session
    try {
      const intent = await signInWithKey(session.identityId, session.signInWif, {
        since,
        stillCurrent,
        // Stored only inside the commit that stores the sign-in key: a sign-out or another sign-in
        // meanwhile leaves nothing of this one behind.
        afterStore: () => {
          // In this tab's memory only, like a CRITICAL key given for an action.
          if (criticalWif) holdCriticalKey(session.identityId, criticalWif, 'phrase')
          if (!messagingKey) return
          // Never throws into the commit, which has already stored the session.
          try {
            adoptMessagingKey(messagingKey)
          } catch (error) {
            logger.warn('Recovery phrase sign-in: could not keep the messaging key:', error)
          }
        },
      })
      noteSignIn(intent, 'key', controller.sessionEpoch())
    } finally {
      messagingKey?.privateKey.fill(0)
    }
  }, [controller, signInWithKey])

  const renewWithAppConnect = useCallback(async (grant: AppConnectGrant) => {
    // A revocation sign-out may still be running: let it finish first, so it
    // cannot clear the grant adopted here.
    await revokeLogout.current
    if (controller.getState().user) {
      // Only the signed-in identity's own renewal, and only while that session stands.
      await walletSignIn.renew(grant)
      useAppConnectStatus.getState().dismissRenewRequired()
      // The renewal superseded the old wallet keys: passkeys still holding them need updating.
      usePasskeyPrompts.getState().noteSignIn(grant.identityId, 'renewal', controller.sessionEpoch())
      return
    }
    // Signed out meanwhile: the renewal signs back in, and a sign-in prompt that
    // sign-out opened has nothing left to ask.
    await loginWithAppConnect(grant)
    useLoginModal.getState().close()
  }, [controller, loginWithAppConnect, walletSignIn])

  const logout = useCallback(async () => {
    const result = await controller.logout()
    await applyIntent(result.intent)
  }, [applyIntent, controller])

  const updateDPNSUsername = useCallback((username: string) => {
    controller.setUsername(username).catch((error) => {
      logger.error('Failed to update DPNS username:', error)
    })
  }, [controller])

  const refreshDpnsUsernames = useCallback(async () => {
    await controller.refreshUsername()
  }, [controller])

  const refreshBalance = useCallback(async () => {
    await controller.refreshBalance()
  }, [controller])

  const value = useMemo<AuthContextType>(() => ({
    controller,
    user: toExternalUser(controllerState.user),
    isLoading: controllerState.isLoading,
    isAuthRestoring: controllerState.isAuthRestoring,
    error: controllerState.error,
    login,
    loginWithAppConnect,
    loginWithPasskey,
    loginWithRecoveryPhrase,
    renewWithAppConnect,
    logout,
    updateDPNSUsername,
    refreshDpnsUsernames,
    refreshBalance,
  }), [
    controller,
    controllerState.error,
    controllerState.isAuthRestoring,
    controllerState.isLoading,
    controllerState.user,
    login,
    loginWithAppConnect,
    loginWithPasskey,
    loginWithRecoveryPhrase,
    logout,
    refreshBalance,
    refreshDpnsUsernames,
    renewWithAppConnect,
    updateDPNSUsername,
  ])

  return (
    <AuthContext.Provider value={value}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const context = useContext(AuthContext)
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider')
  }
  return context
}

export function withAuth<P extends object>(
  Component: React.ComponentType<P>,
  options?: {
    optional?: boolean
  }
): React.ComponentType<P> {
  function AuthenticatedComponent(props: P): JSX.Element {
    const { user, isAuthRestoring } = useAuth()
    const router = useRouter()

    // A username is optional: pages never send a signed-in user to the username step.
    useEffect(() => {
      if (isAuthRestoring || user || options?.optional) return
      // Replace, so Back from the sign-in page doesn't land here and bounce again.
      router.replace(loginRoute(currentPagePath()))
    }, [user, isAuthRestoring, router])

    if (isAuthRestoring) {
      return <AuthLoadingSpinner />
    }

    if (options?.optional) {
      return <Component {...props} />
    }

    if (!user) {
      return <AuthLoadingSpinner />
    }

    return <Component {...props} />
  }

  return AuthenticatedComponent
}
