'use client'

import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { LaunchStatus, LaunchTimeline, TeamList } from '@/components/moderation-teams/launch'
import { formatWhen, useChainNow } from '@/components/moderation-teams/shared'
import { useElectionAtLaunch, useModeratorElections } from '@/hooks/use-moderator-elections'
import { electionBanner } from '@/lib/election-banner'
import { teamsHref } from '@/lib/moderation-charters/links'
import { electionStage, electionUnopened } from '@/lib/moderation-charters/team-flow'

/** The room the panel takes, held while the election is read so nothing below it moves. */
const LAUNCH_PANEL_RESERVE = 'min-h-[640px] sm:min-h-[520px]'
const CARD = 'rounded-2xl border border-gray-200 bg-gray-50 p-5 dark:border-gray-800 dark:bg-gray-900 md:p-6'
const BAR = 'rounded bg-gray-200 dark:bg-gray-800'

/** The panel's card in outline (a label, the clock's four tiles, two lines), for the moments before the election is known. */
function LaunchPanelPlaceholder() {
  return (
    <div aria-hidden="true" className={`${CARD} flex animate-pulse flex-col items-center gap-3`}>
      <div className={`${BAR} h-4 w-56`} />
      <div className="grid w-full max-w-sm grid-cols-4 gap-2">
        {[0, 1, 2, 3].map((tile) => <div key={tile} className="h-[76px] rounded-xl bg-gray-200 dark:bg-gray-800 md:h-[84px]" />)}
      </div>
      <div className={`${BAR} h-4 w-48`} />
      <div className={`${BAR} h-4 w-full max-w-md`} />
      <div className={`${BAR} mt-6 h-24 w-full`} />
    </div>
  )
}

/**
 * What the landing page shows below its hero until it knows whether posting
 * is closed: the panel's room, so the answer moves nothing. `trouble` says the
 * network could not be reached yet (the app keeps trying).
 */
export function LaunchPanelReserve({ trouble }: { trouble: boolean }) {
  return (
    <section data-testid="launch-panel-reserve" className={`px-4 pb-10 ${LAUNCH_PANEL_RESERVE}`} aria-busy="true">
      <LaunchPanelPlaceholder />
      {trouble && <p role="status" className="mt-3 text-center text-sm text-gray-600 dark:text-gray-400">Still connecting to Dash. This page fills in as soon as it does.</p>}
    </section>
  )
}

/**
 * The landing page while posting waits for the first moderation team: the
 * clock, the steps from here to posting, and the teams standing so far.
 *
 * It reads nothing itself. Before applications open the build's own contract
 * snapshot says where the election stands, so the clock is there at once; the
 * app's shared election read then brings the teams, and takes over once the
 * election has opened. If neither has the status (a remembered election the
 * chain has not confirmed yet), the card says what the banner would.
 */
export function LaunchPanel() {
  const { live, unopened, failing, retry } = useElectionAtLaunch('social')
  const pending = useModeratorElections()
  // This device's clock, moved by the offset the shared read recorded when it took its status.
  const now = useChainNow(null) + (live?.offsetMs ?? 0)
  const status = live?.status ?? (unopened && electionUnopened(unopened, now) ? unopened : null)
  const stage = status ? electionStage(status, now) : null

  if (!status || !stage || stage.kind === 'unknown') {
    const remembered = pending ? electionBanner(pending.filter((election) => election.contract === 'social')) : null
    return (
      <section data-testid="launch-panel-pending" className={`px-4 pb-10 ${LAUNCH_PANEL_RESERVE}`} aria-busy={!remembered && !failing}>
        {remembered ? (
          <div className={`${CARD} space-y-2 text-center`}>
            <p className="text-2xl font-bold text-gray-900 dark:text-gray-50">{remembered.headline}</p>
            <p className="text-sm text-gray-700 dark:text-gray-300">{remembered.detail}</p>
          </div>
        ) : failing ? (
          <div data-testid="launch-panel-unread" className={`${CARD} text-center text-sm text-gray-600 dark:text-gray-400`}>
            The launch details couldn&apos;t be loaded.{' '}
            <Button variant="outline" size="sm" className="ml-2" onClick={retry}>Try again</Button>
          </div>
        ) : <LaunchPanelPlaceholder />}
      </section>
    )
  }

  return (
    <section data-testid="launch-panel" className={`px-4 pb-10 ${LAUNCH_PANEL_RESERVE}`}>
      <div className={CARD}>
        <LaunchStatus stage={stage} status={status} now={now} centered audience="visitors" />
        <div className="mt-6 border-t border-gray-200 pt-5 dark:border-gray-800">
          <LaunchTimeline stage={stage} status={status} />
        </div>
      </div>

      <div className="mt-8 space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <h2 className="text-xl font-bold">Moderation teams</h2>
          <Link href={teamsHref('social')} className="text-sm font-semibold text-yappr-700 hover:underline dark:text-yappr-400">How teams work</Link>
        </div>
        <p className="text-sm text-gray-600 dark:text-gray-400">
          Masternodes elect the team that moderates posts. Anyone can stand.
          {stage.kind === 'not-open' && <> Teams can apply from {formatWhen(stage.opensAtMs)}.</>}
        </p>
        <Button variant="outline" asChild>
          <Link href={teamsHref('social')}>Start a moderation team</Link>
        </Button>
        {live
          ? <TeamList contract="social" status={live.status} limit={3} />
          : <div data-testid="team-list-loading" aria-hidden="true" className={`${BAR} h-5 w-64 animate-pulse`} />}
      </div>
    </section>
  )
}
