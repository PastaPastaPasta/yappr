import { useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { Toaster } from 'react-hot-toast'
import { DpnsRegistrationWizard } from '@/components/dpns/registration-wizard'
import { ComposeModal } from '@/components/compose/compose-modal'
import { ModerationTeamsView } from '@/components/moderation-teams/moderation-teams-view'
import { LaunchPanel } from '@/components/home/launch-panel'
import { AvatarCustomization } from '@/components/settings/avatar-customization'
import { EditProfileModal } from '@/components/profile/edit-profile-modal'
import { EMPTY_DRAFT, type ProfileDraft } from '@/components/profile/profile-edit-form'
import { useDpnsRegistration } from '@/hooks/use-dpns-registration'
import { useAppStore } from '@/lib/store'
import { bindCurrentIdentity } from '@/lib/auth/active-identity'
import { storePrivateKey } from '@/lib/secure-storage'
import { hasSkippedUsername } from '@/lib/username-skip'
import { dashProfileSigning, fixtureAuth, gate, profileSaves, router, seatedTeam, settleRegistration } from './mocks'
import '@/app/globals.css'

declare global {
  interface Window {
    fixture: {
      auth: typeof fixtureAuth
      settleRegistration: typeof settleRegistration
      hasSkippedUsername: typeof hasSkippedUsername
      pushed: string[]
      gate: typeof gate
      profileSaves: typeof profileSaves
      savedDrafts: ProfileDraft[]
      dashProfileSigning: typeof dashProfileSigning
    }
  }
}
const savedDrafts: ProfileDraft[] = []
window.fixture = { auth: fixtureAuth, settleRegistration, hasSkippedUsername, pushed: router.pushed, gate, profileSaves, savedDrafts, dashProfileSigning }

// WIF for public scalar 1. Never use with an actual identity or funds.
for (const id of ['fixture-alice', 'fixture-bob']) storePrivateKey(id, 'cMahea7zqjxrtgAbB7LSGbcQUr1uX1ojuat9jZodMN87JcbXMTcA')
bindCurrentIdentity(() => 'fixture-alice')

/** The wizard at its review step, one contested name approved and its vote acknowledged. */
function DpnsFixture() {
  useEffect(() => {
    useDpnsRegistration.setState({
      step: 'review',
      usernames: [{ id: 'entry-1', label: 'contested-name', status: 'contested', isContested: true }],
      contestedAcknowledged: true,
      quote: {
        status: 'ready',
        balance: 10n ** 12n,
        quote: { names: [{ label: 'contested-name', contestFund: null, fees: 0n }], contestFunds: 0n, fees: 0n, total: 0n, resendFees: 0n, needed: 0n },
      },
    })
  }, [])
  return <DpnsRegistrationWizard />
}

function ComposeFixture() {
  useEffect(() => { useAppStore.getState().openCompose() }, [])
  return <ComposeModal />
}

/** The avatar editor as Settings shows it. */
function AvatarFixture() {
  return (
    <div className="mx-auto max-w-[600px] p-4">
      <AvatarCustomization />
    </div>
  )
}

/** The edit-profile dialog of someone with a name and a bio; the Yappr profile is closed until a team is seated. */
function ProfileFixture() {
  return (
    <EditProfileModal
      initial={{ ...EMPTY_DRAFT, displayName: 'Alice', bio: 'Here for the launch.' }}
      userId="fixture-alice"
      avatarKey={0}
      bannerKey={0}
      isSaving={false}
      createsProfile={false}
      yapprClosed={!seatedTeam}
      onCancel={() => undefined}
      onSave={(draft) => { savedDrafts.push(draft) }}
      onAvatarSaved={() => undefined}
      onBannerSaved={() => undefined}
    />
  )
}

const FIXTURES: Record<string, () => JSX.Element> = {
  dpns: DpnsFixture, compose: ComposeFixture, launch: LaunchPanel, avatar: AvatarFixture, profile: ProfileFixture,
}

const fixture = new URLSearchParams(window.location.search).get('fixture')
const Fixture = (fixture && FIXTURES[fixture]) || ModerationTeamsView
const root = document.getElementById('root')
if (!root) throw new Error('Fixture root is missing')
createRoot(root).render(
  <>
    <Fixture />
    <Toaster toastOptions={{ duration: Infinity }} />
  </>
)
