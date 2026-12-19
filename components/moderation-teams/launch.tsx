'use client'

import { useEffect, useRef } from 'react'
import Link from 'next/link'
import { CheckIcon } from '@heroicons/react/20/solid'
import { cn } from '@/lib/utils'
import type { ModeratedContractKey } from '@/lib/moderated-contracts'
import type { ElectionStatus } from '@/lib/services/moderation-election-service'
import { proposalStanding, type ElectionStage } from '@/lib/moderation-charters/team-flow'
import { LAUNCH_STEPS, countdownParts, launchClock, launchDetail, launchHeadline, launchSteps, visitorClock, visitorDates, visitorDetail, visitorHeadline, type LaunchStep, type StepState } from '@/lib/moderation-charters/launch'
import { CONTEST_FUND_CREDITS } from '@/lib/moderation-charters/rules.mjs'
import { formatDash } from '@/lib/moderation-charters/costs'
import { teamsHref } from '@/lib/moderation-charters/links'
import { IdentityName, formatWhen, formatWindow } from './shared'

const UNITS = [['days', 'days'], ['hours', 'hours'], ['minutes', 'min'], ['seconds', 'sec']] as const

const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`

/** A days, hours, minutes, seconds clock. Every tile keeps its size, so a tick moves nothing. */
function Countdown({ untilMs, now }: { untilMs: number; now: number }) {
  const parts = countdownParts(untilMs - now)
  return (
    <div role="timer" aria-label={`${count(parts.days, 'day')}, ${count(parts.hours, 'hour')} and ${count(parts.minutes, 'minute')} left`} data-testid="launch-countdown" className="grid w-full max-w-sm grid-cols-4 gap-2">
      {UNITS.map(([unit, label]) => (
        <div key={unit} className="rounded-xl border border-gray-200 bg-white py-3 text-center dark:border-gray-800 dark:bg-gray-950">
          <div className="text-3xl font-bold tabular-nums leading-none text-gray-900 dark:text-gray-50 md:text-4xl">{String(parts[unit]).padStart(2, '0')}</div>
          <div className="mt-1.5 text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">{label}</div>
        </div>
      ))}
    </div>
  )
}

/**
 * Reads the election again once its clock has run out, and every half minute
 * after that until the stage moves on: a vote's end is settled by the chain,
 * so the page can't tell the result from the time alone.
 */
export function useRefreshWhenDue(stage: ElectionStage | null, now: number, refresh: () => Promise<void>) {
  const untilMs = (stage && launchClock(stage)?.untilMs) ?? null
  const asked = useRef(0)
  useEffect(() => {
    if (untilMs === null || now < untilMs || Date.now() - asked.current < 30_000) return
    asked.current = Date.now()
    refresh().catch(() => { /* reported by the read */ })
  }, [untilMs, now, refresh])
}

const windowsOf = (status: ElectionStatus) => ({
  join: formatWindow(status.declaration.joinWindowSeconds),
  vote: formatWindow(status.declaration.voteWindowSeconds),
})

/**
 * Where the election stands in one glance: the clock it runs on (or the
 * stage's headline when no date is known) and what happens next. Renders
 * nothing when the stage can't be told.
 */
export function LaunchStatus({ stage, status, now, centered = false, audience = 'teams' }: {
  stage: ElectionStage
  status: ElectionStatus
  now: number
  centered?: boolean
  /** Who reads it: `visitors` wait to post and are told when Yappr launches; `teams` follow the election's own dates. */
  audience?: 'visitors' | 'teams'
}) {
  const forVisitors = audience === 'visitors'
  const windowsMs = { joinMs: status.declaration.joinWindowSeconds * 1000, voteMs: status.declaration.voteWindowSeconds * 1000 }
  const counting = forVisitors ? visitorClock(stage, windowsMs.joinMs) : launchClock(stage)
  // A visitor's clock that has run out says so; the next read brings the stage that follows.
  const due = forVisitors && counting !== null && now >= counting.untilMs
  const clock = due ? null : counting
  const dates = forVisitors && !due ? visitorDates(stage, windowsMs) : null
  const headline = due ? 'Yappr launches any minute now' : forVisitors ? visitorHeadline(stage) : launchHeadline(stage)
  const detail = (forVisitors ? visitorDetail : launchDetail)(stage, windowsOf(status))
  if (!clock && !headline) return null
  return (
    <div data-testid="launch-status" className={cn('flex flex-col gap-3', centered && 'items-center text-center')}>
      {clock ? (
        <>
          <p className="text-sm font-semibold uppercase tracking-wide text-yappr-700 dark:text-yappr-400">{clock.label}</p>
          <Countdown untilMs={clock.untilMs} now={now} />
          {dates ? (
            <dl data-testid="launch-dates" className="grid grid-cols-[auto_auto] gap-x-3 gap-y-1 text-left text-sm text-gray-500 dark:text-gray-400">
              {([['Earliest', dates.earliestMs], ['Latest', dates.latestMs]] as const).map(([label, ms]) => (
                <div key={label} className="contents">
                  <dt className="font-semibold text-gray-700 dark:text-gray-300">{label}</dt>
                  <dd><time dateTime={new Date(ms).toISOString()}>{formatWhen(ms)}</time></dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="text-sm text-gray-500 dark:text-gray-400"><time dateTime={new Date(clock.untilMs).toISOString()}>{formatWhen(clock.untilMs)}</time></p>
          )}
        </>
      ) : (
        <p className="text-2xl font-bold text-gray-900 dark:text-gray-50">{headline}</p>
      )}
      {detail && <p className="max-w-prose text-sm text-gray-700 dark:text-gray-300">{detail}</p>}
    </div>
  )
}

const MARKER: Record<StepState, string> = {
  done: 'border-yappr-700 bg-yappr-700 text-white dark:border-yappr-500 dark:bg-yappr-500 dark:text-gray-950',
  current: 'border-yappr-700 bg-white text-yappr-700 ring-4 ring-yappr-100 dark:border-yappr-400 dark:bg-gray-950 dark:text-yappr-400 dark:ring-yappr-950',
  upcoming: 'border-gray-300 bg-white text-gray-500 dark:border-gray-700 dark:bg-gray-950 dark:text-gray-400',
}

function stepText(step: LaunchStep, stage: ElectionStage, status: ElectionStatus): { title: string; detail: string } {
  const { join, vote } = windowsOf(status)
  switch (step) {
    case 'form':
      return { title: 'Teams form', detail: 'Anyone can start a team and invite members.' }
    case 'apply':
      return { title: 'Applications open', detail: stage.kind === 'not-open' ? formatWhen(stage.opensAtMs) : 'Teams apply to moderate.' }
    case 'elect':
      return { title: 'Election', detail: `Other teams get ${join} to apply. If one does, masternodes vote for ${vote}.` }
    case 'open':
      return { title: 'Posting opens', detail: 'As soon as a team is seated.' }
  }
}

/** The four steps from here to posting, with what is done and where the election is now. */
export function LaunchTimeline({ stage, status }: { stage: ElectionStage; status: ElectionStatus }) {
  return (
    <ol data-testid="launch-timeline" className="grid gap-4 sm:grid-cols-4 sm:gap-3">
      {launchSteps(stage).map(({ step, state }, index) => {
        const { title, detail } = stepText(step, stage, status)
        return (
          <li key={step} aria-current={state === 'current' ? 'step' : undefined} className="flex gap-3 sm:flex-col sm:gap-2">
            <div className="flex items-center self-start sm:w-full">
              <span className={cn('flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full border-2 text-xs font-bold', MARKER[state])}>
                {state === 'done' ? <><CheckIcon className="h-4 w-4" /><span className="sr-only">Done</span></> : index + 1}
              </span>
              {index < LAUNCH_STEPS.length - 1 && (
                <span aria-hidden className={cn('ml-3 hidden h-0.5 flex-1 rounded-full sm:block', state === 'done' ? 'bg-yappr-500' : 'bg-gray-200 dark:bg-gray-700')} />
              )}
            </div>
            <div className="min-w-0">
              <p className={cn('text-sm font-semibold', state === 'upcoming' ? 'text-gray-600 dark:text-gray-400' : 'text-gray-900 dark:text-gray-50')}>{title}</p>
              <p className="text-sm text-gray-500 dark:text-gray-400">{detail}</p>
            </div>
          </li>
        )
      })}
    </ol>
  )
}

const depositDash = `${formatDash(CONTEST_FUND_CREDITS)} DASH`

const START_STEPS = [
  ['Sign in', 'Use your Dash identity. A username helps people know who you are.'],
  ['Write your charter', 'Say what your team will remove and why. Moderators can only act on the reasons a charter lists.'],
  ['Invite your team', 'Share your invite link. People ask to join, and you choose who is on the team.'],
  ['Apply', `When applications open, apply with a ${depositDash} deposit. It pays for the masternode vote and is not returned.`],
] as const

/** How a leader gets from nothing to an application, in four steps. */
export function StartTeamSteps() {
  return (
    <ol data-testid="start-team-steps" className="space-y-3">
      {START_STEPS.map(([title, detail], index) => (
        <li key={title} className="flex gap-3">
          <span className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full bg-gray-100 text-xs font-bold text-gray-700 dark:bg-gray-800 dark:text-gray-200">{index + 1}</span>
          <div className="min-w-0">
            <p className="text-sm font-semibold text-gray-900 dark:text-gray-50">{title}</p>
            <p className="text-sm text-gray-600 dark:text-gray-400">{detail}</p>
          </div>
        </li>
      ))}
    </ol>
  )
}

const STANDING = {
  gathering: { label: 'Gathering members', tone: 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300' },
  contending: { label: 'Applied', tone: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300' },
  seated: { label: 'Seated', tone: 'bg-yappr-100 text-yappr-800 dark:bg-yappr-950 dark:text-yappr-300' },
  'not-seated': { label: 'Not seated', tone: 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300' },
} as const

/**
 * The teams proposed for a contract, newest first, each leading to its
 * charter. With `limit`, only that many, and a link to the rest.
 */
export function TeamList({ contract, status, limit }: { contract: ModeratedContractKey; status: ElectionStatus; limit?: number }) {
  const teams = [...status.proposals].reverse()
  if (teams.length === 0) {
    return (
      <p data-testid="team-list-empty" className="text-sm text-gray-500 dark:text-gray-400">
        {status.failures.includes('proposals') ? 'The teams could not be loaded.' : 'No team yet. Yours could be the first.'}
      </p>
    )
  }
  const shown = limit === undefined ? teams : teams.slice(0, limit)
  return (
    <div className="space-y-3">
      <ul data-testid="team-list" className="space-y-3">
        {shown.map((proposal) => {
          const standing = STANDING[proposalStanding(proposal, status)]
          return (
            <li key={proposal.id} className="relative rounded-xl border border-gray-200 p-3 transition-colors hover:bg-gray-50 dark:border-gray-800 dark:hover:bg-gray-900">
              <div className="flex items-center justify-between gap-2 text-sm">
                <span className="min-w-0 truncate">Led by <IdentityName id={proposal.leaderId} className="relative z-10" /></span>
                <span className={cn('flex-shrink-0 rounded-full px-2.5 py-0.5 text-xs font-semibold', standing.tone)}>{standing.label}</span>
              </div>
              <p className="mt-1 line-clamp-2 break-words text-sm text-gray-700 dark:text-gray-300">{proposal.description}</p>
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                {proposal.reasonIds.length} reason{proposal.reasonIds.length === 1 ? '' : 's'}
                {proposal.createdAt ? ` · proposed ${formatWhen(proposal.createdAt)}` : ''}
              </p>
              <Link href={teamsHref(contract, { proposal: proposal.id })} className="absolute inset-0 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-yappr-500">
                <span className="sr-only">Open this team&apos;s charter</span>
              </Link>
            </li>
          )
        })}
      </ul>
      {shown.length < teams.length && (
        <Link href={teamsHref(contract)} className="inline-block text-sm font-semibold text-yappr-700 hover:underline dark:text-yappr-400">
          See all {teams.length} teams
        </Link>
      )}
    </div>
  )
}
