import { logger } from '@/lib/logger';
import { TtlMap } from '@/lib/caches/ttl-map';
import { BaseDocumentService } from './document-service';
import { stateTransitionService } from './state-transition-service';
import { identifierStringToDocumentBytes, identifierToBase58, normalizeSDKResponse, RequestDeduplicator } from './sdk-helpers';
import { documentCount, paginateFetchAll } from './pagination-utils';
import { hashtagsAreInline, prefixRankingsAvailable, tagsCanBeBanned } from '../contract-topology';

export interface PostHashtagDocument {
  $id: string;
  $ownerId: string;
  $createdAt: number;
  postId: string;
  hashtag: string; // lowercase, no # prefix
}

export interface TrendingHashtag {
  hashtag: string;
  postCount: number;
}

class HashtagService extends BaseDocumentService<PostHashtagDocument> {
  /** v9: the all-time and today rankings are different indexes, cached separately. */
  /** Per window: the ranking read and how many places it asked for (a cached top 12 cannot answer a top 50). */
  private trendingCacheByWindow = new TtlMap<'all' | 'today', { limit: number; hashtags: TrendingHashtag[] }>(5 * 60 * 1000);

  constructor() {
    super('postHashtag');
  }

  /**
   * Transform document from SDK response to typed object
   * System identifier fields arrive as base58, while identifier-like document fields may
   * arrive as base64 or raw bytes in query results.
   */
  protected transformDocument(doc: Record<string, unknown>): PostHashtagDocument {
    const data = (doc.data || doc) as Record<string, unknown>;
    const rawPostId = data.postId || doc.postId;
    const hashtag = (data.hashtag || doc.hashtag) as string;

    // Normalize the identifier-like postId field to base58.
    const postId = rawPostId ? identifierToBase58(rawPostId) : '';
    if (rawPostId && !postId) {
      logger.error('HashtagService: Invalid postId format:', rawPostId);
    }

    return {
      $id: doc.$id as string,
      $ownerId: doc.$ownerId as string,
      $createdAt: doc.$createdAt as number,
      postId: postId || '',
      hashtag
    };
  }

  /**
   * Create a single hashtag document for a post
   */
  async createPostHashtag(postId: string, ownerId: string, hashtag: string): Promise<boolean> {
    // v9: the postHashtag doctype does not exist — a post's single hashtag is
    // written inline at post creation and cannot be added afterwards.
    if (hashtagsAreInline()) {
      logger.warn('createPostHashtag called on an inline-hashtag topology — nothing to write');
      return false;
    }

    // Validate and normalize hashtag
    const normalizedTag = this.normalizeHashtag(hashtag);
    if (!normalizedTag) {
      logger.warn('Invalid hashtag:', hashtag);
      return false;
    }

    try {
      // Check if already exists (unique index on postId + hashtag)
      const existing = await this.getHashtagForPost(postId, normalizedTag);
      if (existing) {
        logger.debug('Hashtag already exists for post:', normalizedTag);
        return true;
      }

      // Create document via state transition
      const result = await stateTransitionService.createDocument(
        this.contractId,
        this.documentType,
        ownerId,
        {
          postId: identifierStringToDocumentBytes(postId),
          hashtag: normalizedTag
        }
      );

      // Invalidate trending cache when new hashtag is created
      this.trendingCacheByWindow.clear();

      return result.success;
    } catch (error) {
      logger.error('Error creating hashtag:', error);
      return false;
    }
  }

  /**
   * Create multiple hashtag documents for a post
   */
  async createPostHashtags(postId: string, ownerId: string, hashtags: string[]): Promise<boolean[]> {
    const results: boolean[] = [];

    // Normalize and deduplicate hashtags
    const uniqueHashtags = Array.from(new Set(
      hashtags
        .map(h => this.normalizeHashtag(h))
        .filter((h): h is string => h !== null)
    ));

    for (const hashtag of uniqueHashtags) {
      const result = await this.createPostHashtag(postId, ownerId, hashtag);
      results.push(result);
    }

    return results;
  }

  /**
   * Get a specific hashtag document for a post
   */
  async getHashtagForPost(postId: string, hashtag: string): Promise<PostHashtagDocument | null> {
    try {
      const sdk = await import('../services/evo-sdk-service').then(m => m.getEvoSdk());
      const normalizedTag = this.normalizeHashtag(hashtag);

      if (!normalizedTag) return null;

      const response = await sdk.documents.query({
        dataContractId: this.contractId,
        documentTypeName: this.documentType,
        where: [
          ['postId', '==', postId],
          ['hashtag', '==', normalizedTag]
        ],
        limit: 1
      });

      const documents = normalizeSDKResponse(response);
      return documents.length > 0 ? this.transformDocument(documents[0]) : null;
    } catch (error) {
      logger.error('Error getting hashtag for post:', error);
      return null;
    }
  }

  /**
   * Get all hashtags for a specific post
   */
  async getHashtagsForPost(postId: string): Promise<PostHashtagDocument[]> {
    try {
      const sdk = await import('../services/evo-sdk-service').then(m => m.getEvoSdk());

      const response = await sdk.documents.query({
        dataContractId: this.contractId,
        documentTypeName: this.documentType,
        where: [
          ['postId', '==', postId],
          ['hashtag', '>', '']  // Range query on string field for ordering
        ],
        orderBy: [['postId', 'asc'], ['hashtag', 'asc']],
        limit: 20
      });

      const documents = normalizeSDKResponse(response);
      return documents.map((doc) => this.transformDocument(doc));
    } catch (error) {
      logger.error('Error getting hashtags for post:', error);
      return [];
    }
  }

  /**
   * Get the count of posts with a specific hashtag via the `byHashtag`
   * count tree (O(1)).
   */
  async getPostCountByHashtag(hashtag: string): Promise<number> {
    try {
      const normalizedTag = this.normalizeHashtag(hashtag);
      if (!normalizedTag) return 0;

      // v9: no postHashtag count tree — count posts on post.tagAndTime instead.
      if (hashtagsAreInline()) {
        const { postService } = await import('./post-service');
        return postService.countPostsByHashtag(normalizedTag);
      }

      const sdk = await import('../services/evo-sdk-service').then(m => m.getEvoSdk());

      return await documentCount(sdk, {
        dataContractId: this.contractId,
        documentTypeName: this.documentType,
        where: [['hashtag', '==', normalizedTag]],
      });
    } catch (error) {
      logger.error('Error getting post count by hashtag:', error);
      return 0;
    }
  }

  /**
   * Get post IDs that have a specific hashtag.
   * Paginates through all results to return complete list.
   * Returns postHashtag documents - caller should fetch actual posts and filter by ownership.
   * A failed read returns `[]` unless `throwOnError` is set.
   */
  async getPostIdsByHashtag(hashtag: string, options: { throwOnError?: boolean } = {}): Promise<PostHashtagDocument[]> {
    try {
      // v9: no postHashtag documents to list — tag pages query post.tagAndTime
      // directly (see postService.getPostsByHashtag / app/hashtag).
      if (hashtagsAreInline()) return [];

      const sdk = await import('../services/evo-sdk-service').then(m => m.getEvoSdk());
      const normalizedTag = this.normalizeHashtag(hashtag);

      if (!normalizedTag) return [];

      const { documents } = await paginateFetchAll(
        sdk,
        () => ({
          dataContractId: this.contractId,
          documentTypeName: this.documentType,
          where: [
            ['hashtag', '==', normalizedTag],
            ['$createdAt', '>', 0]
          ],
          orderBy: [['hashtag', 'asc'], ['$createdAt', 'desc']]
        }),
        (doc) => this.transformDocument(doc)
      );

      return documents;
    } catch (error) {
      logger.error('Error getting posts by hashtag:', error);
      if (options.throwOnError) throw error;
      return [];
    }
  }

  /**
   * Get recent hashtag documents for trending calculation.
   * Paginates through all results to return complete list.
   */
  async getRecentHashtags(hours: number = 24): Promise<PostHashtagDocument[]> {
    try {
      const sdk = await import('../services/evo-sdk-service').then(m => m.getEvoSdk());

      // Calculate timestamp for X hours ago
      const cutoffTime = Date.now() - (hours * 60 * 60 * 1000);

      const { documents } = await paginateFetchAll(
        sdk,
        () => ({
          dataContractId: this.contractId,
          documentTypeName: this.documentType,
          where: [['$createdAt', '>', cutoffTime]],
          orderBy: [['$createdAt', 'desc']]
        }),
        (doc) => this.transformDocument(doc)
      );

      return documents;
    } catch (error) {
      logger.error('Error getting recent hashtags:', error);
      return [];
    }
  }

  /**
   * Get trending hashtags (with caching)
   */
  async getTrendingHashtags(options: {
    timeWindowHours?: number;
    minPosts?: number;
    limit?: number;
    /** `'today'` reads the recent window (v9 `beat.byDayHashtagPost`, v10 `like.byTrendHashtagPost`); default all-time. */
    window?: 'all' | 'today';
  } = {}): Promise<TrendingHashtag[]> {
    const {
      timeWindowHours = 24,
      minPosts = 1,
      limit = 12,
      window = 'all',
    } = options;

    // Check cache (per window)
    const cached = this.trendingCacheByWindow.get(window);
    if (cached && cached.limit >= limit) return cached.hashtags.slice(0, limit);

    // The sidebar and the explore page ask together on first load: one read. A read begun
    // before the rankings were forgotten is not shared with a request made after.
    return this.trendingReads.dedupe(`${this.trendingGeneration}:${window}:${limit}:${minPosts}:${timeWindowHours}`, () =>
      this.readTrendingHashtags({ timeWindowHours, minPosts, limit, window })
    );
  }

  /** Counts {@link forgetTrending} calls: a read caches its ranking only while this is what it was when the read began. */
  private trendingGeneration = 0;

  private trendingReads = new RequestDeduplicator<string, TrendingHashtag[]>(0);

  /** {@link getTrendingHashtags} past its cache. */
  private async readTrendingHashtags({ timeWindowHours, minPosts, limit, window }: {
    timeWindowHours: number;
    minPosts: number;
    limit: number;
    window: 'all' | 'today';
  }): Promise<TrendingHashtag[]> {
    // v9: trending is a PROVED prefix ranked page — groupBy at `hashtag` on
    // `like.byHashtagPost {at: hashtag}` (skipIfAbsent, so only tagged likes
    // exist in the index). NOTE the metric: the count is LIKES ON TAGGED
    // POSTS per tag, not post-count — a ranking of tag engagement rather than
    // tag usage. It rides the TrendingHashtag shape unchanged; consumers that
    // print a unit label gate on `prefixRankingsAvailable()`. Fail-soft: on
    // any error trending degrades to empty.
    const generation = this.trendingGeneration;
    if (prefixRankingsAvailable()) {
      try {
        const { topHashtagsByLikes } = await import('./ranked-likes');
        const ranked = await topHashtagsByLikes(limit, window);
        // v21: a ban refuses new posts only, so a banned tag keeps the likes it had and stays in
        // the ranking; it is left out here. A failed read of the table lists the ranking as it is.
        const banned = await this.bannedAmongRanked(ranked.map((entry) => entry.key));
        const trending: TrendingHashtag[] = ranked
          .filter((entry) => entry.count >= minPosts && !banned.has(entry.key))
          .map((entry) => ({ hashtag: entry.key, postCount: entry.count }));
        // Forgotten while this read was under way: its bans may predate the change, so it is not kept.
        if (generation === this.trendingGeneration) this.trendingCacheByWindow.set(window, { limit, hashtags: trending });
        return trending.slice(0, limit);
      } catch (error) {
        logger.error('Error fetching proved trending hashtags:', error);
        return [];
      }
    }

    try {
      // Fetch recent hashtag documents
      const recentHashtags = await this.getRecentHashtags(timeWindowHours);

      // Group by hashtag and count
      const hashtagCounts = new Map<string, number>();
      for (const doc of recentHashtags) {
        const count = hashtagCounts.get(doc.hashtag) || 0;
        hashtagCounts.set(doc.hashtag, count + 1);
      }

      // Convert to array and filter by minimum posts
      const trending: TrendingHashtag[] = [];
      hashtagCounts.forEach((postCount, hashtag) => {
        if (postCount >= minPosts) {
          trending.push({ hashtag, postCount });
        }
      });

      // Sort by post count descending
      trending.sort((a, b) => b.postCount - a.postCount);

      // Cache the full result (the v2 postHashtag count is all-time by construction)
      this.trendingCacheByWindow.set('all', { limit: Infinity, hashtags: trending });

      return trending.slice(0, limit);
    } catch (error) {
      logger.error('Error calculating trending hashtags:', error);
      return [];
    }
  }

  /**
   * Forgets the cached rankings, so the next read applies the bans as they now
   * stand: a ranking cached before a ban would otherwise list the tag until it
   * expires, and a read still under way is not cached when it finishes.
   * Called in the session that placed or lifted the ban; every other session
   * catches up when its own cache expires, within five minutes.
   */
  forgetTrending(): void {
    this.trendingGeneration += 1;
    this.trendingCacheByWindow.clear();
  }

  /** The tags of a ranking the moderators have banned (social v21); empty where no table is kept or it cannot be read. */
  private async bannedAmongRanked(tags: string[]): Promise<ReadonlySet<string>> {
    if (!tagsCanBeBanned() || tags.length === 0) return new Set();
    try {
      const { bannedAmong } = await import('./banned-tag-service');
      return new Set((await bannedAmong(tags)).map((row) => row.tag));
    } catch (error) {
      logger.warn('Could not read the banned tags; trending is listed unfiltered', error);
      return new Set();
    }
  }

  /**
   * Normalize hashtag: lowercase, strip #, validate pattern
   */
  private normalizeHashtag(hashtag: string): string | null {
    if (!hashtag) return null;

    // Remove # prefix if present
    let normalized = hashtag.startsWith('#') ? hashtag.slice(1) : hashtag;

    // Convert to lowercase
    normalized = normalized.toLowerCase();

    // Validate pattern: ^[a-z0-9_]{1,63}$ (max 63 chars for indexed properties)
    if (!/^[a-z0-9_]{1,63}$/.test(normalized)) {
      return null;
    }

    return normalized;
  }
}

// Singleton instance
export const hashtagService = new HashtagService();
