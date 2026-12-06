import { describe, expect, it, vi } from 'vitest'

const topology = vi.hoisted(() => ({ mentions: null as { field: string; max: number; isArray: boolean } | null }))

vi.mock('@/lib/contract-topology', async (load) => ({
  ...await load<object>(),
  inlineMentions: () => topology.mentions,
}))

const { platformInfo } = await import('../../src/dto/capabilities')

describe('capabilities.mentionsPerPost', () => {
  it("is the post's mention list cap where mentions are a list (social v15+)", () => {
    topology.mentions = { field: 'mentionedUserIds', max: 8, isArray: true }
    expect(platformInfo().capabilities.mentionsPerPost).toBe(8)
  })

  it('is null where a post notifies one mention (v10 to v14) or every one (v2/v9)', () => {
    topology.mentions = { field: 'mentionedUserId', max: 1, isArray: false }
    expect(platformInfo().capabilities.mentionsPerPost).toBeNull()
    topology.mentions = null
    expect(platformInfo().capabilities.mentionsPerPost).toBeNull()
  })
})
