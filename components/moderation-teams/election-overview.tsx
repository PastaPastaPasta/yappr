'use client'

import Link from 'next/link'
import { ArrowPathIcon, ArrowTopRightOnSquareIcon, PlusIcon } from '@heroicons/react/24/outline'
import { Button } from '@/components/ui/button'
import { useAuth } from '@/contexts/auth-context'
import { useLoginModal } from '@/hooks/use-login-modal'
import { moderatedContract, type ModeratedContractKey } from '@/lib/moderated-contracts'
import { electionView, type ElectionStatus } from '@/lib/services/moderation-election-service'
import { electionStage } from '@/lib/moderation-charters/team-flow'
import { masternodeVoteUrl, teamsHref } from '@/lib/moderation-charters/links'
import { CHARTERS_CONTRACT_ID } from '@/lib/moderation-charters/rules.mjs'
import { LaunchStatus, LaunchTimeline, StartTeamSteps, TeamList, useRefreshWhenDue } from './launch'
import { CharterTerms, IdentityName, Notice, Section, StageBadge, useChainNow } from './shared'

/**
 * A contract's election, as someone thinking of standing sees it: where it
 * stands and what comes next, the seated team with its charter, the
 * applications in the contest, and every proposal filed so far.
 */
export function ElectionOverview({ contract, election }: {
  contract: ModeratedContractKey
  election: { status: ElectionStatus | null; failed: boolean; loading: boolean; refresh: () => Promise<void> }
}) {
  const { user } = useAuth()
  const openLogin = useLoginModal((s) => s.open)
  const { status, failed, loading, refresh } = election
  const now = useChainNow(status)
  const declared = moderatedContract(contract)
  const seatedProposal = status?.seated ? status.proposals.find((p) => p.id === status.seated?.submittedCharterId) ?? null : null
  const { error } = electionView(status, failed)
  const stage = status ? electionStage(status, now) : null
  useRefreshWhenDue(stage, now, refresh)
  if (!status || !stage) {
    return (
      <Section>
        {error ? (
          <Notice tone="error" testId="election-read-error">
            {error} <Button variant="outline" size="sm" className="ml-2" onClick={() => refresh()} disabled={loading}>Retry</Button>
          </Notice>
        ) : <p className="text-gray-500">Loading the election…</p>}
      </Section>
    )
  }
  const contest = status.contest
  const startTeam = user
    ? <Button asChild className="gap-1"><Link href={teamsHref(contract, { start: true })}><PlusIcon className="h-4 w-4" /> Start a team</Link></Button>
    : <Button onClick={() => openLogin()} className="gap-1"><PlusIcon className="h-4 w-4" /> Sign in to start a team</Button>

  return (
    <div data-testid="election-overview">
      <Section>
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <h2 className="text-lg font-bold">Who moderates {declared.label}</h2>
            <StageBadge stage={stage} />
          </div>
          <Button variant="outline" size="sm" onClick={() => refresh()} disabled={loading} className="shrink-0 gap-1">
            <ArrowPathIcon className="h-4 w-4" /> {loading ? 'Loading…' : 'Refresh'}
          </Button>
        </div>
        {stage.kind === 'seated' ? (
          <p className="text-sm text-gray-700 dark:text-gray-300">This contract has its moderation team. The seat stays with it: challenges are not possible yet.</p>
        ) : stage.kind === 'unknown' ? (
          <p className="text-sm text-gray-700 dark:text-gray-300">Part of the election could not be read, so its stage isn&apos;t shown. Refresh to try again.</p>
        ) : (
          <div data-testid="election-card" className="rounded-2xl border border-gray-200 bg-gray-50 p-5 dark:border-gray-800 dark:bg-gray-900 md:p-6">
            <LaunchStatus stage={stage} status={status} now={now} centered />
            <div className="mt-6 border-t border-gray-200 pt-5 dark:border-gray-800">
              <LaunchTimeline stage={stage} status={status} />
            </div>
            {stage.kind !== 'deciding' && <div className="mt-6 flex justify-center">{startTeam}</div>}
          </div>
        )}
        {error && <Notice tone="warn">{error}</Notice>}
        {stage.kind === 'unknown' && <div>{startTeam}</div>}
      </Section>

      {stage.kind !== 'seated' && stage.kind !== 'deciding' && (
        <Section title="How to start a team" testId="start-team-guide">
          <StartTeamSteps />
        </Section>
      )}

      {status.seated && (
        <Section title="Seated team" testId="seated-team">
          <p className="text-sm">Leader <IdentityName id={status.seated.leaderId} /></p>
          <p className="text-sm">
            Members:{' '}
            {status.seated.members.length === 0 ? 'none besides the leader' : status.seated.members.map((id, i) => (
              <span key={id}>{i > 0 && ', '}<IdentityName id={id} /></span>
            ))}
          </p>
          {seatedProposal && <CharterTerms proposal={seatedProposal} reasons={status.failures.includes('seatedReasons') ? [] : status.seatedReasons} />}
          <Link className="text-sm text-yappr-700 dark:text-yappr-400 hover:underline" href={teamsHref(contract, { proposal: status.seated.submittedCharterId })}>
            Open the charter
          </Link>
        </Section>
      )}

      {contest && contest.contenders.length > 0 && !status.seated && (
        <Section title="Applications" testId="election-contest">
          <ul className="space-y-2 text-sm">
            {contest.contenders.map((contender) => (
              <li key={contender.identityId} className="flex items-center justify-between gap-2">
                <span>
                  <IdentityName id={contender.identityId} />
                  {contender.submittedCharterId && (
                    <> · <Link className="text-yappr-700 dark:text-yappr-400 hover:underline" href={teamsHref(contract, { proposal: contender.submittedCharterId })}>charter</Link></>
                  )}
                  {contender.members && <span className="text-gray-500"> · {contender.members.length + 1} on the team</span>}
                </span>
                <span className="text-gray-500 whitespace-nowrap">{contender.votes ?? 0} votes</span>
              </li>
            ))}
          </ul>
          {(stage.kind === 'voting' || (stage.kind === 'joining' && stage.contenders > 1)) && (
            <a className="inline-flex items-center gap-1 text-sm text-yappr-700 dark:text-yappr-400 hover:underline"
              href={masternodeVoteUrl(status.targetContractId, CHARTERS_CONTRACT_ID)} target="_blank" rel="noopener noreferrer">
              Vote as a masternode owner <ArrowTopRightOnSquareIcon className="h-4 w-4" />
            </a>
          )}
        </Section>
      )}

      <Section title={`Teams (${status.proposals.length})`} testId="election-proposals">
        <TeamList contract={contract} status={status} />
      </Section>
    </div>
  )
}
