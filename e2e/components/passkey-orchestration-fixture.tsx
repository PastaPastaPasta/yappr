import { useEffect, useState } from 'react'
import { PasskeyPrompts } from '@/components/auth/passkey-prompts'
import { PasskeySettings } from '@/components/settings/passkey-settings'
import { usePasskeyPrompts, type PasskeyDialog, type SignInMethod } from '@/hooks/use-passkey-prompts'
import { passkeyOfferMade } from '@/lib/auth/passkey-device'
import { DUMMY_IDENTITY } from './private-feed-mocks'

declare global {
  interface Window {
    /** Renders the passkey dialogs, and Settings → Passkeys when `settings`, once the test has set up the vault. */
    mountPasskeyFixture?: (options: { settings: boolean }) => void
    /** A sign-in just finished (not a restore), at the auth controller's `epoch`. */
    notePasskeySignIn?: (method: SignInMethod, epoch: number) => void
    openPasskeyDialog?: (kind: PasskeyDialog['kind']) => void
    /** Passkeys were added, updated or removed: open lists read them again. */
    passkeysChanged?: () => void
    passkeyOfferMade?: () => boolean
  }
}

window.notePasskeySignIn = (method, epoch) => usePasskeyPrompts.getState().noteSignIn(DUMMY_IDENTITY, method, epoch)
window.openPasskeyDialog = (kind) => usePasskeyPrompts.getState().open(kind, DUMMY_IDENTITY)
window.passkeysChanged = () => usePasskeyPrompts.getState().changed()
window.passkeyOfferMade = passkeyOfferMade

/** The real passkey dialogs and Settings card over the scripted vault (passkey-mocks.ts). */
export function PasskeyOrchestrationFixture() {
  const [mounted, setMounted] = useState<{ settings: boolean } | null>(null)
  useEffect(() => {
    window.mountPasskeyFixture = setMounted
    return () => { window.mountPasskeyFixture = undefined }
  }, [])
  if (!mounted) return <p>Waiting for the test to set up the vault</p>
  return (
    <>
      {mounted.settings && <PasskeySettings />}
      <PasskeyPrompts />
    </>
  )
}
