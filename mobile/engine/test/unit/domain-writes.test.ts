/**
 * The domain writes (M7b) with lib's services mocked: each write's ticket
 * mapping (ENGINE.md §7.1), its topology branches, its input checks and its
 * "check again" probe. `publishThread` and `planPosts` run for real, so the
 * thread tests also pin the engine's reading of lib's chaining.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Post } from '@/lib/types'

// publishThread dispatches window events (content.created); Node's globalThis is not an EventTarget.
const events = new EventTarget()
Object.assign(globalThis, {
  window: globalThis,
  addEventListener: events.addEventListener.bind(events),
  removeEventListener: events.removeEventListener.bind(events),
  dispatchEvent: events.dispatchEvent.bind(events),
})
// The engine's Web Storage (the notification store persists its read state).
const kv = new Map<string, string>()
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => kv.get(key) ?? null,
    setItem: (key: string, value: string) => { kv.set(key, value) },
    removeItem: (key: string) => { kv.delete(key) },
  },
})

const m = vi.hoisted(() => ({
  viewer: 'V' as string | null,
  topology: {} as Record<string, boolean>,
  unconfirmed: new Set<string>(),
  settle: vi.fn(async () => true),
  documentExists: vi.fn(async () => true),
  imageDigest: vi.fn(),
  strict: { likeExists: vi.fn(), ownQuoteStrict: vi.fn(), repostExists: vi.fn(), ownBlockExists: vi.fn() },
  likeService: { likePost: vi.fn(), unlikePost: vi.fn(), isLiked: vi.fn() },
  bookmarkService: { bookmarkPost: vi.fn(), removeBookmark: vi.fn(), getBookmark: vi.fn(), getUserBookmarks: vi.fn() },
  repostService: { repostPost: vi.fn(), removeRepost: vi.fn(), isReposted: vi.fn() },
  postService: {
    createPost: vi.fn(), deleteOwnPost: vi.fn(), getOwnQuotes: vi.fn(), getPostById: vi.fn(),
    getPostsByIdsForDisplay: vi.fn(), enrichPostsBatch: vi.fn(async (posts: unknown[]) => posts),
    getUserPosts: vi.fn(), clearCache: vi.fn(),
  },
  replyService: { createReply: vi.fn(), deleteOwnReply: vi.fn(), getReplyById: vi.fn(), getUserReplies: vi.fn(), clearCache: vi.fn() },
  followService: { followUser: vi.fn(), unfollowUser: vi.fn(), getFollowing: vi.fn(), getFollowStatusBatch: vi.fn(async () => new Map()) },
  blockService: {
    blockUser: vi.fn(), unblockUser: vi.fn(), getBlockProvenance: vi.fn(), getUserBlocks: vi.fn(), checkBlockedBatch: vi.fn(), getBlockSourcesBatch: vi.fn(),
    getBlockFollow: vi.fn(), followUserBlocks: vi.fn(), unfollowUserBlocks: vi.fn(),
  },
  /** `electedModeration()`: null off an elected contract. */
  elected: null as { interim: string; moderatedDocumentTypes: Record<string, string[]> } | null,
  election: { getSeatedTeam: vi.fn() },
  moderation: { moderatedTypeOpen: vi.fn() },
  reportService: { fileReport: vi.fn(), getOwnReport: vi.fn(), withdrawReport: vi.fn() },
  profileService: { updateProfile: vi.fn(), getProfile: vi.fn(), profileExists: vi.fn(), getStoredAvatar: vi.fn() },
  settleReplaces: vi.fn(async () => 0),
  getEncryptionSource: vi.fn(),
  prepareOwnerEncryption: vi.fn(async () => ({ success: true, data: {} })),
  prepareInheritedEncryption: vi.fn(async () => ({ success: true, data: {} })),
  buildReportBox: vi.fn(async (): Promise<{ kind: string; box?: Uint8Array }> => ({ kind: 'not-needed' })),
  hashtagService: { createPostHashtags: vi.fn(async () => []) },
  notificationService: { getInitialNotifications: vi.fn(), pollNewNotifications: vi.fn() },
  invalidateBlockCache: vi.fn(),
}))

const FLAGS = ['repostsAreQuotes', 'deletesAreTombstones', 'contractTakesReports', 'profilesAreReportable', 'mediaCarriesHashes', 'hashtagsAreInline', 'mentionsAreInline']
vi.mock('@/lib/contract-topology', async (load) => {
  const actual = await load<Record<string, unknown>>()
  return {
    ...actual,
    ...Object.fromEntries(FLAGS.map(flag => [flag, () => m.topology[flag] === true])),
    canRepost: (kind: string) => m.topology[`repost:${kind}`] !== false,
    canBookmark: (kind: string) => m.topology[`bookmark:${kind}`] !== false,
    privateFeedClientSupported: () => m.topology.privateFeeds === true,
    electedModeration: () => m.elected,
    // Reports carry a moderators' box (v13+) unless a test says otherwise.
    reportShape: () => ({ ...(actual.reportShape as () => object)(), boxMaxBytes: m.topology.noReportBox === true ? null : 4096 }),
  }
})
vi.mock('@/lib/services/sdk-helpers', async (load) => ({ ...await load<object>(), getCurrentUserId: () => m.viewer }))
vi.mock('@/lib/unconfirmed-writes', () => ({
  isUnconfirmed: (id?: string) => Boolean(id && m.unconfirmed.has(id)),
  markUnconfirmed: (_type: string, id: string) => { m.unconfirmed.add(id) },
  settleUnconfirmed: m.settle,
}))
vi.mock('@/lib/media/image-digest', () => ({ imageDigestForUrl: m.imageDigest }))
vi.mock('../../src/writes/strict-reads', () => m.strict)
// One attempt per part: lib's backoff between retries is not what these tests pin.
vi.mock('@/lib/retry-utils', () => ({
  retryPostCreation: async (operation: () => Promise<unknown>) => {
    try {
      return { success: true, data: await operation(), attempts: 1 }
    } catch (error) {
      return { success: false, error, attempts: 1 }
    }
  },
}))
vi.mock('@/lib/services/like-service', () => ({ likeService: m.likeService }))
vi.mock('@/lib/services/bookmark-service', () => ({ bookmarkService: m.bookmarkService }))
vi.mock('@/lib/services/repost-service', () => ({ repostService: m.repostService }))
vi.mock('@/lib/services/post-service', async (load) => ({ ...await load<object>(), postService: m.postService }))
vi.mock('@/lib/services/reply-service', async (load) => ({ ...await load<object>(), replyService: m.replyService, getEncryptionSource: m.getEncryptionSource }))
vi.mock('@/lib/services/follow-service', () => ({ followService: m.followService }))
vi.mock('@/lib/services/private-feed-service', () => ({
  prepareOwnerEncryption: m.prepareOwnerEncryption,
  prepareInheritedEncryption: m.prepareInheritedEncryption,
}))
vi.mock('@/lib/services/report-box-service', () => ({ buildReportBox: m.buildReportBox }))
vi.mock('@/lib/services/block-service', () => ({ blockService: m.blockService }))
vi.mock('@/lib/caches/block-cache', async (load) => ({ ...await load<object>(), invalidateBlockCache: m.invalidateBlockCache }))
vi.mock('@/lib/services/report-service', () => ({ reportService: m.reportService }))
vi.mock('@/lib/services/moderation-election-service', () => ({ moderationElectionService: m.election }))
vi.mock('@/lib/services/moderation-service', async (load) => ({ ...await load<object>(), moderationService: m.moderation }))
vi.mock('@/lib/services/hashtag-service', () => ({ hashtagService: m.hashtagService }))
vi.mock('@/lib/services/notification-service', () => ({ notificationService: m.notificationService }))
vi.mock('@/lib/services/unified-profile-service', async (load) => {
  const actual = await load<{ unifiedProfileService: { encodeAvatarData: (seed: string, style: string) => string } }>()
  return {
    ...actual,
    unifiedProfileService: {
      ...m.profileService,
      encodeAvatarData: actual.unifiedProfileService.encodeAvatarData,
      getProfilesByIdentityIds: async () => [],
    },
  }
})
vi.mock('@/lib/services/identity-nonce', async (load) => ({ ...await load<object>(), settlePendingWrites: m.settleReplaces }))
vi.mock('@/lib/services/identity-batch', () => ({ loadIdentityBatch: async () => ({ usernames: new Map(), profiles: [], avatars: new Map() }) }))

const { ABSENCE_AFTER_MS, createTicketStore } = await import('../../src/writes/tickets')
const { REPORT_RESOLVED_MESSAGE } = await import('@/lib/reports')
const { PARENT_WAIT_ROUNDS } = await import('../../src/writes/handler-kit')
const { createEngageWrites } = await import('../../src/api/engage')
const { createGraphWrites } = await import('../../src/api/graph')
const { createPostWrites } = await import('../../src/api/posts')
const { createProfileWrites } = await import('../../src/api/profiles')
const { createSafetyModule } = await import('../../src/api/safety')
const { onOwnBlocks } = await import('../../src/api/own-blocks')
const { createNotificationsModule } = await import('../../src/api/notifications')
const { useSettingsStore } = await import('@/lib/store')
const { useNotificationStore } = await import('@/lib/stores/notification-store')
const { ListLimitError } = await import('@/lib/typed-array-codecs')
const { YAPPR_CONTRACT_ID } = await import('@/lib/constants')
const { profileSources } = await import('@/lib/profile/v10-profile')
const { validate, page, postDTO, notificationDTO, blockedUserDTO } = await import('../../src/dto/validate')
type WriteTicket = import('../../src/writes/types').WriteTicket
type DraftDTO = import('../../src/writes/publish').DraftDTO

/** A 44-character base58 id. */
const id = (tag: string) => tag.replace(/[0OIl]/g, 'z').padEnd(44, 'x')
const VIEWER = id('Viewer')
const AUTHOR = id('Author')
const TARGET = { id: id('Target'), kind: 'post' as const, ownerId: AUTHOR, rootPostId: null }
const user = (userId: string) => ({ id: userId, username: '', displayName: '', avatar: '', followers: 0, following: 0, joinedAt: new Date(0) })
const post = (postId: string, extra: Partial<Post> = {}): Post => ({
  id: postId, author: user(AUTHOR), content: 'hi', createdAt: new Date(1000), likes: 0, reposts: 0, replies: 0, quotes: 0, views: 0, ...extra,
})

let emitted: { event: string; payload: unknown }[] = []
const emit = (event: string, payload: unknown) => { emitted.push({ event, payload }) }

function storage() {
  const items = new Map<string, string>()
  return { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => { items.set(key, value) } }
}

function engine({ autoRetryDelaysMs = [] as readonly number[] } = {}) {
  // Silent re-sends of a passing refusal are off unless a test turns them on (`AUTO_RETRY_CODES`).
  let elapsed = 0
  const tickets = createTicketStore({
    storage: storage(), emit, currentIdentity: () => m.viewer, documentExists: m.documentExists, absenceRecheckMs: 0, autoRetryDelaysMs,
    now: () => Date.now() + elapsed,
  })
  return {
    tickets,
    /** Moves the store's clock on (past `ABSENCE_AFTER_MS`, so a check may call a write absent). */
    elapse: (ms: number) => { elapsed += ms },
    /** A write's ticket once its background run has settled. */
    outcome: (submitted: Promise<WriteTicket>) => submitted.then(ticket => settled(tickets, ticket.id)),
    engage: createEngageWrites(tickets),
    graph: createGraphWrites(tickets),
    posts: createPostWrites(tickets, emit),
    profiles: createProfileWrites(tickets),
    safety: createSafetyModule(tickets),
  }
}

/** The ticket once its background run has settled (publishThread's first dynamic imports take a while). */
function settled(store: ReturnType<typeof engine>['tickets'], ticketId: string) {
  return vi.waitFor(() => {
    const ticket = store.get(ticketId)
    if (!ticket || ticket.state === 'pending') throw new Error('still pending')
    return ticket
  }, { timeout: 10_000, interval: 5 })
}

const stagesOf = (ticketId: string) => emitted
  .filter(e => e.event === 'write.status' && (e.payload as { id: string }).id === ticketId)
  .map(e => (e.payload as { stage: string | null }).stage)

beforeEach(() => {
  vi.clearAllMocks()
  m.viewer = VIEWER
  m.topology = { hashtagsAreInline: true, mentionsAreInline: true, contractTakesReports: true }
  m.unconfirmed.clear()
  m.elected = null
  m.settle.mockResolvedValue(true)
  m.documentExists.mockResolvedValue(true)
  m.postService.getUserPosts.mockResolvedValue({ documents: [] })
  m.replyService.getUserReplies.mockResolvedValue({ documents: [] })
  emitted = []
})

describe('engage writes', () => {
  it('likes after settling an unconfirmed target, and maps lib\'s boolean', async () => {
    const { tickets, outcome, engage } = engine()
    m.unconfirmed.add(TARGET.id)
    m.likeService.likePost.mockResolvedValue(true)
    const ticket = await engage.like(TARGET)
    expect(ticket).toMatchObject({ op: 'like', state: 'pending', identityId: VIEWER, target: TARGET })
    expect(await settled(tickets, ticket.id)).toMatchObject({ state: 'confirmed' })
    expect(m.settle).toHaveBeenCalledWith(TARGET.id)
    expect(m.likeService.likePost).toHaveBeenCalledWith(TARGET.id, VIEWER, AUTHOR, 'post', { author: AUTHOR })
    // waiting-parent is left before lib's write, so a transport failure there is never "proved not sent".
    expect(stagesOf(ticket.id)).toEqual(['queued', 'waiting-parent', 'signing', null])

    // lib's boolean `false` (it swallows the error) is a failed write, as on web: rolled back,
    // and retryable (SR-04), never a silent "may have landed".
    m.likeService.likePost.mockResolvedValue(false)
    const refused = await outcome(engage.like(TARGET))
    expect(refused).toMatchObject({ state: 'failed', retryable: true, error: { code: 'UNKNOWN', outcome: 'refused' } })
    m.likeService.likePost.mockResolvedValue(true)
    await tickets.retry(refused.id)
    expect(await settled(tickets, refused.id)).toMatchObject({ state: 'confirmed' })
  })

  it('queues a write on a post still on its way: it waits for it, then sends (UX_SPEC §5.4)', async () => {
    const { outcome, engage } = engine()
    m.unconfirmed.add(TARGET.id)
    m.settle.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValue(true)
    m.likeService.likePost.mockResolvedValue(true)
    const ticket = await outcome(engage.like(TARGET))
    expect(ticket).toMatchObject({ state: 'confirmed' })
    expect(m.settle).toHaveBeenCalledTimes(3)
    // Each round of the wait is a word from the run, so the ticket stays pending past the deadline.
    expect(stagesOf(ticket.id)).toEqual(['queued', 'waiting-parent', 'waiting-parent', 'waiting-parent', 'signing', null])
  })

  it('refuses to name a target that never confirmed: PARENT_UNCONFIRMED, nothing sent', async () => {
    const { outcome, engage } = engine()
    m.unconfirmed.add(TARGET.id)
    m.settle.mockResolvedValue(false)
    const ticket = await outcome(engage.bookmark(TARGET))
    expect(ticket).toMatchObject({ state: 'failed', error: { code: 'PARENT_UNCONFIRMED', outcome: 'local' } })
    expect(m.settle).toHaveBeenCalledTimes(PARENT_WAIT_ROUNDS)
    expect(ticket.error?.userMessage).not.toMatch(/try again in a moment/i)
    expect(m.bookmarkService.bookmarkPost).not.toHaveBeenCalled()
  })

  it('treats a transport failure inside lib\'s write as "may have landed", and checks it with a relation read', async () => {
    const { tickets, outcome, engage } = engine()
    m.likeService.likePost.mockRejectedValue(new Error('Network request failed: connection reset'))
    const ticket = await outcome(engage.like(TARGET))
    expect(ticket).toMatchObject({ state: 'unconfirmed', error: { code: 'NETWORK', outcome: 'unknown' }, retryable: false })
    m.strict.likeExists.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    expect(await tickets.check(ticket.id)).toMatchObject({ state: 'confirmed' })
    expect(m.strict.likeExists).toHaveBeenCalledTimes(2)
    expect(m.strict.likeExists).toHaveBeenCalledWith(VIEWER, TARGET.id, 'post')

    // A failed read proves nothing, even for an undo that expects "absent".
    m.likeService.unlikePost.mockRejectedValue(new Error('Request timeout'))
    const unlike = await outcome(engage.unlike(TARGET))
    m.strict.likeExists.mockRejectedValue(new Error('read failed'))
    expect(await tickets.check(unlike.id)).toMatchObject({ state: 'unconfirmed', retryable: false })
  })

  it('v10: reposts as a bare quote post, and recovers its own slot from a 40105', async () => {
    const { outcome, engage } = engine()
    m.topology.repostsAreQuotes = true
    m.postService.createPost.mockResolvedValue({ ...post(id('Bare')), __createConfirmed: false })
    const first = await outcome(engage.repost(TARGET))
    expect(m.postService.createPost).toHaveBeenCalledWith(VIEWER, '', { quotedPostId: TARGET.id, quotedPostOwnerId: AUTHOR })
    expect(first).toMatchObject({ state: 'unconfirmed', documents: [{ type: 'post', id: id('Bare'), action: 'create', confirmed: false }] })

    const duplicate = Object.assign(new Error('duplicate unique properties'), { code: 40105 })
    m.postService.createPost.mockRejectedValue(duplicate)
    m.postService.getOwnQuotes.mockResolvedValue(new Map([[TARGET.id, { id: id('Bare'), bare: true }]]))
    expect(await outcome(engage.repost(TARGET))).toMatchObject({ state: 'confirmed', documents: [{ id: id('Bare') }] })

    m.postService.getOwnQuotes.mockResolvedValue(new Map([[TARGET.id, { id: id('Quote'), bare: false }]]))
    expect(await outcome(engage.repost(TARGET))).toMatchObject({ state: 'failed', error: { code: 'DUPLICATE' } })
  })

  it('v10: undoing a repost deletes the bare quote, and refuses a quote with text (QUOTE_HAS_TEXT)', async () => {
    const { tickets, outcome, engage } = engine()
    m.topology.repostsAreQuotes = true
    m.strict.ownQuoteStrict.mockResolvedValue({ id: id('Quote'), bare: false })
    await expect(engage.unrepost(TARGET)).rejects.toMatchObject({ code: 'QUOTE_HAS_TEXT' })
    // An unreadable slot rejects the call: never a no-op ticket that reads as "undone".
    m.strict.ownQuoteStrict.mockRejectedValueOnce(new Error('read failed'))
    await expect(engage.unrepost(TARGET)).rejects.toThrow('read failed')

    m.strict.ownQuoteStrict.mockResolvedValue({ id: id('Bare'), bare: true })
    m.postService.deleteOwnPost.mockRejectedValue(new Error('Request timeout'))
    const ticket = await outcome(engage.unrepost(TARGET))
    expect(m.postService.deleteOwnPost).toHaveBeenCalledWith(id('Bare'), VIEWER)
    expect(ticket).toMatchObject({ state: 'unconfirmed', documents: [{ type: 'post', id: id('Bare'), action: 'delete' }] })
    // The slot read back (on v11 the tombstoned quote post stays, so its id proves nothing).
    m.strict.repostExists.mockResolvedValue(false)
    expect(await tickets.check(ticket.id)).toMatchObject({ state: 'confirmed' })
    expect(m.strict.repostExists).toHaveBeenCalledWith(VIEWER, TARGET.id, 'post')

    m.topology.deletesAreTombstones = true
    expect((await engage.unrepost(TARGET)).documents).toEqual([])

    m.strict.ownQuoteStrict.mockResolvedValue(null)
    expect(await outcome(engage.unrepost(TARGET))).toMatchObject({ state: 'confirmed', documents: [] })
  })

  it('off v10: repost documents, gated per kind', async () => {
    const { outcome, engage } = engine()
    m.repostService.removeRepost.mockResolvedValue(true)
    expect(await outcome(engage.unrepost(TARGET))).toMatchObject({ state: 'confirmed' })
    expect(m.repostService.removeRepost).toHaveBeenCalledWith(TARGET.id, VIEWER)
    m.topology['repost:reply'] = false
    m.topology['bookmark:reply'] = false
    const reply = { ...TARGET, kind: 'reply' as const }
    await expect(engage.repost(reply)).rejects.toMatchObject({ code: 'NOT_SUPPORTED' })
    await expect(engage.bookmark(reply)).rejects.toMatchObject({ code: 'NOT_SUPPORTED' })
    await expect(engage.like({ ...TARGET, ownerId: VIEWER })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(engage.like({ ...TARGET, id: 'nope' })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    m.viewer = null
    await expect(engage.like(TARGET)).rejects.toMatchObject({ code: 'NOT_SIGNED_IN' })
  })

  it('checks a bookmark with a strict read, and pages the bookmarks list', async () => {
    const { tickets, outcome, engage } = engine()
    m.bookmarkService.removeBookmark.mockRejectedValue(new Error('Request timeout'))
    const ticket = await outcome(engage.unbookmark(TARGET))
    m.bookmarkService.getBookmark.mockRejectedValue(new Error('read failed'))
    expect(await tickets.check(ticket.id)).toMatchObject({ state: 'unconfirmed', error: { userMessage: expect.any(String) } })
    expect(m.bookmarkService.getBookmark).toHaveBeenCalledWith(TARGET.id, VIEWER, { throwOnError: true })

    const ids = Array.from({ length: 25 }, (_, index) => id(`Bk${index}`))
    m.bookmarkService.getUserBookmarks.mockResolvedValue(ids.map(postId => ({ postId })))
    m.postService.getPostsByIdsForDisplay.mockImplementation(async (batch: string[]) => ({ posts: batch.slice(1).map(postId => post(postId)), preloaded: undefined }))
    const first = await engage.bookmarks()
    expect(validate(page(postDTO), first)).toEqual([])
    expect(first.items.map(item => item.id)).toEqual(ids.slice(1, 20))
    const second = await engage.bookmarks(first.cursor)
    expect(second).toMatchObject({ hasMore: false, cursor: null })
    expect(second.items.map(item => item.id)).toEqual(ids.slice(21))
  })
})

describe('graph and safety writes', () => {
  it('follows, naming the created document, and checks with a strict following read', async () => {
    const { tickets, outcome, graph } = engine()
    m.followService.followUser.mockResolvedValue({ success: true, transactionHash: id('Follow'), confirmed: false })
    const ticket = await outcome(graph.follow(AUTHOR))
    expect(ticket).toMatchObject({ state: 'unconfirmed', target: { identityId: AUTHOR }, documents: [{ type: 'follow', id: id('Follow'), action: 'create' }] })
    m.followService.getFollowing.mockResolvedValue([{ followingId: AUTHOR }])
    expect(await tickets.check(ticket.id)).toMatchObject({ state: 'confirmed' })
    expect(m.followService.getFollowing).toHaveBeenCalledWith(VIEWER, { throwOnError: true })

    m.followService.unfollowUser.mockResolvedValue({ success: false, error: 'Insufficient balance (code=30000)' })
    expect(await outcome(graph.unfollow(AUTHOR))).toMatchObject({ state: 'failed', error: { outcome: 'refused' } })
    await expect(graph.follow(VIEWER)).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })

  it('blocks with a message of at most 280 characters, and reports an unblock a followed list overrides', async () => {
    const { tickets, outcome, safety, elapse } = engine()
    await expect(safety.block(AUTHOR, { message: 'x'.repeat(281) })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(safety.block(AUTHOR, { message: 42 as never })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    m.blockService.blockUser.mockResolvedValue({ success: true, transactionHash: id('Block') })
    expect(await outcome(safety.block(AUTHOR, { message: '  spam  ' }))).toMatchObject({ state: 'confirmed' })
    expect(m.blockService.blockUser).toHaveBeenCalledWith(VIEWER, AUTHOR, 'spam')

    m.blockService.getUserBlocks.mockResolvedValue([{ blockedId: AUTHOR, message: 'spam' }, { blockedId: id('Other') }])
    const blocked = await safety.blocked()
    expect(validate(page(blockedUserDTO), blocked)).toEqual([])
    expect(blocked.items.map(item => [item.id, item.message])).toEqual([[AUTHOR, 'spam'], [id('Other'), null]])
    expect(m.blockService.getUserBlocks).toHaveBeenCalledWith(VIEWER)

    // check reads the block document itself, never lib's optimistic block cache.
    m.blockService.blockUser.mockResolvedValue({ success: true, transactionHash: id('Block'), confirmed: false })
    const unconfirmed = await outcome(safety.block(AUTHOR))
    m.strict.ownBlockExists.mockResolvedValue(false)
    elapse(ABSENCE_AFTER_MS)
    expect(await tickets.check(unconfirmed.id)).toMatchObject({ state: 'unconfirmed', retryable: true })
    expect(m.strict.ownBlockExists).toHaveBeenCalledWith(VIEWER, AUTHOR)
    expect(m.blockService.getBlockProvenance).not.toHaveBeenCalled()

    m.blockService.unblockUser.mockResolvedValue({ success: true })
    m.blockService.getBlockProvenance.mockResolvedValue({ isBlocked: true, isOwnBlock: false, inheritedFrom: id('Lister') })
    expect(await outcome(safety.unblock(AUTHOR))).toMatchObject({ state: 'failed', error: { code: 'STILL_BLOCKED', outcome: 'local' } })
  })

  it('fails a block or unblock whose lookup of the block failed as not sent and retryable, never confirmed', async () => {
    const { tickets, outcome, safety } = engine()
    m.blockService.unblockUser.mockResolvedValue({ success: false, error: 'no available addresses to retry', lookupFailed: true })
    const unblock = await outcome(safety.unblock(AUTHOR))
    expect(unblock).toMatchObject({ state: 'failed', retryable: true, error: { code: 'NETWORK', outcome: 'not-sent', retryable: true } })
    // Nothing was deleted: no provenance read, no STILL_BLOCKED, and checking never confirms it.
    expect(m.blockService.getBlockProvenance).not.toHaveBeenCalled()
    expect(await tickets.check(unblock.id)).toMatchObject({ state: 'failed' })

    m.blockService.blockUser.mockResolvedValue({ success: false, error: 'Request timeout', lookupFailed: true })
    expect(await outcome(safety.block(AUTHOR))).toMatchObject({ state: 'failed', retryable: true, error: { code: 'TIMEOUT', outcome: 'not-sent' } })
  })

  it('re-reads the blocked list after a block or unblock lands, on every page, and rejects an unreadable list', async () => {
    const { outcome, safety } = engine()
    const many = (count: number) => Array.from({ length: count }, (_, n) => ({ blockedId: id(`B${n + 1}`) }))
    m.blockService.getUserBlocks.mockResolvedValue(many(40))
    const first = await safety.blocked()
    // A continuation reads from the list held for paging...
    m.blockService.getUserBlocks.mockResolvedValue(many(31))
    expect((await safety.blocked(first.cursor)).items).toHaveLength(10)
    // ...until a block lands: then even a continuation re-reads.
    m.blockService.blockUser.mockResolvedValue({ success: true, transactionHash: id('Block') })
    expect(await outcome(safety.block(AUTHOR))).toMatchObject({ state: 'confirmed' })
    expect((await safety.blocked(first.cursor)).items).toHaveLength(1)

    m.blockService.getUserBlocks.mockResolvedValue(many(40))
    const again = await safety.blocked()
    m.blockService.unblockUser.mockResolvedValue({ success: true, confirmed: false })
    m.blockService.getBlockProvenance.mockResolvedValue({ isBlocked: false, isOwnBlock: false, inheritedFrom: null })
    expect(await outcome(safety.unblock(id('B1')))).toMatchObject({ state: 'unconfirmed' })
    m.blockService.getUserBlocks.mockResolvedValue(many(30))
    expect((await safety.blocked(again.cursor)).items).toEqual([])

    // An unblock a followed list overrides still deleted the own block: the held list drops too.
    m.blockService.getUserBlocks.mockResolvedValue(many(40))
    const held = await safety.blocked()
    m.blockService.unblockUser.mockResolvedValue({ success: true })
    m.blockService.getBlockProvenance.mockResolvedValue({ isBlocked: true, isOwnBlock: false, inheritedFrom: id('Lister') })
    expect(await outcome(safety.unblock(id('B2')))).toMatchObject({ state: 'failed', error: { code: 'STILL_BLOCKED' } })
    m.blockService.getUserBlocks.mockResolvedValue(many(31))
    expect((await safety.blocked(held.cursor)).items).toHaveLength(1)

    m.blockService.getUserBlocks.mockRejectedValue(new Error('no available addresses to retry'))
    await expect(safety.blocked()).rejects.toMatchObject({ code: 'NETWORK' })
  })

  it('tells every whole read of the blocked list to its listeners (DM v5 Messages), and never a failed one', async () => {
    const { safety } = engine()
    const heard = vi.fn()
    const stop = onOwnBlocks(heard)
    m.blockService.getUserBlocks.mockResolvedValue([{ blockedId: AUTHOR, $createdAt: 1000 }, { blockedId: '', $createdAt: 2000 }, { blockedId: id('Other'), $createdAt: 3000 }])
    await safety.blocked()
    expect(heard).toHaveBeenCalledExactlyOnceWith(VIEWER, [{ blockedId: AUTHOR, createdAt: 1000 }, { blockedId: id('Other'), createdAt: 3000 }])

    m.blockService.getUserBlocks.mockRejectedValue(new Error('no available addresses to retry'))
    await expect(safety.blocked()).rejects.toMatchObject({ code: 'NETWORK' })
    expect(heard).toHaveBeenCalledTimes(1)
    stop()
  })

  it('tells an own block from one only a followed block list makes', async () => {
    const { safety } = engine()
    m.blockService.checkBlockedBatch.mockResolvedValue(new Map([[AUTHOR, true], [id('Listed'), true]]))
    m.blockService.getBlockSourcesBatch.mockResolvedValue(new Map([[AUTHOR, 'own'], [id('Listed'), 'inherited']]))
    const ids = [AUTHOR, id('Listed'), id('Free')]
    expect(await safety.isBlocked(ids)).toEqual({ [AUTHOR]: true, [id('Listed')]: true, [id('Free')]: false })
    expect(await safety.blockedBy(ids)).toEqual({ [AUTHOR]: 'self', [id('Listed')]: 'list', [id('Free')]: null })
    expect(m.blockService.getBlockSourcesBatch).toHaveBeenCalledWith(VIEWER, ids)
  })

  it('counts the block lists the viewer follows, and rejects an unreadable follow list', async () => {
    const { safety } = engine()
    m.blockService.getBlockFollow.mockResolvedValue(null)
    expect(await safety.followedBlockLists()).toBe(0)
    m.blockService.getBlockFollow.mockResolvedValue({ $id: id('Follow'), $ownerId: VIEWER, followedUserIds: [AUTHOR, id('Other')] })
    expect(await safety.followedBlockLists()).toBe(2)
    expect(m.blockService.getBlockFollow).toHaveBeenCalledWith(VIEWER)
    m.blockService.getBlockFollow.mockRejectedValue(new Error('Request timeout'))
    await expect(safety.followedBlockLists()).rejects.toBeInstanceOf(Error)
  })

  it('lists followed accounts and still-followed lists for Block lists, and rejects an unreadable list', async () => {
    const { safety } = engine()
    const GONE = id('Unfollowed')
    m.followService.getFollowing.mockResolvedValue([{ followingId: AUTHOR }, { followingId: id('Other') }])
    m.blockService.getBlockFollow.mockResolvedValue({ $id: id('Follow'), $ownerId: VIEWER, followedUserIds: [GONE, AUTHOR] })
    const choices = await safety.blockListChoices()
    expect(choices.map(choice => [choice.id, choice.listFollowed])).toEqual([[GONE, true], [AUTHOR, true], [id('Other'), false]])
    expect(m.followService.getFollowing).toHaveBeenCalledWith(VIEWER, { throwOnError: true })

    m.followService.getFollowing.mockRejectedValue(new Error('no available addresses to retry'))
    await expect(safety.blockListChoices()).rejects.toMatchObject({ code: 'NETWORK' })
    m.viewer = null
    await expect(safety.blockListChoices()).rejects.toMatchObject({ code: 'NOT_SIGNED_IN' })
  })

  it("follows and stops following a block list, refuses the viewer's own, and checks one cut short", async () => {
    const { safety, outcome, tickets } = engine()
    m.blockService.followUserBlocks.mockResolvedValue({ success: true })
    expect(await outcome(safety.setBlockListFollowed(AUTHOR, true))).toMatchObject({ op: 'block-list.follow', state: 'confirmed', target: { identityId: AUTHOR } })
    expect(m.blockService.followUserBlocks).toHaveBeenCalledWith(VIEWER, AUTHOR)

    m.blockService.unfollowUserBlocks.mockResolvedValue({ success: true })
    expect(await outcome(safety.setBlockListFollowed(AUTHOR, false))).toMatchObject({ op: 'block-list.unfollow', state: 'confirmed' })
    expect(m.blockService.unfollowUserBlocks).toHaveBeenCalledWith(VIEWER, AUTHOR)

    // lib's cap is refused before anything is sent, in a sentence the host shows.
    m.blockService.followUserBlocks.mockResolvedValue({ success: false, error: 'Maximum 100 block follows reached' })
    expect(await outcome(safety.setBlockListFollowed(AUTHOR, true))).toMatchObject({
      state: 'failed', error: { code: 'BAD_REQUEST', userMessage: expect.stringContaining('up to 100 block lists') },
    })

    await expect(safety.setBlockListFollowed(VIEWER, true)).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(safety.setBlockListFollowed('not-an-id', true)).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    // A follow whose outcome is unknown: the probe reads the viewer's list.
    m.blockService.followUserBlocks.mockResolvedValue({ success: false, error: 'Request timeout' })
    const cut = await outcome(safety.setBlockListFollowed(AUTHOR, true))
    expect(cut.state).toBe('unconfirmed')
    m.blockService.getBlockFollow.mockResolvedValue({ $id: id('Follow'), $ownerId: VIEWER, followedUserIds: [AUTHOR] })
    m.invalidateBlockCache.mockClear()
    expect(await tickets.check(cut.id)).toMatchObject({ state: 'confirmed' })
    // lib dropped no cache for the call that timed out: the confirmation does.
    expect(m.invalidateBlockCache).toHaveBeenCalledWith(VIEWER)
  })

  it('says whether reports and posting are open, as lib reads the registered contract, and rejects an unreadable one', async () => {
    const { safety } = engine()
    m.moderation.moderatedTypeOpen.mockResolvedValue(true)
    expect(await safety.reportsOpen()).toBe(true)
    expect(await safety.postingOpen()).toBe(true)
    expect(m.moderation.moderatedTypeOpen.mock.calls.map(([docType]) => docType)).toEqual(['report', 'post'])

    m.moderation.moderatedTypeOpen.mockResolvedValue(false)
    expect(await safety.reportsOpen()).toBe(false)
    expect(await safety.postingOpen()).toBe(false)
    m.moderation.moderatedTypeOpen.mockRejectedValue(new Error('Request timeout'))
    await expect(safety.reportsOpen()).rejects.toBeInstanceOf(Error)
    await expect(safety.postingOpen()).rejects.toBeInstanceOf(Error)

    m.topology.contractTakesReports = false
    m.moderation.moderatedTypeOpen.mockClear()
    expect(await safety.reportsOpen()).toBe(false)
    expect(m.moderation.moderatedTypeOpen).not.toHaveBeenCalled()
  })

  it('reports with lib\'s reason rules, gated by the topology', async () => {
    const { tickets, outcome, safety } = engine()
    await expect(safety.report(TARGET, 8)).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(safety.report(TARGET, 9)).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(safety.report(TARGET, 0, 'x'.repeat(501))).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(safety.report({ ...TARGET, ownerId: VIEWER }, 0)).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    m.reportService.fileReport.mockResolvedValue({ success: true, transactionHash: id('Report'), confirmed: false })
    const ticket = await outcome(safety.report(TARGET, 8, ' a scam '))
    expect(m.reportService.fileReport).toHaveBeenCalledWith(VIEWER, { kind: 'post', targetId: TARGET.id, targetOwnerId: AUTHOR, reason: 8, note: 'a scam' })
    expect(ticket).toMatchObject({ state: 'unconfirmed', documents: [{ type: 'report', id: id('Report'), contractId: YAPPR_CONTRACT_ID }] })
    m.reportService.getOwnReport.mockResolvedValue({ id: id('Report') })
    expect(await tickets.check(ticket.id)).toMatchObject({ state: 'confirmed' })

    m.topology.contractTakesReports = false
    await expect(safety.report(TARGET, 0)).rejects.toMatchObject({ code: 'NOT_SUPPORTED' })
  })

  it('reports a profile (v13 `about: 1`) where the contract takes them, never one\'s own and never with a box', async () => {
    const { tickets, outcome, safety } = engine()
    const PROFILE = { id: AUTHOR, kind: 'profile' as const, ownerId: AUTHOR, rootPostId: null }
    await expect(safety.report(PROFILE, 0)).rejects.toMatchObject({ code: 'NOT_SUPPORTED' })
    m.topology.profilesAreReportable = true
    await expect(safety.report({ ...PROFILE, ownerId: VIEWER }, 0)).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(safety.report({ ...PROFILE, rootPostId: id('Root') } as never, 0)).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(safety.report({ ...PROFILE, id: VIEWER, ownerId: VIEWER }, 0)).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'You cannot report yourself' })
    await expect(safety.report({ ...PROFILE, kind: 'user' } as never, 0)).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    m.reportService.fileReport.mockResolvedValue({ success: true, transactionHash: id('Report'), confirmed: false })
    const ticket = await outcome(safety.report(PROFILE, 3, ' spam bot ', { encrypted: true }))
    expect(m.reportService.fileReport).toHaveBeenCalledWith(VIEWER, { kind: 'profile', targetId: AUTHOR, targetOwnerId: AUTHOR, reason: 3, note: 'spam bot' })
    expect(m.buildReportBox).not.toHaveBeenCalled()
    expect(ticket).toMatchObject({ op: 'report', target: PROFILE, state: 'unconfirmed', documents: [{ type: 'report', id: id('Report') }] })
    m.reportService.getOwnReport.mockResolvedValue({ id: id('Report') })
    expect(await tickets.check(ticket.id)).toMatchObject({ state: 'confirmed' })
    expect(m.reportService.getOwnReport).toHaveBeenLastCalledWith(VIEWER, 'profile', AUTHOR)

    m.reportService.getOwnReport.mockResolvedValue({ id: id('Report'), reason: 3, note: null, createdAt: 1000, status: null, resolution: null, moderatedAt: null })
    expect(await safety.ownReport(PROFILE)).toMatchObject({ id: id('Report'), reason: 3 })
    m.reportService.withdrawReport.mockResolvedValue({ success: true, transactionHash: id('Report') })
    expect(await outcome(safety.withdrawReport(PROFILE, id('Report')))).toMatchObject({ op: 'report.withdraw', state: 'confirmed', target: PROFILE })
  })

  it("reports a private post with the moderators' box, and never boxless because a read failed", async () => {
    const { outcome, safety } = engine()
    const privateTarget = post(TARGET.id, { encryptedContent: new Uint8Array(4), nonce: new Uint8Array(24), keyGeneration: 1, feed: 1 })
    m.postService.getPostById.mockResolvedValue(privateTarget)
    const box = new Uint8Array([7, 7, 7])
    m.buildReportBox.mockResolvedValueOnce({ kind: 'sealed', box })
    m.reportService.fileReport.mockResolvedValue({ success: true, transactionHash: id('Report'), confirmed: true })
    await outcome(safety.report(TARGET, 0, undefined, { encrypted: true }))
    expect(m.reportService.fileReport).toHaveBeenLastCalledWith(VIEWER, expect.objectContaining({ targetId: TARGET.id, box }))

    // The team can't be read, or the post itself can't: nothing is filed (never without its box).
    m.reportService.fileReport.mockClear()
    m.buildReportBox.mockRejectedValueOnce(new Error('fetch failed'))
    expect(await outcome(safety.report(TARGET, 0, undefined, { encrypted: true }))).toMatchObject({ state: 'failed', error: { outcome: 'not-sent' } })
    m.postService.getPostById.mockRejectedValueOnce(new Error('fetch failed'))
    expect(await outcome(safety.report({ ...TARGET, id: id('Unread') }, 0, undefined, { encrypted: true })))
      .toMatchObject({ state: 'failed', error: { outcome: 'not-sent' } })
    expect(m.reportService.fileReport).not.toHaveBeenCalled()

    // No key, or no moderator to read it: filed without, and the ticket says so (web's toast).
    m.postService.getPostById.mockResolvedValue(privateTarget)
    m.buildReportBox.mockResolvedValueOnce({ kind: 'no-recipients' })
    expect(await outcome(safety.report(TARGET, 0, undefined, { encrypted: true }))).toMatchObject({ state: 'confirmed', notice: 'unsealed-no-moderators' })
    expect(m.reportService.fileReport).toHaveBeenLastCalledWith(VIEWER, expect.not.objectContaining({ box: expect.anything() }))

    // A public target is not read at all, nor where reports carry no box.
    m.postService.getPostById.mockClear()
    await outcome(safety.report(TARGET, 0))
    m.topology.noReportBox = true
    await outcome(safety.report(TARGET, 0, undefined, { encrypted: true }))
    expect(m.postService.getPostById).not.toHaveBeenCalled()
    m.postService.getPostById.mockReset()
    m.replyService.getReplyById.mockReset()
  })

  it('withdraws the viewer\'s report by deleting it, says when it is already gone, and checks it by its absence', async () => {
    const { tickets, outcome, safety } = engine()
    const REPORT = id('Report')
    await expect(safety.withdrawReport(TARGET, 'nope')).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    m.reportService.withdrawReport.mockResolvedValue({ success: true, transactionHash: REPORT })
    expect(await outcome(safety.withdrawReport(TARGET, REPORT))).toMatchObject({
      op: 'report.withdraw', state: 'confirmed', target: TARGET,
      documents: [{ type: 'report', id: REPORT, action: 'delete', confirmed: true, contractId: YAPPR_CONTRACT_ID }],
    })
    expect(m.reportService.withdrawReport).toHaveBeenCalledWith(VIEWER, REPORT)

    // 40101: dismissed (v9) or withdrawn on another device. Web's words, never a retry.
    m.reportService.withdrawReport.mockResolvedValue({ success: false, error: `Document ${REPORT} not found (code=40101)` })
    expect(await outcome(safety.withdrawReport(TARGET, REPORT))).toMatchObject({
      state: 'failed', retryable: false,
      error: { code: 'REPORT_GONE', userMessage: expect.stringMatching(/already gone/) },
    })

    // v14: resolved by the moderators, so the network keeps it (a paid 40147, or refused before signing).
    for (const error of [
      `Document ${REPORT} of type "report" can not be deleted: it breaks its deleteConstraints rule "pending": it does not hold (code=40147)`,
      REPORT_RESOLVED_MESSAGE,
    ]) {
      m.reportService.withdrawReport.mockResolvedValue({ success: false, error })
      expect(await outcome(safety.withdrawReport(TARGET, REPORT))).toMatchObject({
        state: 'failed', retryable: false,
        error: { code: 'REPORT_RESOLVED', userMessage: REPORT_RESOLVED_MESSAGE },
      })
    }

    // A gateway timeout may have landed: the report proved absent confirms it.
    m.reportService.withdrawReport.mockResolvedValue({ success: false, error: 'Request timeout' })
    const timedOut = await outcome(safety.withdrawReport(TARGET, REPORT))
    expect(timedOut).toMatchObject({ state: 'unconfirmed' })
    m.documentExists.mockResolvedValue(false)
    expect(await tickets.check(timedOut.id)).toMatchObject({ state: 'confirmed' })

    m.topology.contractTakesReports = false
    await expect(safety.withdrawReport(TARGET, REPORT)).rejects.toMatchObject({ code: 'NOT_SUPPORTED' })
  })
})

describe('profiles.update', () => {
  it('maps the patch as web\'s editor and avatar picker write it', async () => {
    const { tickets, profiles } = engine()
    m.profileService.updateProfile.mockResolvedValue({})
    const ticket = await profiles.update({ displayName: 'Ann', avatar: { dicebear: { style: 'bottts', seed: 'abc' } }, bannerUri: null, nsfw: true })
    expect(await settled(tickets, ticket.id)).toMatchObject({ state: 'confirmed', target: { identityId: VIEWER } })
    expect(m.profileService.updateProfile).toHaveBeenCalledWith(VIEWER, {
      displayName: 'Ann', avatar: JSON.stringify({ seed: 'abc', style: 'bottts' }), bannerUri: '', nsfw: true,
    }, expect.anything())
    await expect(profiles.update({ avatar: { dicebear: { style: 'nope', seed: 'a' } } })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(profiles.update({ displayName: 'x'.repeat(51) })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(profiles.update({ website: 'http://example.com' })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(profiles.update({ bannerUri: 'http://example.com/image.png' })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(profiles.update({ avatar: { uri: 'http://example.com/image.png' } })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(profiles.update({ handle: 'x' } as never)).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })

  it('passes social links through trimmed, clears them with an empty list, and refuses ones the profile cannot store', async () => {
    const { tickets, profiles } = engine()
    m.profileService.updateProfile.mockResolvedValue({})
    const ticket = await profiles.update({ socialLinks: [{ platform: 'github', handle: ' ann ' }, { platform: 'mastodon', handle: '@ann@mas.to' }] })
    expect(await settled(tickets, ticket.id)).toMatchObject({ state: 'confirmed' })
    expect(m.profileService.updateProfile).toHaveBeenLastCalledWith(VIEWER, {
      socialLinks: [{ platform: 'github', handle: 'ann' }, { platform: 'mastodon', handle: '@ann@mas.to' }],
    }, expect.anything())
    await settled(tickets, (await profiles.update({ socialLinks: [] })).id)
    expect(m.profileService.updateProfile).toHaveBeenLastCalledWith(VIEWER, { socialLinks: [] }, expect.anything())

    const link = (handle: string, platform = 'github') => ({ platform, handle })
    for (const socialLinks of [
      'github:ann',
      [link('ann'), link(' ann')],
      [link('  ')],
      [link('ann', 'git hub')],
      [link('ann', 'git:hub')],
      [link('ann', 'GitHub')],
      [link('ann', 'x'.repeat(17))],
      [link('ann\nother')],
      [link('x'.repeat(250))],
      Array.from({ length: 17 }, (_, i) => link(`ann${i}`)),
    ]) {
      await expect(profiles.update({ socialLinks } as never)).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    }
  })

  it('checks a links edit by reading the list back', async () => {
    const { tickets, profiles } = engine()
    m.profileService.updateProfile.mockImplementation(async (_owner: string, _update: unknown, options: { onUnconfirmed: () => void }) => {
      options.onUnconfirmed()
      return {}
    })
    const ticket = await profiles.update({ socialLinks: [{ platform: 'github', handle: 'ann' }] })
    expect(await settled(tickets, ticket.id)).toMatchObject({ state: 'unconfirmed' })
    m.profileService.getProfile.mockResolvedValue({ displayName: 'Ann', socialLinks: [] })
    expect(await tickets.check(ticket.id)).not.toMatchObject({ state: 'confirmed' })
    m.profileService.getProfile.mockResolvedValue({ displayName: 'Ann', socialLinks: [{ platform: 'github', handle: 'ann' }] })
    expect(await tickets.check(ticket.id)).toMatchObject({ state: 'confirmed' })
  })

  it('puts lib\'s "document 1 of 2" on the ticket, for "Saving… (1 of 2)" (D-L3a-006)', async () => {
    const { tickets, profiles } = engine()
    const seen: unknown[] = []
    const progress = () => tickets.list().find(t => t.op === 'profile.update')?.progress
    m.profileService.updateProfile.mockImplementation(async (_owner: string, _update: unknown, options: { onProgress: (p: { step: number, total: number }) => void }) => {
      options.onProgress({ step: 1, total: 2 })
      seen.push(progress())
      options.onProgress({ step: 2, total: 2 })
      seen.push(progress())
      return {}
    })
    const ticket = await profiles.update({ bio: 'b', pronouns: 'she/her' })
    expect(await settled(tickets, ticket.id)).toMatchObject({ state: 'confirmed', progress: { done: 1, total: 2 } })
    expect(seen).toEqual([{ done: 0, total: 2 }, { done: 1, total: 2 }])
  })

  it('never reports a save lib could not confirm as saved: it is unconfirmed until a check finds it (RC16-A-01)', async () => {
    const { tickets, profiles } = engine()
    m.profileService.updateProfile.mockImplementation(async (_owner: string, _update: unknown, options: { onUnconfirmed: () => void }) => {
      // The document went out; its confirmation wait timed out.
      options.onUnconfirmed()
      return {}
    })
    const ticket = await profiles.update({ bio: 'new bio' })
    expect(await settled(tickets, ticket.id)).toMatchObject({ state: 'unconfirmed', retryable: false })

    m.profileService.getProfile.mockResolvedValue({ bio: 'new bio', displayName: 'Ann' })
    expect(await tickets.check(ticket.id)).toMatchObject({ state: 'confirmed' })
  })

  it('reports lib\'s own plan refusals as not sent, and checks an edit by reading the profile back', async () => {
    const { tickets, outcome, profiles } = engine()
    m.profileService.updateProfile.mockRejectedValue(new ListLimitError('Too many links'))
    expect(await outcome(profiles.update({ bio: 'b' })))
      .toMatchObject({ state: 'failed', error: { code: 'BAD_REQUEST', userMessage: 'Too many links' } })

    m.profileService.updateProfile.mockRejectedValue(new Error('Request timeout'))
    const ticket = await outcome(profiles.update({ bio: 'new bio' }))
    expect(ticket.state).toBe('unconfirmed')
    m.profileService.getProfile.mockResolvedValue({ bio: 'new bio', displayName: 'Ann' })
    expect(await tickets.check(ticket.id)).toMatchObject({ state: 'confirmed' })
  })

  describe('an earlier save whose wait timed out (QA rc7 D-1)', () => {
    const contracts = () => [...new Set(profileSources().map(({ source }) => source.contractId))]

    beforeEach(() => {
      m.settleReplaces.mockReset()
      m.settleReplaces.mockResolvedValue(0)
      m.profileService.updateProfile.mockReset()
      m.profileService.getProfile.mockReset()
    })

    it('stops holding the next save back once Platform shows it landed, before that save is sent', async () => {
      // lib keeps an unconfirmed replace pending for 15 minutes; every save in between failed PENDING_WRITE.
      const { tickets, profiles } = engine()
      m.profileService.updateProfile.mockResolvedValue({})
      const ticket = await profiles.update({ pronouns: '' })
      expect(await settled(tickets, ticket.id)).toMatchObject({ state: 'confirmed' })
      for (const contractId of contracts()) expect(m.settleReplaces).toHaveBeenCalledWith(VIEWER, contractId)
      expect(m.settleReplaces.mock.invocationCallOrder[0]).toBeLessThan(m.profileService.updateProfile.mock.invocationCallOrder[0])
    })

    it('still saves when the earlier save cannot be read: lib then decides, and refuses if it may still land', async () => {
      const { tickets, profiles } = engine()
      m.settleReplaces.mockRejectedValue(new Error('transport error: Failed to fetch'))
      m.profileService.updateProfile.mockResolvedValue({})
      const ticket = await profiles.update({ bio: 'b' })
      expect(await settled(tickets, ticket.id)).toMatchObject({ state: 'confirmed' })
      expect(m.profileService.updateProfile).toHaveBeenCalledTimes(1)
    })

    it('settles it as soon as a check proves the edit landed, so other writes are not held back until the next save', async () => {
      const { tickets, outcome, profiles } = engine()
      m.profileService.updateProfile.mockRejectedValue(new Error('Request timeout'))
      const ticket = await outcome(profiles.update({ bio: 'new bio' }))
      expect(ticket.state).toBe('unconfirmed')
      m.settleReplaces.mockClear()

      m.profileService.getProfile.mockResolvedValue({ bio: 'old bio', displayName: 'Ann' })
      expect(await tickets.check(ticket.id)).toMatchObject({ state: 'unconfirmed' })
      expect(m.settleReplaces).not.toHaveBeenCalled()

      m.profileService.getProfile.mockResolvedValue({ bio: 'new bio', displayName: 'Ann' })
      expect(await tickets.check(ticket.id)).toMatchObject({ state: 'confirmed' })
      for (const contractId of contracts()) expect(m.settleReplaces).toHaveBeenCalledWith(VIEWER, contractId)
    })
  })
})

describe('posts.publish and posts.delete', () => {
  /** createPost/createReply stubs that number what they create. */
  const OUT_OF_CREDITS = 'Insufficient identity 9t2eWkcBMVbMsZvyNbFMPHcWxVzXWEhQZ3RqQXmaFSZz balance 1200 required 91300000'
  const FEE_CHANGED = 'Document create of type post agreed to an action fee priced with a fee multiplier of 1000 permille and at most 10% more, but the fee multiplier is 1500 permille'

  function creating(failAt?: number, message = OUT_OF_CREDITS) {
    let n = 0
    const next = (kind: 'post' | 'reply') => {
      if (n === failAt) {
        n++
        throw new Error(message)
      }
      const postId = id(`${kind}${n++}`)
      return kind === 'reply' ? { ...post(postId), parentId: TARGET.id } : post(postId)
    }
    m.postService.createPost.mockImplementation(async () => next('post'))
    m.replyService.createReply.mockImplementation(async () => next('reply'))
  }

  it('checks a draft before it is a ticket', async () => {
    const { posts } = engine()
    const parts = (n: number) => Array.from({ length: n }, () => ({ text: 'x' }))
    await expect(posts.publish({ parts: parts(11) })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(posts.publish({ parts: parts(2), replyTo: TARGET })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(posts.publish({ parts: [{ text: ' ​ ' }] })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(posts.publish({ parts: [{ text: 'x'.repeat(501) }] })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(posts.publish({ parts: [{ text: 'x' }], mediaUrl: 'http://example.com/image.png' })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(posts.publish({ parts: [{ text: 'x' }], mediaUrl: `https://img.example/${'界'.repeat(170)}` })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(posts.publish({ parts: [{ text: 'x' }], mediaUrl: 'javascript:alert(1)' })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    // The contract's mediaUrl maxLength (512): refused before a ticket, not after it, every retry.
    await expect(posts.publish({ parts: [{ text: 'x' }], mediaUrl: `https://img.example/${'a'.repeat(600)}.png` })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(posts.publish({ parts: [{ text: 'x' }], replyTo: TARGET, quote: TARGET })).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })

  it('publishes a thread, naming each part, and resumes it with the posted ids after a failure', async () => {
    const { tickets, outcome, posts } = engine()
    creating(2)
    const draft = { parts: [{ text: 'one' }, { text: 'two' }, { text: 'three' }], sensitive: true }
    const ticket = await outcome(posts.publish(draft))
    expect(ticket).toMatchObject({
      state: 'failed',
      error: { code: 'INSUFFICIENT_CREDITS' },
      progress: { done: 2, total: 3 },
      documents: [
        { type: 'post', id: id('post0'), part: 0, confirmed: true },
        { type: 'reply', id: id('reply1'), part: 1, confirmed: true },
      ],
    })
    expect(m.postService.createPost).toHaveBeenCalledWith(VIEWER, 'one', expect.objectContaining({ sensitive: true }))
    expect(m.replyService.createReply).toHaveBeenCalledWith(VIEWER, 'two', { rootPostId: id('post0'), replyToReplyId: undefined, parentOwnerId: VIEWER }, expect.anything())
    expect(emitted.some(e => e.event === 'content.created')).toBe(true)
    // Not retryable (out of credits): the host resumes by publishing again with the posted ids.
    await expect(tickets.retry(ticket.id)).rejects.toMatchObject({ code: 'NOT_RETRYABLE' })
    creating()
    m.replyService.createReply.mockClear()
    const resumed = await outcome(posts.publish({ ...draft, resume: { postedIds: [id('post0'), id('reply1'), null] } }))
    expect(resumed).toMatchObject({ state: 'confirmed', documents: [{ part: 2, type: 'reply' }] })
    expect(m.replyService.createReply).toHaveBeenCalledTimes(1)
    expect(m.replyService.createReply).toHaveBeenCalledWith(VIEWER, 'three', { rootPostId: id('post0'), replyToReplyId: id('reply1'), parentOwnerId: VIEWER }, expect.anything())
  })

  it('resumes a thread with writes.retry after a retryable refusal, skipping the parts that landed', async () => {
    const { tickets, outcome, posts } = engine()
    creating(1, FEE_CHANGED)
    const ticket = await outcome(posts.publish({ parts: [{ text: 'one' }, { text: 'two' }] }))
    expect(ticket).toMatchObject({ state: 'failed', retryable: true, error: { code: 'FEE_CHANGED' }, documents: [{ part: 0 }] })
    m.postService.createPost.mockClear()
    m.replyService.createReply.mockClear()
    await tickets.retry(ticket.id)
    expect(await settled(tickets, ticket.id)).toMatchObject({ state: 'confirmed', documents: [{ part: 0 }, { part: 1, type: 'reply' }] })
    expect(m.postService.createPost).not.toHaveBeenCalled()
    expect(m.replyService.createReply).toHaveBeenCalledWith(VIEWER, 'two', expect.objectContaining({ rootPostId: id('post0') }), expect.anything())
  })

  it('re-sends a passing refusal silently, resuming past the parts that landed (UX_SPEC §5.4)', async () => {
    const { tickets, outcome, posts } = engine({ autoRetryDelaysMs: [0, 0, 0] })
    creating(1, FEE_CHANGED)
    const ticket = await outcome(posts.publish({ parts: [{ text: 'one' }, { text: 'two' }] }))
    // The refusal never reached the host: the ticket went back to pending and the re-send landed.
    expect(ticket).toMatchObject({ state: 'confirmed', error: null, documents: [{ part: 0 }, { part: 1, type: 'reply' }] })
    expect(emitted.some(e => e.event === 'write.status' && (e.payload as WriteTicket).id === ticket.id && (e.payload as WriteTicket).state === 'failed')).toBe(false)
    // Part one once; part two refused, then sent again under a fresh nonce.
    expect(m.postService.createPost).toHaveBeenCalledTimes(1)
    expect(m.replyService.createReply).toHaveBeenCalledTimes(2)
    expect(await tickets.check(ticket.id)).toMatchObject({ state: 'confirmed' })
  })

  it('reports a passing refusal once its silent re-sends ran out, and never re-sends anything else', async () => {
    const { tickets, outcome, posts } = engine({ autoRetryDelaysMs: [0, 0] })
    m.postService.createPost.mockRejectedValue(new Error(FEE_CHANGED))
    const ticket = await outcome(posts.publish({ parts: [{ text: 'one' }] }))
    expect(ticket).toMatchObject({ state: 'failed', retryable: true, error: { code: 'FEE_CHANGED' } })
    // The first send and two re-sends.
    expect(m.postService.createPost).toHaveBeenCalledTimes(3)

    // A refusal that may be this very write executing (a nonce refusal) is not re-sent: it is for a check.
    m.postService.createPost.mockReset().mockRejectedValue(new Error('Invalid identity nonce: nonce already present'))
    const nonce = await outcome(posts.publish({ parts: [{ text: 'two' }] }))
    expect(nonce).toMatchObject({ state: 'unconfirmed', error: { code: 'NONCE_CONFLICT' } })
    expect(m.postService.createPost).toHaveBeenCalledTimes(1)
    await expect(tickets.retry(nonce.id)).rejects.toMatchObject({ code: 'NOT_RETRYABLE' })
  })

  it('keeps the image on the first part: a resume past it carries none', async () => {
    const { tickets, outcome, posts } = engine()
    creating(1, FEE_CHANGED)
    const draft = { parts: [{ text: 'one' }, { text: 'two' }], mediaUrl: 'https://img.example/a.png' }
    const ticket = await outcome(posts.publish(draft))
    expect(m.postService.createPost).toHaveBeenCalledWith(VIEWER, 'one', expect.objectContaining({ media: [{ url: 'https://img.example/a.png' }] }))
    m.replyService.createReply.mockClear()
    await tickets.retry(ticket.id)
    expect(await settled(tickets, ticket.id)).toMatchObject({ state: 'confirmed' })
    expect(m.replyService.createReply).toHaveBeenCalledWith(VIEWER, 'two', expect.anything(), expect.not.objectContaining({ media: expect.anything() }))

    // A silent re-send, the same.
    const silent = engine({ autoRetryDelaysMs: [0] })
    creating(1, FEE_CHANGED)
    m.replyService.createReply.mockClear()
    expect(await silent.outcome(silent.posts.publish(draft))).toMatchObject({ state: 'confirmed' })
    expect(m.replyService.createReply).toHaveBeenCalledTimes(2)
    expect(m.replyService.createReply).toHaveBeenLastCalledWith(VIEWER, 'two', expect.anything(), expect.not.objectContaining({ media: expect.anything() }))

    // The host's own resume, the same.
    creating()
    m.replyService.createReply.mockClear()
    await outcome(posts.publish({ ...draft, resume: { postedIds: [id('post0'), null] } }))
    expect(m.replyService.createReply).toHaveBeenCalledWith(VIEWER, 'two', expect.anything(), expect.not.objectContaining({ media: expect.anything() }))
  })

  it('names each part on the ticket as it lands, so a restart mid-thread keeps what posted (SR-03)', async () => {
    const kv = storage()
    const options = { storage: kv, emit, currentIdentity: () => m.viewer, documentExists: m.documentExists, absenceRecheckMs: 0 }
    const before = createTicketStore(options)
    const { publish } = createPostWrites(before, emit)
    m.postService.createPost.mockImplementation(async () => post(id('post0')))
    m.replyService.createReply
      .mockImplementationOnce(async () => ({ ...post(id('reply1')), parentId: id('post0') }))
      // The third part never answers: the engine is killed while it posts.
      .mockImplementationOnce(() => new Promise(() => undefined))
    const ticket = await publish({ parts: [{ text: 'one' }, { text: 'two' }, { text: 'three' }] })
    await vi.waitFor(() => expect(before.get(ticket.id)?.documents).toHaveLength(2), { timeout: 10_000, interval: 5 })

    // The next engine loads the persisted ticket: interrupted, but it still names parts 1 and 2.
    const after = createTicketStore(options)
    createPostWrites(after, emit)
    expect(after.get(ticket.id)).toMatchObject({
      state: 'unconfirmed',
      error: { code: 'ENGINE_RESTARTED' },
      documents: [
        { type: 'post', id: id('post0'), part: 0, confirmed: true },
        { type: 'reply', id: id('reply1'), part: 1, confirmed: true },
      ],
    })
  })

  describe('a post an engine restart cut short (D-L1a-001, D-L1i-005)', () => {
    /** Publishes on one engine that never hears back from lib, then boots the next one on its storage. */
    async function cutShort(draft: DraftDTO, hang: 'send' | 'read' = 'send') {
      let clock = Date.now()
      const kv = storage()
      const options = { storage: kv, emit, currentIdentity: () => m.viewer, documentExists: m.documentExists, absenceRecheckMs: 0, now: () => clock }
      const before = createTicketStore(options)
      const { publish } = createPostWrites(before, emit)
      if (hang === 'send') m.postService.createPost.mockImplementation(() => new Promise(() => undefined))
      else m.postService.getPostById.mockImplementation(() => new Promise(() => undefined))
      const ticket = await publish(draft)
      if (hang === 'send') await vi.waitFor(() => expect(m.postService.createPost).toHaveBeenCalled(), { timeout: 10_000, interval: 5 })
      else await vi.waitFor(() => expect(m.postService.getPostById).toHaveBeenCalled(), { timeout: 10_000, interval: 5 })

      const after = createTicketStore(options)
      createPostWrites(after, emit)
      const restored = after.get(ticket.id)
      if (!restored) throw new Error('the restart lost the ticket')
      return { ticket: restored, tickets: after, advance: (ms: number) => { clock += ms } }
    }
    const own = (postId: string, content: string, createdAt: number, extra: Partial<Post> = {}) => post(postId, { content, createdAt: new Date(createdAt), ...extra })

    it('confirms a private post that landed unconfirmed by its recorded id after a restart, without its text', async () => {
      m.topology.privateFeeds = true
      const items = new Map<string, string>()
      const kv = { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => { items.set(key, value) } }
      const options = { storage: kv, emit, currentIdentity: () => m.viewer, documentExists: m.documentExists, absenceRecheckMs: 0 }
      const before = createTicketStore(options)
      const landed = id('PrivateLanded')
      m.postService.createPost.mockImplementation(async () => {
        m.unconfirmed.add(landed)
        return post(landed)
      })
      const ticket = await createPostWrites(before, emit).publish({ parts: [{ text: 'just for followers' }], visibility: 'private' })
      const sent = await settled(before, ticket.id)
      expect(sent).toMatchObject({ state: 'unconfirmed', documents: [{ id: landed, confirmed: false }] })
      // Nothing of the private text was kept for the next engine.
      expect([...items.values()].join('')).not.toContain('just for followers')

      const after = createTicketStore(options)
      createPostWrites(after, emit)
      m.documentExists.mockResolvedValue(true)
      expect(await after.check(ticket.id)).toMatchObject({ state: 'confirmed', documents: [{ id: landed, confirmed: true }] })
    })

    it('is failed and retryable when the restart came before it sent anything', async () => {
      const { ticket, tickets } = await cutShort({ parts: [{ text: 'hi' }], replyTo: TARGET }, 'read')
      expect(ticket).toMatchObject({ state: 'failed', retryable: true, error: { code: 'ENGINE_RESTARTED', outcome: 'not-sent' } })
      expect(m.replyService.createReply).not.toHaveBeenCalled()
      m.postService.getPostById.mockResolvedValue(post(TARGET.id))
      creating()
      await tickets.retry(ticket.id)
      expect(await settled(tickets, ticket.id)).toMatchObject({ state: 'confirmed', documents: [{ type: 'reply', part: 0 }] })
      expect(m.replyService.createReply).toHaveBeenCalledTimes(1)
    })

    it('is unconfirmed once it may have gone out, and Check again finds it by its text', async () => {
      const { ticket, tickets } = await cutShort({ parts: [{ text: 'hello world' }] })
      expect(ticket).toMatchObject({ state: 'unconfirmed', retryable: false, error: { code: 'ENGINE_RESTARTED' }, documents: [] })
      const landed = id('Landed')
      m.postService.getUserPosts.mockResolvedValue({
        documents: [own(id('Other'), 'something else', ticket.createdAt.getTime()), own(landed, 'hello world', ticket.createdAt.getTime() + 1500)],
      })
      expect(await tickets.check(ticket.id)).toMatchObject({
        state: 'confirmed',
        documents: [{ type: 'post', id: landed, action: 'create', confirmed: true, part: 0 }],
      })
      expect(m.postService.getUserPosts).toHaveBeenCalledWith(VIEWER, { limit: 100 })
    })

    it('proves it absent only on two reads, once nothing of it can still be on its way, then allows a retry', async () => {
      const { ticket, tickets, advance } = await cutShort({ parts: [{ text: 'hello world' }] })
      // Right after the restart a post not found yet may still land: unproved, no retry.
      expect(await tickets.check(ticket.id)).toMatchObject({ state: 'unconfirmed', retryable: false })
      await expect(tickets.retry(ticket.id)).rejects.toMatchObject({ code: 'NOT_RETRYABLE' })
      expect(m.postService.getUserPosts).toHaveBeenCalledTimes(1)

      advance(2 * 60_000)
      m.postService.getUserPosts.mockClear()
      expect(await tickets.check(ticket.id)).toMatchObject({ state: 'unconfirmed', retryable: true, error: { code: 'NOT_RECORDED' } })
      expect(m.postService.getUserPosts).toHaveBeenCalledTimes(2)
      creating()
      await tickets.retry(ticket.id)
      expect(await settled(tickets, ticket.id)).toMatchObject({ state: 'confirmed', documents: [{ id: id('post0'), part: 0 }] })
    })

    it('stays unproved when its words match an older post, a reply elsewhere, or a read that hit its limit', async () => {
      const { ticket, tickets, advance } = await cutShort({ parts: [{ text: 'gm' }] })
      advance(5 * 60_000)
      const at = ticket.createdAt.getTime()
      for (const documents of [
        [own(id('Old'), 'gm', at - 10 * 60_000)],
        [own(id('Two'), 'gm', at + 1000), own(id('Three'), 'gm', at + 2000)],
      ]) {
        m.postService.getUserPosts.mockResolvedValue({ documents })
        expect(await tickets.check(ticket.id)).toMatchObject({ state: 'unconfirmed', retryable: false, documents: [] })
      }
      m.postService.getUserPosts.mockResolvedValue({ documents: [] })
      m.replyService.getUserReplies.mockResolvedValue({ documents: [{ ...own(id('Reply'), 'gm', at + 1000), parentId: TARGET.id }] })
      expect(await tickets.check(ticket.id)).toMatchObject({ state: 'unconfirmed', retryable: false })
      m.replyService.getUserReplies.mockResolvedValue({ documents: [] })
      // A capped read that does not reach an hour before the post proves nothing; one that does, does.
      m.postService.getUserPosts.mockResolvedValue({ documents: Array.from({ length: 100 }, (_, n) => own(id(`Filler${n}`), `post ${n}`, at - n)) })
      expect(await tickets.check(ticket.id)).toMatchObject({ state: 'unconfirmed', retryable: false })
      // A device clock ahead of the chain's: the post dated before the ticket still blocks a retry.
      m.postService.getUserPosts.mockResolvedValue({ documents: [own(id('Skewed'), 'gm', at - 3 * 60 * 60_000)] })
      expect(await tickets.check(ticket.id)).toMatchObject({ state: 'unconfirmed', retryable: false })
      m.postService.getUserPosts.mockRejectedValue(new Error('no available addresses for retry'))
      expect(await tickets.check(ticket.id)).toMatchObject({ state: 'unconfirmed', retryable: false })
      m.postService.getUserPosts.mockResolvedValue({ documents: Array.from({ length: 100 }, (_, n) => own(id(`Filler${n}`), `post ${n}`, at - n * 60_000)) })
      expect(await tickets.check(ticket.id)).toMatchObject({ state: 'unconfirmed', retryable: true, error: { code: 'NOT_RECORDED' } })
    })

    it('finds it beside the same words posted long before, never beside ones from the hour before', async () => {
      const { ticket, tickets, advance } = await cutShort({ parts: [{ text: 'gm' }] })
      advance(5 * 60_000)
      const at = ticket.createdAt.getTime()
      const landed = id('Landed')
      // Another "gm" from 30 minutes before could be this one with a clock ahead of the chain's.
      m.postService.getUserPosts.mockResolvedValue({ documents: [own(landed, 'gm', at + 1000), own(id('Recent'), 'gm', at - 30 * 60_000)] })
      expect(await tickets.check(ticket.id)).toMatchObject({ state: 'unconfirmed', retryable: false, documents: [] })
      // Last week's "gm" cannot be.
      m.postService.getUserPosts.mockResolvedValue({ documents: [own(landed, 'gm', at + 1000), own(id('LastWeek'), 'gm', at - 7 * 24 * 60 * 60_000)] })
      expect(await tickets.check(ticket.id)).toMatchObject({ state: 'confirmed', documents: [{ id: landed, part: 0, confirmed: true }] })
    })

    it('never takes the same words posted elsewhere a few minutes before for it', async () => {
      const { ticket, tickets, advance } = await cutShort({ parts: [{ text: 'test' }] })
      advance(5 * 60_000)
      m.postService.getUserPosts.mockResolvedValue({ documents: [own(id('FromWeb'), 'test', ticket.createdAt.getTime() - 3 * 60_000)] })
      expect(await tickets.check(ticket.id)).toMatchObject({ state: 'unconfirmed', retryable: false, documents: [] })
    })

    it('names the parts of a thread it finds, and lets only the rest be retried', async () => {
      const { ticket, tickets, advance } = await cutShort({ parts: [{ text: 'one' }, { text: 'two' }] })
      const at = ticket.createdAt.getTime()
      m.postService.getUserPosts.mockResolvedValue({ documents: [own(id('Root'), 'one', at + 1000)] })
      advance(2 * 60_000)
      expect(await tickets.check(ticket.id)).toMatchObject({
        state: 'unconfirmed', retryable: true, documents: [{ type: 'post', id: id('Root'), part: 0, confirmed: true }],
      })
      creating()
      m.postService.createPost.mockClear()
      await tickets.retry(ticket.id)
      expect(await settled(tickets, ticket.id)).toMatchObject({ state: 'confirmed' })
      expect(m.postService.createPost).not.toHaveBeenCalled()
      expect(m.replyService.createReply).toHaveBeenCalledWith(VIEWER, 'two', expect.objectContaining({ rootPostId: id('Root') }), expect.anything())
    })
  })

  it('never fails a thread with a timed-out part: unconfirmed, unprovable, not retryable', async () => {
    const { tickets, outcome, posts } = engine()
    m.postService.createPost.mockImplementation(async () => post(id('post0')))
    m.replyService.createReply
      .mockRejectedValueOnce(new Error('Request timeout'))
      .mockRejectedValueOnce(new Error(FEE_CHANGED))
    const ticket = await outcome(posts.publish({ parts: [{ text: 'one' }, { text: 'two' }, { text: 'three' }] }))
    expect(ticket).toMatchObject({ state: 'unconfirmed', retryable: false, documents: [{ part: 0 }] })
    expect(await tickets.check(ticket.id)).toMatchObject({ state: 'unconfirmed', retryable: false, error: { userMessage: expect.any(String) } })
    await expect(tickets.retry(ticket.id)).rejects.toMatchObject({ code: 'NOT_RETRYABLE' })
  })

  it('marks a part the network did not confirm, and proves it with check', async () => {
    const { tickets, outcome, posts, elapse } = engine()
    m.topology.repostsAreQuotes = true
    creating()
    // references enforced: lib records the part as unconfirmed.
    m.postService.createPost.mockImplementation(async () => {
      m.unconfirmed.add(id('Late'))
      return { ...post(id('Late')), __createConfirmed: false }
    })
    m.postService.getPostById.mockResolvedValue(post(TARGET.id))
    const ticket = await outcome(posts.publish({ parts: [{ text: 'quote' }], quote: TARGET }))
    expect(m.postService.createPost).toHaveBeenCalledWith(VIEWER, 'quote', expect.objectContaining({ quotedPostId: TARGET.id }))
    expect(ticket).toMatchObject({ state: 'unconfirmed', target: TARGET, documents: [{ type: 'post', id: id('Late'), confirmed: false, part: 0 }] })
    m.documentExists.mockResolvedValue(false)
    elapse(ABSENCE_AFTER_MS)
    expect(await tickets.check(ticket.id)).toMatchObject({ state: 'unconfirmed', retryable: true, error: { code: 'NOT_RECORDED' } })
    expect(m.documentExists).toHaveBeenCalledTimes(2)
  })

  it('queues a reply to a post of this session still on its way, as engage writes do', async () => {
    const { outcome, posts } = engine()
    creating()
    m.postService.getPostById.mockResolvedValue(post(TARGET.id))
    m.unconfirmed.add(TARGET.id)
    m.settle.mockResolvedValueOnce(false).mockResolvedValue(true)
    const ticket = await outcome(posts.publish({ parts: [{ text: 'hi' }], replyTo: TARGET }))
    expect(ticket).toMatchObject({ state: 'confirmed' })
    expect(m.settle).toHaveBeenCalledWith(TARGET.id)
    expect(m.replyService.createReply).toHaveBeenCalledTimes(1)

    // One that never shows: refused before anything is sent.
    m.settle.mockReset().mockResolvedValue(false)
    m.replyService.createReply.mockClear()
    const never = await outcome(posts.publish({ parts: [{ text: 'hi again' }], replyTo: TARGET }))
    expect(never).toMatchObject({ state: 'failed', error: { code: 'PARENT_UNCONFIRMED' } })
    expect(m.replyService.createReply).not.toHaveBeenCalled()
  })

  it('encrypts a private post with its image link inside, and a reply in a private thread to the root\'s feed', async () => {
    const { outcome, posts } = engine()
    creating()
    m.topology.privateFeeds = true
    m.topology.mediaCarriesHashes = true
    const ticket = await outcome(posts.publish({ parts: [{ text: 'secret' }], visibility: 'private-with-teaser', teaser: 'a peek', mediaUrl: 'https://img.example/a.png' }))
    expect(ticket.state).toBe('confirmed')
    const [, content, options] = m.postService.createPost.mock.calls[0] as [string, string, Record<string, unknown>]
    expect(content).toBe('secret\n\nhttps://img.example/a.png')
    expect(options.encryption).toMatchObject({ type: 'owner', teaser: 'a peek' })
    // No media field and no fingerprint: anyone could read those.
    expect(options.media).toBeUndefined()
    expect(m.imageDigest).not.toHaveBeenCalled()

    m.postService.getPostById.mockResolvedValue(post(TARGET.id, { encryptedContent: new Uint8Array(4), nonce: new Uint8Array(24), keyGeneration: 1, feed: 1 }))
    m.getEncryptionSource.mockResolvedValue({ ownerId: AUTHOR, feed: 1, keyGeneration: 1, inherited: true })
    expect((await outcome(posts.publish({ parts: [{ text: 'a private reply' }], replyTo: TARGET }))).state).toBe('confirmed')
    expect(m.replyService.createReply).toHaveBeenCalledWith(VIEWER, 'a private reply', expect.anything(), expect.objectContaining({
      encryption: expect.objectContaining({ type: 'inherited', source: { ownerId: AUTHOR } }),
    }))

    // The thread could not be read: nothing goes out in the clear.
    m.replyService.createReply.mockClear()
    m.getEncryptionSource.mockRejectedValue(new Error('The thread could not be read'))
    expect(await outcome(posts.publish({ parts: [{ text: 'maybe clear' }], replyTo: TARGET }))).toMatchObject({ state: 'failed', error: { outcome: 'not-sent' } })
    expect(m.replyService.createReply).not.toHaveBeenCalled()

    // A private post is never quoted.
    expect(await outcome(posts.publish({ parts: [{ text: 'quoting' }], quote: TARGET }))).toMatchObject({ state: 'failed', error: { code: 'NOT_SUPPORTED' } })
  })

  it("refuses a private post lib won't encrypt before anything is sent, and a reply shown as private whose thread is public", async () => {
    const { outcome, posts } = engine()
    creating()
    m.topology.privateFeeds = true
    const moving = 'Your followers are being moved to your renewed private feed. Try again when the move finishes.'
    m.prepareOwnerEncryption.mockResolvedValueOnce({ success: false, error: moving } as never)
    expect(await outcome(posts.publish({ parts: [{ text: 'secret' }], visibility: 'private' })))
      .toMatchObject({ state: 'failed', error: { code: 'PRIVATE_FEED', outcome: 'local', userMessage: moving } })
    m.prepareOwnerEncryption.mockResolvedValueOnce({ success: false, error: 'SYNC_REQUIRED:Enter your encryption key.' } as never)
    expect(await outcome(posts.publish({ parts: [{ text: 'secret' }], visibility: 'private' })))
      .toMatchObject({ state: 'failed', error: { code: 'NO_MESSAGING_KEY' } })
    expect(m.postService.createPost).not.toHaveBeenCalled()

    // The composer showed it as private, but its thread is public now: nothing goes out in the clear.
    m.postService.getPostById.mockResolvedValue(post(TARGET.id, { encryptedContent: new Uint8Array(4), nonce: new Uint8Array(24), keyGeneration: 1, feed: 1 }))
    m.getEncryptionSource.mockResolvedValue(null)
    expect(await outcome(posts.publish({ parts: [{ text: 'thought private' }], replyTo: TARGET, expectInherited: true })))
      .toMatchObject({ state: 'failed', error: { code: 'PRIVATE_FEED', outcome: 'local' } })
    expect(m.replyService.createReply).not.toHaveBeenCalled()

    // A reply in someone else's private thread: lib's sentences pass through, its diagnostics get one,
    // and a failed read is no refusal (it may be tried again).
    m.getEncryptionSource.mockResolvedValue({ ownerId: AUTHOR, feed: 1, keyGeneration: 1, inherited: true })
    const reply = () => outcome(posts.publish({ parts: [{ text: 'a private reply' }], replyTo: TARGET, expectInherited: true }))
    const tooLong = 'This is too long. Use fewer characters and try again.'
    m.prepareInheritedEncryption.mockResolvedValueOnce({ success: false, error: tooLong } as never)
    expect(await reply()).toMatchObject({ state: 'failed', error: { code: 'PRIVATE_FEED', userMessage: tooLong } })
    m.prepareInheritedEncryption.mockResolvedValueOnce({ success: false, error: 'Cannot encrypt reply: this private feed is gone' } as never)
    expect(await reply()).toMatchObject({
      state: 'failed', error: { code: 'PRIVATE_FEED', userMessage: "You can't reply privately in this thread right now." },
    })
    m.prepareInheritedEncryption.mockResolvedValueOnce({ success: false, error: 'fetch failed' } as never)
    const failedRead = await reply()
    expect(failedRead).toMatchObject({ state: 'failed', error: { outcome: 'not-sent' } })
    expect(failedRead).not.toMatchObject({ error: { code: 'PRIVATE_FEED' } })
    expect(m.replyService.createReply).not.toHaveBeenCalled()
  })

  it('replies to a loaded target, refuses a private one where the network has no private feeds, and carries v10 media hashes', async () => {
    const { outcome, posts } = engine()
    creating()
    m.postService.getPostById.mockResolvedValue(null)
    m.replyService.getReplyById.mockResolvedValue(null)
    const gone = await outcome(posts.publish({ parts: [{ text: 'hi' }], replyTo: TARGET }))
    expect(gone).toMatchObject({ state: 'failed', error: { outcome: 'not-sent' } })

    m.postService.getPostById.mockResolvedValue(post(TARGET.id, { encryptedContent: 'x' as never }))
    expect(await outcome(posts.publish({ parts: [{ text: 'hi' }], replyTo: TARGET })))
      .toMatchObject({ state: 'failed', error: { code: 'NOT_SUPPORTED' } })

    m.topology.mediaCarriesHashes = true
    m.imageDigest.mockResolvedValue({ hash: new Uint8Array(32), fingerprint: new Uint8Array(8) })
    const withMedia = await outcome(posts.publish({ parts: [{ text: 'pic' }], mediaUrl: 'https://img.example/a.png' }))
    expect(withMedia.state).toBe('confirmed')
    expect(m.postService.createPost).toHaveBeenCalledWith(VIEWER, 'pic', expect.objectContaining({
      media: [{ url: 'https://img.example/a.png', hashes: { mediaHash: new Uint8Array(32), mediaFingerprint: new Uint8Array(8) } }],
    }))
  })

  it('fails an image link that cannot be read as MEDIA_UNREADABLE, before anything is sent', async () => {
    const { outcome, posts } = engine()
    creating()
    m.topology.mediaCarriesHashes = true
    m.imageDigest.mockRejectedValue(new Error('Could not read the image to fingerprint it (HTTP 403)'))
    const ticket = await outcome(posts.publish({ parts: [{ text: 'pic' }], mediaUrl: 'https://img.example/refused.png' }))
    expect(ticket).toMatchObject({
      state: 'failed',
      retryable: false,
      error: { code: 'MEDIA_UNREADABLE', outcome: 'local', userMessage: 'Could not read the image to fingerprint it (HTTP 403)' },
    })
    expect(m.postService.createPost).not.toHaveBeenCalled()

    // What it serves is no image this WebView decodes (createImageBitmap's InvalidStateError).
    m.imageDigest.mockRejectedValue(Object.assign(new Error('The source image could not be decoded.'), { name: 'InvalidStateError' }))
    expect(await outcome(posts.publish({ parts: [{ text: 'pic' }], mediaUrl: 'https://img.example/page.html' })))
      .toMatchObject({ state: 'failed', error: { code: 'MEDIA_UNREADABLE' } })
  })

  it('fails a fingerprint that may pass next time as itself, not MEDIA_UNREADABLE', async () => {
    const { outcome, posts } = engine()
    creating()
    m.topology.mediaCarriesHashes = true
    // The fetch failed in transit: a network failure, nothing sent, and Retry may work.
    m.imageDigest.mockRejectedValue(new TypeError('Failed to fetch'))
    expect(await outcome(posts.publish({ parts: [{ text: 'pic' }], mediaUrl: 'https://img.example/a.png' })))
      .toMatchObject({ state: 'failed', retryable: true, error: { code: 'NETWORK', outcome: 'not-sent' } })
    // The host is down for now (5xx), or asks to slow down (429).
    for (const status of [503, 429]) {
      m.imageDigest.mockRejectedValue(new Error(`Could not read the image to fingerprint it (HTTP ${status})`))
      const ticket = await outcome(posts.publish({ parts: [{ text: 'pic' }], mediaUrl: 'https://img.example/a.png' }))
      expect(ticket.state).toBe('failed')
      expect(ticket.error?.code).not.toBe('MEDIA_UNREADABLE')
    }
    expect(m.postService.createPost).not.toHaveBeenCalled()
  })

  it('emits content.created with the created post as a DTO', async () => {
    const { outcome, posts } = engine()
    creating()
    await outcome(posts.publish({ parts: [{ text: 'hello' }] }))
    await vi.waitFor(() => expect(emitted.find(e => e.event === 'content.created')).toBeTruthy())
    const created = emitted.find(e => e.event === 'content.created')?.payload as { kind: string; id: string; post: unknown }
    expect(created).toMatchObject({ kind: 'post', id: id('post0'), confirmed: true })
    expect(validate(postDTO, created.post)).toEqual([])
  })

  it('never emits a created post with an Invalid Date', async () => {
    const { outcome, posts } = engine()
    m.postService.createPost.mockImplementation(async () => post(id('undated'), { createdAt: new Date(Number.NaN) }))
    const before = Date.now()
    await outcome(posts.publish({ parts: [{ text: 'hello' }] }))
    await vi.waitFor(() => expect(emitted.find(e => e.event === 'content.created')).toBeTruthy())
    const created = emitted.find(e => e.event === 'content.created')?.payload as { post: { createdAt: Date } }
    expect(validate(postDTO, created.post)).toEqual([])
    expect(created.post.createdAt.getTime()).toBeGreaterThanOrEqual(before)
  })

  it('deletes only the viewer\'s own posts: a real delete, or a tombstone', async () => {
    const { tickets, outcome, posts } = engine()
    const own = { ...TARGET, ownerId: VIEWER }
    await expect(posts.delete(TARGET)).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    m.postService.deleteOwnPost.mockResolvedValue(true)
    expect(await outcome(posts.delete(own)))
      .toMatchObject({ state: 'confirmed', documents: [{ type: 'post', id: TARGET.id, action: 'delete', confirmed: true }] })

    m.topology.deletesAreTombstones = true
    m.replyService.deleteOwnReply.mockRejectedValue(new Error('Request timeout'))
    const reply = { ...own, kind: 'reply' as const }
    const ticket = await outcome(posts.delete(reply))
    expect(ticket).toMatchObject({ state: 'unconfirmed', documents: [] })
    m.postService.getPostById.mockResolvedValue(null)
    m.replyService.getReplyById.mockResolvedValue({ ...post(TARGET.id), parentId: id('P'), deleted: true })
    expect(await tickets.check(ticket.id)).toMatchObject({ state: 'confirmed' })
  })

  it('makes quotes of a deleted post or reply read it again, even when the delete gave no verdict (RC16-I-04)', async () => {
    const { outcome, posts } = engine()
    const own = { ...TARGET, ownerId: VIEWER }
    m.postService.deleteOwnPost.mockResolvedValue(true)
    await outcome(posts.delete(own))
    expect(m.postService.clearCache).toHaveBeenCalledWith(TARGET.id)
    expect(m.replyService.clearCache).toHaveBeenCalledWith(TARGET.id)

    vi.clearAllMocks()
    m.topology.deletesAreTombstones = true
    m.replyService.deleteOwnReply.mockRejectedValue(new Error('Request timeout'))
    await outcome(posts.delete({ ...own, kind: 'reply' }))
    expect(m.postService.clearCache).toHaveBeenCalledWith(TARGET.id)
    expect(m.replyService.clearCache).toHaveBeenCalledWith(TARGET.id)
  })

  it('decides a delete\'s `false` with its probe: a send whose wait gave no verdict is not a refusal', async () => {
    const { outcome, posts } = engine()
    const own = { ...TARGET, ownerId: VIEWER }
    m.postService.deleteOwnPost.mockResolvedValue(false)
    // lib's deleteDocument answers false for a 504 too: the post proved gone is a delete that landed.
    m.documentExists.mockResolvedValue(false)
    expect(await outcome(posts.delete(own))).toMatchObject({ state: 'confirmed', error: null })
    // Still there: refused, rolled back and retryable (SR-04).
    m.documentExists.mockResolvedValue(true)
    expect(await outcome(posts.delete(own)))
      .toMatchObject({ state: 'failed', retryable: true, error: { code: 'UNKNOWN', outcome: 'refused' } })
    // Unreadable: may have landed, so Check again.
    m.documentExists.mockRejectedValue(new Error('read failed'))
    expect(await outcome(posts.delete(own))).toMatchObject({ state: 'unconfirmed', retryable: false })
  })

  it('v10: an unrepost whose delete answers false is decided by the slot read back', async () => {
    const { outcome, engage } = engine()
    m.topology.repostsAreQuotes = true
    m.strict.ownQuoteStrict.mockResolvedValue({ id: id('Bare'), bare: true })
    m.postService.deleteOwnPost.mockResolvedValue(false)
    m.strict.repostExists.mockResolvedValue(false)
    expect(await outcome(engage.unrepost(TARGET))).toMatchObject({ state: 'confirmed' })
    m.strict.repostExists.mockResolvedValue(true)
    expect(await outcome(engage.unrepost(TARGET))).toMatchObject({ state: 'failed', retryable: true })
  })
})

describe('notifications', () => {
  const notification = (key: string, type: string, at: number) => ({
    id: key, type, from: { ...user(AUTHOR), displayName: 'Ann' }, createdAt: new Date(at), read: false,
    ...(type === 'follow' ? {} : { post: post(id(`N${key}`)) }),
  })

  beforeEach(() => {
    useNotificationStore.setState({ notifications: [], readIds: [], lastFetchTimestamp: 0 })
    useSettingsStore.getState().setNotificationSettings({ likes: true, follows: true })
    m.blockService.checkBlockedBatch.mockResolvedValue(new Map())
  })

  it('loads once per account, filters by tab, pages by keyset and marks the visible ones read', async () => {
    const notifications = createNotificationsModule(emit).api
    const items = [
      ...Array.from({ length: 35 }, (_, index) => notification(`like${index}`, 'like', 10_000 - index)),
      notification('follow', 'follow', 20_000),
    ]
    m.notificationService.getInitialNotifications.mockResolvedValue({ notifications: items, latestTimestamp: 20_000 })
    const first = await notifications.list({ filter: 'like' })
    expect(validate(page(notificationDTO), first)).toEqual([])
    expect(first.items).toHaveLength(30)
    expect(first.items[0]).toMatchObject({ type: 'like', actor: { id: AUTHOR, displayName: 'Ann' }, target: { kind: 'post' }, read: false })
    const second = await notifications.list({ filter: 'like', cursor: first.cursor })
    expect(second).toMatchObject({ hasMore: false })
    expect(second.items).toHaveLength(5)
    await expect(notifications.list({ filter: 'like', cursor: first.cursor?.replace(/.$/, '!') })).rejects.toMatchObject({ code: 'BAD_CURSOR' })
    expect(m.notificationService.getInitialNotifications).toHaveBeenCalledTimes(1)
    expect(await notifications.unreadCount()).toBe(36)

    // Turning likes off hides them: the badge drops, and mark-all-read leaves them unread.
    emitted = []
    useSettingsStore.getState().setNotificationSettings({ likes: false })
    expect(emitted).toEqual([{ event: 'notifications.count', payload: { unread: 1 } }])
    await notifications.markVisibleRead()
    expect(await notifications.unreadCount()).toBe(0)
    useSettingsStore.getState().setNotificationSettings({ likes: true })
    expect(await notifications.unreadCount()).toBe(35)
    await notifications.markRead(['like0'])
    expect(emitted.at(-1)).toEqual({ event: 'notifications.count', payload: { unread: 34 } })
  })

  it('starts each account from its own read state, even after a sign-out on the same engine', async () => {
    const module_ = createNotificationsModule(emit)
    const notifications = module_.api
    m.notificationService.getInitialNotifications.mockResolvedValue({ notifications: [notification('a', 'like', 100)], latestTimestamp: 100 })
    await notifications.list()
    await notifications.markVisibleRead()
    expect(await notifications.unreadCount()).toBe(0)
    // Sign-out removes the stored copy (session.signOut); another account signs in.
    kv.delete(useNotificationStore.persist.getOptions().name ?? '')
    m.viewer = id('Other')
    expect(await notifications.unreadCount()).toBe(1)
    await notifications.markVisibleRead()

    // The same account signing out and back in on this engine reloads too (session.changed).
    kv.delete(useNotificationStore.persist.getOptions().name ?? '')
    module_.sessionChanged({ reason: 'signed-out' })
    expect(await notifications.unreadCount()).toBe(1)
    expect(m.notificationService.getInitialNotifications).toHaveBeenLastCalledWith(id('Other'), new Set())
  })

  it('carries a v11 aggregated like\'s liker count and its noticed time (NOTIF-06)', async () => {
    const notifications = createNotificationsModule(emit).api
    m.notificationService.getInitialNotifications.mockResolvedValue({
      notifications: [
        { ...notification('batch', 'like', 300), likerCount: 4, timeless: true },
        { ...notification('single', 'like', 200), likerCount: 1, timeless: true },
        notification('timed', 'like', 100),
      ],
      latestTimestamp: 100,
    })
    const { items } = await notifications.list({ filter: 'like' })
    expect(validate(page(notificationDTO), { items, cursor: null, hasMore: false })).toEqual([])
    expect(items.map(({ likers, noticed }) => ({ likers, noticed }))).toEqual([
      { likers: 4, noticed: true },
      { likers: undefined, noticed: true },
      { likers: undefined, noticed: undefined },
    ])
  })

  it('says "your reply" only when the topology tells what a reply answered', async () => {
    const notifications = createNotificationsModule(emit).api
    const reply = (key: string, at: number, targetKind?: 'post' | 'reply') =>
      ({ ...notification(key, 'reply', at), post: { ...post(id(`N${key}`)), targetKind: 'reply' }, ...(targetKind ? { targetKind } : {}) })
    m.notificationService.getInitialNotifications.mockResolvedValue({
      notifications: [reply('v2', 300), reply('toPost', 200, 'post'), reply('toReply', 100, 'reply')],
      latestTimestamp: 300,
    })
    const { items } = await notifications.list({ filter: 'reply' })
    expect(items.map(item => item.target?.kind)).toEqual(['post', 'post', 'reply'])
  })

  it('drops blocked actors from the list and the badge, and follows a block or unblock (NOTIF-08)', async () => {
    const BLOCKED = id('Blocked')
    const from = (key: string, type: string, at: number, actor: string) => ({ ...notification(key, type, at), from: { ...user(actor), displayName: 'B' } })
    const notifications = createNotificationsModule(emit).api
    m.notificationService.getInitialNotifications.mockResolvedValue({
      notifications: [from('x', 'like', 300, BLOCKED), notification('a', 'like', 200), from('y', 'follow', 100, BLOCKED)],
      latestTimestamp: 300,
    })
    m.blockService.checkBlockedBatch.mockResolvedValue(new Map([[BLOCKED, true], [AUTHOR, false]]))
    expect((await notifications.list()).items.map(item => item.id)).toEqual(['a'])
    expect(m.blockService.checkBlockedBatch).toHaveBeenCalledWith(VIEWER, [BLOCKED, AUTHOR])
    expect(await notifications.unreadCount()).toBe(1)

    // A failed block read keeps what was known rather than showing them again.
    m.blockService.checkBlockedBatch.mockRejectedValue(new Error('timeout'))
    m.notificationService.pollNewNotifications.mockResolvedValue({ notifications: [from('z', 'mention', 400, BLOCKED)], latestTimestamp: 400 })
    expect(await notifications.poll()).toEqual({ added: 1, unread: 1, blockedChanged: false })

    // Unblocked: the next poll recounts the badge, says the lists changed, and the next first page shows them.
    emitted = []
    m.blockService.checkBlockedBatch.mockResolvedValue(new Map([[BLOCKED, false], [AUTHOR, false]]))
    m.notificationService.pollNewNotifications.mockResolvedValue({ notifications: [], latestTimestamp: 400 })
    expect(await notifications.poll()).toEqual({ added: 0, unread: 4, blockedChanged: true })
    expect(emitted).toEqual([{ event: 'notifications.count', payload: { unread: 4 } }])
    expect((await notifications.list()).items.map(item => item.id)).toEqual(['z', 'x', 'a', 'y'])

    // Blocked again, seen first by a list read: the badge follows.
    emitted = []
    m.blockService.checkBlockedBatch.mockResolvedValue(new Map([[BLOCKED, true], [AUTHOR, false]]))
    expect((await notifications.list()).items.map(item => item.id)).toEqual(['a'])
    expect(emitted).toEqual([{ event: 'notifications.count', payload: { unread: 1 } }])
  })

  it('polls from the watermark and merges what arrived', async () => {
    const notifications = createNotificationsModule(emit).api
    // A notification window left pages for the next poll: its cursor rides with the watermark.
    const windowCursor = [{ owner: 'reply|parentOwnerRecent|viewer', since: 100, startMs: 0, startAfter: 'r99', readAtMs: 150 }]
    m.notificationService.getInitialNotifications.mockResolvedValue({ notifications: [notification('a', 'like', 100)], latestTimestamp: 100, windowCursor })
    expect(await notifications.poll()).toEqual({ added: 1, unread: 1, blockedChanged: false })
    m.notificationService.pollNewNotifications.mockResolvedValue({ notifications: [notification('b', 'follow', 200)], latestTimestamp: 200 })
    expect(await notifications.poll()).toEqual({ added: 1, unread: 2, blockedChanged: false })
    expect(m.notificationService.pollNewNotifications).toHaveBeenLastCalledWith(VIEWER, 100, expect.any(Set), windowCursor)
    // That poll finished the window: the next one has no cursor to pass.
    await notifications.poll()
    expect(m.notificationService.pollNewNotifications).toHaveBeenLastCalledWith(VIEWER, 200, expect.any(Set), undefined)
    expect(emitted.at(-1)).toEqual({ event: 'notifications.count', payload: { unread: 2 } })
    m.viewer = null
    await expect(notifications.list()).rejects.toMatchObject({ code: 'NOT_SIGNED_IN' })
  })
})
