import { beforeEach, describe, expect, it, vi } from 'vitest'

const { ranked, banned } = vi.hoisted(() => ({ ranked: vi.fn(), banned: { supported: false, bannedAmong: vi.fn() } }))
vi.mock('./evo-sdk-service', () => ({ getEvoSdk: async () => ({ documents: { ranked } }) }))
vi.mock('./banned-tag-service', () => ({ bannedAmong: banned.bannedAmong }))
vi.mock('./state-transition-service', () => ({ stateTransitionService: {} }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }))
vi.mock('../contract-topology', async (importOriginal) => ({
  ...await importOriginal<typeof import('../contract-topology')>(),
  prefixRankingsAvailable: () => true,
  windowedRankingsAvailable: () => true,
  tagsCanBeBanned: () => banned.supported,
}))

beforeEach(() => {
  // A new module gives each test its own trending cache.
  vi.resetModules()
  ranked.mockReset()
  banned.supported = false
  banned.bannedAmong.mockReset().mockResolvedValue([])
})

describe('trending hashtags', () => {
  it('does not cache a failed ranked read as "no trending tags"', async () => {
    const { hashtagService } = await import('./hashtag-service')
    ranked.mockRejectedValueOnce(new Error('Quorum not found'))
    expect(await hashtagService.getTrendingHashtags()).toEqual([])

    ranked.mockResolvedValueOnce({ entries: [{ groupValue: 'dash', value: BigInt(7) }] })
    expect(await hashtagService.getTrendingHashtags()).toEqual([{ hashtag: 'dash', postCount: 7 }])
    expect(ranked).toHaveBeenCalledTimes(2)
  })

  it('caches a genuine ranking for the window', async () => {
    const { hashtagService } = await import('./hashtag-service')
    ranked.mockResolvedValue({ entries: [{ groupValue: 'dash', value: BigInt(7) }] })
    await hashtagService.getTrendingHashtags()
    expect(await hashtagService.getTrendingHashtags()).toEqual([{ hashtag: 'dash', postCount: 7 }])
    expect(ranked).toHaveBeenCalledTimes(1)
  })

  it('does not answer a longer ranking from a shorter cached one', async () => {
    const { hashtagService } = await import('./hashtag-service')
    ranked.mockResolvedValue({ entries: [{ groupValue: 'dash', value: BigInt(7) }] })
    await hashtagService.getTrendingHashtags({ limit: 12 })
    // Search asks for 50: the cached top 12 cannot answer that.
    await hashtagService.getTrendingHashtags({ limit: 50 })
    expect(ranked).toHaveBeenCalledTimes(2)
    expect(ranked.mock.calls[1][0].limit).toBe(50)
    // ...but the top 50 answers a later top 12.
    await hashtagService.getTrendingHashtags({ limit: 12 })
    expect(ranked).toHaveBeenCalledTimes(2)
  })

  it('shares one ranked read between the sidebar and the explore page asking together', async () => {
    const { hashtagService } = await import('./hashtag-service')
    ranked.mockResolvedValue({ entries: [{ groupValue: 'dash', value: BigInt(7) }] })
    const [sidebar, explore] = await Promise.all([hashtagService.getTrendingHashtags(), hashtagService.getTrendingHashtags()])
    expect(sidebar).toEqual([{ hashtag: 'dash', postCount: 7 }])
    expect(explore).toEqual(sidebar)
    expect(ranked).toHaveBeenCalledTimes(1)
    // A different window is its own read.
    await hashtagService.getTrendingHashtags({ window: 'today' })
    expect(ranked).toHaveBeenCalledTimes(2)
  })
})

describe('trending hashtags where the moderators ban tags (social v21)', () => {
  const twoTags = { entries: [{ groupValue: 'spam', value: BigInt(9) }, { groupValue: 'dash', value: BigInt(7) }] }

  it('leaves a banned tag out of the ranking, whose likes still count it', async () => {
    banned.supported = true
    banned.bannedAmong.mockResolvedValue([{ tag: 'spam' }])
    const { hashtagService } = await import('./hashtag-service')
    ranked.mockResolvedValue(twoTags)
    expect(await hashtagService.getTrendingHashtags()).toEqual([{ hashtag: 'dash', postCount: 7 }])
    expect(banned.bannedAmong).toHaveBeenCalledExactlyOnceWith(['spam', 'dash'])
  })

  it('lists the ranking as it is when the table cannot be read', async () => {
    banned.supported = true
    banned.bannedAmong.mockRejectedValue(new Error('DAPI unavailable'))
    const { hashtagService } = await import('./hashtag-service')
    ranked.mockResolvedValue(twoTags)
    expect((await hashtagService.getTrendingHashtags()).map((trend) => trend.hashtag)).toEqual(['spam', 'dash'])
  })

  it('reads the ranking and the bans again once the cached lists are forgotten', async () => {
    banned.supported = true
    const { hashtagService } = await import('./hashtag-service')
    ranked.mockResolvedValue(twoTags)
    expect((await hashtagService.getTrendingHashtags()).map((trend) => trend.hashtag)).toEqual(['spam', 'dash'])
    // A moderator bans #spam in this session: the cached ranking would keep listing it.
    banned.bannedAmong.mockResolvedValue([{ tag: 'spam' }])
    expect((await hashtagService.getTrendingHashtags()).map((trend) => trend.hashtag)).toEqual(['spam', 'dash'])
    hashtagService.forgetTrending()
    expect((await hashtagService.getTrendingHashtags()).map((trend) => trend.hashtag)).toEqual(['dash'])
    expect(ranked).toHaveBeenCalledTimes(2)
  })

  it('reads no table where the cut keeps none', async () => {
    const { hashtagService } = await import('./hashtag-service')
    ranked.mockResolvedValue(twoTags)
    expect((await hashtagService.getTrendingHashtags()).map((trend) => trend.hashtag)).toEqual(['spam', 'dash'])
    expect(banned.bannedAmong).not.toHaveBeenCalled()
  })
})
