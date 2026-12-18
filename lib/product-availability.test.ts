import { afterEach, describe, expect, it, vi } from 'vitest'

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
