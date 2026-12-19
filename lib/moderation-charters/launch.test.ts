import { describe, expect, it } from 'vitest'
import { countdownParts, launchClock, launchDetail, launchHeadline, launchSteps, visitorClock, visitorDates, visitorDetail, visitorHeadline } from './launch'
import type { ElectionStage } from './team-flow'

const WINDOWS = { join: '7 days', vote: '7 days' }
const states = (stage: ElectionStage) => launchSteps(stage).map((s) => s.state)

describe('the launch clock', () => {
  it('counts to the date each stage waits for', () => {
    expect(launchClock({ kind: 'not-open', opensAtMs: 5000 })).toEqual({ label: 'Team applications open in', untilMs: 5000 })
    expect(launchClock({ kind: 'joining', joinClosesAtMs: 7000, contenders: 1, votingEndsAtMs: 9000 })).toEqual({ label: 'Applications close in', untilMs: 7000 })
    expect(launchClock({ kind: 'voting', votingEndsAtMs: 9000, contenders: 2 })).toEqual({ label: 'Voting ends in', untilMs: 9000 })
  })

  it('shows no clock when no date is known', () => {
    expect(launchClock({ kind: 'open' })).toBeNull()
    expect(launchClock({ kind: 'voting', votingEndsAtMs: null, contenders: 2 })).toBeNull()
    for (const kind of ['deciding', 'seated', 'unknown'] as const) expect(launchClock({ kind })).toBeNull()
  })

  it('splits the time left and never goes below zero', () => {
    expect(countdownParts(((2 * 24 + 23) * 3600 + 4 * 60 + 5) * 1000 + 999)).toEqual({ days: 2, hours: 23, minutes: 4, seconds: 5 })
    expect(countdownParts(59_000)).toEqual({ days: 0, hours: 0, minutes: 0, seconds: 59 })
    expect(countdownParts(0)).toEqual({ days: 0, hours: 0, minutes: 0, seconds: 0 })
    expect(countdownParts(-5000)).toEqual({ days: 0, hours: 0, minutes: 0, seconds: 0 })
  })
})

describe('the launch headline and detail', () => {
  it('names the stages that have no clock', () => {
    expect(launchHeadline({ kind: 'open' })).toBe('Team applications are open')
    expect(launchHeadline({ kind: 'voting', votingEndsAtMs: null, contenders: 2 })).toBe('Masternodes are voting')
    expect(launchHeadline({ kind: 'deciding' })).toBe('Posting opens shortly')
    expect(launchHeadline({ kind: 'unknown' })).toBeNull()
  })

  it('says what a sole applicant and a contested election lead to', () => {
    expect(launchDetail({ kind: 'joining', joinClosesAtMs: 1, contenders: 1, votingEndsAtMs: 2 }, WINDOWS)).toMatch(/it is seated and posting opens/)
    expect(launchDetail({ kind: 'joining', joinClosesAtMs: 1, contenders: 3, votingEndsAtMs: 2 }, WINDOWS)).toBe('3 teams have applied. Masternodes then vote for 7 days.')
    expect(launchDetail({ kind: 'open' }, WINDOWS)).toMatch(/starts a 7 days window/)
    expect(launchDetail({ kind: 'unknown' }, WINDOWS)).toBeNull()
  })
})

describe('the four launch steps', () => {
  it('marks what is done, where the election is and what is to come', () => {
    expect(states({ kind: 'not-open', opensAtMs: 1 })).toEqual(['current', 'upcoming', 'upcoming', 'upcoming'])
    expect(states({ kind: 'open' })).toEqual(['done', 'current', 'upcoming', 'upcoming'])
    expect(states({ kind: 'joining', joinClosesAtMs: 1, contenders: 1, votingEndsAtMs: 2 })).toEqual(['done', 'done', 'current', 'upcoming'])
    expect(states({ kind: 'voting', votingEndsAtMs: 2, contenders: 2 })).toEqual(['done', 'done', 'current', 'upcoming'])
    expect(states({ kind: 'deciding' })).toEqual(['done', 'done', 'done', 'current'])
    expect(states({ kind: 'seated' })).toEqual(['done', 'done', 'done', 'done'])
  })

  it('claims nothing when the stage is unknown', () => {
    expect(states({ kind: 'unknown' })).toEqual(['upcoming', 'upcoming', 'upcoming', 'upcoming'])
  })
})

describe('the launch as a visitor reads it', () => {
  const JOIN = 1000

  it('counts to when posting opens: the earliest date before applications, else the close or the end of the vote', () => {
    expect(visitorClock({ kind: 'not-open', opensAtMs: 5000 }, JOIN)).toEqual({ label: 'Yappr launches in as little as', untilMs: 6000 })
    expect(visitorClock({ kind: 'joining', joinClosesAtMs: 7000, contenders: 1, votingEndsAtMs: 9000 }, JOIN)).toEqual({ label: 'Yappr launches in as little as', untilMs: 7000 })
    expect(visitorClock({ kind: 'joining', joinClosesAtMs: 7000, contenders: 2, votingEndsAtMs: 9000 }, JOIN)).toEqual({ label: 'Yappr launches in', untilMs: 9000 })
    expect(visitorClock({ kind: 'voting', votingEndsAtMs: 9000, contenders: 2 }, JOIN)).toEqual({ label: 'Yappr launches in', untilMs: 9000 })
  })

  it('gives the earliest and the latest date while a vote may still come, and one date after', () => {
    const windows = { joinMs: JOIN, voteMs: 2000 }
    expect(visitorDates({ kind: 'not-open', opensAtMs: 5000 }, windows)).toEqual({ earliestMs: 6000, latestMs: 8000 })
    expect(visitorDates({ kind: 'joining', joinClosesAtMs: 7000, contenders: 1, votingEndsAtMs: 9000 }, windows)).toEqual({ earliestMs: 7000, latestMs: 9000 })
    expect(visitorDates({ kind: 'joining', joinClosesAtMs: 7000, contenders: 2, votingEndsAtMs: 9000 }, windows)).toBeNull()
    for (const stage of [{ kind: 'open' }, { kind: 'voting', votingEndsAtMs: 9000, contenders: 2 }, { kind: 'deciding' }, { kind: 'seated' }] as ElectionStage[]) {
      expect(visitorDates(stage, windows)).toBeNull()
    }
  })

  it('has a headline wherever it has no clock', () => {
    const noClock: ElectionStage[] = [{ kind: 'open' }, { kind: 'voting', votingEndsAtMs: null, contenders: 2 }, { kind: 'deciding' }, { kind: 'seated' }]
    for (const stage of noClock) {
      expect(visitorClock(stage, JOIN)).toBeNull()
      expect(visitorHeadline(stage)).not.toBeNull()
    }
    expect(visitorClock({ kind: 'unknown' }, JOIN)).toBeNull()
    expect(visitorHeadline({ kind: 'unknown' })).toBeNull()
  })

  it('says what the launch waits for', () => {
    expect(visitorDetail({ kind: 'not-open', opensAtMs: 5000 }, WINDOWS)).toContain('the latest is several applying and masternodes voting for 7 days')
    expect(visitorDetail({ kind: 'joining', joinClosesAtMs: 7000, contenders: 1, votingEndsAtMs: 9000 }, WINDOWS)).toContain('if one does, masternodes vote for 7 days first')
    expect(visitorDetail({ kind: 'joining', joinClosesAtMs: 7000, contenders: 3, votingEndsAtMs: 9000 }, WINDOWS)).toContain('3 moderation teams have applied')
    expect(visitorDetail({ kind: 'seated' }, WINDOWS)).toBeNull()
  })
})
