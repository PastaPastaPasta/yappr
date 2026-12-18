import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { categorizeError } from '@/lib/error-utils'
import { RpcError } from '../../src/protocol/envelope'
import { BUILD_DEFECT_MESSAGE, NOT_DISTINCT_MESSAGE, TOO_YOUNG_MESSAGE, classify, ticketStateFor } from '../../src/writes/classify'
import type { EngineErrorCode } from '../../src/writes/types'
import fixture from '../fixtures/error-vectors.json'

interface Vector {
  name: string
  error: { message: string; name?: string; code?: number }
  expect: { code: EngineErrorCode; consensusCode: number | null; outcome: string; retryable: boolean; state: string; userMessage: string }
}

const vectors = fixture.vectors as Vector[]

/** An Error for prose-only vectors; an SDK-shaped error (WasmSdkError fields) when the vector carries a numeric code. */
function toError(error: Vector['error']): unknown {
  if (error.code === undefined) return new Error(error.message)
  return { name: error.name ?? 'Protocol', message: error.message, code: error.code, kind: 0, isRetriable: false }
}

/** Every code classify() can produce from an SDK or lib error (ENGINE.md §7.3 stages 1 and 2). */
const CLASSIFY_CODES: EngineErrorCode[] = [
  'MODERATION_BARRED', 'MODERATION_NOT_SEATED', 'TOO_LONG', 'RULE_VIOLATION', 'PARENT_TOO_YOUNG',
  'FEE_SHARE_MISMATCH', 'EXPIRED', 'CONTEST', 'FEE_CHANGED', 'NONCE_CONFLICT', 'NOT_RECORDED',
  'PENDING_WRITE', 'STORAGE', 'APP_OUTDATED', 'BUILD_DEFECT', 'IMMUTABLE', 'TARGET_GONE', 'NOT_OWNER', 'STALE',
  'DUPLICATE', 'RATE_LIMITED', 'TIMEOUT', 'NETWORK', 'NO_KEY', 'UNKNOWN', 'INSUFFICIENT_CREDITS', 'KEY_REVOKED',
]

describe('classify() against the error vectors', () => {
  it.each(vectors.map(vector => [vector.name, vector] as const))('%s', (_name, vector) => {
    const error = toError(vector.error)
    const data = classify(error)
    expect(data).toEqual({
      code: vector.expect.code,
      consensusCode: vector.expect.consensusCode,
      outcome: vector.expect.outcome,
      retryable: vector.expect.retryable,
      userMessage: vector.expect.userMessage,
    })
    expect(ticketStateFor(data)).toBe(vector.expect.state)
    // Same branch as web: the message is categorizeError's, verbatim.
    expect(data.userMessage).toBe(categorizeError(error))
  })

  it('covers every code classify() can produce', () => {
    const covered = new Map<string, number>()
    for (const vector of vectors) covered.set(vector.expect.code, (covered.get(vector.expect.code) ?? 0) + 1)
    expect(CLASSIFY_CODES.filter(code => !covered.has(code))).toEqual([])
    // The coverage table for the PR: code → vector count.
    const dir = process.env.EVIDENCE_DIR
    if (dir) {
      mkdirSync(dir, { recursive: true })
      const rows = CLASSIFY_CODES.map(code => `| ${code} | ${covered.get(code) ?? 0} |`)
      writeFileSync(path.join(dir, 'classify-coverage.md'), ['| code | vectors |', '| --- | --- |', ...rows, ''].join('\n'))
    }
  })

  it('pins the categorizeError strings that stand in for lib\'s module-private predicates', () => {
    expect(categorizeError(new Error('Document type "follow" property "followingId" must differ from "$ownerId", but the two values are equal'))).toBe(NOT_DISTINCT_MESSAGE)
    expect(categorizeError({ code: 40142, message: 'refused' })).toBe(TOO_YOUNG_MESSAGE)
    expect(categorizeError(new Error('VotePoll V1 does not allow the vote choice Lock'))).toBe(BUILD_DEFECT_MESSAGE)
  })
})

describe('classify() for engine errors', () => {
  it('ends a post with a banned tag as refused before anything was signed, whatever the tag spells', () => {
    for (const tag of ['spam', 'timeout', 'connection']) {
      const refusal = Object.assign(new Error(`The moderators have banned the tag #${tag}. Remove it to post.`), { name: 'BannedTagsError' })
      const data = classify(refusal)
      expect(data).toEqual({ code: 'RULE_VIOLATION', consensusCode: null, outcome: 'local', retryable: false, userMessage: refusal.message })
      expect(ticketStateFor(data)).toBe('failed')
    }
  })

  it('passes the engine\'s own codes through as local, with their own message', () => {
    expect(classify(new RpcError('The post you replied to is not confirmed yet', 'PARENT_UNCONFIRMED'))).toEqual({
      code: 'PARENT_UNCONFIRMED',
      consensusCode: null,
      outcome: 'local',
      retryable: false,
      userMessage: 'The post you replied to is not confirmed yet',
    })
  })

  it('reads an engine read failure (readFailure\'s NETWORK) as NETWORK, whatever its message', () => {
    expect(classify(new RpcError('This post could not be read. Try again.', 'NETWORK'))).toMatchObject({ code: 'NETWORK', outcome: 'not-sent', retryable: true })
  })

  it('does not read an unknown string code as an engine code', () => {
    expect(classify({ code: 'ECONNRESET', message: 'socket hang up' }).code).toBe('UNKNOWN')
  })

  it('survives a freed wasm error whose getters throw', () => {
    const freed = Object.defineProperty({ message: 'wait timed out' }, 'code', { get: () => { throw new Error('null pointer passed to rust') } })
    expect(classify(freed).code).toBe('TIMEOUT')
  })
})

describe('classify() for the v18 moderation refusals', () => {
  const laneRefusal = 'A document of type "post" breaks its propertyConstraints rule "restrictedLane": live must be 2 while the author is restricted'

  it('reads the restricted-lane refusal (10422) as a retryable change of standing, not a rule violation', () => {
    for (const error of [new Error(laneRefusal), { name: 'Protocol', message: laneRefusal, code: 10422, kind: 0, isRetriable: false }]) {
      const data = classify(error, 'post.publish')
      expect(data).toMatchObject({ code: 'STANDING_CHANGED', outcome: 'refused', retryable: true })
      expect(ticketStateFor(data)).toBe('failed')
    }
  })

  it('keeps every other 10422 rule a rule violation', () => {
    expect(classify(new Error('A document of type "post" breaks its propertyConstraints rule "notEmpty": x'))).toMatchObject({ code: 'RULE_VIOLATION', retryable: false })
    expect(classify({ name: 'Protocol', message: 'refused', code: 10422, kind: 0, isRetriable: false }).code).toBe('RULE_VIOLATION')
  })

  it.each([
    ['a moderator delete (41115)', 41115],
    ['a non-moderator\'s moderator action (41101)', 41101],
    ['a field moderators cannot change (41123)', 41123],
  ])('reads %s as moderator-only, refused, not retryable', (_name, code) => {
    const data = classify({ name: 'Protocol', message: 'refused', code, kind: 0, isRetriable: false })
    expect(data).toMatchObject({ code: 'MODERATOR_ONLY', consensusCode: code, outcome: 'refused', retryable: false })
    expect(ticketStateFor(data)).toBe('failed')
  })

  it('reads a replace that dropped a moderator field (41124) as a client defect', () => {
    expect(classify({ name: 'Protocol', message: 'refused', code: 41124, kind: 0, isRetriable: false }))
      .toMatchObject({ code: 'BUILD_DEFECT', outcome: 'refused', retryable: false })
  })

  it('still reads a ban or suspension as the barred account, though v18 issues neither', () => {
    expect(classify({ name: 'Protocol', message: 'refused', code: 41107, kind: 0, isRetriable: false }).code).toBe('MODERATION_BARRED')
  })
})

describe('classify() names what failed', () => {
  const stalled = new Error('wait_for_state_transition_result timed out')

  it('reports a message that could not be sent as a message, not a post', () => {
    expect(classify(stalled, 'dm.send')).toMatchObject({ code: 'TIMEOUT', userMessage: `Failed to send message: ${stalled.message}` })
    expect(classify(stalled, 'dm.group').userMessage).toBe(`Failed to update group: ${stalled.message}`)
  })

  it('names each other write by what it was', () => {
    expect(classify(stalled, 'like').userMessage).toBe(`Failed to like post: ${stalled.message}`)
    expect(classify(stalled, 'follow').userMessage).toBe(`Failed to follow: ${stalled.message}`)
    expect(classify(stalled, 'block').userMessage).toBe(`Failed to block: ${stalled.message}`)
    expect(classify(stalled, 'profile.update').userMessage).toBe(`Failed to update profile: ${stalled.message}`)
    expect(classify(stalled, 'report').userMessage).toBe(`Failed to send report: ${stalled.message}`)
  })

  it('keeps a post on the web\'s wording, and the code the same whatever the write', () => {
    expect(classify(stalled, 'post.publish').userMessage).toBe(`Failed to create post: ${stalled.message}`)
    expect(classify(stalled).userMessage).toBe(`Failed to create post: ${stalled.message}`)
    // Only the generic fallback names the action: a specific branch reads the same for a message.
    const offline = new Error('Network request failed')
    expect(classify(offline, 'dm.send').userMessage).toBe(classify(offline, 'post.publish').userMessage)
  })
})
