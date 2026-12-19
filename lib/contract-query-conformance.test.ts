/**
 * Query → index conformance: every document read the client sends on the
 * release cut must be one Drive (platform v5.0.0-rc.3, protocol 14) serves
 * through an index of the committed contract. It fails whenever a client
 * query shape has no such index.
 *
 * How: the real services run in node against a fake SDK
 * (`contract-query-conformance/capture-sdk.ts`) that records every
 * `documents.query/count/ranked/average/composite/get` request and answers
 * empty. The fake is installed on the real `evoSdkService.getSdk()`, the seam
 * every `getEvoSdk()` call goes through (a `vi.mock` of the module is not
 * enough: concurrent first `import()`s of a mocked module inside the services
 * can resolve the real one). Each recorded request is then judged by the port
 * of Drive's index selection in `contract-query-conformance/query-index-model.ts`
 * (proved reads, as the SDK always sends them) against:
 *
 *   social      contracts/yappr-social-contract-v20.json  NEXT_PUBLIC_CONTRACT_TOPOLOGY=v20
 *   blog        contracts/yappr-blog-contract-v11.json        NEXT_PUBLIC_BLOG_TOPOLOGY=v11
 *   storefront  contracts/yappr-storefront-contract-v12.json  NEXT_PUBLIC_STOREFRONT_TOPOLOGY=v12
 *   pollr       contracts/pollr-contract.json             NEXT_PUBLIC_POLLR_TOPOLOGY=v8
 *   blocks      contracts/yappr-blocks-contract.json
 *   DM v5       contracts/yappr-dm-contract-v5.json       NEXT_PUBLIC_DM_TOPOLOGY=v5
 *
 * Requests to any other contract (DPNS, DashPay, the profile contract, token
 * history, key exchange, moderation charters) are not judged.
 *
 * Readers driven (the list in `readers()` below):
 *   post-service      getTimeline (+cursor), getUserPosts (+forDisplay), getPostById,
 *                     getPostsByIds, getPostsByIdsForDisplay, countUserPosts, countAllPosts, countPostsSince,
 *                     getPostsByHashtag, countPostsByHashtag, getQuotePosts (post/reply),
 *                     countQuotes, countQuotesForPosts, getOwnQuotes, getAuthorPostCounts,
 *                     getTopPostsByLikes, getFollowingFeed, getBatchPostStats,
 *                     fetchPostsOrReplies, enrichPostsBatch; post-stats-helpers
 *                     fetchBatchUserInteractions; document-service
 *                     queryPostsByOwnersSince, queryPostsSince
 *   reply-service     getReplies, getUserReplies, getRepliesToMyContent (notification
 *                     windows), getNestedReplies, countReplies (post/reply),
 *                     countRepliesForPosts (post/reply), getReplyById, getRepliesByIds
 *   like-service      isLiked, getPostLikes, getUserLikedPostIds, countLikes,
 *                     countLikesForPosts (post and reply targets), getRecentTargetLikeCounts
 *                     (post/reply), getLikersOf
 *   follow-service    isFollowing, getFollowers, listFollowers, getRecentFollowers,
 *                     getFollowing, countFollowers, countFollowing, countFollowersBatch,
 *                     countFollowingBatch
 *   bookmark-service  isBookmarked, getUserBookmarks, getUserBookmarksForPosts
 *   mention-service   getPostsMentioningUser
 *   hashtag-service   getPostCountByHashtag, getTrendingHashtags
 *   notification-service  getNewFollowers, getLikeNotifications, getRepostNotifications,
 *                     getQuoteNotifications, getReplyNotifications, getNewMentions,
 *                     getPrivateFeedNotifications, getBlogPostNotifications,
 *                     getBlogCommentNotifications, getStoreNotifications
 *   report-service    getOwnReport (post/reply/profile), listView (open/open+cursor/status/moderatedBy),
 *                     listForTarget (post/profile)
 *   block-service     getBlock, getUserBlocks, getBloomFilter, getBloomFiltersBatch,
 *                     getBlockFollows, checkBlockedBatch, getBlockSourcesBatch
 *   ranked-likes      topLikedPosts (all/today; hashtag all/today; author), topHashtagsByLikes
 *                     (all/today), topCreatorsByLikes (all/today), mostFollowedUsers,
 *                     topAuthorsByPostCount
 *   social-stats      loadUserStats, loadEngagementCounts (post/reply)
 *   feeds             loadCompositeFeedPage (timeline page, explicit ids, replies),
 *                     loadForYouFeed, loadPostEnrichment, fetchReplyParents,
 *                     provenAbsent (post/reply), loadHomepage
 *   private feed      private-feed-reads fetchFeeds, fetchFeed, fetchLatestKeyGeneration,
 *                     fetchRekeys, fetchMembers, fetchGrant, fetchNewestGrant,
 *                     fetchGrantsHeldBy, fetchGrantsTo, fetchFollowRequest,
 *                     fetchFollowRequestsTo; privateFeedService getPrivateFollowers,
 *                     getOverview; privateFeedFollowerService
 *                     getAccessStatus
 *   blog              blog-post-service getLatestPosts, getPostsByBlog, getPostsByBlogs,
 *                     getPostBySlug, getPost, getRecentPosts; blog-service getBlog,
 *                     getBlogsByOwner, getBlogTimelinePage, getNewestBlogs;
 *                     blog-comment-service getCommentsByPost, countCommentsByPost,
 *                     countCommentsByPostBatch, getCommentsOnMyPosts; blog-follow-service
 *                     isFollowingBlog, getFollowedBlogs, getBlogFollowers,
 *                     countBlogFollowers; blog-stats mostFollowedBlogs, trendingBlogs,
 *                     mostDiscussedPosts
 *   storefront        store-service getByOwner, getById, getNewestActiveStores,
 *                     getNewestActiveStoresInCategory, hasStore; store-item-service getById,
 *                     getManyFresh, getManyOrThrow, getByStore (all/active), getAllByStore;
 *                     shipping-zone getByStore; store-order getBuyerOrders,
 *                     getSellerOrders, getStoreOrders; store-review getStoreReviews,
 *                     getOrderReviews; item-review getItemReviews; item-deliverable
 *                     getForItems; order-delivery getForOrders, getForBuyer;
 *                     saved-address getForUser; order-status getLatestStatuses,
 *                     getLatestStatus; store-stats getStoreRatingSummary(ies),
 *                     getItemRatingSummary, getItemReviewCounts, topRatedStores,
 *                     mostOrderedStores, topStoreCategories, topItemsInStore,
 *                     loadBuyerOrdersComposite, countSellerOrders;
 *                     store-notification getNotifications (a buyer; and a seller
 *                     who owns a store, with cached and new items and review
 *                     pages that run on past a full page, so the seller
 *                     sources and their continuations are judged too)
 *   pollr             pollr-poll-service getPoll, countBallots; pollr-vote-service
 *                     getBallotState, getMyBallot, getTally
 *   DM v5             SdkDmChain messagesByTags, invitesSince, invitesNewestFirst,
 *                     groupDocs, selfState
 *
 * Not driven, with the reason:
 *   - every write path (create/replace/delete, and the reads a write makes to
 *     check itself): writes are not index reads.
 *   - readers v17 gates off, which would read doctypes v17 does not have:
 *     repost-service (v17 reposts are quote posts: `repostsAreQuotes()`; its
 *     callers, e.g. enrich-posts, load-following-feed, post-stats-helpers and
 *     social-stats, check `repostIndexFor`/`repostsAreQuotes` first and are
 *     driven), hashtag-service getHashtagForPost/getHashtagsForPost/
 *     getPostIdsByHashtag/getRecentHashtags and mention-service getMentionForPost/
 *     getMentionsForPost (`postHashtag`/`postMention`; v17 tags and mentions are
 *     inline, `hashtagsAreInline()`/`mentionsAreInline()`), report-service
 *     listRecent (only reached when `!reportsAreResolved()`),
 *     likeService.getLikesOnMyPosts (v17 likes carry no author-time index; the
 *     like notifications read getRecentTargetLikeCounts and getLikersOf).
 *   - followService.getFollowStatusBatch, blogFollowService.getFollowStatusBatch:
 *     they reuse getFollowing / getFollowedBlogIds (driven, deduplicated).
 *   - moderation-service / moderation-election-service: they read moderation
 *     state through `sdk.contracts.*`, not document queries; the document reads
 *     they make are `$id` primary-key reads.
 *   - unified-profile-service, dpns-service, dashpay-contacts-service,
 *     identity-service, identity-batch, key-exchange-service,
 *     messaging-key-service: they read the profile, DPNS, DashPay and
 *     key-exchange contracts, which
 *     this spec does not judge (their composite sub-queries on judged contracts,
 *     e.g. loadUserStats's counts, are judged).
 *   - direct-message-service (DM v3/v4) and the DM v5 engine above SdkDmChain:
 *     the release reads DM v5 only through SdkDmChain, driven directly.
 *   - private-feed key recovery, catch-up, renewal and the follower move
 *     (catchUp, recover*, sync*, renewPrivateFeed, runMove): they read through
 *     the private-feed-reads functions driven above, behind decrypted key state
 *     the node harness cannot hold.
 *   - cart-service: it reads items through store-item-service (getManyOrThrow
 *     and `$id ==` reads, driven).
 *   - load-following-feed: drives followService.getFollowing and
 *     postService.getFollowingFeed (both driven) behind DOM callbacks.
 *   - fallback paths taken only when a primary read throws or answers an
 *     unexpected shape (per-id count fallbacks, scans after a refused ranked
 *     read): the fake answers every read successfully and empty, so only the
 *     primary shapes are captured. Reads that follow only a non-empty answer
 *     (keyset second pages such as getPostLikes' `$ownerId > last`,
 *     getLikersOf's full-page branch, loadHomepage's second wave) are not
 *     captured either; readers that need documents to go further are driven
 *     with sample posts instead (enrichPostsBatch, loadPostEnrichment,
 *     fetchReplyParents, the replies page), or with fixture documents the
 *     fake answers (`capture.answerWith`: the seller's store notifications).
 *   - model limits (see query-index-model.ts): a composite sub-query's walk
 *     direction agreeing with its page's, merged-proof path checks,
 *     integerRange, having, sums and range averages are not judged.
 */

import bs58 from 'bs58'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createCaptureSdk, type CapturedRequest, type CaptureResponder, type DocumentsRead } from './contract-query-conformance/capture-sdk'
import {
  checkAverageQuery,
  checkCompositePage,
  checkCompositeSubQuery,
  checkCountQuery,
  checkDocumentsQuery,
  checkRankedQuery,
  parseContract,
  type ModelContract,
  type Verdict,
} from './contract-query-conformance/query-index-model'
import type { Post } from '@/lib/types'
import type { Poll } from '@/lib/services/pollr-poll-service'
import socialV16 from '@/contracts/yappr-social-contract-v16.json'
import socialV17 from '@/contracts/yappr-social-contract-v17.json'
import socialV18 from '@/contracts/yappr-social-contract-v18.json'
import socialV19 from '@/contracts/yappr-social-contract-v19.json'
import socialV20 from '@/contracts/yappr-social-contract-v20.json'
import socialV21 from '@/contracts/yappr-social-contract-v21.json'
import socialV22 from '@/contracts/yappr-social-contract-v22.json'
import blogV11 from '@/contracts/yappr-blog-contract-v11.json'
import storefrontV12 from '@/contracts/yappr-storefront-contract-v12.json'
import blogV10 from '@/contracts/yappr-blog-contract-v10.json'
import storefrontV11 from '@/contracts/yappr-storefront-contract-v11.json'
import { HIDE_MODERATION_QUERIES, expandQueries } from '../scripts/hide-moderation-queries.mjs'
import blogContract from '@/contracts/yappr-blog-contract.json'
import storefrontContract from '@/contracts/yappr-storefront-contract.json'
import pollrContract from '@/contracts/pollr-contract.json'
import blocksContract from '@/contracts/yappr-blocks-contract.json'
import dmV5Contract from '@/contracts/yappr-dm-contract-v5.json'

const capture = createCaptureSdk()

vi.mock('@/lib/logger', () => ({ logger: capture.logger }))

/** A 32-byte identifier filled with `n`, as base58. */
const ident = (n: number) => bs58.encode(new Uint8Array(32).fill(n))

const CONTRACT_IDS = {
  social: ident(1),
  blog: ident(2),
  storefront: ident(3),
  pollr: ident(4),
  blocks: ident(5),
  dmV5: ident(6),
} as const

type ContractKey = keyof typeof CONTRACT_IDS

type Models = Record<ContractKey, ModelContract>

const SHARED_MODELS = {
  pollr: parseContract(pollrContract),
  blocks: parseContract(blocksContract),
  dmV5: parseContract(dmV5Contract),
}

/** The release sets the client's reads are judged on, with the topology env each selects. */
const RELEASE_SETS: readonly { name: string; env: Record<string, string>; models: Models }[] = [
  {
    name: 'the v17 release cut',
    env: { NEXT_PUBLIC_CONTRACT_TOPOLOGY: 'v17', NEXT_PUBLIC_BLOG_TOPOLOGY: 'v9', NEXT_PUBLIC_STOREFRONT_TOPOLOGY: 'v10' },
    models: { social: parseContract(socialV17), blog: parseContract(blogContract), storefront: parseContract(storefrontContract), ...SHARED_MODELS },
  },
  {
    name: 'the v19 release cut',
    env: { NEXT_PUBLIC_CONTRACT_TOPOLOGY: 'v19', NEXT_PUBLIC_BLOG_TOPOLOGY: 'v11', NEXT_PUBLIC_STOREFRONT_TOPOLOGY: 'v12' },
    models: { social: parseContract(socialV19), blog: parseContract(blogV11), storefront: parseContract(storefrontV12), ...SHARED_MODELS },
  },
  {
    name: 'the v20 release cut',
    env: { NEXT_PUBLIC_CONTRACT_TOPOLOGY: 'v20', NEXT_PUBLIC_BLOG_TOPOLOGY: 'v11', NEXT_PUBLIC_STOREFRONT_TOPOLOGY: 'v12' },
    models: { social: parseContract(socialV20), blog: parseContract(blogV11), storefront: parseContract(storefrontV12), ...SHARED_MODELS },
  },
  {
    // v20 with the moderators' table of banned tags (docs/SOCIAL_V21.md); the release cut until v22.
    name: 'the v21 cut',
    env: { NEXT_PUBLIC_CONTRACT_TOPOLOGY: 'v21', NEXT_PUBLIC_BLOG_TOPOLOGY: 'v11', NEXT_PUBLIC_STOREFRONT_TOPOLOGY: 'v12' },
    models: { social: parseContract(socialV21), blog: parseContract(blogV11), storefront: parseContract(storefrontV12), ...SHARED_MODELS },
  },
  {
    // v21 with two write rules and the same indexes (docs/SOCIAL_V22.md): the release set's social contract.
    name: 'the v22 release cut',
    env: { NEXT_PUBLIC_CONTRACT_TOPOLOGY: 'v22', NEXT_PUBLIC_BLOG_TOPOLOGY: 'v11', NEXT_PUBLIC_STOREFRONT_TOPOLOGY: 'v12' },
    models: { social: parseContract(socialV22), blog: parseContract(blogV11), storefront: parseContract(storefrontV12), ...SHARED_MODELS },
  },
  {
    // "Hide, don't delete" (docs/SOCIAL_V18.md): every listing pins the listed lane.
    name: 'the v18 release set (social v18, blog v10, storefront v11)',
    env: { NEXT_PUBLIC_CONTRACT_TOPOLOGY: 'v18', NEXT_PUBLIC_BLOG_TOPOLOGY: 'v10', NEXT_PUBLIC_STOREFRONT_TOPOLOGY: 'v11' },
    models: { social: parseContract(socialV18), blog: parseContract(blogV10), storefront: parseContract(storefrontV11), ...SHARED_MODELS },
  },
]

const CONTRACT_BY_ID = new Map<string, ContractKey>(
  (Object.entries(CONTRACT_IDS) as [ContractKey, string][]).map(([key, id]) => [id, key]),
)

/**
 * Client shapes Drive refuses on the release cut that a builder still has to
 * fix (none today). Matched by request signature; each must still be refused,
 * so an entry has to go once its builder is fixed.
 */
const PENDING_BUILDER_FIXES: readonly { signature: string; fix: string }[] = []

/** Logged warnings that are not failed reads (node has no localStorage). */
const BENIGN_LOGS: readonly RegExp[] = [/^Like notifications: the snapshot could not be saved/]

// Sample identities and documents the readers are driven with.
const ME = ident(11)
const OTHER = ident(12)
const POST = ident(21)
const POST2 = ident(22)
const REPLY = ident(31)
const BLOG = ident(41)
const BLOG_POST = ident(42)
const STORE = ident(51)
const ITEM = ident(52)
const ORDER = ident(53)
const POLL = ident(61)
const SINCE = 1_700_000_000_000
const SELLER = ident(13)
const NEW_ITEM = ident(56)

/** A distinct identifier for fixture row `n` of a kind (`kind` fills the bytes, `n` the first two). */
function rowId(kind: number, n: number): string {
  const bytes = new Uint8Array(32).fill(kind)
  bytes[0] = n >> 8
  bytes[1] = n & 0xff
  return bs58.encode(bytes)
}

/** The value a read pins `field` to, or undefined. */
function pinned(read: DocumentsRead, field: string, operator = '=='): unknown {
  return read.where?.find(([name, op]) => name === field && op === operator)?.[2]
}

/**
 * The seller fixture's rows: orders, store reviews in pages that run past a
 * full one, and each held item's reviews. An `in` read over the items (v10)
 * walks them in pages of `inPages`, a continuation coming back a row short
 * (99) with another page after it, as Platform's can; a one-item read (v11)
 * walks its item's reviews 100 to a page.
 */
const SELLER_FIXTURE = { orders: 3, storeReviewPages: [100, 7], itemReviews: { first: 150, second: 50 }, inPages: [100, 99, 1], newItemReviews: 1 } as const

/** Splits `rows` into pages of `sizes`, then of 100. */
function pagesOf<T>(rows: readonly T[], sizes: readonly number[] = []): T[][] {
  const pages: T[][] = []
  let at = 0
  for (const size of sizes) {
    pages.push(rows.slice(at, at + size))
    at += size
  }
  for (; at < rows.length; at += 100) pages.push(rows.slice(at, at + 100))
  return pages
}

/** Answers a paged read: the first page without a cursor, then the page after the one whose last row is the cursor, then none. */
function paged(pages: readonly Record<string, unknown>[][], read: DocumentsRead): Record<string, unknown>[] {
  if (read.startAfter === undefined) return pages[0] ?? []
  const after = pages.findIndex((page) => page[page.length - 1]?.$id === read.startAfter)
  return after < 0 ? [] : pages[after + 1] ?? []
}

/**
 * A seller who owns STORE, holds two listed items (ITEM and another, read
 * once) and has listed NEW_ITEM since (the poll's `storeAndTime` read), with
 * the orders and reviews of {@link SELLER_FIXTURE}.
 */
function sellerStoreFixture(): CaptureResponder {
  const OTHER_ITEM = ident(54)
  const review = (kind: number, n: number, fields: Record<string, unknown>) =>
    ({ $id: rowId(kind, n), $ownerId: OTHER, $createdAt: SINCE + 10_000 - n, storeId: STORE, rating: 5, ...fields })
  const storeReviews = pagesOf(Array.from({ length: SELLER_FIXTURE.storeReviewPages[0] + SELLER_FIXTURE.storeReviewPages[1] },
    (_, n) => review(70, n, { content: 'Fast shipping' })), SELLER_FIXTURE.storeReviewPages)
  const reviewsOf = new Map([
    [ITEM, Array.from({ length: SELLER_FIXTURE.itemReviews.first }, (_, n) => review(71, n, { itemId: ITEM, orderId: ORDER }))],
    [OTHER_ITEM, Array.from({ length: SELLER_FIXTURE.itemReviews.second }, (_, n) => review(74, n, { itemId: OTHER_ITEM, orderId: ORDER }))],
    [NEW_ITEM, Array.from({ length: SELLER_FIXTURE.newItemReviews }, (_, n) => review(73, n, { itemId: NEW_ITEM, orderId: ORDER }))],
  ])
  const listedItems = [ITEM, OTHER_ITEM].map((id, n) => ({ $id: id, $ownerId: SELLER, $createdAt: SINCE - 5_000 + n, storeId: STORE, title: `Item ${n}`, status: 'active' }))
  return (read) => {
    switch (read.documentTypeName) {
      case 'store':
        return pinned(read, '$ownerId') === SELLER
          ? [{ $id: STORE, $ownerId: SELLER, $createdAt: SINCE - 10_000, name: 'Shop', status: 'active' }]
          : undefined
      case 'storeItem':
        if (pinned(read, 'storeId') !== STORE || [1, 2].includes(pinned(read, 'mod') as number)) return undefined
        // The poll's read of items listed since the newest held; the full list otherwise.
        return pinned(read, '$createdAt', '>') !== undefined
          ? [{ $id: NEW_ITEM, $ownerId: SELLER, $createdAt: SINCE + 100, storeId: STORE, title: 'New item', status: 'active' }]
          : listedItems
      case 'storeOrder':
        return pinned(read, 'storeId') === STORE
          ? Array.from({ length: SELLER_FIXTURE.orders }, (_, n) => ({ $id: rowId(72, n), $ownerId: OTHER, $createdAt: SINCE + 50 + n, storeId: STORE }))
          : undefined
      case 'storeReview':
        return pinned(read, 'storeId') === STORE ? paged(storeReviews, read) : undefined
      case 'itemReview': {
        const one = pinned(read, 'itemId')
        if (typeof one === 'string') return paged(pagesOf(reviewsOf.get(one) ?? []), read)
        const items = pinned(read, 'itemId', 'in')
        if (!Array.isArray(items)) return undefined
        // Item by item, in the read's (descending) item order.
        const rows = [...items].sort().reverse().flatMap((id) => reviewsOf.get(String(id)) ?? [])
        return paged(pagesOf(rows, items.includes(NEW_ITEM) ? [] : SELLER_FIXTURE.inPages), read)
      }
      default:
        return undefined
    }
  }
}

/** Select a release set: stub its env, reload the modules, and install the fake SDK on the fresh service. */
async function selectReleaseSet(env: Record<string, string>): Promise<void> {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value)
  vi.stubEnv('NEXT_PUBLIC_POLLR_TOPOLOGY', 'v8')
  vi.stubEnv('NEXT_PUBLIC_DM_TOPOLOGY', 'v5')
  vi.stubEnv('NEXT_PUBLIC_YAPPR_CONTRACT_ID', CONTRACT_IDS.social)
  vi.stubEnv('NEXT_PUBLIC_YAPPR_BLOG_CONTRACT_ID', CONTRACT_IDS.blog)
  vi.stubEnv('NEXT_PUBLIC_YAPPR_STOREFRONT_CONTRACT_ID', CONTRACT_IDS.storefront)
  vi.stubEnv('NEXT_PUBLIC_POLLR_CONTRACT_ID', CONTRACT_IDS.pollr)
  vi.stubEnv('NEXT_PUBLIC_YAPPR_BLOCKS_CONTRACT_ID', CONTRACT_IDS.blocks)
  vi.stubEnv('NEXT_PUBLIC_YAPPR_DM_V5_CONTRACT_ID', CONTRACT_IDS.dmV5)
  vi.resetModules()
  const { evoSdkService } = await import('@/lib/services/evo-sdk-service')
  vi.spyOn(evoSdkService, 'getSdk').mockImplementation(async () => capture.sdk)
  capture.requests.length = 0
  capture.failures.length = 0
  capture.logged.length = 0
}

afterAll(() => {
  vi.unstubAllEnvs()
})

function samplePost(id: string, overrides: Partial<Post> = {}): Post {
  return {
    id,
    targetKind: 'post',
    author: { id: OTHER, username: '', displayName: '', avatar: '', followers: 0, following: 0, joinedAt: new Date(0) },
    content: 'hello #dash',
    createdAt: new Date(SINCE),
    likes: 0,
    reposts: 0,
    replies: 0,
    quotes: 0,
    views: 0,
    tags: ['dash'],
    ...overrides,
  }
}

function sampleReply(id: string): Post {
  return samplePost(id, { targetKind: 'reply', rootPostId: POST, parentId: POST, parentOwnerId: OTHER })
}

const SELLER_READER = 'storeNotificationService.getNotifications (a seller with a store)'

/** One reader: a label and the call that drives it (modules are imported after the env is stubbed). */
interface Reader {
  name: string
  run: () => Promise<unknown>
}

async function readers(): Promise<Reader[]> {
  const { getEvoSdk } = await import('@/lib/services/evo-sdk-service')
  if ((await getEvoSdk()) !== capture.sdk) throw new Error('the fake SDK is not installed')
  const { postService } = await import('@/lib/services/post-service')
  const { queryPostsByOwnersSince, queryPostsSince } = await import('@/lib/services/document-service')
  const { replyService } = await import('@/lib/services/reply-service')
  const { fetchBatchUserInteractions } = await import('@/lib/services/post-stats-helpers')
  const { likeService } = await import('@/lib/services/like-service')
  const { followService } = await import('@/lib/services/follow-service')
  const { bookmarkService } = await import('@/lib/services/bookmark-service')
  const { mentionService } = await import('@/lib/services/mention-service')
  const { hashtagService } = await import('@/lib/services/hashtag-service')
  const { notificationService } = await import('@/lib/services/notification-service')
  const { reportService } = await import('@/lib/services/report-service')
  const { blockService } = await import('@/lib/services/block-service')
  const ranked = await import('@/lib/services/ranked-likes')
  const socialStats = await import('@/lib/services/social-stats-service')
  const { loadCompositeFeedPage } = await import('@/lib/feed/composite-feed-page')
  const { loadForYouFeed } = await import('@/lib/feed/load-for-you-feed')
  const { loadPostEnrichment } = await import('@/lib/feed/load-post-enrichment')
  const { fetchReplyParents } = await import('@/lib/feed/resolve-reply-parents')
  const { provenAbsent } = await import('@/lib/feed/prove-absent')
  const { loadHomepage } = await import('@/lib/home/load-homepage')
  const { privateFeedService } = await import('@/lib/services/private-feed-service')
  const { privateFeedFollowerService } = await import('@/lib/services/private-feed-follower-service')
  const pfReads = await import('@/lib/services/private-feed-reads')
  const { blogPostService } = await import('@/lib/services/blog-post-service')
  const { blogService } = await import('@/lib/services/blog-service')
  const { blogCommentService } = await import('@/lib/services/blog-comment-service')
  const { blogFollowService } = await import('@/lib/services/blog-follow-service')
  const { blogStatsService } = await import('@/lib/services/blog-stats-service')
  const { storeService } = await import('@/lib/services/store-service')
  const { storeItemService } = await import('@/lib/services/store-item-service')
  const { shippingZoneService } = await import('@/lib/services/shipping-zone-service')
  const { storeOrderService } = await import('@/lib/services/store-order-service')
  const { storeReviewService } = await import('@/lib/services/store-review-service')
  const { itemReviewService } = await import('@/lib/services/item-review-service')
  const { itemDeliverableService } = await import('@/lib/services/item-deliverable-service')
  const { orderDeliveryService } = await import('@/lib/services/order-delivery-service')
  const { savedAddressService } = await import('@/lib/services/saved-address-service')
  const { orderStatusService } = await import('@/lib/services/order-status-service')
  const { storeStatsService } = await import('@/lib/services/store-stats-service')
  const { storeNotificationService } = await import('@/lib/services/store-notification-service')
  const { pollrPollService } = await import('@/lib/services/pollr-poll-service')
  const { pollrVoteService } = await import('@/lib/services/pollr-vote-service')
  const { SdkDmChain } = await import('@/lib/services/dm-v5/sdk-chain')

  const post = samplePost(POST)
  const reply = sampleReply(REPLY)
  const postTarget = { id: POST, kind: 'post' as const }
  const replyTarget = { id: REPLY, kind: 'reply' as const, rootPostId: POST }
  const poll: Poll = {
    id: POLL, ownerId: OTHER, question: 'q', options: ['a', 'b'], multiChoice: false,
    endsAt: SINCE + 86_400_000, createdAt: new Date(SINCE),
  }
  const ignore = () => undefined
  const dm = new SdkDmChain(bs58.decode(ME))
  const handle = new Uint8Array(32).fill(7)

  return [
    // ---- posts ----
    { name: 'postService.getTimeline', run: () => postService.getTimeline({ limit: 20 }) },
    { name: 'postService.getTimeline (cursor)', run: () => postService.getTimeline({ limit: 20, startAfter: POST2 }) },
    { name: 'postService.getUserPosts', run: () => postService.getUserPosts(OTHER, { limit: 20 }) },
    { name: 'postService.getUserPosts (forDisplay)', run: () => postService.getUserPosts(OTHER, { limit: 20, forDisplay: true }) },
    { name: 'postService.getPostById', run: () => postService.getPostById(POST) },
    { name: 'postService.getPostsByIds', run: () => postService.getPostsByIds([POST, POST2]) },
    { name: 'postService.getPostsByIdsForDisplay', run: () => postService.getPostsByIdsForDisplay([POST, POST2]) },
    { name: 'postService.countUserPosts', run: () => postService.countUserPosts(OTHER) },
    { name: 'postService.countAllPosts', run: () => postService.countAllPosts() },
    { name: 'postService.countPostsSince', run: () => postService.countPostsSince(SINCE) },
    { name: 'postService.getPostsByHashtag', run: () => postService.getPostsByHashtag('dash', { limit: 20 }) },
    { name: 'postService.countPostsByHashtag', run: () => postService.countPostsByHashtag('dash') },
    { name: 'postService.getQuotePosts (post)', run: () => postService.getQuotePosts(POST, 'post', { limit: 20 }) },
    { name: 'postService.getQuotePosts (reply)', run: () => postService.getQuotePosts(REPLY, 'reply', { limit: 20 }) },
    { name: 'postService.countQuotes', run: () => postService.countQuotes(POST, 'post') },
    { name: 'postService.countQuotesForPosts', run: () => postService.countQuotesForPosts([POST, POST2], 'post') },
    { name: 'postService.getOwnQuotes', run: () => postService.getOwnQuotes(ME, [POST, POST2], 'post') },
    { name: 'postService.getAuthorPostCounts', run: () => postService.getAuthorPostCounts() },
    { name: 'postService.getTopPostsByLikes', run: () => postService.getTopPostsByLikes(5) },
    { name: 'postService.getFollowingFeed', run: () => postService.getFollowingFeed(ME, { followingIds: [OTHER], timeWindowStart: new Date(SINCE), timeWindowEnd: new Date(SINCE + 3_600_000) }) },
    { name: 'postService.getBatchPostStats', run: () => postService.getBatchPostStats([postTarget, replyTarget]) },
    { name: 'fetchBatchUserInteractions', run: () => fetchBatchUserInteractions([postTarget, replyTarget], ME) },
    { name: 'postService.fetchPostsOrReplies', run: () => postService.fetchPostsOrReplies([POST, REPLY]) },
    { name: 'postService.enrichPostsBatch', run: () => postService.enrichPostsBatch([post]) },
    { name: 'queryPostsByOwnersSince', run: () => queryPostsByOwnersSince([OTHER, ME], SINCE) },
    { name: 'queryPostsSince', run: () => queryPostsSince(SINCE) },
    // ---- replies ----
    { name: 'replyService.getReplies', run: () => replyService.getReplies(POST, { limit: 20 }) },
    { name: 'replyService.getUserReplies', run: () => replyService.getUserReplies(OTHER, { limit: 20 }) },
    { name: 'replyService.getRepliesToMyContent', run: () => replyService.getRepliesToMyContent(ME, new Date(SINCE)) },
    { name: 'replyService.getNestedReplies', run: () => replyService.getNestedReplies([REPLY], { rootPostId: POST }) },
    { name: 'replyService.countReplies (post)', run: () => replyService.countReplies(POST, 'post') },
    { name: 'replyService.countReplies (reply)', run: () => replyService.countReplies(REPLY, 'reply', POST) },
    { name: 'replyService.countRepliesForPosts (post)', run: () => replyService.countRepliesForPosts([POST, POST2], 'post', new Map()) },
    { name: 'replyService.countRepliesForPosts (reply)', run: () => replyService.countRepliesForPosts([REPLY], 'reply', new Map([[REPLY, POST]])) },
    { name: 'replyService.getReplyById', run: () => replyService.getReplyById(REPLY) },
    { name: 'replyService.getRepliesByIds', run: () => replyService.getRepliesByIds([REPLY]) },
    // ---- likes ----
    { name: 'likeService.isLiked (post)', run: () => likeService.isLiked(POST, ME, 'post') },
    { name: 'likeService.isLiked (reply)', run: () => likeService.isLiked(REPLY, ME, 'reply') },
    { name: 'likeService.getPostLikes', run: () => likeService.getPostLikes(POST, 'post') },
    { name: 'likeService.getUserLikedPostIds (post)', run: () => likeService.getUserLikedPostIds(ME, [POST, POST2], 'post') },
    { name: 'likeService.getUserLikedPostIds (reply)', run: () => likeService.getUserLikedPostIds(ME, [REPLY], 'reply') },
    { name: 'likeService.countLikes (post)', run: () => likeService.countLikes(POST, 'post') },
    { name: 'likeService.countLikes (reply)', run: () => likeService.countLikes(REPLY, 'reply') },
    { name: 'likeService.countLikesForPosts', run: () => likeService.countLikesForPosts([POST, POST2], 'post') },
    { name: 'likeService.countLikesForPosts (reply)', run: () => likeService.countLikesForPosts([REPLY], 'reply') },
    { name: 'likeService.getRecentTargetLikeCounts', run: () => likeService.getRecentTargetLikeCounts(ME, 'post') },
    { name: 'likeService.getRecentTargetLikeCounts (reply)', run: () => likeService.getRecentTargetLikeCounts(ME, 'reply') },
    { name: 'likeService.getLikersOf', run: () => likeService.getLikersOf(ME, [POST], 'post') },
    // ---- follows ----
    { name: 'followService.isFollowing', run: () => followService.isFollowing(OTHER, ME) },
    { name: 'followService.getFollowers', run: () => followService.getFollowers(OTHER) },
    { name: 'followService.listFollowers', run: () => followService.listFollowers(OTHER, 50) },
    { name: 'followService.getRecentFollowers', run: () => followService.getRecentFollowers(OTHER, 10) },
    { name: 'followService.getFollowing', run: () => followService.getFollowing(ME) },
    { name: 'followService.countFollowers', run: () => followService.countFollowers(OTHER) },
    { name: 'followService.countFollowing', run: () => followService.countFollowing(OTHER) },
    { name: 'followService.countFollowersBatch', run: () => followService.countFollowersBatch([OTHER, ME]) },
    { name: 'followService.countFollowingBatch', run: () => followService.countFollowingBatch([OTHER, ME]) },
    // ---- bookmarks, reposts, mentions, hashtags ----
    { name: 'bookmarkService.isBookmarked', run: () => bookmarkService.isBookmarked(POST, ME) },
    { name: 'bookmarkService.getUserBookmarks', run: () => bookmarkService.getUserBookmarks(ME) },
    { name: 'bookmarkService.getUserBookmarksForPosts', run: () => bookmarkService.getUserBookmarksForPosts(ME, [POST, POST2]) },
    { name: 'mentionService.getPostsMentioningUser', run: () => mentionService.getPostsMentioningUser(ME) },
    { name: 'hashtagService.getPostCountByHashtag', run: () => hashtagService.getPostCountByHashtag('dash') },
    { name: 'hashtagService.getTrendingHashtags', run: () => hashtagService.getTrendingHashtags() },
    // ---- notifications ----
    { name: 'notificationService.getNewFollowers', run: () => notificationService.getNewFollowers(ME, SINCE) },
    { name: 'notificationService.getLikeNotifications', run: () => notificationService.getLikeNotifications(ME, SINCE) },
    { name: 'notificationService.getRepostNotifications', run: () => notificationService.getRepostNotifications(ME, SINCE) },
    { name: 'notificationService.getQuoteNotifications', run: () => notificationService.getQuoteNotifications(ME, SINCE) },
    { name: 'notificationService.getReplyNotifications', run: () => notificationService.getReplyNotifications(ME, SINCE) },
    { name: 'notificationService.getNewMentions', run: () => notificationService.getNewMentions(ME, SINCE) },
    { name: 'notificationService.getPrivateFeedNotifications', run: () => notificationService.getPrivateFeedNotifications(ME, SINCE) },
    { name: 'notificationService.getBlogPostNotifications', run: () => notificationService.getBlogPostNotifications(ME, SINCE, ignore) },
    { name: 'notificationService.getBlogCommentNotifications', run: () => notificationService.getBlogCommentNotifications(ME, SINCE) },
    { name: 'notificationService.getStoreNotifications', run: () => notificationService.getStoreNotifications(ME, SINCE, ignore) },
    // ---- reports ----
    { name: 'reportService.getOwnReport (post)', run: () => reportService.getOwnReport(ME, 'post', POST) },
    { name: 'reportService.getOwnReport (reply)', run: () => reportService.getOwnReport(ME, 'reply', REPLY) },
    { name: 'reportService.getOwnReport (profile)', run: () => reportService.getOwnReport(ME, 'profile', OTHER) },
    { name: 'reportService.listView (open)', run: () => reportService.listView({ kind: 'open' }) },
    { name: 'reportService.listView (open, cursor)', run: () => reportService.listView({ kind: 'open' }, { id: POST, createdAt: SINCE }) },
    { name: 'reportService.listView (status)', run: () => reportService.listView({ kind: 'status', status: 2 }) },
    { name: 'reportService.listView (moderatedBy)', run: () => reportService.listView({ kind: 'moderatedBy', moderatorId: OTHER }) },
    { name: 'reportService.listForTarget (post)', run: () => reportService.listForTarget('post', POST) },
    { name: 'reportService.listForTarget (profile)', run: () => reportService.listForTarget('profile', OTHER) },
    // ---- blocks ----
    { name: 'blockService.getBlock', run: () => blockService.getBlock(OTHER, ME) },
    { name: 'blockService.getUserBlocks', run: () => blockService.getUserBlocks(ME) },
    { name: 'blockService.getBloomFilter', run: () => blockService.getBloomFilter(ME) },
    { name: 'blockService.getBloomFiltersBatch', run: () => blockService.getBloomFiltersBatch([ME, OTHER]) },
    { name: 'blockService.getBlockFollows', run: () => blockService.getBlockFollows(ME) },
    { name: 'blockService.checkBlockedBatch', run: () => blockService.checkBlockedBatch(ME, [OTHER]) },
    { name: 'blockService.getBlockSourcesBatch', run: () => blockService.getBlockSourcesBatch(ME, [OTHER]) },
    // ---- rankings and stats ----
    { name: 'topLikedPosts', run: () => ranked.topLikedPosts({ limit: 10 }) },
    { name: 'topLikedPosts (today)', run: () => ranked.topLikedPosts({ limit: 10, window: 'today' }) },
    { name: 'topLikedPosts (hashtag)', run: () => ranked.topLikedPosts({ limit: 10, hashtag: 'dash' }) },
    { name: 'topLikedPosts (hashtag, today)', run: () => ranked.topLikedPosts({ limit: 10, hashtag: 'dash', window: 'today' }) },
    { name: 'topLikedPosts (author)', run: () => ranked.topLikedPosts({ limit: 10, postAuthor: OTHER }) },
    { name: 'topHashtagsByLikes', run: () => ranked.topHashtagsByLikes(12) },
    { name: 'topHashtagsByLikes (today)', run: () => ranked.topHashtagsByLikes(12, 'today') },
    { name: 'topCreatorsByLikes', run: () => ranked.topCreatorsByLikes(10) },
    { name: 'topCreatorsByLikes (today)', run: () => ranked.topCreatorsByLikes(10, 'today') },
    { name: 'mostFollowedUsers', run: () => ranked.mostFollowedUsers(10) },
    { name: 'topAuthorsByPostCount', run: () => ranked.topAuthorsByPostCount(100) },
    { name: 'loadUserStats', run: () => socialStats.loadUserStats(OTHER) },
    { name: 'loadEngagementCounts (post)', run: () => socialStats.loadEngagementCounts(POST, 'post') },
    { name: 'loadEngagementCounts (reply)', run: () => socialStats.loadEngagementCounts(REPLY, 'reply') },
    // ---- feeds ----
    { name: 'loadCompositeFeedPage', run: () => loadCompositeFeedPage({ language: 'en', limit: 20, currentUserId: ME }) },
    { name: 'loadCompositeFeedPage (ids)', run: () => loadCompositeFeedPage({ language: 'en', limit: 2, documentIds: [POST, POST2], currentUserId: ME }) },
    { name: 'loadCompositeFeedPage (replies)', run: () => loadCompositeFeedPage({ language: 'en', limit: 1, documentIds: [REPLY], kind: 'reply', sourcePosts: [reply], currentUserId: ME }) },
    { name: 'loadForYouFeed', run: () => loadForYouFeed({ currentUserId: ME }) },
    { name: 'loadPostEnrichment', run: () => loadPostEnrichment([post, reply], ME) },
    { name: 'fetchReplyParents', run: () => fetchReplyParents([reply]) },
    { name: 'provenAbsent (post)', run: () => provenAbsent('post', [POST]) },
    { name: 'provenAbsent (reply)', run: () => provenAbsent('reply', [REPLY]) },
    { name: 'loadHomepage', run: () => loadHomepage() },
    // ---- private feed ----
    { name: 'pfReads.fetchFeeds', run: () => pfReads.fetchFeeds(OTHER, { fresh: true }) },
    { name: 'pfReads.fetchFeed', run: () => pfReads.fetchFeed(OTHER, 2) },
    { name: 'pfReads.fetchLatestKeyGeneration', run: () => pfReads.fetchLatestKeyGeneration(OTHER, 1) },
    { name: 'pfReads.fetchRekeys', run: () => pfReads.fetchRekeys(OTHER, 1, 3) },
    { name: 'pfReads.fetchMembers', run: () => pfReads.fetchMembers(ME, 1) },
    { name: 'pfReads.fetchGrant', run: () => pfReads.fetchGrant(OTHER, 1, ME) },
    { name: 'pfReads.fetchNewestGrant', run: () => pfReads.fetchNewestGrant(OTHER, ME) },
    { name: 'pfReads.fetchGrantsHeldBy', run: () => pfReads.fetchGrantsHeldBy(ME) },
    { name: 'pfReads.fetchGrantsTo', run: () => pfReads.fetchGrantsTo(ME, OTHER) },
    { name: 'pfReads.fetchFollowRequest', run: () => pfReads.fetchFollowRequest(OTHER, ME) },
    { name: 'pfReads.fetchFollowRequestsTo', run: () => pfReads.fetchFollowRequestsTo(ME) },
    { name: 'privateFeedService.getPrivateFollowers', run: () => privateFeedService.getPrivateFollowers(ME) },
    { name: 'privateFeedService.getOverview', run: () => privateFeedService.getOverview(ME) },
    { name: 'privateFeedFollowerService.getAccessStatus', run: () => privateFeedFollowerService.getAccessStatus(OTHER, ME) },
    // ---- blog ----
    { name: 'blogPostService.getOwnerPostsPage', run: () => blogPostService.getOwnerPostsPage(ME, { limit: 20 }) },
    { name: 'blogPostService.getLatestPosts', run: () => blogPostService.getLatestPosts({ limit: 20 }) },
    { name: 'blogPostService.getPostsByBlog', run: () => blogPostService.getPostsByBlog(BLOG, { limit: 20 }) },
    { name: 'blogPostService.getPostsByBlogs', run: () => blogPostService.getPostsByBlogs([BLOG, ident(43)], 5) },
    { name: 'blogPostService.getPostBySlug', run: () => blogPostService.getPostBySlug(BLOG, 'hello-world') },
    { name: 'blogPostService.getPost', run: () => blogPostService.getPost(BLOG_POST) },
    { name: 'blogPostService.getRecentPosts', run: () => blogPostService.getRecentPosts([BLOG], 20) },
    { name: 'blogService.getBlog', run: () => blogService.getBlog(BLOG) },
    { name: 'blogService.getBlogsByOwner', run: () => blogService.getBlogsByOwner(OTHER) },
    { name: 'blogService.getBlogTimelinePage', run: () => blogService.getBlogTimelinePage({ limit: 20 }) },
    { name: 'blogService.getNewestBlogs', run: () => blogService.getNewestBlogs(50) },
    { name: 'blogCommentService.getCommentsByPost', run: () => blogCommentService.getCommentsByPost(BLOG_POST) },
    { name: 'blogCommentService.countCommentsByPost', run: () => blogCommentService.countCommentsByPost(BLOG_POST) },
    { name: 'blogCommentService.countCommentsByPostBatch', run: () => blogCommentService.countCommentsByPostBatch([BLOG_POST, ident(44)]) },
    { name: 'blogCommentService.getCommentsOnMyPosts', run: () => blogCommentService.getCommentsOnMyPosts(ME, SINCE) },
    { name: 'blogFollowService.isFollowingBlog', run: () => blogFollowService.isFollowingBlog(ME, BLOG) },
    { name: 'blogFollowService.getFollowedBlogs', run: () => blogFollowService.getFollowedBlogs(ME) },
    { name: 'blogFollowService.getBlogFollowers', run: () => blogFollowService.getBlogFollowers(BLOG) },
    { name: 'blogFollowService.countBlogFollowers', run: () => blogFollowService.countBlogFollowers(BLOG) },
    { name: 'blogStatsService.mostFollowedBlogs', run: () => blogStatsService.mostFollowedBlogs(20) },
    { name: 'blogStatsService.trendingBlogs', run: () => blogStatsService.trendingBlogs(20) },
    { name: 'blogStatsService.mostDiscussedPosts', run: () => blogStatsService.mostDiscussedPosts(20) },
    // ---- storefront ----
    { name: 'storeService.getByOwner', run: () => storeService.getByOwner(OTHER) },
    { name: 'storeService.getById', run: () => storeService.getById(STORE) },
    { name: 'storeService.getNewestActiveStores', run: () => storeService.getNewestActiveStores(50) },
    { name: 'storeService.getNewestActiveStoresInCategory', run: () => storeService.getNewestActiveStoresInCategory('art', 50) },
    { name: 'storeService.hasStore', run: () => storeService.hasStore(OTHER) },
    { name: 'storeItemService.getById', run: () => storeItemService.getById(ITEM) },
    { name: 'storeItemService.getManyFresh', run: () => storeItemService.getManyFresh([ITEM, ident(54)]) },
    { name: 'storeItemService.getManyOrThrow', run: () => storeItemService.getManyOrThrow([ITEM]) },
    { name: 'storeItemService.getByStore', run: () => storeItemService.getByStore(STORE, { limit: 20 }) },
    { name: 'storeItemService.getByStore (active)', run: () => storeItemService.getByStore(STORE, { limit: 20, activeOnly: true }) },
    { name: 'storeItemService.getAllByStore', run: () => storeItemService.getAllByStore(STORE) },
    { name: 'shippingZoneService.getByStore', run: () => shippingZoneService.getByStore(STORE) },
    { name: 'storeOrderService.getBuyerOrders', run: () => storeOrderService.getBuyerOrders(ME, { limit: 20 }) },
    { name: 'storeOrderService.getSellerOrders', run: () => storeOrderService.getSellerOrders(OTHER, { limit: 20 }) },
    { name: 'storeOrderService.getStoreOrders', run: () => storeOrderService.getStoreOrders(STORE, { limit: 20 }) },
    { name: 'storeReviewService.getStoreReviews', run: () => storeReviewService.getStoreReviews(STORE, { limit: 20 }) },
    { name: 'storeReviewService.getOrderReviews', run: () => storeReviewService.getOrderReviews([ORDER]) },
    { name: 'itemReviewService.getItemReviews', run: () => itemReviewService.getItemReviews(ITEM, { limit: 20 }) },
    { name: 'itemDeliverableService.getForItems', run: () => itemDeliverableService.getForItems([ITEM]) },
    { name: 'orderDeliveryService.getForOrders', run: () => orderDeliveryService.getForOrders([ORDER]) },
    { name: 'orderDeliveryService.getForBuyer', run: () => orderDeliveryService.getForBuyer(ME) },
    { name: 'savedAddressService.getForUser', run: () => savedAddressService.getForUser(ME) },
    { name: 'orderStatusService.getLatestStatuses', run: () => orderStatusService.getLatestStatuses([ORDER, ident(56)]) },
    { name: 'orderStatusService.getLatestStatus', run: () => orderStatusService.getLatestStatus(ORDER) },
    { name: 'storeStatsService.getStoreRatingSummary', run: () => storeStatsService.getStoreRatingSummary(STORE) },
    { name: 'storeStatsService.getStoreRatingSummaries', run: () => storeStatsService.getStoreRatingSummaries([STORE, ident(55)]) },
    { name: 'storeStatsService.getItemRatingSummary', run: () => storeStatsService.getItemRatingSummary(ITEM, STORE) },
    { name: 'storeStatsService.getItemReviewCounts', run: () => storeStatsService.getItemReviewCounts([ITEM], STORE) },
    { name: 'storeStatsService.topRatedStores', run: () => storeStatsService.topRatedStores(20) },
    { name: 'storeStatsService.mostOrderedStores', run: () => storeStatsService.mostOrderedStores(20) },
    { name: 'storeStatsService.topStoreCategories', run: () => storeStatsService.topStoreCategories(20) },
    { name: 'storeStatsService.topItemsInStore', run: () => storeStatsService.topItemsInStore(STORE, 100) },
    { name: 'storeStatsService.loadBuyerOrdersComposite', run: () => storeStatsService.loadBuyerOrdersComposite(ME, 50) },
    { name: 'storeStatsService.countSellerOrders', run: () => storeStatsService.countSellerOrders(OTHER, STORE) },
    { name: 'storeNotificationService.getNotifications', run: () => storeNotificationService.getNotifications(ME, SINCE, ignore) },
    {
      name: SELLER_READER,
      run: () => capture.answerWith(sellerStoreFixture(), () => storeNotificationService.getNotifications(SELLER, SINCE, ignore)),
    },
    // ---- pollr ----
    { name: 'pollrPollService.getPoll', run: () => pollrPollService.getPoll(POLL) },
    { name: 'pollrPollService.countBallots', run: () => pollrPollService.countBallots(POLL) },
    { name: 'pollrVoteService.getBallotState', run: () => pollrVoteService.getBallotState(poll, ME) },
    { name: 'pollrVoteService.getMyBallot', run: () => pollrVoteService.getMyBallot(poll, ME) },
    { name: 'pollrVoteService.getTally', run: () => pollrVoteService.getTally(poll) },
    // ---- DM v5 ----
    { name: 'SdkDmChain.messagesByTags', run: () => dm.messagesByTags([handle]) },
    { name: 'SdkDmChain.invitesSince', run: () => dm.invitesSince([1, 2], SINCE) },
    { name: 'SdkDmChain.invitesNewestFirst', run: () => dm.invitesNewestFirst(1, null) },
    { name: 'SdkDmChain.groupDocs', run: () => dm.groupDocs(bs58.decode(OTHER), [handle]) },
    { name: 'SdkDmChain.selfState', run: () => dm.selfState() },
  ]
}

// ---------------------------------------------------------------------------
// Judging
// ---------------------------------------------------------------------------

function judge(contract: ModelContract, request: CapturedRequest): Verdict | 'unknownDoctype' {
  const type = contract.get(request.documentTypeName)
  if (!type) return 'unknownDoctype'
  switch (request.surface) {
    case 'documents':
      return checkDocumentsQuery(type, request)
    case 'compositePage':
      return checkCompositePage(type, { ...request, subQueryCount: request.subQueryCount ?? 0 })
    case 'get':
      return type.indexOnly
        ? { servable: false, reason: 'indexOnly documents cannot be fetched by id', closestIndex: null }
        : { servable: true, route: 'primaryKey', index: null }
    case 'count':
      return checkCountQuery(type, request)
    case 'ranked':
      return checkRankedQuery(type, {
        groupBy: request.rankedGroupBy ?? '',
        limit: request.limit,
        aggregate: request.aggregate ?? { type: 'count' },
        where: request.where,
        timeRange: request.timeRange,
      })
    case 'average':
      return checkAverageQuery(type, { where: request.where, groupBy: request.groupBy, sumProperty: request.sumProperty ?? '' })
    case 'compositeSub':
      return checkCompositeSubQuery(type, request.subQuery ?? {}, request.pageAscending ?? true)
  }
}

/** A request's contract, doctype, surface, where fields with operators and ordering, values elided. */
function signature(contract: ContractKey, request: CapturedRequest): string {
  const where = (request.where ?? request.subQuery?.where ?? []).map(([field, operator]) => `${field} ${operator}`)
  const orderBy = (request.orderBy ?? request.subQuery?.orderBy ?? []).map(([field, direction]) => `${field} ${direction}`)
  const surface = request.surface === 'compositePage' ? 'documents' : request.surface
  return `${contract}.${request.documentTypeName} ${surface} | ${where.join(', ')} | ${orderBy.join(', ')}`
}

function render(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item instanceof Uint8Array) return `<${item.length} bytes>`
    if (typeof item === 'bigint') return item.toString()
    return item
  })
}

function describeRequest(contractKey: ContractKey, request: CapturedRequest): string {
  const parts = [`${contractKey}.${request.documentTypeName} ${request.surface}`, `where=${render(request.where ?? request.subQuery?.where ?? [])}`]
  const orderBy = request.orderBy ?? request.subQuery?.orderBy
  if (orderBy) parts.push(`orderBy=${render(orderBy)}`)
  if (request.groupBy) parts.push(`groupBy=${render(request.groupBy)}`)
  if (request.rankedGroupBy) parts.push(`rankedGroupBy=${request.rankedGroupBy} aggregate=${render(request.aggregate)}`)
  if (request.timeRange) parts.push(`timeRange=${render(request.timeRange)}`)
  if (request.subQuery) parts.push(`sub=${render({ kind: request.subQuery.kind, bind: request.subQuery.bind, limit: request.subQuery.limit })}`)
  if (request.startAfter || request.startAt) parts.push('(cursor)')
  return parts.join(' ')
}

interface Judged {
  reader: string
  contract: ContractKey
  request: CapturedRequest
  verdict: Verdict | 'unknownDoctype'
}

function failureLine(entry: Judged): string {
  const head = `[${entry.reader}] ${describeRequest(entry.contract, entry.request)}`
  if (entry.verdict === 'unknownDoctype') return `${head}\n    → doctype "${entry.request.documentTypeName}" is not in the ${entry.contract} contract`
  if (entry.verdict.servable) return head
  return `${head}\n    → ${entry.verdict.reason}\n    closest index: ${entry.verdict.closestIndex ?? '(none)'}`
}

describe.each(RELEASE_SETS)('client query shapes on $name', ({ env, models: MODELS }) => {
  const judged: Judged[] = []
  const skippedContracts = new Set<string>()
  const silentReaders: string[] = []
  const results = new Map<string, unknown>()

  beforeAll(async () => {
    await selectReleaseSet(env)
    for (const reader of await readers()) {
      const before = capture.requests.length
      results.set(reader.name, await capture.drive(reader.name, reader.run))
      if (capture.requests.length === before) silentReaders.push(reader.name)
    }
    // Every request is judged (limits, operands and windows can change a
    // verdict); only identical failure lines are de-duplicated below.
    for (const request of capture.requests) {
      const contract = CONTRACT_BY_ID.get(request.dataContractId)
      if (!contract) {
        skippedContracts.add(`${request.dataContractId}.${request.documentTypeName}`)
        continue
      }
      judged.push({ reader: request.reader, contract, request, verdict: judge(MODELS[contract], request) })
    }
  }, 120_000)

  const refused = () => judged.filter((entry) => entry.verdict === 'unknownDoctype' || !entry.verdict.servable)
  const pending = (entry: Judged) => PENDING_BUILDER_FIXES.some((fix) => fix.signature === signature(entry.contract, entry.request))

  it('drives every listed reader to at least one request, with no read failing', () => {
    const errors = capture.failures.map(({ reader, error }) => `${reader}: ${error instanceof Error ? error.message : String(error)}`)
    // A reader that swallows a failed read logs it: such a read was never captured.
    const swallowed = capture.logged
      .filter(({ message }) => !BENIGN_LOGS.some((benign) => benign.test(message)))
      .map(({ reader, level, message }) => `${reader} (${level}): ${message}`)
    expect({ silentReaders, errors, swallowed }).toEqual({ silentReaders: [], errors: [], swallowed: [] })
  })

  it('captures reads on every judged contract', () => {
    const contracts = new Set(judged.map((entry) => entry.contract))
    expect([...contracts].sort()).toEqual((Object.keys(CONTRACT_IDS) as ContractKey[]).sort())
  })

  it('serves every captured request through an index of its contract', () => {
    const failures = refused().filter((entry) => !pending(entry)).map(failureLine)
    expect([...new Set(failures)]).toEqual([])
  })

  it('drives a seller\'s store notifications through every source, new items and continued review pages', () => {
    const events = results.get(SELLER_READER) as { type: string }[] | undefined
    const counts = new Map<string, number>()
    for (const event of events ?? []) counts.set(event.type, (counts.get(event.type) ?? 0) + 1)
    expect(Object.fromEntries(counts)).toEqual({
      storeOrder: SELLER_FIXTURE.orders,
      storeReview: SELLER_FIXTURE.storeReviewPages[0] + SELLER_FIXTURE.storeReviewPages[1],
      itemReview: SELLER_FIXTURE.itemReviews.first + SELLER_FIXTURE.itemReviews.second + SELLER_FIXTURE.newItemReviews,
    })
    const seller = judged.filter((entry) => entry.reader === SELLER_READER)
    const reads = (type: string) => seller.filter((entry) => entry.request.documentTypeName === type)
    const laned = env.NEXT_PUBLIC_STOREFRONT_TOPOLOGY === 'v11'
    const cursored = (type: string) => reads(type).filter((entry) => entry.request.startAfter !== undefined).length
    // The review walks ran past their first page: an `in` walk (v10) until an
    // empty page, past its short continuation; a one-item walk (v11) until a short one.
    expect(cursored('storeReview')).toBe(1)
    expect(cursored('itemReview')).toBe(laned ? 1 : SELLER_FIXTURE.inPages.length)
    // v11 reads item reviews one item a read; v10 one `in` over the held items, then one over the new one.
    expect(reads('itemReview').filter((entry) => entry.request.startAfter === undefined).map(({ request }) =>
      (request.where ?? request.subQuery?.where ?? [])[0]?.[1])).toEqual(laned ? ['==', '==', '=='] : ['in', 'in'])
    // The laned sources read the listed lane on storefront v11, nothing pinned before.
    for (const type of ['storeItem', 'storeReview', 'itemReview']) {
      const sent = reads(type)
      expect(sent.length).toBeGreaterThan(0)
      for (const { request } of sent) {
        const where = request.where ?? request.subQuery?.where ?? []
        expect(where.some(([field, operator, value]) => field === 'mod' && operator === '==' && value === null)).toBe(laned)
      }
    }
  })

  it('still refuses every pending builder fix; a fixed one must leave PENDING_BUILDER_FIXES', () => {
    const refusedSignatures = new Set(refused().map((entry) => signature(entry.contract, entry.request)))
    expect(PENDING_BUILDER_FIXES.filter((fix) => !refusedSignatures.has(fix.signature)).map((fix) => fix.fix)).toEqual([])
  })
})

describe('the spec bites', () => {
  const unpinnedTimeline = { where: [['$createdAt', '>', 0]] as const, orderBy: [['$createdAt', 'desc']] as const }

  it('reports an unpinned timeline read unservable on v17 but servable on v16', () => {
    const v17 = parseContract(socialV17).get('post')
    const v16 = parseContract(socialV16).get('post')
    if (!v17 || !v16) throw new Error('post doctype missing')
    const onV17 = checkDocumentsQuery(v17, unpinnedTimeline)
    expect(onV17.servable).toBe(false)
    expect(onV17.servable ? null : onV17.closestIndex).toContain('timeline [live, $createdAt]')
    expect(checkDocumentsQuery(v16, unpinnedTimeline)).toEqual({ servable: true, route: 'index', index: 'timeline [$createdAt]' })
    expect(checkDocumentsQuery(v17, { ...unpinnedTimeline, where: [['live', '==', true], ['$createdAt', '>', 0]] }))
      .toEqual({ servable: true, route: 'index', index: 'timeline [live, $createdAt]' })
  })
})

/**
 * Social v21's table of banned tags (docs/SOCIAL_V21.md): the three reads
 * lib/services/banned-tag-service.ts sends. The release-set loop above drives
 * only the readers every cut has, so these are judged here, as the shapes the
 * service's own spec pins.
 */
describe('the v21 cut serves the banned-tag reads', () => {
  const bannedTag = parseContract(socialV21).get('bannedTag')
  if (!bannedTag) throw new Error('bannedTag doctype missing')
  const servedBy = (verdict: Verdict) => (verdict.servable ? verdict.index : verdict.reason)

  it('reads the bans in force among a post\'s tags, and the whole list, through byState', () => {
    expect(servedBy(checkDocumentsQuery(bannedTag, { where: [['state', '==', 1], ['tag', 'in', ['dash', 'spam']]], orderBy: [['tag', 'asc']], limit: 2 })))
      .toBe('byState [state, tag]')
    expect(servedBy(checkDocumentsQuery(bannedTag, { where: [['state', '==', 1]], orderBy: [['tag', 'asc']], limit: 100 }))).toBe('byState [state, tag]')
    expect(servedBy(checkDocumentsQuery(bannedTag, { where: [['state', '==', 1], ['tag', '>', 'spam']], orderBy: [['tag', 'asc']], limit: 100 })))
      .toBe('byState [state, tag]')
  })

  it('reads one tag\'s row through byTag', () => {
    expect(servedBy(checkDocumentsQuery(bannedTag, { where: [['tag', '==', 'spam']], limit: 1 }))).toBe('byTag [tag]')
  })

  it('has no such type on v20', () => {
    expect(parseContract(socialV20).get('bannedTag')).toBeUndefined()
  })
})

/**
 * The "hide, don't delete" release set (social v18, blog v10, storefront v11;
 * docs/SOCIAL_V18.md). The client still reads v17 above until it moves to v18;
 * this judges the reads the new indexes are cut for, from the catalogue
 * `scripts/hide-moderation-queries.mjs` (which `scripts/prove-v18-moderation.mjs`
 * runs, proved, on sakura): yap.pr's default lane (`live == 1, mod == null`),
 * every lane an archive merges, and the moderation log.
 */
describe('the v18 release set serves every default, archive and log read', () => {
  const models = { social: parseContract(socialV18), blog: parseContract(blogV10), storefront: parseContract(storefrontV11) }
  const values = {
    author: ident(12), me: ident(11), post: ident(21), reply: ident(31), tag: 'dash',
    blog: ident(41), blogPost: ident(42), store: ident(51), item: ident(52), target: ident(12),
  }
  type Expanded = ReturnType<typeof expandQueries>[number]
  const judgeQuery = (query: Expanded): Verdict => {
    const type = models[query.contract as keyof typeof models].get(query.docType)
    if (!type) throw new Error(`${query.contract}.${query.docType} missing`)
    switch (query.kind) {
      case 'documents': return checkDocumentsQuery(type, query.body)
      case 'count': return checkCountQuery(type, query.body)
      case 'ranked': return checkRankedQuery(type, query.body)
      default: return checkAverageQuery(type, query.body)
    }
  }
  const expanded = expandQueries(values)
  const verdicts = expanded.map((query) => ({ query, verdict: judgeQuery(query) }))
  const describeLane = (lane: unknown) => (lane ? ` ${JSON.stringify(lane)}` : '')
  const servedBy = (verdict: Verdict | undefined) => (verdict?.servable ? verdict.index : null)
  const defaultRead = (id: string) => verdicts.find(({ query }) => query.id === id && query.isDefault)?.verdict

  it('serves every catalogued read in every lane', () => {
    const refusedReads = verdicts
      .filter(({ verdict }) => !verdict.servable)
      .map(({ query, verdict }) => `${query.id}${describeLane(query.lane)}: ${verdict.servable ? '' : verdict.reason}`)
    expect(refusedReads).toEqual([])
  })

  it('covers each kind of read and every lane an archive merges', () => {
    expect(new Set(HIDE_MODERATION_QUERIES.map((query) => query.purpose))).toEqual(new Set(['default', 'archive', 'log']))
    const timeline = expanded.filter((query) => query.id === 'post.timeline (Recent)')
    expect(timeline.map((query) => query.lane)).toEqual([1, 2].flatMap((live) => [null, 1, 2].map((mod) => ({ live, mod }))))
    expect(timeline.filter((query) => query.isDefault).map((query) => query.body.where.slice(0, 2))).toEqual([[['live', '==', 1], ['mod', '==', null]]])
  })

  it('reads the listings through the mod-laned indexes and the log through `moderated`', () => {
    expect(servedBy(defaultRead('post.timeline (Recent)'))).toBe('timeline [live, mod, $createdAt]')
    expect(servedBy(defaultRead('reply.repliesOf (a thread page)'))).toBe('repliesOf [live, mod, rootPostId, replyToReplyId, $createdAt]')
    expect(servedBy(verdicts.find(({ query }) => query.id === 'post.moderated (hidden posts, newest action first)')?.verdict)).toBe('moderated [mod, $moderatedAt]')
  })

  it('refuses the v17 read shape on v18: a listing read must pin the mod lane', () => {
    const post = models.social.get('post')
    if (!post) throw new Error('post doctype missing')
    expect(checkDocumentsQuery(post, { where: [['live', '==', 1], ['$createdAt', '>', 0]], orderBy: [['$createdAt', 'desc']] }).servable).toBe(false)
  })
})
