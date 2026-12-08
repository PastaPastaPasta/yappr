import { logger } from '@/lib/logger';
import type {
  CompositeBind,
  CompositeDocumentsQuery,
  CompositeDocumentsResult,
  CompositeSubQuery,
} from '@dashevo/wasm-sdk';
import {
  DPNS_CONTRACT_ID,
  DPNS_DOCUMENT_TYPE,
  YAPPR_CONTRACT_ID,
} from '@/lib/constants';
import {
  bookmarkIndexFor,
  likeIndexFor,
  moderatorsCannotDelete,
  ownQuoteIndexFor,
  quoteFieldFor,
  replyCountFieldFor,
  replyCountNeedsRoot,
  replyLinkage,
  replyThreadIndexPrefix,
  repostIndexFor,
  tombstonesAreHidden,
  type TargetKind,
} from '@/lib/contract-topology';
import type {
  PostStats,
  PreloadedEnrichment,
  ProfileData,
} from '@/hooks/use-progressive-enrichment';
import { Post } from '@/lib/types';
import { getEvoSdk } from '@/lib/services/evo-sdk-service';
import { dpnsService } from '@/lib/services/dpns-service';
import { resolvePostAuthorsBatch } from '@/lib/services/post-enrichment-helpers';
import { documentToPlainObject, identifierToBase58 } from '@/lib/services/sdk-helpers';
import { unifiedProfileService } from '@/lib/services/unified-profile-service';
import { profileBaseSource, profileExtensionSource } from '@/lib/profile/v10-profile';
import { getPrimaryUsername } from '@/lib/utils/username';
import { dpnsRecordOwner } from '@/lib/utils/dpns-record-owner';
import { postTimelineClauses, type QueryOptions } from '@/lib/services/document-service';
import { transformRawPost } from './transform-raw-post';
import { isHiddenItem } from '@/lib/moderation-view';
import { markQuoteHidden } from './post-moderation';
import type { OwnQuote } from './quote-reposts';
import type { ViewerMarks } from './viewer-marks';
import { sessionGeneration } from '@/lib/auth/session-generation';

/**
 * Batch a feed page, engagement counts, quoted posts, author profiles/names
 * and viewer interactions through the composite documents surface. Initial
 * pages take one document request; subsequent pages first use the timeline's
 * cursor query, then fetch those exact ids with their enrichment here.
 *
 * Requires the dev.10 SDK and a dev.10 node exposing documents.composite.
 * Repost attribution, block/follow status and unseeded quoted authors still
 * need separate lookups; this is not a fixed total request count for the UI.
 *
 * v10 adds two reads that cannot ride the composite (see
 * {@link loadSeparateReads}): the viewer's own quote/repost of each page item,
 * and the child counts of a reply page whose replies span several threads.
 */

// ---- Query limits ----

/** At most this many sub-queries per request (the platform's `MAX_SUB_QUERIES`). */
const MAX_SUB_QUERIES = 10;
/** Total DPNS document budget across ALL page authors, not per identity. */
const DPNS_QUERY_LIMIT = 100;
export interface CompositeFeedPageOptions {
  /** The timeline's language; ignored where posts carry none (v10). */
  language: string;
  limit: number;
  /** Exact next-page ids selected by a timeline query using startAfter. */
  documentIds?: string[];
  currentUserId?: string;
  /** Replies reuse the enrichment graph, preserving their caller-decoded linkage. */
  kind?: TargetKind;
  sourcePosts?: Post[];
  pageQuery?: Pick<QueryOptions, 'where' | 'orderBy'>;
}

export interface CompositeFeedPage {
  /** The normalized page records, newest first, tombstones included. */
  rawPosts: Record<string, unknown>[];
  /** The page as feed posts, tombstones dropped, quoted posts attached. */
  posts: Post[];
  /** Everything the progressive enrichment would otherwise query for this page. */
  preloaded: PreloadedEnrichment;
  hasMore: boolean;
}

/**
 * Load one feed page through the dev.10 composite surface.
 *
 * Composite support is a deployment requirement. SDK or node errors propagate
 * to the caller so a partially enriched response cannot be rendered.
 */
export async function loadCompositeFeedPage(
  options: CompositeFeedPageOptions
): Promise<CompositeFeedPage> {
  // The viewer's marks belong to the session this read started in.
  const session = sessionGeneration();
  const sdk = await getEvoSdk();

  const { query, slots } = buildFeedPageQuery(options);
  // v10: with the page's ids known up front, the viewer's own quotes and
  // hearts load alongside the composite instead of after it.
  const early = options.documentIds
    ? { ownQuotes: loadOwnQuotes(options.documentIds, options), liked: loadViewerLikes(options.documentIds, options) }
    : null;
  const result = await sdk.documents.composite(query);
  validateCompositeResult(result, query);
  return decodeFeedPage(result, slots, options, early, session);
}

/** Validate the response shape before decode can seed any derived caches. */
function validateCompositeResult(
  result: CompositeDocumentsResult,
  query: CompositeDocumentsQuery
): asserts result is CompositeDocumentsResult {
  if (!Array.isArray(result.pageDocuments) || !Array.isArray(result.subResults) ||
      result.subResults.length !== query.subQueries.length) {
    throw new Error('Feed: incomplete composite result');
  }
  for (let i = 0; i < query.subQueries.length; i++) {
    const sub = result.subResults[i];
    const expectedKind = query.subQueries[i].kind ?? 'documents';
    if (!sub || sub.kind !== expectedKind) {
      throw new Error(`Feed: invalid composite result at sub-query ${i}`);
    }
    if (sub.kind === 'documents' && !Array.isArray(sub.documents)) {
      throw new Error(`Feed: invalid documents result at sub-query ${i}`);
    }
    if (sub.kind === 'counts' && !(sub.counts instanceof Map)) {
      throw new Error(`Feed: invalid counts result at sub-query ${i}`);
    }
  }
}

// ---- Query ----

interface SubQuerySlots {
  likeCounts: number;
  repostCounts: number;
  /** -1 on a v10 reply page spanning several roots: counted separately. */
  replyCounts: number;
  quoteCounts: number;
  quotedPosts: number;
  /** While the budget allows: the replies this page quotes, joined only to prove a removed one absent. */
  quotedReplies: number;
  profiles: number;
  usernames: number;
  /** Anonymous only: the quoted posts' authors' profiles (bound to the join). */
  quotedAuthorProfiles: number;
  /** v10, when the budget allows: the `yapprProfile` extensions of the authors and quoted authors. */
  profileExtensions: number;
  quotedAuthorExtensions: number;
  /** Logged in only. */
  myLikes: number;
  myReposts: number;
  myBookmarks: number;
}

function buildFeedPageQuery(options: CompositeFeedPageOptions): {
  query: CompositeDocumentsQuery;
  slots: SubQuerySlots;
} {
  const subQueries: CompositeSubQuery[] = [];
  const slot = (sub: CompositeSubQuery): number => subQueries.push(sub) - 1;
  const fromPage = (sourceProperty: string, field: string): CompositeBind => ({
    source: 'page',
    sourceProperty,
    field,
  });

  const kind = options.kind ?? 'post';
  const like = likeIndexFor(kind);
  // v10 has no repost doctype: reposts are quotes, counted by the quote slot.
  const repost = repostIndexFor(kind);
  const bookmark = bookmarkIndexFor(kind);
  const quoteField = quoteFieldFor(kind);
  const replyCountField = replyCountFieldFor(kind);

  // Engagement counts: one grouped count per page id, each from the
  // `countable` index keyed by the target id (v10: the rangeCountable list
  // index it leads, served as the prefix-to-last total).
  const likeCounts = slot({ documentType: like.docType, kind: 'counts', bind: fromPage('$id', like.field) });
  const repostCounts = repost
    ? slot({ documentType: repost.docType, kind: 'counts', bind: fromPage('$id', repost.field) })
    : -1;
  // v9 tombstones stay in the reply and quote count trees; on v10 a deleted
  // reply or quote leaves them, so those counts are exact.
  // A v10 reply's children sit under its root in `repliesOf`, so the slot
  // pins `rootPostId ==` and binds `replyToReplyId`: one root per request.
  // A page spanning several threads is counted separately instead.
  // A live-keyed `repliesOf` pins `live == true` ahead of either.
  const replyRoot = replyCountNeedsRoot(kind) ? sharedRootOf(options.sourcePosts) : null;
  const live = replyThreadIndexPrefix();
  const replyCounts = !replyCountNeedsRoot(kind)
    ? slot({ documentType: 'reply', kind: 'counts', ...(live.length > 0 ? { where: live } : {}), bind: fromPage('$id', replyCountField) })
    : replyRoot
      ? slot({ documentType: 'reply', kind: 'counts', where: [...live, [replyLinkage().root, '==', replyRoot]], bind: fromPage('$id', replyCountField) })
      : -1;
  const quoteCounts = quoteField
    ? slot({ documentType: 'post', kind: 'counts', bind: fromPage('$id', quoteField) })
    : -1;

  // The posts this page quotes: a by-id JOIN through `refersTo`, so a
  // missing quoted post is a verification error rather than a hole.
  const quotedPosts = !options.sourcePosts && kind === 'post' && quoteField
    ? slot({ documentType: 'post', bind: fromPage(quoteField, '$id') })
    : -1;

  // Author identity, cross-contract: profiles sit on a unique `$ownerId`
  // index (value-bounded, no limit), DPNS names on a non-unique one.
  const profileBase = profileBaseSource();
  const profiles = slot({
    dataContractId: profileBase.contractId,
    documentType: profileBase.documentType,
    bind: fromPage('$ownerId', '$ownerId'),
  });
  const usernames = slot({
    dataContractId: DPNS_CONTRACT_ID,
    documentType: DPNS_DOCUMENT_TYPE,
    bind: fromPage('$ownerId', 'records.identity'),
    limit: DPNS_QUERY_LIMIT,
  });

  let quotedAuthorProfiles = -1;
  let myLikes = -1;
  let myReposts = -1;
  let myBookmarks = -1;
  if (options.currentUserId) {
    // The viewer's marks on the page: `$ownerId == me` pins the owner-first
    // index and the bound post id is its terminal, so these are value-bounded
    // and a limit is refused. (v10's own quote/repost is a `post` lookup on
    // `$ownerId`, which a page on `ownerAndTime` would refuse as a merged
    // root: it is read separately.)
    const mine = [['$ownerId', '==', options.currentUserId]];
    // v10's hearts sit on the like-count index itself (`byPost`/`byReply`,
    // `$ownerId` its terminal), and a composite refuses a documents lookup on
    // the index path a count reads: they are read separately
    // ({@link loadViewerLikes}), one request beside the composite.
    if (!like.ownerIsTerminal) {
      myLikes = slot({ documentType: like.docType, where: mine, bind: fromPage('$id', like.field) });
    }
    if (repost) {
      myReposts = slot({ documentType: repost.docType, where: mine, bind: fromPage('$id', repost.field) });
    }
    if (bookmark) {
      myBookmarks = slot({ documentType: bookmark.docType, where: mine, bind: fromPage('$id', bookmark.field) });
    }
  } else if (quotedPosts >= 0) {
    // With the request budget free, chain the quoted posts' authors'
    // profiles off the join so embedded cards need no straggler hop.
    quotedAuthorProfiles = slot({
      dataContractId: profileBase.contractId,
      documentType: profileBase.documentType,
      bind: { source: quotedPosts, sourceProperty: '$ownerId', field: '$ownerId' },
    });
  }

  // The replies this page quotes (a bare repost of a reply included), joined
  // the same way so a reply a moderator removed is proved absent here too.
  // Ahead of the extensions, which have a fallback read; it has none.
  const quotedReplyField = kind === 'post' && !options.sourcePosts ? quoteFieldFor('reply') : null;
  // Where moderators only hide (v18) a join can prove nothing gone: none.
  const quotedReplies = quotedReplyField && quotedReplyField !== quoteField && !moderatorsCannotDelete() && subQueries.length < MAX_SUB_QUERIES
    ? slot({ documentType: 'reply', bind: fromPage(quotedReplyField, '$id') })
    : -1;

  // v10 splits a profile in two: the slots above bind the DashPay profile,
  // and the `yapprProfile` extensions join only while the budget allows (a
  // logged-in page has none left); otherwise the profile loader fetches them.
  const extension = profileExtensionSource();
  const profileExtensions = extension && subQueries.length < MAX_SUB_QUERIES
    ? slot({ dataContractId: extension.contractId, documentType: extension.documentType, bind: fromPage('$ownerId', '$ownerId') })
    : -1;
  const quotedAuthorExtensions = extension && quotedAuthorProfiles >= 0 && subQueries.length < MAX_SUB_QUERIES
    ? slot({
      dataContractId: extension.contractId,
      documentType: extension.documentType,
      bind: { source: quotedPosts, sourceProperty: '$ownerId', field: '$ownerId' },
    })
    : -1;

  if (subQueries.length > MAX_SUB_QUERIES) {
    throw new Error(`Feed: composite page needs ${subQueries.length} sub-queries, the limit is ${MAX_SUB_QUERIES}`);
  }

  // The language timeline, or v10's global one (the language is ignored there).
  const timeline = postTimelineClauses(options.language);
  const query: CompositeDocumentsQuery = {
    dataContractId: YAPPR_CONTRACT_ID,
    documentType: kind,
    where: options.documentIds
      ? [['$id', 'in', options.documentIds]]
      : options.pageQuery ? options.pageQuery.where : timeline.where,
    orderBy: options.documentIds ? undefined : options.pageQuery ? options.pageQuery.orderBy : timeline.orderBy,
    limit: options.limit,
    subQueries,
  };

  return {
    query,
    slots: {
      likeCounts,
      repostCounts,
      replyCounts,
      quoteCounts,
      quotedPosts,
      quotedReplies,
      profiles,
      usernames,
      quotedAuthorProfiles,
      profileExtensions,
      quotedAuthorExtensions,
      myLikes,
      myReposts,
      myBookmarks,
    },
  };
}

/** The one thread root every source reply shares, or null when they span several (or none is known). */
function sharedRootOf(sourcePosts: Post[] | undefined): string | null {
  const roots = new Set((sourcePosts ?? []).map((post) => post.rootPostId));
  const [root] = Array.from(roots);
  return roots.size === 1 && root ? root : null;
}

/** A read of the viewer's marks beside the composite that failed: the page's marks stay unknown. */
const MARKS_UNREAD = Symbol('marks-unread');
type MarksRead<T> = T | typeof MARKS_UNREAD;

/** The v10 marks reads that start before the composite, when the page's ids are known up front. */
interface EarlyMarks {
  ownQuotes: Promise<MarksRead<Map<string, OwnQuote> | null>>;
  liked: Promise<MarksRead<Set<string>>> | null;
}

function unreadOnFailure<T>(read: Promise<T>, label: string): Promise<MarksRead<T>> {
  return read.catch((error) => {
    logger.warn(label, error);
    return MARKS_UNREAD;
  });
}

/** v10: the viewer's own quote or repost of each id (null when logged out or off v10). */
function loadOwnQuotes(ids: string[], options: CompositeFeedPageOptions): Promise<MarksRead<Map<string, OwnQuote> | null>> {
  const kind = options.kind ?? 'post';
  const viewer = options.currentUserId;
  if (!viewer || !ownQuoteIndexFor(kind) || ids.length === 0) return Promise.resolve(null);
  return unreadOnFailure(
    import('@/lib/services/post-service').then(({ postService }) => postService.getOwnQuotes(viewer, ids, kind)),
    'Feed: own quote lookup failed'
  );
}

// ---- Result ----

/**
 * v10: the viewer's hearts on the page, read beside the composite on the
 * like-count index (`target in [ids] && $ownerId == me`); null when logged
 * out or where the composite carries them (v2, v9).
 */
function loadViewerLikes(ids: string[], options: CompositeFeedPageOptions): Promise<MarksRead<Set<string>>> | null {
  const kind = options.kind ?? 'post';
  const viewer = options.currentUserId;
  if (!viewer || !likeIndexFor(kind).ownerIsTerminal || ids.length === 0) return null;
  return unreadOnFailure(
    import('@/lib/services/like-service').then(({ likeService }) => likeService.getUserLikedPostIds(viewer, ids, kind)),
    'Feed: viewer like lookup failed'
  );
}

/**
 * The v10 reads a composite page cannot carry: the viewer's own quote/repost
 * of each page item (a `post` lookup on `ownerAndQuotedPost`/
 * `ownerAndQuotedReply`, which shares the `$ownerId` level with an
 * `ownerAndTime` page and is refused beside it), and the child counts of a
 * reply page whose replies span several roots (one grouped count per root),
 * and the viewer's hearts ({@link loadViewerLikes}). All are ordinary
 * requests next to the composite; nothing here runs on v2/v9.
 */
async function loadSeparateReads(
  pageIds: string[],
  sourcePosts: Post[],
  slots: SubQuerySlots,
  options: CompositeFeedPageOptions,
  early: EarlyMarks | null
): Promise<{ ownQuotes: MarksRead<Map<string, OwnQuote> | null>; replyCounts: Map<string, number> | null; liked: MarksRead<Set<string>> | null }> {
  const kind = options.kind ?? 'post';
  const [ownQuotes, replyCounts, liked] = await Promise.all([
    early?.ownQuotes ?? loadOwnQuotes(pageIds, options),
    slots.replyCounts < 0 && pageIds.length > 0
      ? import('@/lib/services/reply-service').then(({ replyService }) => replyService.countRepliesForPosts(
        pageIds, kind, new Map(sourcePosts.flatMap((post) => (post.rootPostId ? [[post.id, post.rootPostId] as const] : [])))
      ))
      : null,
    early?.liked ?? loadViewerLikes(pageIds, options),
  ]);
  return { ownQuotes, replyCounts, liked };
}

function documentsAt(result: CompositeDocumentsResult, index: number): Record<string, unknown>[] {
  if (index < 0) return [];
  const sub = result.subResults[index];
  if (!sub || sub.kind !== 'documents') throw new Error('Feed: missing composite documents result');
  return sub.documents.map((doc) => documentToPlainObject(doc));
}

/**
 * The derived ids a by-id join PROVED gone. Off a `deletableDocument` join
 * property (v9, v10) they are its `missingIds`; off a `moderatedDocument` one
 * (v11 on) the documents the contract's moderators removed, each listed in
 * `removed` with its standing removal record (`missingIds` is always empty there).
 */
function missingIdsAt(result: CompositeDocumentsResult, index: number): Set<string> {
  const missing = new Set<string>();
  if (index < 0) return missing;
  const sub = result.subResults[index];
  if (!sub || sub.kind !== 'documents') return missing;
  const standing = (sub.removed ?? []).filter((removal) => removal.restoredAt === undefined || removal.restoredAt === null);
  for (const id of [...(sub.missingIds ?? []), ...standing.map((removal) => removal.documentId)]) {
    const base58 = identifierToBase58(id);
    if (base58) missing.add(base58);
  }
  return missing;
}

function countsAt(result: CompositeDocumentsResult, index: number): Map<string, number> {
  const counts = new Map<string, number>();
  if (index < 0) return counts;
  const sub = result.subResults[index];
  if (!sub || sub.kind !== 'counts') throw new Error('Feed: missing composite counts result');
  sub.counts.forEach((count, key) => counts.set(key, Number(count)));
  return counts;
}

/** The post ids named by a set of owned documents (likes, reposts, bookmarks). */
function targetIdsOf(records: Record<string, unknown>[], field: string): Set<string> {
  const ids = new Set<string>();
  for (const record of records) {
    const id = identifierToBase58(record[field]);
    if (id) ids.add(id);
  }
  return ids;
}

/**
 * Primary DPNS name per identity from a bound `domain` lookup, or empty when the lookup may have been truncated.
 * Only names an identity owns count (`dpnsRecordOwner`); a dropped forgery still used up the lookup's limit.
 */
export function usernamesByIdentity(records: Record<string, unknown>[], identityIds: readonly string[], pageSize: number): Map<string, string | null> {
  // At the cap, even returned authors may have unseen aliases that would
  // change their primary name. Leave the entire slice to normal enrichment;
  // never cache a missing name (or a partial primary name) as a proven result.
  // Empty bound identity branches can also consume a slot. Reserve one per
  // page document (including tombstones), conservatively covering every author.
  if (records.length + pageSize >= DPNS_QUERY_LIMIT) return new Map();
  const names = new Map<string, string[]>();
  for (const doc of records) {
    const data = (doc.data || doc) as Record<string, unknown>;
    // A name pointing at an identity that did not register it is forged.
    const identityId = dpnsRecordOwner(doc);
    const label = data.label || data.normalizedLabel;
    if (!identityId || !label) continue;
    const parentDomain = data.normalizedParentDomainName || 'dash';
    const existing = names.get(identityId) || [];
    existing.push(`${label}.${parentDomain}`);
    names.set(identityId, existing);
  }
  const usernames = new Map<string, string | null>();
  for (const id of identityIds) {
    const candidates = names.get(id);
    usernames.set(id, candidates ? getPrimaryUsername(candidates) : null);
  }
  return usernames;
}

async function decodeFeedPage(
  result: CompositeDocumentsResult,
  slots: SubQuerySlots,
  options: CompositeFeedPageOptions,
  early: EarlyMarks | null,
  session: number
): Promise<CompositeFeedPage> {
  let rawPosts = result.pageDocuments.map((doc) => documentToPlainObject(doc));
  if (options.documentIds) {
    // By-id queries return key order, which is different from timeline order.
    const byId = new Map(rawPosts.map(doc => [doc.$id, doc]));
    rawPosts = options.documentIds.flatMap(id => {
      const doc = byId.get(id);
      return doc ? [doc] : [];
    });
  }
  const sourceById = options.sourcePosts ? new Map(options.sourcePosts.map(post => [post.id, post])) : undefined;
  const posts = rawPosts
    .map((doc) => {
      const source = sourceById?.get(doc.$id as string);
      return source ? { ...source, author: { ...source.author } } : transformRawPost(doc);
    })
    // A page read by id is how a hidden post gets past the listings (a ranked
    // list, a quote list, a bookmark): this build drops it. Posts the caller
    // brought along were already judged by the caller.
    .filter((post) => !post.deleted && (sourceById !== undefined || !isHiddenItem(post)));
  const pageIds = rawPosts
    .map((doc) => doc.$id)
    .filter((id): id is string => typeof id === 'string');
  const authorIds = Array.from(new Set(posts.map((post) => post.author.id).filter(Boolean)));

  // Stats, seeded to zero for every page id: a value without a count entry
  // is a proven zero.
  const separate = await loadSeparateReads(pageIds, posts, slots, options, early);
  const likes = countsAt(result, slots.likeCounts);
  const reposts = countsAt(result, slots.repostCounts);
  const replies = separate.replyCounts ?? countsAt(result, slots.replyCounts);
  const quotes = countsAt(result, slots.quoteCounts);
  const stats = new Map<string, PostStats>();
  for (const id of pageIds) {
    stats.set(id, {
      likes: likes.get(id) ?? 0,
      reposts: reposts.get(id) ?? 0,
      replies: replies.get(id) ?? 0,
      quotes: quotes.get(id) ?? 0,
      views: 0,
    });
  }

  // Author identity, and seed the service caches so any later lookup for
  // these authors (reposter names, quoted authors, profile pages) is a hit.
  // A v10 extension is seeded first, so the profiles returned carry it.
  if (slots.profileExtensions >= 0) {
    unifiedProfileService.seedProfileDocuments(documentsAt(result, slots.profileExtensions), authorIds, 'extension');
  }
  const foundProfiles = unifiedProfileService.seedProfileDocuments(documentsAt(result, slots.profiles), authorIds);
  // Without its extension a v10 avatar may still be a recipe the page did not
  // fetch, so the avatars are left to the progressive enrichment.
  const avatarsKnown = !profileExtensionSource() || slots.profileExtensions >= 0;
  const profiles = new Map<string, ProfileData>();
  const avatars = new Map<string, string>();
  for (const id of authorIds) {
    const doc = foundProfiles.get(id);
    profiles.set(id, doc ? { displayName: doc.displayName, bio: doc.bio } : {});
    if (avatarsKnown) avatars.set(
      id,
      doc ? unifiedProfileService.parseAvatarField(doc.avatar, id) : unifiedProfileService.getDefaultAvatarUrl(id)
    );
  }
  const usernames = usernamesByIdentity(documentsAt(result, slots.usernames), authorIds, rawPosts.length);
  dpnsService.seedUsernames(usernames);

  // The viewer's marks; only meaningful when logged in, and only when every read of them succeeded.
  const preloaded: PreloadedEnrichment = { usernames, profiles, avatars, stats };
  const viewerId = options.currentUserId;
  if (viewerId && separate.liked !== MARKS_UNREAD && separate.ownQuotes !== MARKS_UNREAD) {
    const ownQuotes = separate.ownQuotes;
    const liked = separate.liked ?? targetIdsOf(documentsAt(result, slots.myLikes), likeIndexFor(options.kind ?? 'post').field);
    const reposted = targetIdsOf(documentsAt(result, slots.myReposts), repostIndexFor(options.kind ?? 'post')?.field ?? 'postId');
    const bookmarked = targetIdsOf(documentsAt(result, slots.myBookmarks), bookmarkIndexFor(options.kind ?? 'post')?.field ?? 'postId');
    const interactions = new Map<string, ViewerMarks>();
    for (const id of pageIds) {
      const ownQuote = ownQuotes?.get(id);
      interactions.set(id, {
        viewerId,
        session,
        liked: liked.has(id),
        reposted: ownQuote ? true : reposted.has(id),
        bookmarked: bookmarked.has(id),
        ...(ownQuote ? { ownQuote } : {}),
      });
    }
    preloaded.interactions = interactions;
  }

  // Quoted posts, attached in place; their authors resolve through the
  // (now seeded) batch resolvers. Distinct quoted authors still need DPNS
  // lookups, and logged-in pages also need their profiles.
  // v11 keeps a tombstoned target: the quote then says its author deleted it
  // (and a bare repost of it hides) without a per-card fetch of the same.
  const quotedCandidates = documentsAt(result, slots.quotedPosts)
    .map((doc) => transformRawPost(doc))
    .filter((post) => !post.deleted || tombstonesAreHidden());
  // A quote of a hidden post reads as an unavailable quote, never its text.
  const hiddenQuotes = new Set(quotedCandidates.filter((post) => isHiddenItem(post)).map((post) => post.id));
  const quotedPosts = quotedCandidates.filter((post) => !hiddenQuotes.has(post.id));
  if (hiddenQuotes.size > 0) {
    for (const post of posts) {
      if (post.quotedPostId && hiddenQuotes.has(post.quotedPostId)) markQuoteHidden(post);
    }
  }
  if (quotedPosts.length > 0) {
    const quotedAuthorIds = Array.from(new Set(quotedPosts.map((post) => post.author.id).filter(Boolean)));
    if (slots.quotedAuthorExtensions >= 0) {
      unifiedProfileService.seedProfileDocuments(documentsAt(result, slots.quotedAuthorExtensions), quotedAuthorIds, 'extension');
    }
    if (slots.quotedAuthorProfiles >= 0) {
      unifiedProfileService.seedProfileDocuments(documentsAt(result, slots.quotedAuthorProfiles), quotedAuthorIds);
    }
    try {
      await resolvePostAuthorsBatch(quotedPosts);
    } catch (error) {
      logger.warn('Feed: quoted post authors did not resolve', error);
    }
    const quotedById = new Map(quotedPosts.map((post) => [post.id, post]));
    for (const post of posts) {
      const quoted = post.quotedPostId ? quotedById.get(post.quotedPostId) : undefined;
      if (quoted) post.quotedPost = quoted;
    }
  }
  // A join is matched by id, never by position: a quoted post a moderator
  // removed has no entry above and its id here, so the card can say so
  // without a per-card fetch that would only prove the same absence again.
  const removedQuotes = missingIdsAt(result, slots.quotedPosts);
  const removedReplyQuotes = missingIdsAt(result, slots.quotedReplies);
  if (removedQuotes.size > 0 || removedReplyQuotes.size > 0) {
    for (const post of posts) {
      if (post.quotedPostId && removedQuotes.has(post.quotedPostId)) post.quotedPostRemoved = true;
      if (post.quotedReplyId && removedReplyQuotes.has(post.quotedReplyId)) post.quotedPostRemoved = true;
    }
  }

  for (const post of posts) {
    const postStats = stats.get(post.id);
    if (postStats) {
      post.likes = postStats.likes;
      post.reposts = postStats.reposts;
      post.replies = postStats.replies;
      post.quotes = postStats.quotes;
    }
    const mine = preloaded.interactions?.get(post.id);
    if (mine) {
      post.liked = mine.liked;
      post.reposted = mine.reposted;
      post.bookmarked = mine.bookmarked;
      post.ownQuote = mine.ownQuote;
      post.marksFor = mine.viewerId;
      post.marksSession = mine.session;
    }
  }

  return {
    rawPosts,
    posts,
    preloaded,
    hasMore: rawPosts.length === options.limit,
  };
}
