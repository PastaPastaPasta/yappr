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

  it('does not cache, or share, a read that was under way when the cached lists were forgotten', async () => {
    banned.supported = true
    const { hashtagService } = await import('./hashtag-service')
    ranked.mockResolvedValue(twoTags)
    // The first read has its ranking and is waiting on the table when a moderator bans #spam.
    let answerBans: (rows: { tag: string }[]) => void = () => undefined
    banned.bannedAmong.mockReturnValueOnce(new Promise((resolve) => { answerBans = resolve }))
    const underWay = hashtagService.getTrendingHashtags()
    await vi.waitFor(() => expect(banned.bannedAmong).toHaveBeenCalledTimes(1))
    hashtagService.forgetTrending()
    banned.bannedAmong.mockResolvedValue([{ tag: 'spam' }])
    // A request made after the ban starts its own read instead of joining the earlier one.
    expect((await hashtagService.getTrendingHashtags()).map((trend) => trend.hashtag)).toEqual(['dash'])
    answerBans([])
    expect((await underWay).map((trend) => trend.hashtag)).toEqual(['spam', 'dash'])
    // The earlier read finished last and did not write over the ranking read after the ban.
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
