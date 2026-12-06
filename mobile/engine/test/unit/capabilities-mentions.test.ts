import { describe, expect, it } from 'vitest'

import { inlineMentions } from '@/lib/contract-topology'

import { platformInfo } from '../../src/dto/capabilities'

describe('capabilities.mentionsPerPost', () => {
  it("is the post's mention list cap where mentions are a list, and null otherwise (web mentionLimitHint)", () => {
    const mentions = inlineMentions()
    const { mentionsPerPost } = platformInfo().capabilities
    expect(mentionsPerPost).toBe(mentions?.isArray ? mentions.max : null)
    if (mentionsPerPost !== null) expect(mentionsPerPost).toBeGreaterThan(0)
  })
})
