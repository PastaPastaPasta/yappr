import { afterEach, describe, expect, it, vi } from 'vitest'
import bs58 from 'bs58'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe('optional product availability', () => {
  it('treats blank and whitespace contract ids as unavailable', async () => {
    vi.stubEnv('NEXT_PUBLIC_YAPPR_STOREFRONT_CONTRACT_ID', '  ')
    vi.stubEnv('NEXT_PUBLIC_YAPPR_BLOG_CONTRACT_ID', '')
    const { blogIsAvailable, storefrontIsAvailable } = await import('./constants')

    expect(storefrontIsAvailable()).toBe(false)
    expect(blogIsAvailable()).toBe(false)
  })

  it('fails closed without asking the SDK for product reads', async () => {
    vi.stubEnv('NEXT_PUBLIC_YAPPR_STOREFRONT_CONTRACT_ID', '')
    vi.stubEnv('NEXT_PUBLIC_YAPPR_BLOG_CONTRACT_ID', '')
    const { queryRawDocuments } = await import('./services/document-service')
    const { blogFollowService } = await import('./services/blog-follow-service')
    const { blogCommentService } = await import('./services/blog-comment-service')
    const { blogStatsService } = await import('./services/blog-stats-service')
    const { blogPostService } = await import('./services/blog-post-service')
    const { storeStatsService } = await import('./services/store-stats-service')
    const { storeService } = await import('./services/store-service')
    const { storeItemService } = await import('./services/store-item-service')
    const { storeNotificationService } = await import('./services/store-notification-service')
    const { queryDocumentBundle } = await import('./services/document-query-bundle')
    const sdkService = await import('./services/evo-sdk-service')
    const getEvoSdk = vi.spyOn(sdkService, 'getEvoSdk')

    expect(await queryRawDocuments({ dataContractId: '', documentTypeName: 'blogPost' })).toEqual([])
    expect(await queryDocumentBundle([
      { dataContractId: '', documentTypeName: 'blogPost' },
      { dataContractId: '  ', documentTypeName: 'store' },
    ])).toEqual([[], []])
    expect(await blogFollowService.getFollowedBlogs('identity')).toEqual([])
    expect(await blogFollowService.getBlogFollowers('blog')).toEqual([])
    expect(await blogFollowService.countBlogFollowers('blog')).toBe(0)
    expect(await blogCommentService.countCommentsByPost('post')).toBe(0)
    expect(await blogCommentService.countCommentsByPostBatch(['post'])).toEqual(new Map([['post', 0]]))
    expect(await blogPostService.getLatestPublishedPosts({ want: 10 })).toEqual({ posts: [], nextCursor: undefined })
    expect(await blogStatsService.mostFollowedBlogs()).toEqual([])
    expect(await storeService.getById('store')).toBeNull()
    expect(await storeItemService.getByStore('store')).toEqual({ items: [], nextCursor: undefined })
    expect(await storeStatsService.getStoreRatingSummary('store')).toEqual({
      averageRating: 0,
      reviewCount: 0,
      ratingDistribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
    })
    expect(await storeStatsService.countSellerOrders('identity', 'store')).toBe(0)
    expect(await storeNotificationService.getNotifications('identity', 0, vi.fn())).toEqual([])
    expect(getEvoSdk).not.toHaveBeenCalled()
  }, 15_000)
})

describe('optional release members', () => {
  const id = (fill: number) => bs58.encode(new Uint8Array(32).fill(fill))

  /** A release build's social cut and messaging topology, with the four optional members as given. */
  function stubRelease(members: { blocks: string; dm: string; polls: string; passkeys: string }) {
    vi.stubEnv('NEXT_PUBLIC_CONTRACT_TOPOLOGY', 'v22')
    vi.stubEnv('NEXT_PUBLIC_YAPPR_CONTRACT_ID', id(1))
    vi.stubEnv('NEXT_PUBLIC_DM_TOPOLOGY', 'v5')
    vi.stubEnv('NEXT_PUBLIC_YAPPR_DM_CONTRACT_ID', '')
    vi.stubEnv('NEXT_PUBLIC_YAPPR_BLOCKS_CONTRACT_ID', members.blocks)
    vi.stubEnv('NEXT_PUBLIC_YAPPR_DM_V5_CONTRACT_ID', members.dm)
    vi.stubEnv('NEXT_PUBLIC_POLLR_CONTRACT_ID', members.polls)
    vi.stubEnv('NEXT_PUBLIC_YAPPR_PASSKEY_VAULT_CONTRACT_ID', members.passkeys)
  }

  async function availability() {
    const constants = await import('./constants')
    const { blocksAreAvailable } = await import('./contract-topology')
    return {
      blocks: blocksAreAvailable(),
      messages: constants.messagesAreAvailable(),
      polls: constants.pollrIsConfigured(),
      passkeys: constants.passkeyVaultIsAvailable(),
    }
  }

  it('offers every feature whose contract the build names', async () => {
    stubRelease({ blocks: id(2), dm: id(3), polls: id(4), passkeys: id(5) })
    expect(await availability()).toEqual({ blocks: true, messages: true, polls: true, passkeys: true })
  })

  it.each(['', ' '])('offers none of them while their contract ids are %j', async (blank) => {
    stubRelease({ blocks: blank, dm: blank, polls: blank, passkeys: blank })
    expect(await availability()).toEqual({ blocks: false, messages: false, polls: false, passkeys: false })
  })

  it('switches each feature off on its own', async () => {
    stubRelease({ blocks: id(2), dm: '', polls: id(4), passkeys: '' })
    expect(await availability()).toEqual({ blocks: true, messages: false, polls: true, passkeys: false })
  })

  it('never falls back to the retired messaging contract on a release build, and keeps it where a build still names one', async () => {
    stubRelease({ blocks: '', dm: '', polls: '', passkeys: '' })
    const release = await import('./constants')
    expect(release.dmIsV5()).toBe(false)
    expect(release.messagesAreAvailable()).toBe(false)

    vi.resetModules()
    vi.stubEnv('NEXT_PUBLIC_YAPPR_DM_CONTRACT_ID', id(6))
    expect((await import('./constants')).messagesAreAvailable()).toBe(true)
  })

  it('keeps blocks in the social contract on the cuts that hold them there', async () => {
    vi.stubEnv('NEXT_PUBLIC_CONTRACT_TOPOLOGY', 'v2')
    vi.stubEnv('NEXT_PUBLIC_YAPPR_BLOCKS_CONTRACT_ID', '')
    const { blocksAreAvailable } = await import('./contract-topology')
    expect(blocksAreAvailable()).toBe(true)
  })

  it('reads and writes nothing for a member that is not registered', async () => {
    stubRelease({ blocks: '', dm: '', polls: '', passkeys: '' })
    const { blockService } = await import('./services/block-service')
    const sdkService = await import('./services/evo-sdk-service')
    const getEvoSdk = vi.spyOn(sdkService, 'getEvoSdk')

    expect(await blockService.isBlocked(id(7), id(8))).toBe(false)
    expect(await blockService.getUserBlocks(id(8))).toEqual([])
    expect(await blockService.getBlockFollows(id(8))).toEqual([])
    expect(await blockService.checkBlockedBatch(id(8), [id(7)])).toEqual(new Map([[id(7), false]]))
    expect((await blockService.blockUser(id(8), id(7))).success).toBe(false)
    expect((await blockService.followUserBlocks(id(8), id(7))).success).toBe(false)
    expect(getEvoSdk).not.toHaveBeenCalled()
  }, 15_000)
})

