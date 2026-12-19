'use client'

import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { LaunchStatus, LaunchTimeline, TeamList, useRefreshWhenDue } from '@/components/moderation-teams/launch'
import { formatWhen, useChainNow, useElectionStatus } from '@/components/moderation-teams/shared'
import { moderatedContract } from '@/lib/moderated-contracts'
import { teamsHref } from '@/lib/moderation-charters/links'
import { electionStage } from '@/lib/moderation-charters/team-flow'

/** The room the panel takes, held while the election is read so nothing below it moves. */
const LAUNCH_PANEL_RESERVE = 'min-h-[640px] sm:min-h-[520px]'

/** The panel's card as a quiet placeholder, for the moments before the election is read. */
function LaunchPanelPlaceholder() {
  return <div aria-hidden="true" className="h-[420px] animate-pulse rounded-2xl bg-gray-100 dark:bg-gray-900 sm:h-[340px]" />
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
 */
export function LaunchPanel() {
  const election = useElectionStatus(moderatedContract('social').contractId)
  const { status } = election
  const now = useChainNow(status)
  const stage = status ? electionStage(status, now) : null
  useRefreshWhenDue(stage, now, election.refresh)

  if (!status || !stage || stage.kind === 'unknown') {
    const unread = election.failed || stage?.kind === 'unknown'
    return (
      <section className={`px-4 pb-10 ${LAUNCH_PANEL_RESERVE}`} aria-busy={!unread}>
        {unread ? (
          <div data-testid="launch-panel-unread" className="rounded-2xl border border-gray-200 p-5 text-center text-sm text-gray-600 dark:border-gray-800 dark:text-gray-400">
            The launch details couldn&apos;t be loaded.{' '}
            <Button variant="outline" size="sm" className="ml-2" onClick={() => election.refresh()} disabled={election.loading}>Try again</Button>
          </div>
        ) : <LaunchPanelPlaceholder />}
      </section>
    )
  }

  return (
    <section data-testid="launch-panel" className={`px-4 pb-10 ${LAUNCH_PANEL_RESERVE}`}>
      <div className="rounded-2xl border border-gray-200 bg-gray-50 p-5 dark:border-gray-800 dark:bg-gray-900 md:p-6">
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
        <TeamList contract="social" status={status} limit={3} />
        <Button variant="outline" asChild>
          <Link href={teamsHref('social')}>Start a moderation team</Link>
        </Button>
      </div>
    </section>
  )
}
