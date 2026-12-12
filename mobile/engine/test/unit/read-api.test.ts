/**
 * The read API's topology branches with lib's services mocked: the paths
 * testnet (topology v2, two posts) cannot exercise live (v9/v10 tags,
 * flat-thread paging and stubs, rankings, the v10 quote split, polls), and
 * the review regressions (shared list caches, stale thread refresh, tag
 * authenticity, repost ordering).
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import bs58 from 'bs58'
import type { Post, Reply, User } from '@/lib/types'

const m = vi.hoisted(() => ({
  topology: {} as Record<string, boolean>,
  viewer: null as string | null,
  postService: {
    enrichPostsBatch: vi.fn(), getPostById: vi.fn(), queryForDisplay: vi.fn(), getUserPosts: vi.fn(),
    getPostsByIds: vi.fn(), getQuotePosts: vi.fn(), fetchPostsOrReplies: vi.fn(), fetchQuotedTargets: vi.fn(), clearCache: vi.fn(),
  },
  replyService: { getReplies: vi.fn(), getReplyById: vi.fn(), getNestedReplies: vi.fn(), getUserReplies: vi.fn(), getManyOrThrow: vi.fn(), clearCache: vi.fn() },
  followService: {
    getFollowers: vi.fn(), getFollowing: vi.fn(), countFollowersBatch: vi.fn(), countFollowingBatch: vi.fn(),
    getFollowStatusBatch: vi.fn(), getFollowingIdsCached: vi.fn(),
  },
  getPostIdsByHashtag: vi.fn(),
  topLikedPostsHydrated: vi.fn(),
  loadEngagementCounts: vi.fn(),
  getUserReposts: vi.fn(),
  resolveUserReposts: vi.fn(),
  provenAbsent: vi.fn(),
  getPoll: vi.fn(), getTally: vi.fn(), getMyVotes: vi.fn(),
  loadFollowingFeed: vi.fn(),
  documentExists: vi.fn(),
  documentFields: vi.fn(),
  charterReasonText: vi.fn(async (...args: [string, number | undefined]) => (args[1] === 4 ? 'Spam' : null)),
}))

const FLAGS = ['likesAreIndexOnly', 'repostsAreQuotes', 'hasFlatThreads', 'hashtagsAreInline', 'repliesOutliveTheirParent', 'replyThreadsCarryLiveMarker', 'referencesMayDangle', 'removedRepliesKeepTheirParent']
vi.mock('@/lib/contract-topology', async (load) => {
  const actual = await load<Record<string, unknown>>()
  return { ...actual, ...Object.fromEntries(FLAGS.map(flag => [flag, () => m.topology[flag] === true])) }
})
vi.mock('@/lib/services/charter-reasons', () => ({ charterReasonText: m.charterReasonText }))
vi.mock('@/lib/services/sdk-helpers', async (load) => ({ ...await load<object>(), getCurrentUserId: () => m.viewer }))
vi.mock('@/lib/services/post-service', async (load) => ({ ...await load<object>(), postService: m.postService }))
vi.mock('@/lib/services/reply-service', async (load) => ({ ...await load<object>(), replyService: m.replyService }))
vi.mock('@/lib/services/follow-service', async (load) => ({ ...await load<object>(), followService: m.followService }))
vi.mock('@/lib/services/hashtag-service', async (load) => ({ ...await load<object>(), hashtagService: { getPostIdsByHashtag: m.getPostIdsByHashtag } }))
vi.mock('@/lib/services/ranked-likes', async (load) => ({ ...await load<object>(), topLikedPostsHydrated: m.topLikedPostsHydrated }))
vi.mock('@/lib/services/social-stats-service', () => ({ loadEngagementCounts: m.loadEngagementCounts, loadUserStats: vi.fn() }))
vi.mock('@/lib/services/repost-service', async (load) => ({ ...await load<object>(), repostService: { getUserReposts: m.getUserReposts } }))
vi.mock('@/lib/feed/resolve-user-reposts', async (load) => ({ ...await load<object>(), resolveUserReposts: m.resolveUserReposts }))
vi.mock('@/lib/feed/prove-absent', () => ({ provenAbsent: m.provenAbsent }))
vi.mock('@/lib/feed/load-following-feed', () => ({ loadFollowingFeed: m.loadFollowingFeed }))
vi.mock('@/lib/services/pollr-poll-service', async (load) => ({ ...await load<object>(), pollrPollService: { getPoll: m.getPoll } }))
vi.mock('../../src/writes/lib-results', async (load) => ({ ...await load<object>(), documentExists: m.documentExists, documentFields: m.documentFields }))
vi.mock('@/lib/services/pollr-vote-service', async (load) => ({ ...await load<object>(), pollrVoteService: { getTally: m.getTally, getMyVotes: m.getMyVotes } }))
vi.mock('@/lib/services/unified-profile-service', async (load) => {
  const actual = await load<{ unifiedProfileService: object }>()
  return { ...actual, unifiedProfileService: { getProfilesByIdentityIds: async () => [], getProfile: async () => null, hasCachedProfile: () => true } }
})
vi.mock('@/lib/services/identity-batch', () => ({ loadIdentityBatch: async () => ({ usernames: new Map(), profiles: [], avatars: new Map() }) }))
vi.mock('@/lib/services/dpns-service', async (load) => ({
  ...await load<object>(),
  dpnsService: {
    getAllUsernamesSortedBatch: async (ids: string[]) => new Map(ids.map(id => [id, [`${id.slice(-4)}.dash`]])),
    hasCachedUsername: () => true,
  },
}))

const { feed } = await import('../../src/api/feed')
const { startWithSignal } = await import('../../src/rpc/call-signal')
const { posts } = await import('../../src/api/posts')
const { clearPrivateIds, withoutPrivateIds } = await import('../../src/private-ids')
const { profiles } = await import('../../src/api/profiles')
const { graph } = await import('../../src/api/graph')
const { explore } = await import('../../src/api/explore')
const { attachQuotedPosts, getCachedQuotedPost } = await import('@/lib/feed/resolve-quoted-posts')
const { moderationService } = await import('@/lib/services/moderation-service')
const { validate, engagementPage, page, postDTO, threadDTO, pollDTO } = await import('../../src/dto/validate')

/** A 44-character base58 id. */
const id = (tag: string) => tag.replace(/[0OIl]/g, 'z').padEnd(44, 'x')
const AUTHOR = id('Author')
const user = (userId: string): User => ({ id: userId, username: '', displayName: '', avatar: '', followers: 0, following: 0, joinedAt: new Date(0) })
const post = (key: string, at: number, extra: Partial<Post> = {}): Post => ({
  id: id(key), author: user(AUTHOR), content: key, createdAt: new Date(at), likes: 0, reposts: 0, replies: 0, quotes: 0, views: 0, ...extra,
})
const reply = (key: string, at: number, under?: string): Reply => ({
  id: id(key), author: user(AUTHOR), content: key, createdAt: new Date(at), likes: 0, reposts: 0, replies: 0, views: 0,
  parentId: id('Root'), parentOwnerId: AUTHOR, rootPostId: id('Root'), ...(under ? { replyToReplyId: id(under) } : {}),
})
const ids = (items: { id: string }[]) => items.map(item => item.id)
/** A real 32-byte document id (`id()`'s padded tags need not decode to 32 bytes). */
const docId = (tag: string) => bs58.encode(new TextEncoder().encode(tag.padEnd(32, '.')))

beforeEach(() => {
  vi.clearAllMocks()
  m.topology = {}
  m.viewer = null
  // Enrichment resolves every author.
  m.postService.enrichPostsBatch.mockImplementation(async (list: Post[]) =>
    list.map(item => ({ ...item, author: { ...item.author, username: 'alice.dash', hasDpns: true } })))
})

describe('graph', () => {
  it('pages followers and following independently when interleaved', async () => {
    const people = (prefix: string) => Array.from({ length: 40 }, (_, n) => id(`${prefix}${n + 1}`))
    m.followService.getFollowers.mockResolvedValue(people('Fan').map($ownerId => ({ $ownerId })))
    m.followService.getFollowing.mockResolvedValue(people('Idol').map(followingId => ({ followingId })))
    m.followService.countFollowersBatch.mockResolvedValue(new Map())
    m.followService.countFollowingBatch.mockResolvedValue(new Map())
    const followers = await graph.followers(AUTHOR)
    await graph.following(AUTHOR)
    const more = await graph.followers(AUTHOR, followers.cursor)
    expect(ids(more.items)).toEqual(people('Fan').slice(30))
  })
})

describe('follow status when its read fails', () => {
  const VIEWER = id('Viewer')
  const IDOL = id('Idol')
  beforeEach(() => {
    m.viewer = VIEWER
    m.followService.getFollowing.mockResolvedValue([{ followingId: IDOL }])
    m.followService.countFollowersBatch.mockResolvedValue(new Map())
    m.followService.countFollowingBatch.mockResolvedValue(new Map())
    // lib answers a failed read with an empty map: unknown, not "not following".
    m.followService.getFollowStatusBatch.mockResolvedValue(new Map())
  })

  it('leaves a list row with no follow state rather than "not following"', async () => {
    const [row] = (await graph.following(VIEWER)).items
    expect(row?.id).toBe(IDOL)
    expect(row?.viewerFollows).toBeUndefined()
  })

  it('rejects graph.status rather than answering "not following"', async () => {
    await expect(graph.status([IDOL])).rejects.toMatchObject({ code: 'NETWORK' })
  })

  it('answers each follow once the read succeeds', async () => {
    const STRANGER = id('Stranger')
    m.followService.getFollowStatusBatch.mockResolvedValue(new Map([[IDOL, true], [STRANGER, false]]))
    expect(await graph.status([IDOL, STRANGER])).toEqual({ [IDOL]: true, [STRANGER]: false })
    expect((await graph.following(VIEWER)).items[0]?.viewerFollows).toBe(true)
  })
})

describe('posts.thread on flat threads (v9/v10)', () => {
  beforeEach(() => {
    m.topology = { hasFlatThreads: true, repliesOutliveTheirParent: true }
    m.postService.getPostById.mockResolvedValue(post('Root', 1))
    m.provenAbsent.mockResolvedValue(new Set())
    m.replyService.getManyOrThrow.mockResolvedValue([])
  })

  it('re-reads the replies on a refresh, and reuses read pages only on a continuation', async () => {
    m.replyService.getReplies.mockResolvedValueOnce({ documents: [reply('One', 2)] })
    expect(ids((await posts.thread(id('Root'))).replies.items)).toEqual([id('One')])
    m.replyService.getReplies.mockResolvedValueOnce({ documents: [reply('One', 2), reply('Two', 3)] })
    expect(ids((await posts.thread(id('Root'))).replies.items)).toEqual([id('One'), id('Two')])

    m.replyService.getReplies.mockReset()
    m.replyService.getReplies.mockResolvedValueOnce({ documents: [reply('One', 2)], nextCursor: id('One') })
    const first = await posts.thread(id('Root'))
    expect(first.replies.cursor).not.toBeNull()
    // Another author's answer to One (the focus author's own would join the author thread).
    m.replyService.getReplies.mockResolvedValueOnce({ documents: [{ ...reply('Three', 4, 'One'), author: user(id('Other')) }] })
    const second = await posts.thread(id('Root'), first.replies.cursor)
    // Cumulative and re-nested; page 1 came from the cache.
    expect(second.replies.items.map(item => [item.id, item.depth])).toEqual([[id('One'), 0], [id('Three'), 1]])
    expect(m.replyService.getReplies).toHaveBeenCalledTimes(2)
    expect(m.replyService.getReplies).toHaveBeenLastCalledWith(id('Root'), { skipEnrichment: true, startAfter: id('One') })
    await expect(posts.thread(id('Other'), first.replies.cursor)).rejects.toMatchObject({ code: 'BAD_CURSOR' })
  })

  it('re-reads a thread\'s own quote targets on every load, leaving a quote elsewhere untouched (RC16-I-04, scoped per review item #1)', async () => {
    const quoted = post('Quoted', 1)
    // Resolved by some other screen's quote, never referenced by this thread.
    const elsewhere = post('Elsewhere', 1)
    m.postService.fetchPostsOrReplies.mockResolvedValue([quoted, elsewhere])
    m.postService.fetchQuotedTargets.mockResolvedValue([quoted, elsewhere])
    await attachQuotedPosts([post('ElsewhereQuote', 2, { quotedPostId: elsewhere.id })])
    expect(getCachedQuotedPost(elsewhere.id)).toEqual(elsewhere)

    // The thread's own root quotes `quoted`.
    m.postService.getPostById.mockResolvedValue(post('Root', 1, { quotedPostId: quoted.id }))
    await attachQuotedPosts([post('RootsQuote', 2, { quotedPostId: quoted.id })])
    expect(getCachedQuotedPost(quoted.id)).toEqual(quoted)

    // A plain (non-once) mock: this thread's root has no reply page cached yet,
    // so the fresh load below always calls through for it regardless.
    m.replyService.getReplies.mockResolvedValue({ documents: [reply('One', 2)], nextCursor: id('One') })
    const first = await posts.thread(id('Root'))
    // This page's own root referenced it: both document caches and the session
    // cache let go of it, so the next enrichment reads it again rather than
    // keep showing text from before a possible delete.
    expect(getCachedQuotedPost(quoted.id)).toBeNull()
    expect(m.postService.clearCache).toHaveBeenCalledWith(quoted.id)
    expect(m.replyService.clearCache).toHaveBeenCalledWith(quoted.id)
    // A quote this thread never references is left alone: the forget is scoped
    // to the page's own quote targets, not a blanket wipe of everything known.
    expect(getCachedQuotedPost(elsewhere.id)).toEqual(elsewhere)
    expect(m.postService.clearCache).not.toHaveBeenCalledWith(elsewhere.id)

    // A continuation's cumulative batch still carries the root, so its quote
    // target is read again too — every page load, not only the first.
    await attachQuotedPosts([post('RootsQuote2', 2, { quotedPostId: quoted.id })])
    m.postService.clearCache.mockClear()
    // Page 1 (`rootId:`) is served from the engine's own reply-page cache on a
    // continuation, so only the new page's fetch (`rootId:<cursor>`) actually
    // calls through here; a plain mock (not `Once`) leaves nothing queued
    // behind for a later test to accidentally consume.
    m.replyService.getReplies.mockResolvedValue({ documents: [{ ...reply('Three', 4, 'One'), author: user(id('Other')) }] })
    await posts.thread(id('Root'), first.replies.cursor)
    expect(m.postService.clearCache).toHaveBeenCalledWith(quoted.id)
  })

  it('keeps replies under a proved-deleted parent below a blank stub', async () => {
    m.replyService.getReplies.mockResolvedValue({ documents: [reply('Orphan', 5, 'Gone')] })
    m.provenAbsent.mockResolvedValue(new Set([id('Gone')]))
    const thread = await posts.thread(id('Root'))
    expect(validate(threadDTO, thread)).toEqual([])
    expect(thread.replies.items.map(item => [item.id, item.depth, item.deletedStub ?? false])).toEqual([
      [id('Gone'), 0, true], [id('Orphan'), 1, false],
    ])
    expect(thread.replies.items[0].author).toEqual({ id: '', username: null, displayName: '', avatar: { uri: null, dicebear: null }, resolved: false })
    expect(m.replyService.getManyOrThrow).not.toHaveBeenCalled()
  })

  it('keeps a live reply under its author-deleted parent where repliesOf lists no tombstones', async () => {
    m.topology = { ...m.topology, replyThreadsCarryLiveMarker: true }
    // The live-keyed thread page has the reply but not its tombstoned parent, nor the moderator-removed one.
    // Another author's replies (the focus author's own would join the author thread).
    const theirs = (r: Reply): Reply => ({ ...r, author: user(id('Other')) })
    m.replyService.getReplies.mockResolvedValue({ documents: [theirs(reply('Orphan', 5, 'Tomb')), theirs(reply('Under', 6, 'Removed'))] })
    m.replyService.getManyOrThrow.mockResolvedValue([{ ...theirs(reply('Tomb', 4)), content: '', deleted: true }])
    m.provenAbsent.mockResolvedValue(new Set([id('Removed')]))
    const thread = await posts.thread(id('Root'))
    expect(validate(threadDTO, thread)).toEqual([])
    expect(m.replyService.getManyOrThrow).toHaveBeenCalledWith([id('Tomb'), id('Removed')])
    expect(m.provenAbsent).toHaveBeenCalledWith('reply', [id('Removed')], { throwOnError: true })
    expect(thread.replies.items.map(item => [item.id, item.depth, item.deleted, item.deletedStub ?? false])).toEqual([
      [id('Tomb'), 0, true, false], [id('Orphan'), 1, false, false],
      [id('Removed'), 0, true, true], [id('Under'), 1, false, false],
    ])
  })

  describe('where a removal record keeps the reply a removed reply answered (social v20)', () => {
    const theirs = (r: Reply): Reply => ({ ...r, author: user(id('Other')) })
    const removal = (replyToReplyId?: string) => ({
      documentId: '', documentOwnerId: '', moderatorId: '', reason: '', removedAt: 1, documentHash: '', restoredAt: null, restoredBy: null,
      kept: replyToReplyId ? { replyToReplyId } : {},
    })
    let getRemovals: MockInstance<typeof moderationService.getRemovals>

    beforeEach(() => {
      m.topology = { ...m.topology, replyThreadsCarryLiveMarker: true, removedRepliesKeepTheirParent: true }
      getRemovals = vi.spyOn(moderationService, 'getRemovals')
    })
    afterEach(() => getRemovals.mockRestore())

    it('puts a removed nested reply\'s stub back under the reply it answered, with the replies under it', async () => {
      // Top > Removed > Under: the thread page lists Top and Under; Removed is gone, and its record names Top.
      m.replyService.getReplies.mockResolvedValue({ documents: [theirs(reply('Top', 3)), theirs(reply('Under', 6, 'Removed'))] })
      m.provenAbsent.mockResolvedValue(new Set([id('Removed')]))
      getRemovals.mockResolvedValue(new Map([[id('Removed'), removal(id('Top'))]]))
      const thread = await posts.thread(id('Root'))
      expect(validate(threadDTO, thread)).toEqual([])
      expect(getRemovals.mock.calls).toEqual([['reply', [id('Removed')]]])
      expect(thread.replies.items.map(item => [item.id, item.depth, item.deletedStub ?? false])).toEqual([
        [id('Top'), 0, false], [id('Removed'), 1, true], [id('Under'), 1, false],
      ])
    })

    it('does the same on a continuation that reads only its new page, under a parent an earlier page holds', async () => {
      m.replyService.getReplies.mockResolvedValueOnce({ documents: [theirs(reply('Top', 3))], nextCursor: id('Top') })
      const first = await posts.thread(id('Root'))
      expect(first.replies.cursor).not.toBeNull()
      m.replyService.getReplies.mockResolvedValueOnce({ documents: [theirs(reply('Under', 6, 'Removed'))] })
      m.provenAbsent.mockResolvedValue(new Set([id('Removed')]))
      getRemovals.mockResolvedValue(new Map([[id('Removed'), removal(id('Top'))]]))
      const more = await posts.thread(id('Root'), first.replies.cursor, { delta: true })
      expect(getRemovals.mock.calls).toEqual([['reply', [id('Removed')]]])
      // Only the rows the caller lacks, and where the whole thread now places them.
      expect(more.replies.items.map(item => [item.id, item.depth, item.deletedStub ?? false])).toEqual([
        [id('Removed'), 1, true], [id('Under'), 1, false],
      ])
      expect(more.layout?.map(row => [row.id, row.depth])).toEqual([[id('Top'), 0], [id('Removed'), 1], [id('Under'), 1]])
    })

    it('leaves the stub at the top when the record names no parent, and reads no record on a cut that keeps none', async () => {
      m.replyService.getReplies.mockResolvedValue({ documents: [theirs(reply('Top', 3)), theirs(reply('Under', 6, 'Removed'))] })
      m.provenAbsent.mockResolvedValue(new Set([id('Removed')]))
      getRemovals.mockResolvedValue(new Map([[id('Removed'), removal()]]))
      const top = [[id('Top'), 0, false], [id('Removed'), 0, true], [id('Under'), 1, false]]
      const shape = async () => (await posts.thread(id('Root'))).replies.items.map(item => [item.id, item.depth, item.deletedStub ?? false])
      expect(await shape()).toEqual(top)
      getRemovals.mockClear()
      m.topology = { ...m.topology, removedRepliesKeepTheirParent: false }
      expect(await shape()).toEqual(top)
      expect(getRemovals).not.toHaveBeenCalled()
    })
  })

  it('keeps a reply under a parent the moderators hid below a hidden stub, withheld and never "deleted" (social v18)', async () => {
    m.topology = { ...m.topology, replyThreadsCarryLiveMarker: true }
    const theirs = (r: Reply): Reply => ({ ...r, author: user(id('Other')) })
    m.replyService.getReplies.mockResolvedValue({ documents: [theirs(reply('Kid', 5, 'Hid'))] })
    m.replyService.getManyOrThrow.mockResolvedValue([{ ...theirs(reply('Hid', 4)), content: 'secret', moderation: { mod: 1, modLabel: 2 } }])
    m.provenAbsent.mockResolvedValue(new Set())
    const thread = await posts.thread(id('Root'))
    expect(validate(threadDTO, thread)).toEqual([])
    expect(thread.replies.items.map(item => [item.id, item.depth, item.deleted, item.deletedStub ?? false, item.hiddenStub ?? false])).toEqual([
      [id('Hid'), 0, false, false, true], [id('Kid'), 1, false, false, false],
    ])
    const [stub] = thread.replies.items
    expect(stub).toMatchObject({ content: '', moderation: { hidden: true, withheld: true }, author: { id: '' } })
    // The hidden reply's own text and marks never reach the host.
    expect(JSON.stringify(stub)).not.toMatch(/secret/)
  })

  it('rejects the page when a missing parent cannot be read, instead of dropping the replies under it', async () => {
    m.topology = { ...m.topology, replyThreadsCarryLiveMarker: true }
    m.replyService.getReplies.mockResolvedValue({ documents: [reply('Orphan', 5, 'Tomb')] })
    m.replyService.getManyOrThrow.mockRejectedValue(new Error('DAPI unavailable'))
    await expect(posts.thread(id('Root'))).rejects.toBeDefined()
  })
})

describe('posts.get and posts.thread: missing vs unreadable', () => {
  const POST_ID = docId('Gone')

  it('answers null only when proved reads find neither a post nor a reply', async () => {
    m.postService.getPostById.mockResolvedValue(null)
    m.replyService.getReplyById.mockResolvedValue(null)
    m.documentExists.mockResolvedValue(false)
    expect(await posts.get(POST_ID)).toBeNull()
    expect((await posts.thread(POST_ID)).focus).toBeNull()
    expect(m.documentExists.mock.calls.map(([doc]) => doc.type).sort()).toEqual(['post', 'post', 'reply', 'reply'])
  })

  it('skips lib\'s document cache for a fresh read only', async () => {
    m.postService.getPostById.mockResolvedValue(null)
    m.replyService.getReplyById.mockResolvedValue(null)
    m.documentExists.mockResolvedValue(false)
    m.postService.clearCache.mockClear()
    m.replyService.clearCache.mockClear()
    await posts.get(POST_ID)
    expect(m.postService.clearCache).not.toHaveBeenCalled()
    expect(await posts.get(POST_ID, { fresh: true })).toBeNull()
    expect(m.postService.clearCache).toHaveBeenCalledWith(POST_ID)
    expect(m.replyService.clearCache).toHaveBeenCalledWith(POST_ID)
  })

  it('skips the cache for a bare repost\'s target too: a target deleted since reads as missing', async () => {
    m.topology = { hashtagsAreInline: true, repostsAreQuotes: true }
    const target = { ...post('Target', 1), id: docId('Target') }
    const repost = { ...post('Repost', 2, { content: '', quotedPostId: target.id }), id: POST_ID }
    let targetCached = true
    m.postService.clearCache.mockImplementation((cleared?: string) => {
      if (cleared === target.id) targetCached = false
    })
    m.postService.getPostById.mockImplementation(async (wanted: string) =>
      wanted === POST_ID ? repost : targetCached ? target : null,
    )
    m.replyService.getReplyById.mockResolvedValue(null)
    m.documentExists.mockResolvedValue(false)

    expect((await posts.get(POST_ID))?.id).toBe(target.id)
    expect(await posts.get(POST_ID, { fresh: true })).toBeNull()
    m.postService.clearCache.mockReset()
    m.postService.getPostById.mockReset()
  })

  it('answers null without a read for an id no document can have', async () => {
    m.postService.getPostById.mockResolvedValue(null)
    m.replyService.getReplyById.mockResolvedValue(null)
    expect(await posts.get('1'.repeat(44))).toBeNull()
    expect(m.documentExists).not.toHaveBeenCalled()
  })

  it('rejects, with the failure classified, when lib\'s read and the proof both fail', async () => {
    m.postService.getPostById.mockResolvedValue(null)
    m.replyService.getReplyById.mockResolvedValue(null)
    m.documentExists.mockRejectedValue(new Error('transport error: grpc error: Failed to fetch'))
    await expect(posts.get(POST_ID)).rejects.toMatchObject({ code: 'NETWORK', message: expect.stringContaining('Failed to fetch') })
    await expect(posts.thread(POST_ID)).rejects.toMatchObject({ code: 'NETWORK' })
    m.documentExists.mockRejectedValue(new Error('wait_for_state_transition_result timed out'))
    await expect(posts.get(POST_ID)).rejects.toMatchObject({ code: 'TIMEOUT' })
  })

})

describe('posts.get for a link in a private post', () => {
  const POST_ID = docId('Linked')
  const VIEWER = id('Viewer')
  const linked = { ...post('Linked', 1), id: POST_ID }
  const knownBlockStatus = () =>
    m.postService.enrichPostsBatch.mockImplementation(async (list: Post[]) =>
      list.map(item => ({ ...item, _enrichment: { authorIsBlocked: false } })))

  beforeEach(() => clearPrivateIds())

  it('keeps its ids out of forwarded logs, and rejects with its code only', async () => {
    m.postService.getPostById.mockResolvedValue(null)
    m.replyService.getReplyById.mockResolvedValue(null)
    m.documentExists.mockRejectedValue(new Error(`transport error: Failed to fetch ${POST_ID}`))
    const failure = await posts.get(POST_ID, { fresh: true, private: true }).catch((error: unknown) => error)
    expect(failure).toMatchObject({ code: 'NETWORK', message: 'The linked post could not be read' })
    expect(withoutPrivateIds(`Error getting post ${POST_ID}`)).toBe('Error getting post [private]')
  })

  it('hides an id run into a longer base58 token, as a gateway\'s error text can', async () => {
    m.postService.getPostById.mockResolvedValue(null)
    m.replyService.getReplyById.mockResolvedValue(null)
    m.documentExists.mockRejectedValue(new Error('unavailable'))
    await posts.get(POST_ID, { fresh: true, private: true }).catch(() => undefined)
    expect(withoutPrivateIds(`grpc status: abc${POST_ID}xyz failed`)).toBe('grpc status: abc[private]xyz failed')
    expect(withoutPrivateIds(`other ${id('Other')}`)).toBe(`other ${id('Other')}`)
  })

  it('hides a 43-character id with one base58 character beside it', async () => {
    const short = 'Short'.padEnd(43, 'x')
    m.postService.getPostById.mockResolvedValue(null)
    m.replyService.getReplyById.mockResolvedValue(null)
    m.documentExists.mockRejectedValue(new Error('unavailable'))
    await posts.get(short, { fresh: true, private: true }).catch(() => undefined)
    expect(withoutPrivateIds(`id ${short}z failed`)).toBe('id [private]z failed')
    expect(withoutPrivateIds(`id z${short} failed`)).toBe('id z[private] failed')
  })

  it('hides the author it read, never the viewer', async () => {
    m.viewer = VIEWER
    knownBlockStatus()
    m.postService.getPostById.mockResolvedValue(linked)
    expect((await posts.get(POST_ID, { fresh: true, private: true }))?.id).toBe(POST_ID)
    expect(withoutPrivateIds(`profile ${AUTHOR} for ${VIEWER}`)).toBe(`profile [private] for ${VIEWER}`)
  })

  it('hides nothing for a public read', async () => {
    m.viewer = VIEWER
    knownBlockStatus()
    m.postService.getPostById.mockResolvedValue(linked)
    await posts.get(POST_ID, { fresh: true })
    expect(withoutPrivateIds(`post ${POST_ID} by ${AUTHOR}`)).toBe(`post ${POST_ID} by ${AUTHOR}`)
  })

  it('rejects when the author\'s block status could not be read, rather than showing the post', async () => {
    m.viewer = VIEWER
    m.postService.getPostById.mockResolvedValue(linked)
    await expect(posts.get(POST_ID, { fresh: true, private: true })).rejects.toMatchObject({
      code: 'NETWORK',
      message: 'The linked post could not be read',
    })
  })
})

describe('posts.get and posts.thread: missing vs unreadable (continued)', () => {
  const POST_ID = docId('Gone')

  it('reads again when the proof finds the post lib reported missing, and rejects if it still cannot', async () => {
    m.postService.getPostById.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...post('Gone', 1), id: POST_ID })
    m.replyService.getReplyById.mockResolvedValue(null)
    m.documentExists.mockImplementation(async (doc: { type: string }) => doc.type === 'post')
    expect((await posts.get(POST_ID))?.id).toBe(POST_ID)

    m.postService.getPostById.mockResolvedValue(null)
    await expect(posts.get(POST_ID)).rejects.toMatchObject({ code: 'NETWORK' })
  })

  describe('a post the moderators hid (social v18)', () => {
    const hidden = { mod: 1, modLabel: 4, $moderatedBy: id('Mod'), $moderatedAt: 7000 }
    const withheld = { id: POST_ID, content: '', moderation: { hidden: true, withheld: true } }

    afterEach(() => {
      vi.unstubAllEnvs()
      m.documentFields.mockReset()
    })

    it('is a withheld stub, not "missing" or a read failure, when lib answers null for it', async () => {
      m.postService.getPostById.mockResolvedValue(null)
      m.replyService.getReplyById.mockResolvedValue(null)
      m.documentExists.mockResolvedValue(true)
      m.documentFields.mockImplementation(async (doc: { type: string }) => doc.type === 'post' ? { $ownerId: AUTHOR, $createdAt: 5000, content: 'secret', ...hidden } : null)
      const dto = await posts.get(POST_ID)
      expect(dto).toMatchObject(withheld)
      expect(dto?.createdAt).toEqual(new Date(5000))
      expect(validate(postDTO, dto)).toEqual([])
      m.topology = { hasFlatThreads: true, repliesOutliveTheirParent: true }
      m.provenAbsent.mockResolvedValue(new Set())
      m.replyService.getReplies.mockResolvedValue({ documents: [] })
      expect((await posts.thread(POST_ID)).focus).toMatchObject(withheld)
    })

    it('stays a read failure when the hidden-or-not read fails too', async () => {
      m.postService.getPostById.mockResolvedValue(null)
      m.replyService.getReplyById.mockResolvedValue(null)
      m.documentExists.mockResolvedValue(true)
      m.documentFields.mockRejectedValue(new Error('transport error: Failed to fetch'))
      await expect(posts.get(POST_ID)).rejects.toMatchObject({ code: 'NETWORK' })
    })

    it('withholds a hidden post lib handed over, content and author included', async () => {
      m.postService.getPostById.mockResolvedValue({ ...post('Gone', 1), id: POST_ID, content: 'secret', moderation: { mod: 1, modLabel: 4 } })
      const dto = await posts.get(POST_ID)
      expect(dto).toMatchObject(withheld)
      expect(dto?.author.id).toBe('')
    })

    it('labels it on an archival build, with the content', async () => {
      vi.stubEnv('NEXT_PUBLIC_MODERATION_VIEW', 'all')
      m.postService.getPostById.mockResolvedValue({
        ...post('Gone', 1), id: POST_ID, content: 'secret', moderation: { mod: 1, modLabel: 4, moderatedBy: AUTHOR, moderatedAt: 7000, restricted: true },
      })
      const dto = await posts.get(POST_ID)
      expect(dto).toMatchObject({ content: 'secret', moderation: { hidden: true, restricted: true, label: 4, by: AUTHOR, at: new Date(7000) } })
      expect(validate(postDTO, dto)).toEqual([])
    })

    it('is not listed in a browsing list on an official build', async () => {
      m.topology = { hashtagsAreInline: true }
      m.postService.queryForDisplay.mockResolvedValue({
        documents: [post('Shown', 2), { ...post('Hid', 1), moderation: { mod: 1, modLabel: 4 } }],
      })
      expect(ids((await feed.hashtag({ tag: 'dash' })).items)).toEqual([id('Shown')])
    })

    it('is listed, labelled, on an archival build', async () => {
      vi.stubEnv('NEXT_PUBLIC_MODERATION_VIEW', 'all')
      m.topology = { hashtagsAreInline: true }
      m.postService.queryForDisplay.mockResolvedValue({
        documents: [post('Shown', 2), { ...post('Hid', 1), moderation: { mod: 1, modLabel: 4 } }],
      })
      const { items } = await feed.hashtag({ tag: 'dash' })
      expect(ids(items)).toEqual([id('Shown'), id('Hid')])
      expect(items[1].moderation).toMatchObject({ hidden: true, label: 4, reason: 'Spam' })
      expect(validate(page(postDTO), { items, cursor: null, hasMore: false })).toEqual([])
    })

    it('sends the charter\'s text for a label, and none for a label it does not resolve (never a number)', async () => {
      vi.stubEnv('NEXT_PUBLIC_MODERATION_VIEW', 'all')
      m.topology = { hashtagsAreInline: true }
      m.postService.queryForDisplay.mockResolvedValue({
        documents: [
          { ...post('Known', 3), moderation: { mod: 1, modLabel: 4 } },
          { ...post('Unknown', 2), moderation: { mod: 1, modLabel: 9 } },
          { ...post('Quoting', 1, { quotedPost: { ...post('QuotedHid', 0), moderation: { mod: 1, modLabel: 4 } } }) },
        ],
      })
      const { items } = await feed.hashtag({ tag: 'dash' })
      expect(items[0].moderation?.reason).toBe('Spam')
      expect(items[1].moderation).not.toHaveProperty('reason')
      expect(items[2].quoted?.moderation?.reason).toBe('Spam')
      expect(m.charterReasonText.mock.calls.map(([, label]) => label).sort()).toEqual([4, 9])
    })
  })

  it('flat threads: reports a root as removed only when proved absent', async () => {
    m.topology = { hasFlatThreads: true, referencesMayDangle: true }
    const root = docId('Root')
    m.postService.getPostById.mockResolvedValue(null)
    m.replyService.getReplyById.mockResolvedValue({ ...reply('Leaf', 2), parentId: root, rootPostId: root })
    m.replyService.getReplies.mockResolvedValue({ documents: [] })
    m.documentExists.mockResolvedValue(false)
    expect((await posts.thread(id('Leaf'))).removedAncestorIds).toEqual([root])

    m.documentExists.mockRejectedValue(new Error('no available addresses to retry'))
    await expect(posts.thread(id('Leaf'))).rejects.toMatchObject({ code: 'NETWORK' })
  })
})

describe('feed.hashtag', () => {
  it('v9/v10: pages tagAndTime by document cursor, in storage form, per tag', async () => {
    m.topology = { hashtagsAreInline: true }
    const full = Array.from({ length: 50 }, (_, n) => post(`Tag${n + 1}`, 100 - n))
    m.postService.queryForDisplay.mockResolvedValueOnce({ documents: full }).mockResolvedValueOnce({ documents: [post('Last', 1)] })
    const first = await feed.hashtag({ tag: '$DASH' })
    expect(m.postService.queryForDisplay.mock.calls[0][0].where[0]).toEqual(['hashtag', '==', 'dash_cashtag'])
    expect(validate(page(postDTO), first)).toEqual([])
    const second = await feed.hashtag({ tag: 'dash_cashtag', cursor: first.cursor })
    expect(m.postService.queryForDisplay.mock.calls[1][0].startAfter).toBe(full[49].id)
    expect(second).toMatchObject({ cursor: null, hasMore: false })
    await expect(feed.hashtag({ tag: '#Other', cursor: first.cursor })).rejects.toMatchObject({ code: 'BAD_CURSOR' })
  })

  it('v2: keeps a post one of its taggers wrote, whoever tagged it last', async () => {
    m.getPostIdsByHashtag.mockResolvedValue([
      { postId: id('Tagged'), $ownerId: id('Stranger') },
      { postId: id('Tagged'), $ownerId: AUTHOR },
      { postId: id('Forged'), $ownerId: id('Stranger') },
    ])
    m.postService.getPostsByIds.mockResolvedValue([post('Tagged', 2), post('Forged', 1)])
    expect(ids((await feed.hashtag({ tag: '#Yappr' })).items)).toEqual([id('Tagged')])
    expect(m.getPostIdsByHashtag).toHaveBeenCalledWith('yappr', { throwOnError: true })
  })
})

describe('a bare repost of a quote', () => {
  it.each([
    ['a reply', { quotedReplyId: id('NestedReply') }, { ...post('NestedReply', 0), targetKind: 'reply' as const }],
    ['a post', { quotedPostId: id('NestedPost') }, post('NestedPost', 0)],
  ])('shows the quote with what it quotes when that is %s', async (_, field, nested) => {
    m.topology = { hashtagsAreInline: true, repostsAreQuotes: true }
    const quote = post('Quote', 1, field)
    m.postService.queryForDisplay.mockResolvedValue({
      documents: [post('Repost', 2, { content: '', quotedPostId: quote.id, quotedPost: quote })],
    })
    m.postService.fetchQuotedTargets.mockResolvedValue([nested])
    m.postService.fetchPostsOrReplies.mockResolvedValue([nested])

    const { items } = await feed.hashtag({ tag: 'dash' })

    expect(items[0]).toMatchObject({ bareRepost: true, quoted: { id: quote.id, quoted: { id: nested.id, content: nested.content } } })
    expect(validate(page(postDTO), { items, cursor: null, hasMore: false })).toEqual([])
    // The page's own objects keep what they had.
    expect(quote.quotedPost).toBeUndefined()

    // Deleted since: the next load reads it again rather than showing the cached text.
    m.postService.fetchQuotedTargets.mockResolvedValue([])
    m.postService.fetchPostsOrReplies.mockResolvedValue([])
    const again = await feed.hashtag({ tag: 'dash' })
    expect(again.items[0].quoted).toMatchObject({ id: quote.id })
    expect(again.items[0].quoted?.quoted).toBeUndefined()
  })
})

describe('Top sorts', () => {
  it('rejects without rankings, widens K and returns only unseen ids, and ties cursors to the window', async () => {
    await expect(feed.home({ tab: 'forYou', sort: 'top' })).rejects.toMatchObject({ code: 'NOT_SUPPORTED' })
    m.topology = { likesAreIndexOnly: true }
    const ranked = Array.from({ length: 25 }, (_, n) => post(`Top${n + 1}`, n))
    m.topLikedPostsHydrated.mockResolvedValueOnce(ranked.slice(0, 20)).mockResolvedValueOnce([...ranked].reverse())
    const first = await feed.home({ tab: 'forYou', sort: 'top' })
    expect(first.items).toHaveLength(20)
    const second = await feed.home({ tab: 'forYou', sort: 'top', cursor: first.cursor })
    expect(ids(second.items)).toEqual(ids(ranked.slice(20).reverse()))
    expect(m.topLikedPostsHydrated).toHaveBeenLastCalledWith({ limit: 40, window: 'all', force: true, throwOnError: true })
    expect(second.hasMore).toBe(false)
    await expect(feed.home({ tab: 'forYou', sort: 'top', window: 'today', cursor: first.cursor })).rejects.toMatchObject({ code: 'BAD_CURSOR' })
  })

  it('reads Explore\'s Top posts afresh on a refresh, past the minute-long ranked cache (RC16-I-04)', async () => {
    m.topology = { likesAreIndexOnly: true }
    m.topLikedPostsHydrated.mockResolvedValueOnce([post('Top1', 1)]).mockResolvedValueOnce([post('Top1', 1)])
    await explore.topPosts({ window: 'today' })
    expect(m.topLikedPostsHydrated).toHaveBeenLastCalledWith({ limit: 20, window: 'today', force: false, throwOnError: true })
    await explore.topPosts({ window: 'today', refresh: true })
    expect(m.topLikedPostsHydrated).toHaveBeenLastCalledWith({ limit: 20, window: 'today', force: true, throwOnError: true })
  })

  it('reads Home\'s first Top page afresh on a refresh, past the minute-long ranked cache (RC16-I-04)', async () => {
    m.topology = { likesAreIndexOnly: true }
    m.topLikedPostsHydrated.mockResolvedValueOnce([post('Top1', 1)]).mockResolvedValueOnce([post('Top1', 1)])
    await feed.home({ tab: 'forYou', sort: 'top' })
    expect(m.topLikedPostsHydrated).toHaveBeenLastCalledWith({ limit: 20, window: 'all', force: false, throwOnError: true })
    await feed.home({ tab: 'forYou', sort: 'top', refresh: true })
    expect(m.topLikedPostsHydrated).toHaveBeenLastCalledWith({ limit: 20, window: 'all', force: true, throwOnError: true })
  })

  it('reads a tag\'s Top posts afresh on a refresh, past the minute-long ranked cache (RC16-I-04)', async () => {
    m.topology = { likesAreIndexOnly: true }
    m.topLikedPostsHydrated.mockResolvedValueOnce([post('Top1', 1)]).mockResolvedValueOnce([post('Top1', 1)])
    await feed.hashtag({ tag: '#Dash', sort: 'top', window: 'today' })
    expect(m.topLikedPostsHydrated).toHaveBeenLastCalledWith({ hashtag: 'dash', limit: 20, window: 'today', force: false, throwOnError: true })
    await feed.hashtag({ tag: '#Dash', sort: 'top', window: 'today', refresh: true })
    expect(m.topLikedPostsHydrated).toHaveBeenLastCalledWith({ hashtag: 'dash', limit: 20, window: 'today', force: true, throwOnError: true })
  })

  it('reads a profile\'s Top tab afresh on a refresh, past the minute-long ranked cache (RC16-I-04)', async () => {
    m.topology = { likesAreIndexOnly: true }
    m.topLikedPostsHydrated.mockResolvedValueOnce([post('Top1', 1)]).mockResolvedValueOnce([post('Top1', 1)])
    await profiles.posts({ id: AUTHOR, tab: 'top' })
    expect(m.topLikedPostsHydrated).toHaveBeenLastCalledWith({ postAuthor: AUTHOR, limit: 10, window: 'all', force: false, throwOnError: true })
    await profiles.posts({ id: AUTHOR, tab: 'top', refresh: true })
    expect(m.topLikedPostsHydrated).toHaveBeenLastCalledWith({ postAuthor: AUTHOR, limit: 10, window: 'all', force: true, throwOnError: true })
  })
})

describe('Following feed', () => {
  it('rejects a load lib reported as an empty page', async () => {
    await expect(feed.home({ tab: 'following' })).rejects.toMatchObject({ code: 'NOT_SIGNED_IN' })
    m.viewer = AUTHOR
    m.loadFollowingFeed.mockImplementationOnce(async ({ onBatchReady }) => onBatchReady([], null, false))
    await expect(feed.home({ tab: 'following' })).rejects.toMatchObject({ code: 'NETWORK' })
    m.loadFollowingFeed.mockImplementationOnce(async ({ onBatchReady, enrichProgressively }) => {
      onBatchReady([], null, false)
      enrichProgressively([])
    })
    expect(await feed.home({ tab: 'following' })).toEqual({ items: [], cursor: null, hasMore: false })
  })
})

describe('v10 quote split', () => {
  const bare = (key: string) => post(key, 1, { content: '', quotedPostId: id('Target') })

  it('splits bare reposts from quotes for the counts and both tabs, flagging a full list', async () => {
    m.topology = { repostsAreQuotes: true }
    m.loadEngagementCounts.mockResolvedValue({ likes: 4, reposts: 0, quotes: 3 })
    m.postService.getQuotePosts.mockResolvedValue([bare('Bare1'), bare('Bare2'), post('Quote1', 1, { quotedPostId: id('Target') })])
    const target = { id: id('Target'), kind: 'post' as const }
    expect(await posts.engagementCounts(target)).toEqual({ likes: 4, reposts: 2, quotes: 1, truncated: false })
    const reposts = await posts.engagements(target, 'reposts')
    expect(validate(engagementPage, reposts)).toEqual([])
    expect(reposts.items.map(entry => entry.quote?.id)).toEqual([id('Bare1'), id('Bare2')])

    m.postService.getQuotePosts.mockResolvedValue(Array.from({ length: 100 }, (_, n) => bare(`B${n + 1}`)))
    const full = await posts.engagements(target, 'reposts')
    expect(full).toMatchObject({ truncated: true, hasMore: true })
    expect(await posts.engagementCounts(target)).toMatchObject({ reposts: 100, truncated: true })
  })

  it('serves the counts from the cached split, and re-reads it when asked to', async () => {
    m.topology = { repostsAreQuotes: true }
    m.loadEngagementCounts.mockResolvedValue({ likes: 0, reposts: 0, quotes: 2 })
    m.postService.getQuotePosts.mockResolvedValue([bare('Fresh1'), post('Fresh2', 1, { quotedPostId: id('Cached') })])
    const target = { id: id('Cached'), kind: 'post' as const }
    expect(await posts.engagementCounts(target)).toMatchObject({ reposts: 1, quotes: 1 })
    m.postService.getQuotePosts.mockResolvedValue([bare('Fresh1'), post('Fresh2', 1, { quotedPostId: id('Cached') }), post('Fresh3', 2, { quotedPostId: id('Cached') })])
    expect(await posts.engagementCounts(target)).toMatchObject({ reposts: 1, quotes: 1 })
    expect(await posts.engagementCounts(target, true)).toMatchObject({ reposts: 1, quotes: 2 })
  })
})

describe('posts.poll', () => {
  it('degrades each part alone, as poll-card does', async () => {
    m.viewer = AUTHOR
    m.getPoll.mockResolvedValue({ id: id('Poll'), ownerId: AUTHOR, createdAt: new Date(1), question: 'Q?', options: ['a', 'b'], multiChoice: false })
    m.getTally.mockRejectedValue(new Error('proof failed'))
    m.getMyVotes.mockRejectedValue(new Error('timeout'))
    const poll = await posts.poll({ id: id('Poll') })
    expect(validate(pollDTO, poll)).toEqual([])
    expect(poll).toMatchObject({ totalVotes: null, myVotes: null, options: [{ text: 'a', votes: 0 }, { text: 'b', votes: 0 }] })
    m.getTally.mockResolvedValue({ counts: [2, 1], total: 3 })
    m.getMyVotes.mockResolvedValue([0])
    expect(await posts.poll({ id: id('Poll') })).toMatchObject({ totalVotes: 3, myVotes: [0], options: [{ votes: 2 }, { votes: 1 }] })
  })

  it('answers null for a poll proved missing, and rejects one it cannot read', async () => {
    const poll = docId('Poll')
    m.getPoll.mockResolvedValue(null)
    m.documentExists.mockResolvedValue(false)
    expect(await posts.poll({ id: poll })).toBeNull()
    expect(m.documentExists).toHaveBeenCalledWith(expect.objectContaining({ type: 'poll', id: poll }))
    m.documentExists.mockRejectedValue(new Error('no available addresses to retry'))
    await expect(posts.poll({ id: poll })).rejects.toMatchObject({ code: 'NETWORK' })
  })
})

describe('profiles.posts Posts tab (v2/v9 reposts)', () => {
  it('places each repost on the page its time falls in, flushing the rest on the last page', async () => {
    const own = Array.from({ length: 60 }, (_, n) => post(`Own${n + 1}`, 1000 - n * 10))
    m.postService.getUserPosts.mockResolvedValueOnce({ documents: own.slice(0, 50) }).mockResolvedValueOnce({ documents: own.slice(50) })
    const repost = (key: string, at: number) => ({ ...post(key, 0), author: user(id('Other')), repostedBy: { id: AUTHOR }, repostTimestamp: new Date(at) })
    m.getUserReposts.mockResolvedValue([{}])
    m.resolveUserReposts.mockResolvedValue([repost('New', 995), repost('Old', 455), repost('Ancient', 1)])
    const first = await profiles.posts({ id: AUTHOR, tab: 'posts' })
    expect(ids(first.items).slice(0, 2)).toEqual([own[0].id, id('New')])
    expect(ids(first.items)).not.toContain(id('Old'))
    const second = await profiles.posts({ id: AUTHOR, tab: 'posts', cursor: first.cursor })
    expect(ids(second.items)).toEqual([...ids(own.slice(50, 55)), id('Old'), ...ids(own.slice(55)), id('Ancient')])
    expect(second.cursor).toBeNull()
  })
})

describe('posts.thread continuations hydrate only the new page (MARCH-5)', () => {
  const PAGE = 20
  const PAGES = 10
  /**
   * `PAGES` raw reply pages of `PAGE` replies, each page's last reply its
   * cursor. Every fifth reply past the first page answers one a page earlier
   * (a later page nesting under an earlier one), and every ninth is the
   * author's own (the author thread is listed first).
   */
  const pagedThread = () => {
    const all = Array.from({ length: PAGES * PAGE }, (_, n) => {
      const under = n >= PAGE && n % 5 === 0 ? `R${n + 1 - PAGE}` : undefined
      const entry = reply(`R${n + 1}`, 10 + n, under)
      return n % 9 === 0 ? entry : { ...entry, author: user(id(`U${n % 7}`)) }
    })
    m.replyService.getReplies.mockImplementation(async (_root: string, options: { startAfter?: string }) => {
      const start = options.startAfter ? all.findIndex(entry => entry.id === options.startAfter) + 1 : 0
      const documents = all.slice(start, start + PAGE)
      return { documents, ...(start + PAGE < all.length ? { nextCursor: documents[documents.length - 1].id } : {}) }
    })
  }
  const enriched = () => m.postService.enrichPostsBatch.mock.calls.reduce((sum, [list]) => sum + (list as Post[]).length, 0)

  /** Page through the whole thread; with `delta`, merge each answer into the replies held, as the app does. */
  async function pageThrough(delta: boolean, focus = id('Root')) {
    vi.clearAllMocks()
    let thread = await posts.thread(focus)
    let bytes = JSON.stringify(thread).length
    const held = new Map(thread.replies.items.map(item => [item.id, item]))
    while (thread.replies.cursor) {
      const next = await posts.thread(focus, thread.replies.cursor, { delta })
      bytes += JSON.stringify(next).length
      if (next.layout) {
        expect(validate(threadDTO, next)).toEqual([])
        for (const item of next.replies.items) held.set(item.id, item)
        const items = next.layout.map(slot => {
          const item = held.get(slot.id)
          if (!item) throw new Error(`The layout places ${slot.id}, which was never sent`)
          return { ...item, ...slot }
        })
        thread = { ...next, replies: { ...next.replies, items }, layout: undefined }
      } else {
        thread = next
      }
    }
    return { thread, bytes, enriched: enriched(), focusReads: m.postService.getPostById.mock.calls.length, absentProofs: m.provenAbsent.mock.calls.length }
  }

  beforeEach(() => {
    m.topology = { hasFlatThreads: true, repliesOutliveTheirParent: true }
    m.postService.getPostById.mockResolvedValue(post('Root', 1))
    m.provenAbsent.mockResolvedValue(new Set())
    m.replyService.getManyOrThrow.mockResolvedValue([])
    pagedThread()
  })

  it('enriches each reply once and reads the focus once, and merges to the thread a whole read gives', async () => {
    let started = performance.now()
    const whole = await pageThrough(false)
    const wholeMs = performance.now() - started
    started = performance.now()
    const merged = await pageThrough(true)
    const deltaMs = performance.now() - started
    console.info(`[MARCH-5] ${PAGES} pages x ${PAGE} replies. Cumulative: enriched ${whole.enriched} posts, ${whole.focusReads} focus reads, `
      + `${whole.absentProofs} absence proofs, ${(whole.bytes / 1024).toFixed(0)} KiB sent, ${wholeMs.toFixed(1)} ms. `
      + `Delta: enriched ${merged.enriched}, ${merged.focusReads} focus reads, ${merged.absentProofs} absence proofs, `
      + `${(merged.bytes / 1024).toFixed(0)} KiB sent, ${deltaMs.toFixed(1)} ms`)

    // Each shown reply once (past the rendered depth they are only counted), plus the focus.
    expect(merged.enriched).toBe(1 + whole.thread.replies.items.length)
    expect(whole.enriched).toBeGreaterThan(4 * merged.enriched)
    expect(merged.focusReads).toBe(1)
    expect(merged.thread.replies.items).toEqual(whole.thread.replies.items)
    expect(merged.thread.replies.items.map(item => item.depth)).toContain(1)
    expect(merged.thread.replies.items[0].isAuthorThread).toBe(true)
    // Each reply's DTO is sent once; only the small layout is resent.
    expect(merged.bytes * 2).toBeLessThan(whole.bytes)
  })

  it('keeps the session where it was when a continuation is cancelled, so asking again still continues it', async () => {
    const first = await posts.thread(id('Root'))
    const controller = new AbortController()
    // The host gives up while the page is being hydrated.
    m.postService.enrichPostsBatch.mockImplementationOnce(async (list: Post[]) => {
      controller.abort()
      return list
    })
    await expect(startWithSignal(controller.signal, () => posts.thread(id('Root'), first.replies.cursor, { delta: true })))
      .rejects.toMatchObject({ code: 'ABORTED' })
    // Had the cancelled call moved the session on, this would read as a refresh (the whole thread, no layout).
    const again = await posts.thread(id('Root'), first.replies.cursor, { delta: true })
    expect(again.layout).toHaveLength(2 * PAGE)
    expect(again.replies.items).toHaveLength(PAGE)
  })

  it.each([
    ['the root', 'Root'],
    ['a reply', 'F'],
  ])('merges deltas to the whole read, stubs included, when the focus is %s', async (_label, focusKey) => {
    m.topology = { hasFlatThreads: true, repliesOutliveTheirParent: true, replyThreadsCarryLiveMarker: true }
    const theirs = (r: Reply): Reply => ({ ...r, author: user(id('Other')) })
    const focusReply = reply('F', 2)
    // Pages of three: the focus and its subtree, a reply under a parent the moderators hid (it answers the
    // focus) and one under a parent proved deleted.
    // Distinct times: replies are ordered by time, and a tie keeps no order either way.
    const all = [
      theirs(reply('A', 3)), focusReply, theirs(reply('B', 4, 'F')),
      theirs(reply('C', 6, 'F')), theirs(reply('Kid', 7, 'Hid')), theirs(reply('D', 8)),
      theirs(reply('Orphan', 9, 'Gone')), theirs(reply('E', 10, 'B')), theirs(reply('G', 11, 'C')),
    ]
    const hid = { ...theirs(reply('Hid', 5, 'F')), content: 'secret', moderation: { mod: 1, modLabel: 2 } }
    m.postService.getPostById.mockImplementation(async (postId: string) => (postId === id('Root') ? post('Root', 1) : null))
    m.replyService.getReplyById.mockImplementation(async (replyId: string) => (replyId === id('F') ? focusReply : null))
    m.replyService.getReplies.mockImplementation(async (_root: string, options: { startAfter?: string }) => {
      const start = options.startAfter ? all.findIndex(entry => entry.id === options.startAfter) + 1 : 0
      const documents = all.slice(start, start + 3)
      return { documents, ...(start + 3 < all.length ? { nextCursor: documents[documents.length - 1].id } : {}) }
    })
    m.replyService.getNestedReplies.mockImplementation(async (parents: string[]) =>
      new Map(parents.map(parent => [parent, all.filter(entry => entry.replyToReplyId === parent)])))
    m.replyService.getManyOrThrow.mockImplementation(async (ids: string[]) => (ids.includes(id('Hid')) ? [hid] : []))
    m.provenAbsent.mockImplementation(async (_type: string, ids: string[]) => new Set(ids.filter(candidate => candidate === id('Gone'))))

    const whole = await pageThrough(false, id(focusKey))
    const merged = await pageThrough(true, id(focusKey))
    const rows = (items: typeof whole.thread.replies.items) =>
      items.map(item => [item.id.replace(/x+$/, ''), item.depth, item.isAuthorThread, item.hiddenReplyCount, item.hiddenStub ?? false, item.deletedStub ?? false])
    expect(rows(merged.thread.replies.items)).toEqual(rows(whole.thread.replies.items))
    expect(merged.thread.replies.items).toEqual(whole.thread.replies.items)
    const stubs = whole.thread.replies.items.filter(item => item.hiddenStub || item.deletedStub).map(item => item.id)
    expect(stubs).toEqual(focusKey === 'Root' ? expect.arrayContaining([id('Hid'), id('Gone')]) : [id('Hid')])
    expect(JSON.stringify(merged.thread)).not.toMatch(/secret/)
    expect(merged.focusReads).toBeLessThan(whole.focusReads)
  })

  it('reads a refresh of the page already served whole, and so a delta the engine cannot continue', async () => {
    const first = await posts.thread(id('Root'))
    const second = await posts.thread(id('Root'), first.replies.cursor, { delta: true })
    expect(second.layout).toHaveLength(2 * PAGE)
    // A refresh asks for the same page again.
    const refreshed = await posts.thread(id('Root'), first.replies.cursor, { delta: true })
    expect(refreshed.layout).toBeUndefined()
    expect(refreshed.replies.items).toHaveLength(2 * PAGE)
    // Another account holds no session of this one's.
    m.viewer = id('Other')
    const other = await posts.thread(id('Root'), refreshed.replies.cursor, { delta: true })
    expect(other.layout).toBeUndefined()
    expect(other.replies.items).toHaveLength(3 * PAGE)
  })
})
