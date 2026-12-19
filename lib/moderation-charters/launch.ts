/**
 * What the launch screens say while a contract waits for its first moderation
 * team: the clock to show, the line above it, and where the election stands on
 * its four steps. Pure, from the election's stage; the components render it.
 */
import type { ElectionStage } from './team-flow'

/** A clock to count down to, with what it is counting to. */
export interface LaunchClock {
  label: string
  untilMs: number
}

/** The clock a stage runs on, or null when no date is known (or none is needed). */
export function launchClock(stage: ElectionStage): LaunchClock | null {
  switch (stage.kind) {
    case 'not-open':
      return { label: 'Team applications open in', untilMs: stage.opensAtMs }
    case 'joining':
      return { label: 'Applications close in', untilMs: stage.joinClosesAtMs }
    case 'voting':
      return stage.votingEndsAtMs === null ? null : { label: 'Voting ends in', untilMs: stage.votingEndsAtMs }
    default:
      return null
  }
}

/** The headline of a stage that has no clock; null when nothing can be claimed. */
export function launchHeadline(stage: ElectionStage): string | null {
  switch (stage.kind) {
    case 'open':
      return 'Team applications are open'
    case 'voting':
      return 'Masternodes are voting'
    case 'deciding':
      return 'Posting opens shortly'
    case 'seated':
      return 'Posting is open'
    default:
      return null
  }
}

/** What happens when the clock runs out, or what the stage waits for. */
export function launchDetail(stage: ElectionStage, windows: { join: string; vote: string }): string | null {
  switch (stage.kind) {
    case 'not-open':
      return 'Posting opens once the first moderation team is elected. Teams can form now.'
    case 'open':
      return `The first team to apply starts a ${windows.join} window for others to apply.`
    case 'joining':
      return stage.contenders === 1
        ? 'One team has applied. If no other team applies by then, it is seated and posting opens.'
        : `${stage.contenders} teams have applied. Masternodes then vote for ${windows.vote}.`
    case 'voting':
      return `Masternodes are choosing between ${stage.contenders} teams. Posting opens when one is seated.`
    case 'deciding':
      return 'The election is over. The winning team is being seated.'
    default:
      return null
  }
}

/**
 * The clock for someone waiting to post: when Yappr launches as the election
 * stands. Before applications open that is the earliest a team can be seated,
 * a join window (`joinWindowMs`) after the opening.
 */
export function visitorClock(stage: ElectionStage, joinWindowMs: number): LaunchClock | null {
  switch (stage.kind) {
    case 'not-open':
      return { label: 'Yappr launches in as little as', untilMs: stage.opensAtMs + joinWindowMs }
    case 'joining':
      return stage.contenders === 1
        ? { label: 'Yappr launches in as little as', untilMs: stage.joinClosesAtMs }
        : { label: 'Yappr launches in', untilMs: stage.votingEndsAtMs }
    case 'voting':
      return stage.votingEndsAtMs === null ? null : { label: 'Yappr launches in', untilMs: stage.votingEndsAtMs }
    default:
      return null
  }
}

/**
 * The two dates the launch lies between while a vote may still come, or null
 * when the election has one date (or none): the earliest is a sole applicant
 * seated when the join window closes, the latest adds the vote between several.
 * Before applications open both count from a team applying as they do.
 */
export function visitorDates(stage: ElectionStage, windows: { joinMs: number; voteMs: number }): { earliestMs: number; latestMs: number } | null {
  switch (stage.kind) {
    case 'not-open':
      return { earliestMs: stage.opensAtMs + windows.joinMs, latestMs: stage.opensAtMs + windows.joinMs + windows.voteMs }
    case 'joining':
      return stage.contenders === 1 ? { earliestMs: stage.joinClosesAtMs, latestMs: stage.votingEndsAtMs } : null
    default:
      return null
  }
}

/** The visitor's headline for a stage that has no clock; null when nothing can be claimed. */
export function visitorHeadline(stage: ElectionStage): string | null {
  switch (stage.kind) {
    case 'open':
    case 'voting':
      return 'Yappr launches once its moderators are elected'
    case 'deciding':
      return 'Yappr launches any minute now'
    case 'seated':
      return 'Yappr is open'
    default:
      return null
  }
}

/** What the launch waits for, said to someone who wants to post. */
export function visitorDetail(stage: ElectionStage, windows: { join: string; vote: string }): string | null {
  switch (stage.kind) {
    case 'not-open':
      return `Posting opens when masternodes have elected the first moderation team. The earliest date is one team applying as soon as applications open; the latest is several applying and masternodes voting for ${windows.vote}.`
    case 'open':
      return `Posting opens ${windows.join} after the first moderation team applies, or after a vote if more than one does.`
    case 'joining':
      return stage.contenders === 1
        ? `One moderation team has applied. If no other does, it is seated on the earliest date; if one does, masternodes vote for ${windows.vote} first.`
        : `${stage.contenders} moderation teams have applied. Masternodes vote on them for ${windows.vote}.`
    case 'voting':
      return `Masternodes are choosing between ${stage.contenders} moderation teams.`
    case 'deciding':
      return 'The election is over. The winning team is being seated.'
    default:
      return null
  }
}

export interface CountdownParts {
  days: number
  hours: number
  minutes: number
  seconds: number
}

/** The time left, split for a days/hours/minutes/seconds clock; all zero once it has passed. */
export function countdownParts(remainingMs: number): CountdownParts {
  const total = Math.max(0, Math.floor(remainingMs / 1000))
  return { days: Math.floor(total / 86_400), hours: Math.floor((total % 86_400) / 3600), minutes: Math.floor((total % 3600) / 60), seconds: total % 60 }
}

export type StepState = 'done' | 'current' | 'upcoming'
export const LAUNCH_STEPS = ['form', 'apply', 'elect', 'open'] as const
export type LaunchStep = typeof LAUNCH_STEPS[number]

/** The step the election is on: an index into {@link LAUNCH_STEPS}, 4 once a team is seated, -1 when unknown. */
function currentStep(stage: ElectionStage): number {
  switch (stage.kind) {
    case 'not-open':
      return 0
    case 'open':
      return 1
    case 'joining':
    case 'voting':
      return 2
    case 'deciding':
      return 3
    case 'seated':
      return 4
    default:
      return -1
  }
}

/** Each of the four steps with where it stands; everything is upcoming when the stage is unknown. */
export function launchSteps(stage: ElectionStage): Array<{ step: LaunchStep; state: StepState }> {
  const current = currentStep(stage)
  return LAUNCH_STEPS.map((step, index) => ({ step, state: current < 0 || index > current ? 'upcoming' : index < current ? 'done' : 'current' }))
}
