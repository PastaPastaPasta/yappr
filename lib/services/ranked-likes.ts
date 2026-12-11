/**
 * Proved top-K like rankings — the v9 `documents.ranked()` surface.
 *
 * The v9 contract's indexOnly `like` doctype declares the full ranked chain
 * (`countable` → `rangeCountable` → `rankedCountable`) on three axes, each
 * grouped by `postId`:
 *
 * - global:          `byPost [postId]`                 — no pins
 * - per-hashtag:     `byHashtagPost [hashtag, postId]` — pin `['hashtag','==',tag]`
 *                    (v16: `[tags, postId]`, one entry per tag of the post —
 *                    pin `['tags','contains',tag]`, {@link tagPin})
 * - per-author:      `byAuthorPost [postAuthor, postId]` — pin `['postAuthor','==',id]`
 *                    (v10: `byAuthorPostTime [postAuthor, postId, $createdAt]`,
 *                    ranked at `[postAuthor, postId]` — the same query shape)
 *
 * Server-side `SELECT count(*) GROUP BY postId ORDER BY count DESC LIMIT n`,
 * O(log n + k) with a proof — no scan, no client-side sorting.
 *
 * v12: `byAuthorPost` and `byHashtagPost` are `summableOffCountIndex`
 * counters of `byPost` (one counter per post, no like entries). A ranked
 * `count(*)` reads their sums, and their `rankedCountable {at: …}` is merged
 * into that sum ranking, so every query here keeps its shape: grouped at
 * `postId` under a pin, or at `postAuthor` / `hashtag` with none. Nothing
 * here reads like documents, which the counters no longer hold.
 *
 * Zero-count groups are filtered here, on every topology: a ranked page on a
 * PREALLOCATED index carries one for every post or author (v11's like trees,
 * `likeTreesArePreallocated()`), and a fully drained group reports 0 too.
 * Ranked `desc` puts the zeros last, so they never crowd a liked entry out of
 * `limit`; a page can only come back shorter. `groupValue` arrives base58 for
 * identifier group keys and `value` is a bigint.
 *
 * v9 only: on v2 the like doctype declares no ranked axes and the node refuses
 * the query. Callers gate on `likesAreIndexOnly()`.
 *
 * The same surface serves PREFIX-level rankings (`rankedCountable: {at:…}`
 * at-form): see {@link rankedGroupCounts} and its wrappers below.
 */

import { logger } from '@/lib/logger';
import { TtlMap } from '@/lib/caches/ttl-map';
import { generationOf, latestGeneration, quoteTargetOf } from '@/lib/feed/quote-targets';
import { YAPPR_CONTRACT_ID } from '../constants';
import type { Post } from '../types';
import type { DocumentsIndexPin } from '@dashevo/evo-sdk';
import { getEvoSdk } from './evo-sdk-service';
import { isHiddenItem, moderationViewAll } from '@/lib/moderation-view';
import { inlineTags, listingsCarryModLane, postOwnerIndexPrefix, referencesMayDangle, windowedRankingFor, windowedRankingsAvailable, type RankingAxis, type WindowedRanking } from '../contract-topology';

/**
 * Which slice of time a ranking covers. `'all'` is the all-time axis;
 * `'today'` is the axis's recent window ({@link windowedRankingFor}): the
 * current UTC day on v9, the rolling 24h (tags) or 3-day (posts) window on
 * v10. The node resolves the window from block time and the proof verifier
 * re-derives it, so nothing client-side chooses it. (The token keeps its v9
 * name so the surfaces and their test ids do not move.)
 */
export type RankingWindow = 'all' | 'today';

/**
 * The window a read of `axis` uses: null for all-time, including `'today'` on
 * an axis with no window (v10's creators), which falls back to all-time.
 */
function windowFor(axis: RankingAxis, window: RankingWindow): WindowedRanking | null {
  return window === 'today' ? windowedRankingFor(axis) : null;
}

/**
 * The `timeRange` member for a windowed ranked query, or nothing for
 * all-time. The grid is named explicitly, which keeps the query unambiguous on
 * a doctype that buckets `$createdAt` by more than one grid.
 */
export function windowClause(windowed: Pick<WindowedRanking, 'grid' | 'selector'> | null): { timeRange: { field: string; selector: WindowedRanking['selector']; grid: { range: number; step: number } }[] } | Record<string, never> {
  if (!windowed) return {};
  return { timeRange: [{ field: '$createdAt', selector: windowed.selector, grid: { ...windowed.grid } }] };
}

/**
 * A ranked read on a bucket that no document has ever landed in (a cold UTC
 * day) fails proof generation on dev.8 instead of proving an empty ranking:
 * "a single-path axis read must produce exactly one axis descent … the walk
 * produced 0". Until upstream proves absence, that error IS the empty answer.
 * Shared with the blog contract's windowed rankings, which hit the same edge.
 */
export function isColdBucketError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /single-path axis read must produce exactly one axis descent/i.test(message);
}

/**
 * The pin on one tag of the like tag indexes: `hashtag ==` through v15; on
 * v16 `tags contains`, which the node keys as an equality on one element of
 * the list (a like enters the index once per tag of its post).
 */
function tagPin(tag: string): DocumentsIndexPin {
  return inlineTags()?.isArray ? ['tags', 'contains', tag] : ['hashtag', '==', tag];
}

/** The like property trending tags are grouped by: `hashtag`, or `tags` (v16, an element level). */
function tagGroupBy(): string {
  return inlineTags()?.field ?? 'hashtag';
}

export interface RankedLikedPost {
  /** The ranked group key — the liked post's id (base58). */
  postId: string;
  /** The proved like count. */
  likes: number;
}

export interface TopLikedPostsOptions {
  /** Pin the per-hashtag axis (`byHashtagPost`). Lowercase, no '#'. */
  hashtag?: string;
  /** Pin the per-author axis (`byAuthorPost`, v10 `byAuthorPostTime`). Base58 identity id. */
  postAuthor?: string;
  /** 1..100, default 10. */
  limit?: number;
  /** `'today'` reads the pinned axis's recent window (all-time where it has none); default `'all'`. */
  window?: RankingWindow;
  /** Reject failed reads so callers can retain an existing page and retry. */
  throwOnError?: boolean;
}

/**
 * The top posts by like count — global, per-hashtag, or per-author depending on
 * which pin is supplied (at most one; the axes are separate indexes).
 * Zero-count groups (preallocated like trees of never-liked posts) are
 * filtered. Returns `[]` on failure unless `throwOnError` is requested.
 */
export async function topLikedPosts(options: TopLikedPostsOptions = {}): Promise<RankedLikedPost[]> {
  const { hashtag, postAuthor, limit = 10, window = 'all' } = options;
  if (hashtag !== undefined && postAuthor !== undefined) {
    throw new Error('topLikedPosts: hashtag and postAuthor pin different indexes — pass at most one');
  }
  if (window === 'today' && !windowedRankingsAvailable()) return [];
  const windowed = windowFor(hashtag !== undefined ? 'hashtags' : postAuthor !== undefined ? 'creators' : 'posts', window);

  try {
    const sdk = await getEvoSdk();
    const where: DocumentsIndexPin[] | undefined =
      hashtag !== undefined
        ? [tagPin(hashtag)]
        : postAuthor !== undefined
          ? [['postAuthor', '==', postAuthor]]
          : undefined;

    // The windowed per-tag top lives on the `beat` companion on v9; every
    // other window, and all of v10's, is on `like` itself.
    const documentTypeName = windowed?.docType ?? 'like';

    const result = await sdk.documents.ranked({
      dataContractId: YAPPR_CONTRACT_ID,
      documentTypeName,
      groupBy: 'postId',
      aggregate: { type: 'count' },
      direction: 'desc',
      limit,
      ...(where ? { where } : {}),
      ...windowClause(windowed),
    });

    return result.entries
      .filter((entry) => entry.value !== BigInt(0))
      .map((entry) => ({
        postId: typeof entry.groupValue === 'string' ? entry.groupValue : '',
        likes: Number(entry.value),
      }))
      .filter((entry) => entry.postId !== '');
  } catch (error) {
    if (windowed && isColdBucketError(error)) return [];
    logger.error('topLikedPosts: ranked query failed:', error);
    if (options.throwOnError) throw error;
    return [];
  }
}

/** One group of a proved PREFIX-level ranking (v9 at-form axes). */
export interface RankedGroupCount {
  /** The group key: a hashtag (storage form) or a base58 identity id. */
  key: string;
  /** The proved count for the group. */
  count: number;
}

/**
 * A proved prefix-level ranked page: `documents.ranked()` with the groupBy at
 * a NON-terminal index level and no pins — the v9 at-form
 * (`rankedCountable: {at: …}`) surface, same request grammar as the terminal
 * rankings above minus the pin.
 *
 * v9 only. The calls are guarded fail-soft, so a node that cannot serve a
 * shape leaves the surface empty rather than failing the page. Callers gate on `prefixRankingsAvailable()` /
 * `followRankingsAvailable()`.
 *
 * Zero-count groups are filtered (preallocated group trees and fully drained
 * groups both report 0), as are group keys that failed to decode to the
 * expected type.
 */
async function rankedGroupCounts(
  documentTypeName: string,
  groupBy: string,
  limit: number,
  windowed: WindowedRanking | null = null,
  throwOnError = false,
  pins: DocumentsIndexPin[] = []
): Promise<RankedGroupCount[]> {
  try {
    const sdk = await getEvoSdk();
    const result = await sdk.documents.ranked({
      dataContractId: YAPPR_CONTRACT_ID,
      documentTypeName,
      groupBy,
      aggregate: { type: 'count' },
      direction: 'desc',
      limit,
      ...(pins.length > 0 ? { where: pins } : {}),
      ...windowClause(windowed),
    });

    return result.entries
      .filter((entry) => entry.value !== BigInt(0))
      .map((entry) => ({
        key: typeof entry.groupValue === 'string' ? entry.groupValue : '',
        count: Number(entry.value),
      }))
      .filter((entry) => entry.key !== '');
  } catch (error) {
    if (windowed && isColdBucketError(error)) return [];
    if (throwOnError) throw error;
    logger.error(`rankedGroupCounts(${documentTypeName}.${groupBy}): ranked query failed:`, error);
    return [];
  }
}

/**
 * The top hashtags by LIKE count — the proved v9 trending axis: prefix groupBy
 * at `hashtag` on `like.byHashtagPost {at: hashtag}` (v16: at `tags`, where a
 * like of a post with several tags counts under each). Untagged likes are
 * structurally invisible here (`skipIfAbsent` through v15; an empty list
 * enters no index over it on v16), so no "untagged bucket" group can appear.
 */
export async function topHashtagsByLikes(limit: number = 12, window: RankingWindow = 'all'): Promise<RankedGroupCount[]> {
  if (window === 'today' && !windowedRankingsAvailable()) return [];
  // Windowed trending: `beat.byDayHashtagPost` on v9, `like.byTrendHashtagPost` on v10.
  // A failed read rejects, so the trending cache never holds it as "no tags".
  const windowed = windowFor('hashtags', window);
  return rankedGroupCounts(windowed?.docType ?? 'like', tagGroupBy(), limit, windowed, true);
}

/**
 * The top authors by likes RECEIVED — the v9 creator leaderboard: prefix
 * groupBy at `postAuthor` on `like.byAuthorPost {at: [postAuthor, postId]}`
 * (v10: `byAuthorPostTime`, ranked at the same levels; the same index whose
 * `postId` level serves the profile Top tab). Keys are
 * base58 identity ids.
 */
export async function topCreatorsByLikes(limit: number = 10, window: RankingWindow = 'all'): Promise<RankedGroupCount[]> {
  if (window === 'today' && !windowedRankingsAvailable()) return [];
  // v9 reads `like.byDayAuthorPost`; v10 has no creator window, so this is all-time there.
  return rankedGroupCounts('like', 'postAuthor', limit, windowFor('creators', window));
}

/**
 * The most-followed identities — the ranked chain at `followingId` (v9
 * `follow.followerCount [followingId]`, v10 `follow.followers [followingId,
 * $createdAt]` ranked at `followingId`). Keys are base58 identity ids.
 */
export async function mostFollowedUsers(limit: number = 10): Promise<RankedGroupCount[]> {
  return rankedGroupCounts('follow', 'followingId', limit);
}

/**
 * The authors with the most posts — v10's ranked chain on `post.ownerAndTime
 * [$ownerId, $createdAt]` (`rankedCountable {at: $ownerId}`), which counts
 * bare reposts too (they are posts). On v13 the index starts at `live`, so the
 * ranking pins `live == true` and counts no tombstones. Keys are base58
 * identity ids. Rejects on failure so the caller can fall back to its scan.
 */
export async function topAuthorsByPostCount(limit: number = 100): Promise<RankedGroupCount[]> {
  return rankedGroupCounts('post', '$ownerId', limit, null, true, postOwnerIndexPrefix());
}

/** The most ids Platform ranks in one read. */
const MAX_RANKED_READ = 100;

/**
 * Whether a hydrated post belongs on a ranked list of this build: not hidden,
 * and not written while its author was restricted (lane 2). The rankings
 * count a restricted post's likes, so the lane is judged here after hydration.
 * An archival build keeps both, labelled.
 */
function isRankable(post: Post): boolean {
  if (isHiddenItem(post)) return false;
  return moderationViewAll() || !post.moderation?.restricted;
}

/**
 * How many ranked ids to read for a page of `limit` posts. A v18 ranking
 * counts a hidden or restricted post's likes, so some ids come back unlisted
 * and are skipped after hydration; reading a quarter more (at least 5) keeps
 * the page full without a second read. Elsewhere, and on an archival build
 * that skips nothing, it is `limit`.
 */
function rankedReadLimit(limit: number): number {
  if (!listingsCarryModLane() || moderationViewAll()) return limit;
  return Math.min(MAX_RANKED_READ, limit + Math.max(5, Math.ceil(limit / 4)));
}

export interface HydratedTopPostsOptions {
  postAuthor?: string;
  /** Pin the per-hashtag axis. Storage form (lowercase, no '#'), never `''`. */
  hashtag?: string;
  /** 1..100, default 20. */
  limit?: number;
  /** `'today'` reads the axis's recent window (all-time where it has none); default `'all'`. */
  window?: RankingWindow;
  /** Skip the 60-second hydrated cache (an explicit user refresh). */
  force?: boolean;
  /** Reject failed ranking or hydration reads instead of returning an empty page. */
  throwOnError?: boolean;
}

/** A cached hydrated page, plus the quote-target generations it was hydrated against. */
interface HydratedCacheEntry {
  posts: Post[];
  /** Each quoting post's target id to {@link generationOf} at hydration time. */
  quoteGenerations: Map<string, number>;
}

/**
 * Rankings move slowly and every ranked page is a proved read, so hydrated
 * results are held for a minute per pin. Session-scoped: module state lives
 * exactly as long as the page load.
 */
const hydratedCache = new TtlMap<string, HydratedCacheEntry>(60_000);

/**
 * Per cache key, the latest read under way: only it may fill the key, so a
 * slower read that started earlier (a background refetch overtaken by a pull
 * to refresh, say) never overwrites a newer page with its older one.
 */
const latestReads = new Map<string, number>();
let readCount = 0;

/**
 * Each hydrated post's quote target id mapped to its generation right now.
 * Posts here already carry `quotedPost` from the composite proof that
 * hydrated them (never from `resolve-quoted-posts`' own cache), so a forget
 * elsewhere does not touch them directly — this snapshot is what lets a later
 * cache hit notice one happened.
 */
function quoteGenerationSnapshot(posts: readonly Post[]): Map<string, number> {
  const snapshot = new Map<string, number>();
  for (const post of posts) {
    const target = quoteTargetOf(post);
    if (target) snapshot.set(target.id, generationOf(target.id));
  }
  return snapshot;
}

/** True once any quote target a cached page depends on has been forgotten since it was hydrated. */
function quoteGenerationsStale(snapshot: ReadonlyMap<string, number>): boolean {
  for (const [id, generation] of snapshot) {
    if (generationOf(id) !== generation) return true;
  }
  return false;
}

/**
 * A ranked top-liked page hydrated into renderable posts: the proved ranking
 * from {@link topLikedPosts} (global `byPost`, or `byHashtagPost` when a tag is
 * pinned), fetched by id, re-ordered to the proved order with each post's
 * `likes` set to the proved count, then batch-enriched (authors, stats,
 * viewer interactions).
 *
 * Tombstoned posts are dropped after hydration: likes outlive tombstones (the
 * ranked axes keep counting a blanked post), but a deleted card has no place in
 * a "top posts" surface.
 *
 * v9 only, same as the underlying ranked query — callers gate on
 * `likesAreIndexOnly()`. Returns `[]` on failure unless `throwOnError` is requested.
 */
export async function topLikedPostsHydrated(options: HydratedTopPostsOptions = {}): Promise<Post[]> {
  const { hashtag, postAuthor, limit = 20, window = 'all', force = false, throwOnError = false } = options;
  if (hashtag === '') {
    // The '' group is the untagged bucket, not a tag — nothing should ask for it.
    logger.warn('topLikedPostsHydrated: refusing the empty hashtag group');
    return [];
  }

  const cacheKey = `${window}:${limit}:${postAuthor ? `author:${postAuthor}` : hashtag === undefined ? 'global' : `tag:${hashtag}`}`;
  return hydrateRankedCached(cacheKey, force, throwOnError, limit, () =>
    topLikedPosts({ ...(postAuthor ? { postAuthor } : hashtag === undefined ? {} : { hashtag }), limit: rankedReadLimit(limit), window, throwOnError: true })
  );
}

export interface HydratedTopPostsByAuthorsOptions extends Omit<HydratedTopPostsOptions, 'hashtag'> {
  /** Base58 identity ids whose per-author rankings are merged; `limit` sizes the merged page. */
  authorIds: string[];
}

/**
 * At most this many authors are ranked for one merged page. No contract axis
 * ranks "posts by any of these authors" in one read, so the merge costs one
 * proved ranked read per author; the cap bounds that fan-out for accounts
 * that follow hundreds of people.
 */
export const TOP_BY_AUTHORS_MAX_AUTHORS = 100;
const TOP_BY_AUTHORS_CONCURRENCY = 8;

/**
 * The most-liked posts across a set of authors (the Following feed's Top
 * view): one proved per-author ranked read (`byAuthorPost`, v10
 * `byAuthorPostTime`) per author, merged and sorted
 * by proved like count, then hydrated like {@link topLikedPostsHydrated}.
 * Each author contributes at most `limit` candidates, so the merged page is
 * exact for the authors that were read. Authors beyond
 * {@link TOP_BY_AUTHORS_MAX_AUTHORS} are skipped.
 */
export async function topLikedPostsByAuthorsHydrated(options: HydratedTopPostsByAuthorsOptions): Promise<Post[]> {
  const { limit = 20, window = 'all', force = false, throwOnError = false } = options;
  // Sorted so the cache key is order-independent; above the cap this keeps a
  // fixed (alphabetical by id) subset rather than a different one per call.
  const authorIds = Array.from(new Set(options.authorIds)).sort().slice(0, TOP_BY_AUTHORS_MAX_AUTHORS);
  if (authorIds.length === 0) return [];

  const cacheKey = `${window}:${limit}:authors:${authorIds.join(',')}`;
  const readLimit = rankedReadLimit(limit);
  return hydrateRankedCached(cacheKey, force, throwOnError, limit, async () => {
    const { mapLimit } = await import('./pagination-utils');
    const perAuthor = await mapLimit(authorIds, TOP_BY_AUTHORS_CONCURRENCY, (postAuthor) =>
      topLikedPosts({ postAuthor, limit: readLimit, window, throwOnError: true })
    );
    return perAuthor
      .flat()
      .sort((a, b) => b.likes - a.likes)
      .slice(0, readLimit);
  });
}

/**
 * Serve a hydrated ranking from the 60-second cache, or run `rank` and
 * hydrate its result. `force` drops the cached page and reads afresh, which
 * refills it.
 * Keys carry the page size, so callers asking for different limits never
 * share (and truncate) each other's page. `rank` must reject failed reads so
 * fail-soft callers cannot cache an empty or partial page for strict callers.
 *
 * A cache hit is still rejected if any post on the page quotes a target that
 * has been forgotten since hydration (a delete elsewhere, via
 * `forgetQuotedPosts`): the composite proof that filled this cache attached
 * `quotedPost` directly from that read, never through `resolve-quoted-posts`'
 * own cache, so nothing re-resolves a cached page's quotes on its own
 * (RC16-I-04 on the ranked "Top" surfaces). Most hits carry no quotes whose
 * targets changed, so this still serves the fast path for every other
 * refresh — only a page actually holding a since-deleted quote target pays
 * for a fresh read.
 */
async function hydrateRankedCached(
  cacheKey: string,
  force: boolean,
  throwOnError: boolean,
  limit: number,
  rank: () => Promise<RankedLikedPost[]>
): Promise<Post[]> {
  const { getCurrentUserId } = await import('./sdk-helpers');
  const currentUserId = getCurrentUserId() ?? undefined;
  // Keyed by the moderator view: a page hydrated with hidden posts kept is
  // cached apart. (The view only changes by reloading the page, so no read
  // spans a change; the key is defense in depth.)
  const viewerKey = `${currentUserId ?? 'anonymous'}:${moderationViewAll() ? 'all-lanes:' : ''}${cacheKey}`;
  // A forced read means the caller knows the cached page is out of date, so it
  // goes: should this read fail, nothing after it (its retry, a later
  // background read) falls back to that page.
  if (force) hydratedCache.delete(viewerKey);
  const cached = hydratedCache.get(viewerKey);
  if (cached && !quoteGenerationsStale(cached.quoteGenerations)) return cached.posts;

  const read = ++readCount;
  latestReads.set(viewerKey, read);
  // Taken now, not after hydration: a target forgotten while this read ran
  // would otherwise be snapshotted at its new generation and pass as current.
  const quotesAsOf = latestGeneration();
  try {
    const ranked = await rank();
    const posts = await hydrateRankedPosts(ranked, currentUserId, limit);
    // Dynamic for the same cycle as composite-feed-page: a removal this page proved reaches every other cache.
    const resolver = posts.some((post) => quoteTargetOf(post)) ? await import('@/lib/feed/resolve-quoted-posts') : null;
    // Checked before this page notes its own removal proofs, whose forgets would otherwise count against it.
    const quotesForgotten = Array.from(quoteGenerationSnapshot(posts).values()).some((generation) => generation > quotesAsOf);
    resolver?.noteQuoteTargets(posts);
    // Removed targets are snapshotted too: a later live re-read of one makes this page stale.
    const quoteGenerations = quoteGenerationSnapshot(posts);
    // The page still answers this caller; it is cached only if no later read
    // of it started and none of its quote targets was forgotten meanwhile.
    if (latestReads.get(viewerKey) === read && !quotesForgotten) {
      hydratedCache.set(viewerKey, { posts, quoteGenerations });
    }
    return posts;
  } catch (error) {
    logger.error('topLikedPostsHydrated: hydration failed:', error);
    if (throwOnError) throw error;
    return [];
  } finally {
    if (latestReads.get(viewerKey) === read) latestReads.delete(viewerKey);
  }
}

/**
 * Turn a proved ranking into renderable posts through ONE composite by-id
 * page: the posts, their engagement counts, quoted posts, author profiles and
 * names (and, logged in, the viewer's marks) arrive under a single merged
 * proof. Re-ordered to the proved ranking with each post's `likes` set to the
 * proved count; absent ids and tombstones are dropped.
 *
 * Logged in, the viewer's block and follow status for the page's authors is
 * still two batch lookups: neither is a document of the page, and the cards'
 * relation hooks would otherwise fan out one query per author.
 */
async function hydrateRankedPosts(ranked: RankedLikedPost[], currentUserId: string | undefined, limit: number): Promise<Post[]> {
  if (ranked.length === 0) return [];

  // Dynamic: composite-feed-page imports the enrichment helpers, which import
  // the post service, which imports this module.
  const { loadCompositeFeedPage } = await import('@/lib/feed/composite-feed-page');
  const ids = ranked.map((entry) => entry.postId);

  const page = await loadCompositeFeedPage({
    language: 'en',
    limit: ids.length,
    documentIds: ids,
    currentUserId,
  });

  // A by-ids page proves the set exactly, so an id missing from it is
  // authoritatively absent. The contract's moderators may remove a post
  // while its like entries stay, so a hole in a ranked page is expected and
  // just drops out of the list.
  const provenIds = new Set(page.rawPosts.map((doc) => doc.$id));
  const missing = ranked.filter((entry) => !provenIds.has(entry.postId));
  if (missing.length > 0 && !referencesMayDangle()) {
    logger.warn(
      'topLikedPostsHydrated: ranked ids proved absent (posts should be tombstoned, never removed):',
      missing.map((entry) => entry.postId)
    );
  }

  // Preserve the proved ranking order; carry the proved count onto the card;
  // author identity comes off the page's proven profile and name lookups.
  // v18: a ranking counts a hidden post's likes, so its id can be on the list:
  // this build skips it (an archival build keeps it, labelled). The list was
  // read with a little headroom for that, and is cut back to the page asked for.
  const byId = new Map(page.posts.filter(isRankable).map((post) => [post.id, post]));
  const { usernames, profiles, avatars } = page.preloaded;
  const ordered = ranked.flatMap((entry) => {
    const post = byId.get(entry.postId);
    if (!post) return [];
    const authorId = post.author.id;
    const username = usernames?.get(authorId) ?? undefined;
    const avatar = avatars?.get(authorId) ?? '';
    return [{
      ...post,
      likes: entry.likes,
      author: {
        ...post.author,
        username: username || post.author.username,
        displayName: profiles?.get(authorId)?.displayName || post.author.displayName,
        avatar: avatar || post.author.avatar,
        hasDpns: Boolean(username),
      },
      _enrichment: {
        ...post._enrichment,
        authorAvatarUrl: avatar,
        viewerId: undefined,
      },
    }];
  }).slice(0, limit);

  if (!currentUserId || ordered.length === 0) return ordered;

  const [{ blockService }, { followService }, { blockStatusCache, followStatusCache }] = await Promise.all([
    import('./block-service'),
    import('./follow-service'),
    import('../caches/user-status-cache'),
  ]);
  const authorIds = Array.from(new Set(ordered.map((post) => post.author.id)));
  const [blocked, following] = await Promise.all([
    blockService.checkBlockedBatch(currentUserId, authorIds),
    followService.getFollowStatusBatch(authorIds, currentUserId),
  ]);
  blockStatusCache.seed(currentUserId, blocked);
  followStatusCache.seed(currentUserId, following);
  return ordered.map((post) => ({
    ...post,
    _enrichment: {
      ...post._enrichment,
      authorIsBlocked: blocked.get(post.author.id),
      authorIsFollowing: following.get(post.author.id),
      viewerId: currentUserId,
    },
  }));
}
