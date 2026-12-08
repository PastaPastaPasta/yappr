import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Exercise the loader and decoders with an in-memory SDK boundary. No SDK
// initialization, browser storage or network calls are made by these tests.
const mocks = vi.hoisted(() => ({
  composite: vi.fn(),
  getEvoSdk: vi.fn(),
  seedUsernames: vi.fn(),
  seedProfiles: vi.fn(() => new Map()),
  resolveAuthors: vi.fn(),
  getOwnQuotes: vi.fn(),
  countRepliesForPosts: vi.fn(),
  getUserLikedPostIds: vi.fn(),
}));
// The v10 reads beside the composite (own quotes, multi-root reply counts).
vi.mock('@/lib/services/post-service', () => ({ postService: { getOwnQuotes: mocks.getOwnQuotes } }));
vi.mock('@/lib/services/reply-service', () => ({ replyService: { countRepliesForPosts: mocks.countRepliesForPosts } }));
vi.mock('@/lib/services/like-service', () => ({ likeService: { getUserLikedPostIds: mocks.getUserLikedPostIds } }));
vi.mock('@/lib/services/evo-sdk-service', () => ({ getEvoSdk: mocks.getEvoSdk }));
vi.mock('@/lib/services/dpns-service', () => ({ dpnsService: { seedUsernames: mocks.seedUsernames } }));
vi.mock('@/lib/services/unified-profile-service', () => ({
  unifiedProfileService: {
    seedProfileDocuments: mocks.seedProfiles,
    getDefaultAvatarUrl: (id: string) => `avatar:${id}`,
  },
}));
vi.mock('@/lib/services/post-enrichment-helpers', () => ({ resolvePostAuthorsBatch: mocks.resolveAuthors }));

const ownerIds = ['111111111', '222222222', '333333333', '444444444'];
const docs = ownerIds.map((ownerId, i) => ({
  $id: `post0000${i}`, $ownerId: ownerId, $createdAt: 1000, content: 'test', language: 'en',
}));
const names = ownerIds.map((id, i) => ({ $ownerId: id, records: { identity: id }, label: `name${i}` }));
function result(dpns = names, page = docs) {
  return {
    pageDocuments: page,
    subResults: [
      ...Array.from({ length: 4 }, () => ({ kind: 'counts', counts: new Map() })),
      { kind: 'documents', documents: [] },
      { kind: 'documents', documents: [] },
      { kind: 'documents', documents: dpns },
      { kind: 'documents', documents: [] },
      // The quoted replies.
      { kind: 'documents', documents: [] },
    ],
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv('NEXT_PUBLIC_CONTRACT_TOPOLOGY', 'v9');
  mocks.getEvoSdk.mockResolvedValue({ documents: { composite: mocks.composite } });
  mocks.composite.mockResolvedValue(result());
  mocks.getUserLikedPostIds.mockResolvedValue(new Set());
});
afterEach(() => vi.unstubAllEnvs());

describe('composite feed page', { timeout: 20_000 }, () => {
  it('uses reply surfaces and preserves caller linkage without mutating the input', async () => {
    mocks.composite.mockImplementation(async query => ({
      pageDocuments: [docs[0]],
      subResults: query.subQueries.map((sub: { kind?: string }) => sub.kind === 'counts'
        ? { kind: 'counts', counts: new Map([[docs[0].$id, BigInt(5)]]) }
        : { kind: 'documents', documents: [] }),
    }));
    const { transformRawPost } = await import('./transform-raw-post');
    const source = { ...transformRawPost(docs[0]), targetKind: 'reply' as const, rootPostId: 'root1234', parentId: 'parent1234' };
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    const page = await loadCompositeFeedPage({
      language: 'en', limit: 1, documentIds: [source.id], kind: 'reply',
      sourcePosts: [source], currentUserId: ownerIds[0],
    });
    const query = mocks.composite.mock.calls[0][0];
    expect(query.documentType).toBe('reply');
    expect(query.subQueries.filter((sub: { kind?: string }) => sub.kind === 'counts').map((sub: { documentType: string }) => sub.documentType))
      .toEqual(['likeReply', 'reply', 'post']);
    expect(query.subQueries.some((sub: { documentType: string }) => ['bookmark', 'repost'].includes(sub.documentType))).toBe(false);
    expect(page.posts[0]).toMatchObject({ targetKind: 'reply', rootPostId: 'root1234', parentId: 'parent1234', likes: 5 });
    expect(source.likes).toBe(0);
  });

  it('retains the exact owner/tag query instead of changing its ordering', async () => {
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    const pageQuery = { where: [['hashtag', '==', 'dash']] as [string, '==', string][], orderBy: [['$createdAt', 'desc']] as [string, 'desc'][] };
    await loadCompositeFeedPage({ language: 'en', limit: 20, pageQuery });
    expect(mocks.composite.mock.calls[0][0]).toMatchObject(pageQuery);
  });

  it('keeps an explicit ID page unordered when its caller omits orderBy', async () => {
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    const pageQuery = { where: [['$id', 'in', [docs[0].$id]]] as [string, 'in', string[]][] };
    await loadCompositeFeedPage({ language: 'en', limit: 1, pageQuery });
    expect(mocks.composite.mock.calls[0][0].where).toEqual(pageQuery.where);
    expect(mocks.composite.mock.calls[0][0].orderBy).toBeUndefined();
  });

  it('should preload all four named authors using a total budget of 100', async () => {
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    const page = await loadCompositeFeedPage({ language: 'en', limit: 20 });
    expect(page?.preloaded.usernames?.size).toBe(4);
    expect(page?.preloaded.usernames?.get(ownerIds[3])).toBe('name3.dash');
    expect(page?.posts[0].tags).toEqual([]);
    const query = mocks.composite.mock.calls[0][0];
    expect(query.subQueries).toHaveLength(9);
    expect(query.subQueries[6].limit).toBe(100);
  });

  it('should not preload partial primary names or negative cache entries at the cap', async () => {
    mocks.composite.mockResolvedValue(result(Array.from({ length: 100 }, (_, i) => ({
      $ownerId: ownerIds[0], records: { identity: ownerIds[0] }, label: `alias${i}`,
    }))));
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    const page = await loadCompositeFeedPage({ language: 'en', limit: 20 });
    expect(page?.preloaded.usernames?.size).toBe(0);
    expect(mocks.seedUsernames).toHaveBeenCalledWith(new Map());
  });

  it('should seed absence only when the DPNS result leaves capacity for every author', async () => {
    mocks.composite.mockResolvedValue(result(names.slice(0, 3)));
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    const page = await loadCompositeFeedPage({ language: 'en', limit: 20 });
    expect(page?.preloaded.usernames?.get(ownerIds[3])).toBeNull();
  });

  it('should leave capacity for empty identity branches before trusting completeness', async () => {
    mocks.composite.mockResolvedValue(result(Array.from({ length: 97 }, (_, i) => ({
      $ownerId: ownerIds[0], records: { identity: ownerIds[0] }, label: `alias${i}`,
    }))));
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    const page = await loadCompositeFeedPage({ language: 'en', limit: 20 });
    expect(page?.preloaded.usernames?.size).toBe(0);
  });

  it('should query exact cursor-selected ids and restore their timeline order', async () => {
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    const ids = docs.map(doc => doc.$id).reverse();
    const page = await loadCompositeFeedPage({ language: 'en', limit: 20, documentIds: ids });
    expect(mocks.composite.mock.calls[0][0].where).toEqual([['$id', 'in', ids]]);
    expect(mocks.composite.mock.calls[0][0].orderBy).toBeUndefined();
    expect(page?.posts.map(post => post.id)).toEqual(ids);
  });

  it('marks a quoting post whose quoted id the join proved absent, matched by id not position', async () => {
    // docs[1] quotes a REMOVED post, docs[2] quotes a live one; the join returns
    // only the live document and lists the removed id in missingIds.
    const page = docs.map((doc, i) => ({ ...doc, ...(i === 1 ? { quotedPostId: 'removedAA' } : i === 2 ? { quotedPostId: 'quotedBBB' } : {}) }));
    const response: { pageDocuments: unknown[]; subResults: unknown[] } = result(names, page);
    response.subResults[4] = {
      kind: 'documents',
      documents: [{ $id: 'quotedBBB', $ownerId: ownerIds[3], $createdAt: 900, content: 'quoted', language: 'en' }],
      missingIds: ['removedAA'],
    };
    mocks.composite.mockResolvedValue(response);
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    const { posts } = await loadCompositeFeedPage({ language: 'en', limit: 4 });
    expect(posts[1].quotedPostRemoved).toBe(true);
    expect(posts[1].quotedPost).toBeUndefined();
    expect(posts[2].quotedPostRemoved).toBeUndefined();
    expect(posts[2].quotedPost?.id).toBe('quotedBBB');
    expect(posts[0].quotedPostRemoved).toBeUndefined();
  });

  it('marks a bare repost of a reply the join proved absent (a reply moderators removed), matched by id', async () => {
    const page = docs.map((doc, i) => ({
      ...doc,
      ...(i === 1 ? { content: '', quotedReplyId: 'removedRR' } : i === 2 ? { content: '', quotedReplyId: 'replyLive' } : {}),
    }));
    const response: { pageDocuments: unknown[]; subResults: unknown[] } = result(names, page);
    response.subResults[8] = {
      kind: 'documents',
      documents: [{ $id: 'replyLive', $ownerId: ownerIds[3], $createdAt: 900, content: 'a reply' }],
      missingIds: ['removedRR'],
    };
    mocks.composite.mockResolvedValue(response);
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    const { posts } = await loadCompositeFeedPage({ language: 'en', limit: 4 });
    expect(mocks.composite.mock.calls[0][0].subQueries[8]).toMatchObject({
      documentType: 'reply', bind: { source: 'page', sourceProperty: 'quotedReplyId', field: '$id' },
    });
    expect(posts[1].quotedReplyId).toBe('removedRR');
    expect(posts[1].quotedPostRemoved).toBe(true);
    expect(posts[2].quotedPostRemoved).toBeUndefined();
    expect(posts[0].quotedPostRemoved).toBeUndefined();
  });

  it('on v20 (moderatedDocument joins) reads a removal from `removed`, a restored one excepted, for posts and replies', async () => {
    vi.stubEnv('NEXT_PUBLIC_CONTRACT_TOPOLOGY', 'v20');
    const page = docs.map((doc, i) => ({
      ...doc,
      ...(i === 0 ? { content: '', quotedPostId: 'gonePost1' } : i === 1 ? { content: '', quotedReplyId: 'goneRepy1' } : i === 2 ? { content: '', quotedReplyId: 'backRepy1' } : {}),
    }));
    const removal = (documentId: string, restoredAt?: bigint) => ({ documentId, documentOwnerId: ownerIds[3], moderatorId: ownerIds[0], removedAt: 1n, documentHash: '', keptFields: {}, ...(restoredAt ? { restoredAt } : {}) });
    mocks.composite.mockImplementation(async (query: { subQueries: { kind?: string; documentType: string; bind?: { sourceProperty?: string } }[] }) => ({
      pageDocuments: page,
      subResults: query.subQueries.map((sub) => {
        if (sub.kind === 'counts') return { kind: 'counts', counts: new Map() };
        const field = sub.bind?.sourceProperty;
        if (field === 'quotedPostId') return { kind: 'documents', documents: [], missingIds: [], removed: [removal('gonePost1')] };
        if (field === 'quotedReplyId') return { kind: 'documents', documents: [], missingIds: [], removed: [removal('goneRepy1'), removal('backRepy1', 5n)] };
        return { kind: 'documents', documents: [], missingIds: [], removed: [] };
      }),
    }));
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    const { posts } = await loadCompositeFeedPage({ language: 'en', limit: 4 });
    const byId = new Map(posts.map((post) => [post.id, post]));
    expect(byId.get('post00000')?.quotedPostRemoved).toBe(true);
    expect(byId.get('post00001')?.quotedPostRemoved).toBe(true);
    expect(byId.get('post00002')?.quotedPostRemoved).toBeUndefined();
    expect(byId.get('post00003')?.quotedPostRemoved).toBeUndefined();
  });

  it('joins no quoted replies where moderators only hide (v18)', async () => {
    vi.stubEnv('NEXT_PUBLIC_CONTRACT_TOPOLOGY', 'v18');
    mocks.composite.mockImplementation(async (query: { subQueries: { kind?: string }[] }) => ({
      pageDocuments: [],
      subResults: query.subQueries.map((sub) => sub.kind === 'counts' ? { kind: 'counts', counts: new Map() } : { kind: 'documents', documents: [] }),
    }));
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    await loadCompositeFeedPage({ language: 'en', limit: 4 });
    const subs = mocks.composite.mock.calls[0][0].subQueries as { documentType: string; kind?: string }[];
    expect(subs.some((sub) => sub.documentType === 'reply' && sub.kind !== 'counts')).toBe(false);
  });

  it('joins no quoted replies for posts already loaded, nor on a reply page', async () => {
    mocks.composite.mockImplementation(async (query: { subQueries: { kind?: string }[] }) => ({
      pageDocuments: [],
      subResults: query.subQueries.map((sub) => sub.kind === 'counts' ? { kind: 'counts', counts: new Map() } : { kind: 'documents', documents: [] }),
    }));
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    await loadCompositeFeedPage({ language: 'en', limit: 1, documentIds: ['post00000'], sourcePosts: [] });
    await loadCompositeFeedPage({ language: 'en', limit: 1, documentIds: ['reply0000'], kind: 'reply', sourcePosts: [] });
    for (const [query] of mocks.composite.mock.calls) {
      expect(query.subQueries.some((sub: { documentType: string; kind?: string }) => sub.documentType === 'reply' && sub.kind !== 'counts')).toBe(false);
    }
  });

  it('drops hidden posts from a page read by id, but keeps them in the raw page and on an archival build', async () => {
    mocks.composite.mockResolvedValue(result(names, docs.map((doc, i) => ({ ...doc, ...(i === 1 ? { mod: 1, modLabel: 5 } : i === 2 ? { live: 2 } : {}) }))));
    const ids = docs.map(doc => doc.$id);
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    const page = await loadCompositeFeedPage({ language: 'en', limit: 4, documentIds: ids });
    expect(page.rawPosts).toHaveLength(4);
    // The hidden post is gone; the restricted author's post is not hidden (only an archival build lists it at all).
    expect(page.posts.map(post => post.id)).toEqual([ids[0], ids[2], ids[3]]);
    expect(page.posts[1].moderation).toEqual({ restricted: true });

    vi.stubEnv('NEXT_PUBLIC_MODERATION_VIEW', 'all');
    const archival = await loadCompositeFeedPage({ language: 'en', limit: 4, documentIds: ids });
    expect(archival.posts.map(post => post.id)).toEqual(ids);
    expect(archival.posts[1].moderation).toEqual({ mod: 1, modLabel: 5 });
  });

  it('shows a quote of a hidden post as an unavailable quote, without its text', async () => {
    const page = docs.map((doc, i) => ({ ...doc, ...(i === 1 ? { quotedPostId: 'hiddenAAA' } : i === 2 ? { quotedPostId: 'quotedBBB' } : {}) }));
    const response: { pageDocuments: unknown[]; subResults: unknown[] } = result(names, page);
    response.subResults[4] = {
      kind: 'documents',
      documents: [
        { $id: 'hiddenAAA', $ownerId: ownerIds[3], $createdAt: 900, content: 'hidden text', language: 'en', mod: 1 },
        { $id: 'quotedBBB', $ownerId: ownerIds[3], $createdAt: 900, content: 'quoted', language: 'en' },
      ],
    };
    mocks.composite.mockResolvedValue(response);
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    const { posts } = await loadCompositeFeedPage({ language: 'en', limit: 4 });
    expect(posts[1].quotedPost).toBeUndefined();
    expect(posts[1].quotedPostRemoved).toBe(true);
    expect((posts[1] as { quotedPostHidden?: boolean }).quotedPostHidden).toBe(true);
    expect(posts[2].quotedPost?.id).toBe('quotedBBB');
    expect(posts[2].quotedPostRemoved).toBeUndefined();
  });

  it('should keep tombstones in the raw cursor page and remove them from cards', async () => {
    mocks.composite.mockResolvedValue(result(names, docs.map((doc, i) => ({ ...doc, deleted: i === 3 }))));
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    const page = await loadCompositeFeedPage({ language: 'en', limit: 4 });
    expect(page?.rawPosts).toHaveLength(4);
    expect(page?.posts).toHaveLength(3);
    expect(page?.hasMore).toBe(true);
  });

  it('should fit viewer interactions within ten subqueries', async () => {
    const response = result();
    // The viewer's marks take the last slots; the quoted-reply join gives way.
    response.subResults.splice(8, 1, { kind: 'documents', documents: [] }, { kind: 'documents', documents: [] });
    mocks.composite.mockResolvedValue(response);
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    const page = await loadCompositeFeedPage({ language: 'en', limit: 20, currentUserId: ownerIds[0] });
    expect(mocks.composite.mock.calls[0][0].subQueries).toHaveLength(10);
    expect(page?.preloaded.interactions?.size).toBe(4);
  });

  it('propagates composite request failures', async () => {
    const error = new Error('composite request failed');
    mocks.composite.mockRejectedValue(error);
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    await expect(loadCompositeFeedPage({ language: 'en', limit: 20 })).rejects.toBe(error);
    expect(mocks.composite).toHaveBeenCalledTimes(1);
  });

  it('rejects incomplete composite responses without seeding false absences', async () => {
    mocks.composite.mockResolvedValue({ pageDocuments: docs, subResults: [] });
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    await expect(loadCompositeFeedPage({ language: 'en', limit: 20 })).rejects.toThrow('incomplete composite result');
    expect(mocks.seedUsernames).not.toHaveBeenCalled();
    expect(mocks.seedProfiles).not.toHaveBeenCalled();
  });
});

describe('composite feed page on v10', () => {
  /** Answer every sub-query with empty results of its own kind. */
  const echo = (page: Record<string, unknown>[]) => async (query: { subQueries: { kind?: string }[] }) => ({
    pageDocuments: page,
    subResults: query.subQueries.map((sub) => sub.kind === 'counts'
      ? { kind: 'counts', counts: new Map() }
      : { kind: 'documents', documents: [] }),
  });
  type Sub = { documentType: string; kind?: string; where?: unknown[][]; bind?: { field: string } };

  beforeEach(() => vi.stubEnv('NEXT_PUBLIC_CONTRACT_TOPOLOGY', 'v10'));

  it('pins a single-thread reply page\'s child-count slot to its root and has no repost slot', async () => {
    mocks.composite.mockImplementation(echo([docs[0], docs[1]]));
    const { transformRawPost } = await import('./transform-raw-post');
    const sources = [docs[0], docs[1]].map((doc) => ({ ...transformRawPost(doc), targetKind: 'reply' as const, rootPostId: 'rootA' }));
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    await loadCompositeFeedPage({ language: 'en', limit: 2, kind: 'reply', sourcePosts: sources, documentIds: sources.map((post) => post.id) });
    const subs: Sub[] = mocks.composite.mock.calls[0][0].subQueries;
    expect(subs.find((sub) => sub.documentType === 'reply' && sub.kind === 'counts'))
      .toMatchObject({ where: [['rootPostId', '==', 'rootA']], bind: { field: 'replyToReplyId' } });
    expect(subs.some((sub) => sub.documentType === 'repost')).toBe(false);
    expect(mocks.countRepliesForPosts).not.toHaveBeenCalled();
  });

  it('counts a reply page spanning several threads separately, per root', async () => {
    mocks.composite.mockImplementation(echo([docs[0], docs[1]]));
    mocks.countRepliesForPosts.mockResolvedValue(new Map([[docs[0].$id, 4], [docs[1].$id, 1]]));
    const { transformRawPost } = await import('./transform-raw-post');
    const sources = [docs[0], docs[1]].map((doc, i) => ({ ...transformRawPost(doc), targetKind: 'reply' as const, rootPostId: `root${i}` }));
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    const page = await loadCompositeFeedPage({ language: 'en', limit: 2, kind: 'reply', sourcePosts: sources, documentIds: sources.map((post) => post.id) });
    const subs: Sub[] = mocks.composite.mock.calls[0][0].subQueries;
    expect(subs.some((sub) => sub.documentType === 'reply' && sub.kind === 'counts')).toBe(false);
    expect(mocks.countRepliesForPosts).toHaveBeenCalledWith([docs[0].$id, docs[1].$id], 'reply', new Map([[docs[0].$id, 'root0'], [docs[1].$id, 'root1']]));
    expect(page.preloaded.stats?.get(docs[0].$id)?.replies).toBe(4);
    expect(page.posts[1].replies).toBe(1);
  });

  it('reads the viewer\'s own quotes and reposts beside the composite, not inside it', async () => {
    mocks.composite.mockImplementation(echo(docs));
    mocks.getOwnQuotes.mockResolvedValue(new Map([[docs[2].$id, { id: 'myRepost', bare: true }]]));
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    const page = await loadCompositeFeedPage({ language: 'en', limit: 20, currentUserId: ownerIds[0] });
    const subs: Sub[] = mocks.composite.mock.calls[0][0].subQueries;
    // No $ownerId-bound post sub-query: beside an ownerAndTime page it would be refused.
    expect(subs.filter((sub) => sub.documentType === 'post').map((sub) => sub.kind ?? 'documents')).toEqual(['counts', 'documents']);
    expect(subs.some((sub) => sub.documentType === 'repost')).toBe(false);
    expect(mocks.getOwnQuotes).toHaveBeenCalledWith(ownerIds[0], docs.map((doc) => doc.$id), 'post');
    expect(page.preloaded.interactions?.get(docs[2].$id)).toEqual({ viewerId: ownerIds[0], session: 0, liked: false, reposted: true, bookmarked: false, ownQuote: { id: 'myRepost', bare: true } });
    expect(page.preloaded.interactions?.get(docs[0].$id)?.reposted).toBe(false);
    // The posts carry the same marks, naming the viewer they were read for.
    const reposted = page.posts.find((post) => post.id === docs[2].$id);
    expect(reposted).toMatchObject({ reposted: true, ownQuote: { id: 'myRepost', bare: true }, marksFor: ownerIds[0] });
  });

  it.each([
    ['own quote', () => mocks.getOwnQuotes.mockRejectedValueOnce(new Error('quorum'))],
    ['like', () => mocks.getUserLikedPostIds.mockRejectedValueOnce(new Error('quorum'))],
  ] as const)('leaves the page\'s marks unknown, never unmarked, when the viewer\'s %s read fails', async (_, fail) => {
    mocks.composite.mockImplementation(echo(docs));
    fail();
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    const page = await loadCompositeFeedPage({ language: 'en', limit: 20, currentUserId: ownerIds[0] });
    // The page itself still loads, with its counts.
    expect(page.posts).toHaveLength(docs.length);
    expect(page.preloaded.stats?.size).toBe(docs.length);
    expect(page.preloaded.interactions).toBeUndefined();
    expect(page.posts.every((post) => post.marksFor === undefined)).toBe(true);
  });

  it.each([
    ['post', 'like'],
    ['reply', 'likeReply'],
  ] as const)('reads the viewer\'s %s hearts beside the composite, not inside it: byPost/byReply also carry the like counts', async (kind, docType) => {
    mocks.composite.mockImplementation(echo(docs));
    mocks.getUserLikedPostIds.mockResolvedValue(new Set([docs[1].$id]));
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    const page = await loadCompositeFeedPage({ language: 'en', limit: 20, kind, currentUserId: ownerIds[0] });
    const subs: Sub[] = mocks.composite.mock.calls[0][0].subQueries;
    expect(subs.filter((sub) => sub.documentType === docType).map((sub) => sub.kind ?? 'documents')).toEqual(['counts']);
    expect(mocks.getUserLikedPostIds).toHaveBeenCalledWith(ownerIds[0], docs.map((doc) => doc.$id), kind);
    expect(page.preloaded.interactions?.get(docs[1].$id)?.liked).toBe(true);
    expect(page.preloaded.interactions?.get(docs[0].$id)?.liked).toBe(false);
  });
});

describe.each([
  { shape: 'the release (live-keyed repliesOf)', properties: ['live', 'rootPostId', 'replyToReplyId', '$createdAt'], live: [['live', '==', true]] },
  { shape: 'the earlier v17 cut', properties: ['rootPostId', 'replyToReplyId', '$createdAt'], live: [] },
])('composite reply-count slots on v17, $shape', ({ properties, live }) => {
  type Sub = { documentType: string; kind?: string; where?: unknown[][]; bind?: { field: string } };
  const answer = async (query: { subQueries: Sub[] }) => ({
    pageDocuments: [docs[0], docs[1]],
    subResults: query.subQueries.map((sub) => sub.kind === 'counts' ? { kind: 'counts', counts: new Map() } : { kind: 'documents', documents: [] }),
  });

  beforeEach(async () => {
    vi.stubEnv('NEXT_PUBLIC_CONTRACT_TOPOLOGY', 'v17');
    const [{ rememberRegisteredContract }, { YAPPR_CONTRACT_ID }] = await Promise.all([import('@/lib/registered-contracts'), import('@/lib/constants')]);
    rememberRegisteredContract(YAPPR_CONTRACT_ID, { schemas: { reply: { indices: [{ name: 'repliesOf', properties: properties.map((property) => ({ [property]: 'asc' })) }] } } });
    mocks.composite.mockImplementation(answer);
  });

  const replyCountSlot = () => (mocks.composite.mock.calls[0][0].subQueries as Sub[]).find((sub) => sub.documentType === 'reply' && sub.kind === 'counts');

  it('pins a post page\'s thread counts with the shape\'s prefix', async () => {
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    await loadCompositeFeedPage({ language: 'en', limit: 2 });
    const slot = replyCountSlot();
    expect(slot?.bind?.field).toBe('rootPostId');
    expect(slot?.where).toEqual(live.length > 0 ? live : undefined);
  });

  it('pins a single-thread reply page\'s child counts with the prefix and the root', async () => {
    const { transformRawPost } = await import('./transform-raw-post');
    const sources = [docs[0], docs[1]].map((doc) => ({ ...transformRawPost(doc), targetKind: 'reply' as const, rootPostId: 'rootA' }));
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    await loadCompositeFeedPage({ language: 'en', limit: 2, kind: 'reply', sourcePosts: sources, documentIds: sources.map((post) => post.id) });
    expect(replyCountSlot()).toMatchObject({ where: [...live, ['rootPostId', '==', 'rootA']], bind: { field: 'replyToReplyId' } });
  });
});

describe('composite feed page on v10 to v15: no count shares an index path with a documents lookup', () => {
  // Drive (5.0.0-beta.5) refuses the whole composite when a count sub-query and a
  // documents component read one index path ("one proof cannot serve both"). From
  // v10 the hearts live on the like count's own index (byPost/byReply), so every
  // documents lookup bound to a page field must sit on a doctype no slot counts; a
  // by-id join (bound to `$id`, the primary key) reads no count index.
  type Sub = { documentType: string; kind?: string; bind?: { field: string } };
  const answer = async (query: { subQueries: Sub[] }) => ({
    pageDocuments: docs,
    subResults: query.subQueries.map((sub) => sub.kind === 'counts'
      ? { kind: 'counts', counts: new Map() }
      : { kind: 'documents', documents: [] }),
  });
  const cases = (['v10', 'v11', 'v12', 'v13', 'v14', 'v15'] as const).flatMap((topology) =>
    (['post', 'reply'] as const).flatMap((kind) => [true, false].map((byId) => [topology, kind, byId] as const)));

  it.each(cases)('%s %s page (by id: %s), logged in', async (topology, kind, byId) => {
    vi.stubEnv('NEXT_PUBLIC_CONTRACT_TOPOLOGY', topology);
    mocks.composite.mockImplementation(answer);
    const { transformRawPost } = await import('./transform-raw-post');
    const sourcePosts = byId ? docs.map((doc) => ({ ...transformRawPost(doc), targetKind: kind, rootPostId: 'rootA' })) : undefined;
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    await loadCompositeFeedPage({
      language: 'en', limit: docs.length, kind, currentUserId: ownerIds[0],
      ...(byId ? { sourcePosts, documentIds: docs.map((doc) => doc.$id) } : {}),
    });
    const subs: Sub[] = mocks.composite.mock.calls[0][0].subQueries;
    const counted = new Set(subs.filter((sub) => sub.kind === 'counts').map((sub) => sub.documentType));
    expect(counted.has(kind === 'post' ? 'like' : 'likeReply')).toBe(true);
    const clashing = subs.filter((sub) => sub.kind !== 'counts' && sub.bind?.field !== '$id' && counted.has(sub.documentType));
    expect(clashing).toEqual([]);
    // The hearts are read beside the composite instead.
    expect(mocks.getUserLikedPostIds).toHaveBeenCalledWith(ownerIds[0], docs.map((doc) => doc.$id), kind);
  });
});

describe('composite feed page on v9', () => {
  it('leaves the viewer-likes slot without a limit: byLiker is value-bounded and refuses one', async () => {
    const response = result();
    // The viewer's marks take the last slots; the quoted-reply join gives way.
    response.subResults.splice(8, 1, { kind: 'documents', documents: [] }, { kind: 'documents', documents: [] });
    mocks.composite.mockResolvedValue(response);
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    await loadCompositeFeedPage({ language: 'en', limit: 20, currentUserId: ownerIds[0] });
    const subs: { documentType: string; kind?: string; limit?: number }[] = mocks.composite.mock.calls[0][0].subQueries;
    const myLikes = subs.find((sub) => sub.documentType === 'like' && sub.kind === undefined);
    expect(myLikes).toBeDefined();
    expect(myLikes).not.toHaveProperty('limit');
  });
});

describe('composite feed page on v10 (DashPay profile + yapprProfile)', () => {
  const answerEvery = async (query: { subQueries: Array<{ kind?: string }> }) => ({
    pageDocuments: docs,
    subResults: query.subQueries.map((sub) => sub.kind === 'counts'
      ? { kind: 'counts', counts: new Map() }
      : { kind: 'documents', documents: [] }),
  });
  const profileSubQueries = (query: { subQueries: Array<{ dataContractId?: string; documentType: string }> }) =>
    query.subQueries.filter((sub) => sub.documentType === 'profile' || sub.documentType === 'yapprProfile')
      .map((sub) => [sub.dataContractId, sub.documentType]);

  it('binds the DashPay profile and, while the budget allows, the extension', async () => {
    vi.stubEnv('NEXT_PUBLIC_CONTRACT_TOPOLOGY', 'v10');
    mocks.composite.mockImplementation(answerEvery);
    const { DASHPAY_CONTRACT_ID, YAPPR_CONTRACT_ID } = await import('@/lib/constants');
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    const page = await loadCompositeFeedPage({ language: 'en', limit: 20 });
    const query = mocks.composite.mock.calls[0][0];
    expect(query.subQueries.length).toBeLessThanOrEqual(10);
    expect(profileSubQueries(query)).toEqual([
      [DASHPAY_CONTRACT_ID, 'profile'], [DASHPAY_CONTRACT_ID, 'profile'],
      [YAPPR_CONTRACT_ID, 'yapprProfile'], [YAPPR_CONTRACT_ID, 'yapprProfile'],
    ]);
    expect(mocks.seedProfiles).toHaveBeenCalledWith([], ownerIds, 'extension');
    expect(page.preloaded.avatars?.size).toBe(4);
  });

  it('binds the extension on a logged-in page too, since the viewer\'s hearts are read beside the composite', async () => {
    vi.stubEnv('NEXT_PUBLIC_CONTRACT_TOPOLOGY', 'v10');
    mocks.composite.mockImplementation(answerEvery);
    const { DASHPAY_CONTRACT_ID, YAPPR_CONTRACT_ID } = await import('@/lib/constants');
    const { loadCompositeFeedPage } = await import('./composite-feed-page');
    const page = await loadCompositeFeedPage({ language: 'en', limit: 20, currentUserId: ownerIds[0] });
    const query = mocks.composite.mock.calls[0][0];
    expect(query.subQueries.length).toBeLessThan(10);
    expect(profileSubQueries(query)).toEqual([[DASHPAY_CONTRACT_ID, 'profile'], [YAPPR_CONTRACT_ID, 'yapprProfile']]);
    expect(mocks.seedProfiles).toHaveBeenCalledWith([], ownerIds, 'extension');
    // The extension was read, so a recipe avatar cannot be hiding in it.
    expect(page.preloaded.avatars?.size).toBe(4);
    expect(page.preloaded.profiles?.size).toBe(4);
  });
});

describe('usernamesByIdentity', () => {
  const [victim, attacker] = ownerIds;
  // Platform does not check `records.identity` against the owner, so anyone can
  // register a short name that points at someone else.
  const forged = { $ownerId: attacker, records: { identity: victim }, label: 'aa' };

  it('ignores a name another identity registered for the victim', async () => {
    const { usernamesByIdentity } = await import('./composite-feed-page');
    const own = { $ownerId: victim, records: { identity: victim }, label: 'victim' };
    const usernames = usernamesByIdentity([forged, own], [victim, attacker], 2);
    expect(usernames.get(victim)).toBe('victim.dash');
    // The forgery is not the attacker's name either: its record names someone else.
    expect(usernames.get(attacker)).toBeNull();
  });

  it('proves a victim with only forged names unnamed', async () => {
    const { usernamesByIdentity } = await import('./composite-feed-page');
    expect(usernamesByIdentity([forged], [victim], 1).get(victim)).toBeNull();
  });

  it('still counts dropped forgeries against the lookup limit', async () => {
    const { usernamesByIdentity } = await import('./composite-feed-page');
    const flood = Array.from({ length: 98 }, (_, i) => ({ ...forged, label: `forged${i}` }));
    expect(usernamesByIdentity(flood, [victim, attacker], 2).size).toBe(0);
  });
});
