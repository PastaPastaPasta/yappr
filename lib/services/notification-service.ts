import { logger } from '@/lib/logger';
import { queryDocumentBundle } from './document-query-bundle';
import { getEvoSdk } from './evo-sdk-service';
import { loadIdentityBatch } from './identity-batch';
import { identifierToBase58, queryDocuments, QueryDocumentsOptions } from './sdk-helpers';
import { YAPPR_CONTRACT_ID, blogIsAvailable, blogIsV2, storefrontIsAvailable, storefrontIsV6 } from '../constants';
import { Notification, User, Post, StoreNotificationDetail, StoreNotificationType } from '../../types';
import { truncateId } from '../utils';
import { isBlogPostTombstone, isPublishedBlogPost } from '../blog/content-utils';
import { privateFeedClientSupported, likesAreIndexOnly, likeNotificationsAreTimeless, likeNotificationsPinTarget, likeSurfacesAreSplit, likeIndexFor, mentionDocTypes, mentionsAreInline, notificationWindowFor, notificationsAreWindowed, replyLinkage, repostsAreQuotes, type TargetKind } from '../contract-topology';
import { withoutHiddenTombstones } from '../feed/hidden-tombstones';
import { dropsHidden, isHiddenItem, withoutHiddenItems } from '../moderation-view';
import { quoteNotificationType, quotedTargetIdOf } from '../feed/quote-reposts';
import { readNotificationWindowDocuments, type NotificationWindowCursor, type WindowRead, type WindowSession } from './notification-windows';
import { mentionsOfUserQuery } from './mention-service';
import { readScoped, scopedKey, writeScoped } from '../storage-scope';
import { applyLikeObservations, parseLikeSnapshot, targetsToRead, type KindObservation, type LikeBatch } from '../like-notification-snapshot';
import { diffAccess, newestPerOwner, ownersToCheck, parseAccessSnapshot } from '../private-feed/access-snapshot';

// Constants for notification queries
/** Likers of an aggregated like whose profiles are loaded; the rest are known by id only (for the block filter). */
const LIKER_PROFILES = 10;

const NOTIFICATION_QUERY_LIMIT = 100;
const INITIAL_FETCH_DAYS = 7;
const INITIAL_FETCH_MS = INITIAL_FETCH_DAYS * 24 * 60 * 60 * 1000;

/**
 * Private feed notification types
 */
type PrivateFeedNotificationType = 'privateFeedRequest' | 'privateFeedApproved' | 'privateFeedRevoked';

/**
 * Engagement notification types. `quote` is v10 only: a quote with text of the
 * user's post or reply (a bare quote is a v10 repost, and notifies as one).
 */
type EngagementNotificationType = 'like' | 'repost' | 'quote' | 'reply';

/**
 * Blog notification types. `blogPost` is "a blog you follow published";
 * `blogComment` is "someone commented on your post" — the v2 contract's
 * `postOwnerAndTime` index, which does not exist on v1.
 */
type BlogNotificationType = 'blogPost' | 'blogComment';

/**
 * Raw notification data before enrichment
 */
interface RawNotification {
  id: string;
  type: 'follow' | 'mention' | PrivateFeedNotificationType | EngagementNotificationType | BlogNotificationType | StoreNotificationType;
  fromUserId: string;
  postId?: string;
  /**
   * The kind of the recipient's OWN content that was engaged with — a post or a
   * reply. Drives the notification wording, so it describes the *target*, not the
   * engagement: for a reply notification it is the kind of the thing replied to.
   * Left undefined on v2, where the doctypes are polymorphic and the two are
   * indistinguishable.
   */
  targetKind?: TargetKind;
  parentId?: string; // For reply notifications: the ID of the post/reply being replied to
  rootPostId?: string; // v9 reply notifications: the thread root, which is where the link goes
  replyContent?: string; // For reply (and v10 reply-mention) notifications: pre-fetched content to avoid re-querying
  sensitive?: boolean; // With replyContent: the pre-fetched reply's own sensitive flag
  blogId?: string;
  blogPostTitle?: string;
  blogPostSlug?: string;
  /** blogComment only: the comment text, shown instead of the post title. */
  blogCommentContent?: string;
  /** v11 aggregated like: how many new likers the notification stands for (`fromUserId` is the first). */
  likerCount?: number;
  /** v11 aggregated like: the new likers read so far (some of `likerCount`), for the block filter. */
  likers?: string[];
  /**
   * v11 like: `createdAt` is when this device noticed the likes, not an
   * on-chain time, so it never moves the poll watermark and is not shown.
   */
  timeless?: boolean;
  /** Store notifications: what the order or review is about (store-notification-service). */
  store?: StoreNotificationDetail;
  createdAt: number;
}

/** localStorage key (deployment-scoped) of a user's timeless-like snapshot on this device. */
const likeSnapshotKey = (userId: string) => `yappr_like_notifications:${userId}`;

/** localStorage key (deployment-scoped) of the private feeds a user could read at the last look on this device. */
const accessSnapshotKey = (userId: string) => `yappr_pf_access:${userId}`;

/**
 * What a reply was a reply TO — which is what the notification's wording is
 * about, not the reply itself. A nested reply names the reply it answers; a
 * top-level one answers the thread's root post. Unknowable on v2, where a reply
 * has one polymorphic parent id and no root link.
 */
function repliedToKind(reply: { rootPostId?: string; replyToReplyId?: string }): TargetKind | undefined {
  if (!reply.rootPostId) return undefined;
  return reply.replyToReplyId ? 'reply' : 'post';
}

/**
 * A permanent `[recipient, $createdAt]` source's events since the watermark,
 * newest first: a source with more than a page of them keeps its most recent
 * ones, and every sibling walks the same direction, as a composite requires.
 */
function recentQuery(userId: string, sinceTimestamp: number, documentTypeName: string, ownerField: string): QueryDocumentsOptions {
  return {
    dataContractId: YAPPR_CONTRACT_ID, documentTypeName,
    where: [[ownerField, '==', userId], ['$createdAt', '>', sinceTimestamp]],
    orderBy: [[ownerField, 'asc'], ['$createdAt', 'desc']], limit: NOTIFICATION_QUERY_LIMIT,
  };
}

/** {@link recentQuery} for a {@link mentionDocTypes} type: the documents mentioning the user ({@link mentionsOfUserQuery}). */
function recentMentionsQuery(userId: string, sinceTimestamp: number, documentTypeName: string): QueryDocumentsOptions {
  return {
    dataContractId: YAPPR_CONTRACT_ID, documentTypeName,
    ...mentionsOfUserQuery(userId, sinceTimestamp, 'desc'), limit: NOTIFICATION_QUERY_LIMIT,
  };
}

type Documents = Record<string, unknown>[];

/** A notification bundle's results, cut back into its permanent sources. */
interface PermanentSourceResults {
  follows: Documents;
  /** One per mention doctype (`mentionDocTypes`). */
  mentions: Documents[];
  followRequests: Documents;
  /** One per bundled like kind. */
  likes: Documents[];
  /** Whatever the caller bundled after the permanent sources. */
  rest: Documents[];
}

/**
 * Result of notification queries
 */
export interface NotificationResult {
  notifications: Notification[];
  /**
   * The poll watermark. It does not move past `sinceTimestamp` when a source
   * failed (`failure`): the next poll reads that source's window again,
   * rather than skipping whatever it missed.
   */
  latestTimestamp: number;
  /**
   * Set when a notification window had more pages than one poll reads: pass
   * it to the next `pollNewNotifications` (whose `sinceTimestamp` is then this
   * result's `latestTimestamp`, held for it) to continue those windows. Keep
   * it with `latestTimestamp`, and only when the notifications are kept too.
   */
  windowCursor?: NotificationWindowCursor;
  /**
   * Set when a source read failed (each source still fails soft to no
   * notifications): one of the errors. With nothing in `notifications`,
   * "no notifications" is then unknown, not an answer.
   */
  failure?: unknown;
}

/** What a fetch logs for each failed source. */
const FOLLOWS_FAILED = 'Error fetching new followers:';
const MENTIONS_FAILED = 'Error fetching new mentions:';
const REQUESTS_FAILED = 'Error fetching private feed request notifications:';
const LIKES_FAILED = 'Error fetching like notifications:';
const REPOSTS_FAILED = 'Error fetching repost notifications:';
const REPLIES_FAILED = 'Error fetching reply notifications:';

/**
 * One fetch's failed source reads. The sources (`get*Notifications`) throw
 * when a read fails; the fetch takes that source as no notifications,
 * carries on, and then reports a failure and keeps its watermark. Kept per
 * fetch, so a fetch running at the same time (another account's poll) never
 * makes this one look failed, or the other way round.
 *
 * A windowed source ({@link windowedSource}) also limits how far the
 * watermark moves, and may leave windows to continue next poll: neither
 * counts unless the whole source answered.
 */
class SourceFailures {
  private count = 0;
  private last: unknown = undefined;
  private limit = Infinity;
  private readonly passes: WindowRead['passes'] = [];

  /** `resume`: the cursor of the previous fetch's result, to continue its windows. */
  constructor(private readonly resume: NotificationWindowCursor = []) {}

  /** How far the watermark may move (Infinity when no source limits it). */
  get watermarkLimit(): number {
    return this.limit;
  }

  /** The windows to continue next poll, or undefined when none. */
  get windowCursor(): NotificationWindowCursor | undefined {
    return this.passes.length > 0 ? this.passes : undefined;
  }

  /**
   * A source that reads notification windows: as {@link source}, and when it
   * answers, its window reads limit the watermark and leave their passes for
   * the next poll. A source that failed leaves nothing: its windows start over.
   */
  async windowedSource(message: string, read: (session: WindowSession) => Promise<RawNotification[]>): Promise<RawNotification[]> {
    const reads: WindowRead[] = [];
    try {
      const notifications = await read({ resume: this.resume, report: (windowRead) => { reads.push(windowRead); } });
      for (const windowRead of reads) {
        this.limit = Math.min(this.limit, windowRead.watermarkLimit);
        this.passes.push(...windowRead.passes);
      }
      return notifications;
    } catch (error) {
      logger.error(message, error);
      this.tolerated(error);
      return [];
    }
  }

  /** A read that failed and answered nothing (a bundle member `queryDocumentBundle` tolerated and logged). */
  readonly tolerated = (error: unknown): void => {
    this.count++;
    this.last = error;
  };

  /** The source's notifications, or none (logged and counted) when it failed. */
  async source(message: string, read: Promise<RawNotification[]>): Promise<RawNotification[]> {
    try {
      return await read;
    } catch (error) {
      logger.error(message, error);
      this.tolerated(error);
      return [];
    }
  }

  /** One of the errors, or undefined when every read answered. */
  get failure(): unknown {
    if (this.count === 0) return undefined;
    return this.last ?? new Error('A notification source failed');
  }
}

/**
 * Service for fetching and transforming notifications.
 * Notifications are derived from existing documents (follows, mentions).
 * No separate notification documents are created.
 *
 * Each source (`get*Notifications`) rejects when its read fails, rather than
 * answering "none": the fetch must know, or its watermark would move past
 * what the source missed ({@link SourceFailures}).
 */
class NotificationService {
  /**
   * Per user, the timeless like batches a completed fetch of this session
   * already returned (marked only once the fetch resolved, so a failed one
   * loses nothing). An initial fetch clears it, since its result replaces the
   * list. Batches another tab created reach this one through the shared
   * snapshot on its next poll.
   */
  private deliveredLikeBatches = new Map<string, Set<string>>();

  /**
   * Get new followers since timestamp
   * Uses the followers index: [followingId, $createdAt]
   */
  async getNewFollowers(userId: string, sinceTimestamp: number, preloaded?: Record<string, unknown>[]): Promise<RawNotification[]> {
    const sdk = await getEvoSdk();

    const documents = preloaded ?? await queryDocuments(sdk, {
      dataContractId: YAPPR_CONTRACT_ID,
      documentTypeName: 'follow',
      where: [
        ['followingId', '==', userId],
        ['$createdAt', '>', sinceTimestamp]
      ],
      orderBy: [['followingId', 'asc'], ['$createdAt', 'desc']],
      limit: NOTIFICATION_QUERY_LIMIT
    });

    return documents.map((doc) => ({
      id: doc.$id as string,
      type: 'follow' as const,
      fromUserId: doc.$ownerId as string, // The follower
      createdAt: doc.$createdAt as number
    }));
  }

  /**
   * Get private feed request notifications since timestamp
   *
   * BUG-008 Fix: Changed from querying 'notification' documents to querying 'followRequest' documents directly.
   *
   * The previous implementation tried to query notification documents owned by the recipient,
   * but notification documents could never be created because you can't create documents
   * owned by another identity (the requester can't sign a doc owned by the feed owner).
   *
   * This fix follows the same pattern as getNewFollowers() - query the source documents directly.
   * Uses the followRequest target index: [targetId, $createdAt]
   */
  async getPrivateFeedNotifications(userId: string, sinceTimestamp: number, preloaded?: Record<string, unknown>[]): Promise<RawNotification[]> {
    const sdk = await getEvoSdk();

    // Query followRequest documents where this user is the target (feed owner)
    // This discovers incoming private feed access requests
    const documents = preloaded ?? await queryDocuments(sdk, {
      dataContractId: YAPPR_CONTRACT_ID,
      documentTypeName: 'followRequest',
      where: [
        ['targetId', '==', userId],
        ['$createdAt', '>', sinceTimestamp]
      ],
      orderBy: [['targetId', 'asc'], ['$createdAt', 'desc']],
      limit: NOTIFICATION_QUERY_LIMIT
    });

    return documents.map((doc) => ({
      id: doc.$id as string,
      type: 'privateFeedRequest' as const,
      fromUserId: doc.$ownerId as string, // The requester
      createdAt: doc.$createdAt as number
    }));
  }

  /**
   * Private-feed approvals and removals (R-S14): the feeds this user can read,
   * from the recipient-first grant index, diffed against this device's last
   * look (lib/private-feed/access-snapshot.ts). Timeless: the time is when
   * this device noticed, so it never moves the poll watermark. A snapshot
   * that does not persist yields nothing, or every poll would repeat it.
   */
  async getPrivateFeedAccessNotifications(userId: string): Promise<RawNotification[]> {
    if (!privateFeedClientSupported()) return [];
    const { fetchGrantsHeldBy, grantIsRevoked } = await import('./private-feed-reads');
    const grants = await fetchGrantsHeldBy(userId);
    const key = accessSnapshotKey(userId);
    const previous = parseAccessSnapshot(readScoped(key));
    const newest = newestPerOwner(grants.map((grant) => ({ ownerId: grant.ownerId, feed: grant.feed, grantId: grant.$id })));
    const now = Date.now();
    // A removal keeps its grant: it shows as a rekey of the grant's leaf, read per owner only when due.
    const byOwner = new Map(grants.map((grant) => [grant.$id, grant]));
    const checks = await Promise.all(ownersToCheck(previous, newest, now).map(async (ownerId) => {
      const grant = byOwner.get(newest.get(ownerId)?.grantId ?? '');
      return [ownerId, grant ? await grantIsRevoked(grant) : false] as const;
    }));
    const diff = diffAccess(previous, newest, new Map(checks), now);
    if (!writeScoped(key, JSON.stringify(diff.snapshot))) return [];
    return [
      ...diff.approved.map(({ ownerId, grantId }) => ({ id: `pf-approved:${ownerId}:${grantId}`, type: 'privateFeedApproved' as const, fromUserId: ownerId, createdAt: now, timeless: true })),
      ...diff.removed.map((ownerId) => ({ id: `pf-removed:${ownerId}:${now}`, type: 'privateFeedRevoked' as const, fromUserId: ownerId, createdAt: now, timeless: true })),
    ];
  }

  /**
   * Get likes on the user's content since timestamp (for notification queries).
   *
   * On v2 one `like` doctype holds likes of posts AND of replies, so one query is
   * the complete answer. The v9 topology splits reply likes off into `likeReply`,
   * which is a second owner-index to read and merge — and the merge must NOT run
   * on v2, where it would return the same documents twice. On v10 neither kind
   * rides the bundle: each is a fan-out over the user's recent posts or replies
   * (see `likeService.getLikesOnMyPosts`), so `preloaded` is absent.
   */
  async getLikeNotifications(userId: string, sinceTimestamp: number, preloaded?: Record<string, unknown>[][]): Promise<RawNotification[]> {
    if (likeNotificationsAreTimeless()) return this.getTimelessLikeNotifications(userId);
    const { likeService } = await import('./like-service');
    const since = new Date(sinceTimestamp);
    const kinds: TargetKind[] = likeSurfacesAreSplit() ? ['post', 'reply'] : ['post'];

    const perKind = await Promise.all(
      kinds.map((kind, index) => likeService.getLikesOnMyPosts(userId, since, kind, preloaded?.[index]))
    );

    // indexOnly likes have no stable `$id` — the create-time id and the ids
    // synthesized by queries differ — so read-state keys on (owner, target)
    // plus the like's consensus timestamp. The timestamp matters: read-state
    // persists across sessions, and without it an unlike→re-like would reuse
    // the old id and arrive permanently marked as read.
    const likeNotificationId = (like: { $id: string; $ownerId: string; $createdAt: number; postId: string; targetKind: TargetKind }) =>
      likesAreIndexOnly()
        ? `like-${like.targetKind}-${like.$ownerId}:${like.postId}:${like.$createdAt}`
        : `like-${like.$id}`;

    return perKind
      .flat()
      .map(like => ({
        id: likeNotificationId(like),
        type: 'like' as const,
        fromUserId: like.$ownerId,
        postId: like.postId,
        targetKind: like.targetKind,
        createdAt: like.$createdAt
      }));
  }

  /**
   * v11, v12: no like index keeps a like's time, so new likes are found by
   * diffing ({@link diffLikeSnapshot}). Returns the retained batches no completed
   * fetch of this session has returned yet.
   */
  private async getTimelessLikeNotifications(userId: string): Promise<RawNotification[]> {
    try {
      const batches = await this.diffLikeSnapshot(userId);
      const delivered = this.deliveredLikeBatches.get(userId);
      return batches
        .filter((batch) => !delivered?.has(batch.id))
        .map((batch): RawNotification => ({
          id: batch.id,
          type: 'like',
          fromUserId: batch.likers[0],
          postId: batch.targetId,
          targetKind: batch.kind,
          likerCount: batch.total,
          likers: batch.likers,
          timeless: true,
          createdAt: batch.firstSeenMs,
        }));
    } catch (error) {
      logger.error('Error fetching like notifications:', error);
      return [];
    }
  }

  /**
   * One poll of the v11/v12 like diff. Per kind: the like counts of the
   * user's recent posts or replies (one composite, as on v10), then the likers
   * of every target whose count moved (`likeService.getLikersOf`: one
   * author-pinned read on v11, one `byPost`/`byReply` read per moved target on
   * v12, where the author index is a counter), folded into
   * this device's snapshot (lib/like-notification-snapshot.ts). A kind whose
   * reads fail is skipped and retried next poll.
   *
   * Read, diff and write run under a Web Lock per user, so two tabs never
   * diff the same snapshot. Without Web Locks, a snapshot another tab saved
   * meanwhile wins and this poll's diff is dropped (the next poll redoes it).
   * A snapshot that did not persist (quota, blocked storage) yields no new
   * batch, or every poll would announce the same likers again under a new id.
   * Resolves to the batches the stored snapshot retains.
   */
  private async diffLikeSnapshot(userId: string): Promise<LikeBatch[]> {
    const key = likeSnapshotKey(userId);
    const run = async (): Promise<LikeBatch[]> => {
      const { likeService } = await import('./like-service');
      const kinds: TargetKind[] = likeSurfacesAreSplit() ? ['post', 'reply'] : ['post'];
      const raw = readScoped(key);
      const previous = parseLikeSnapshot(raw);

      const observed = (await Promise.all(kinds.map(async (kind): Promise<KindObservation[]> => {
        try {
          const targets = await likeService.getRecentTargetLikeCounts(userId, kind);
          const toRead = targetsToRead(previous, kind, targets);
          const likers = toRead.length > 0 ? await likeService.getLikersOf(userId, toRead, kind) : new Map<string, { likers: string[]; complete: boolean }>();
          return [{ kind, targets, likers }];
        } catch (error) {
          logger.warn(`Like notifications: reading ${kind} likes failed, retrying next poll:`, error);
          return [];
        }
      }))).flat();

      const { snapshot } = applyLikeObservations(previous, observed, { selfId: userId, nowMs: Date.now() });
      const current = readScoped(key);
      if (current !== raw) return parseLikeSnapshot(current)?.batches ?? [];
      if (!writeScoped(key, JSON.stringify(snapshot))) {
        logger.warn('Like notifications: the snapshot could not be saved; no new like is announced until it can');
        return previous?.batches ?? [];
      }
      return snapshot.batches;
    };
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    if (!locks) return run();
    // Never wait on another tab: one that hangs (throttled in the background)
    // would stall this tab's whole poll. Whoever holds the lock diffs; this tab
    // shows what is stored.
    return locks.request(scopedKey(`yappr-like-snapshot:${userId}`), { ifAvailable: true }, (lock) =>
      lock ? run() : Promise.resolve(parseLikeSnapshot(readScoped(key))?.batches ?? []));
  }

  /**
   * Get reposts of user's posts since timestamp (for notification queries).
   * Uses the postOwnerReposts index via repostService.getRepostsOfMyPosts().
   * On v10 reposts are quote posts: see {@link getQuoteNotifications}.
   */
  async getRepostNotifications(userId: string, sinceTimestamp: number, preloaded?: Record<string, unknown>[], windows?: WindowSession): Promise<RawNotification[]> {
    if (repostsAreQuotes()) return this.getQuoteNotifications(userId, sinceTimestamp, preloaded, windows);
    const { repostService } = await import('./repost-service');
    const reposts = await repostService.getRepostsOfMyPosts(userId, new Date(sinceTimestamp), preloaded);

    return reposts
      .map(repost => ({
        id: `repost-${repost.$id}`,
        type: 'repost' as const,
        fromUserId: repost.$ownerId,
        postId: repost.postId,
        createdAt: repost.$createdAt
      }));
  }

  /**
   * v10: reposts AND quotes of the user's posts and replies, since timestamp.
   * Both are `post` documents naming the user in `quotedPostOwnerId` (bound by
   * consensus to the quoted document's owner), read off the current and the
   * previous `post.quotedPostOwnerRecent [$createdAt, quotedPostOwnerId]` window and
   * since-filtered client-side (see readNotificationWindow). A bare quote
   * notifies as `repost` and links to the reposted post or reply; a quote with
   * text notifies as `quote` and links to the quote. The window reads continue
   * the passes of `windows` and report to it (see WindowSession).
   */
  async getQuoteNotifications(userId: string, sinceTimestamp: number, preloaded?: Record<string, unknown>[], windows?: WindowSession): Promise<RawNotification[]> {
    // Quote notifications exist only where reposts are quotes (v10), which
    // always reads the quote windows.
    const window = notificationWindowFor('quote');
    if (!window && !preloaded) return [];
    const documents = preloaded ?? (window ? await readNotificationWindowDocuments(window, userId, sinceTimestamp, windows) : []);
    const { transformRawPost } = await import('../feed/transform-raw-post');
    // The quote windows are not laned (v18): a hidden quote is dropped here.
    return withoutHiddenItems(documents.map((doc) => transformRawPost(doc))).flatMap((post): RawNotification[] => {
      const targetId = quotedTargetIdOf(post);
      if (!targetId) return [];
      const type = quoteNotificationType(post);
      return [{
        id: `${type}-${post.id}`,
        type,
        fromUserId: post.author.id,
        postId: type === 'repost' ? targetId : post.id,
        targetKind: post.quotedReplyId ? 'reply' : 'post',
        createdAt: post.createdAt.getTime(),
      }];
    });
  }

  /**
   * Get replies to user's content since timestamp (for notification queries).
   * Uses the parentOwnerAndTime index (v10: the parentOwnerRecent window; v14:
   * that window and rootOwnerRecent, each reply once) via
   * replyService.getRepliesToMyContent(). "Replied to your post" or "your
   * reply" follows from the reply's own linkage ({@link repliedToKind}).
   */
  async getReplyNotifications(userId: string, sinceTimestamp: number, preloaded?: Record<string, unknown>[], windows?: WindowSession): Promise<RawNotification[]> {
    const { replyService } = await import('./reply-service');
    const replies = await replyService.getRepliesToMyContent(userId, new Date(sinceTimestamp), preloaded, windows);

    // v11: a tombstoned reply keeps its parent linkage, so it stays in the
    // window; its author deleted it, and there is nothing to announce.
    // v18: the reply windows are not laned either, so a hidden reply is dropped too.
    return withoutHiddenItems(withoutHiddenTombstones(replies))
      .map(reply => ({
        id: `reply-${reply.id}`,
        type: 'reply' as const,
        fromUserId: reply.author.id,
        postId: reply.id, // The reply itself
        targetKind: repliedToKind(reply),
        parentId: reply.parentId, // The post/reply that was replied to (for navigation)
        // v9: the reply names its thread root, so the link can go straight to
        // the thread instead of to whatever intermediate reply it answers.
        rootPostId: reply.rootPostId,
        replyContent: reply.content, // Pre-fetched content to avoid re-querying
        sensitive: reply.sensitive,
        createdAt: reply.createdAt.getTime()
      }));
  }

  /**
   * Get new mentions since timestamp, off `mentionedUserAndTime`
   * ({@link mentionsOfUserQuery}): `postMention`'s on v2/v9, the mentioning
   * posts' and replies' own on v10 ({@link getMentioningPostNotifications}).
   * `preloaded` holds one result per doctype of {@link mentionDocTypes}, in
   * its order.
   */
  async getNewMentions(userId: string, sinceTimestamp: number, preloaded?: Record<string, unknown>[][]): Promise<RawNotification[]> {
    if (mentionsAreInline()) return this.getMentioningPostNotifications(userId, sinceTimestamp, preloaded);
    const sdk = await getEvoSdk();

    const documents = preloaded?.[0] ?? await queryDocuments(sdk, recentMentionsQuery(userId, sinceTimestamp, 'postMention'));

    return documents.map((doc) => {
      const postId = doc.postId ? identifierToBase58(doc.postId) : undefined;

      return {
        id: doc.$id as string,
        type: 'mention' as const,
        fromUserId: doc.$ownerId as string, // The post author who mentioned the user
        postId: postId || undefined,
        createdAt: doc.$createdAt as number
      };
    });
  }

  /**
   * v10: posts and replies naming the user, since timestamp (v15: the user is
   * one element of `mentionedUserIds`, so a post naming several people
   * notifies each of them once). The document IS the mention (only its author
   * can write it), so its id, author and exact `$createdAt` are the
   * notification's. A mentioning reply carries its thread linkage and
   * content, so the notification links to the reply itself (shown with its
   * thread root) without a re-read.
   */
  private async getMentioningPostNotifications(userId: string, sinceTimestamp: number, preloaded?: Record<string, unknown>[][]): Promise<RawNotification[]> {
    const [posts, replies] = preloaded ?? await Promise.all(mentionDocTypes().map(async (docType) =>
      queryDocuments(await getEvoSdk(), recentMentionsQuery(userId, sinceTimestamp, docType))));
    const fromPosts = (posts ?? []).flatMap((doc): RawNotification[] => typeof doc.$id === 'string' && typeof doc.$ownerId === 'string'
      ? [{ id: `mention-${doc.$id}`, type: 'mention', fromUserId: doc.$ownerId, postId: doc.$id, createdAt: Number(doc.$createdAt) }]
      : []);
    if (!replies || replies.length === 0) return fromPosts;
    const { replyService } = await import('./reply-service');
    const fromReplies = replies.flatMap((doc): RawNotification[] => {
      if (typeof doc.$id !== 'string' || typeof doc.$ownerId !== 'string') return [];
      const reply = replyService.fromDocument(doc);
      return [{
        id: `mention-${reply.id}`,
        type: 'mention',
        fromUserId: reply.author.id,
        postId: reply.id,
        parentId: reply.parentId,
        rootPostId: reply.rootPostId,
        replyContent: reply.content,
        sensitive: reply.sensitive,
        createdAt: reply.createdAt.getTime(),
      }];
    });
    return [...fromPosts, ...fromReplies];
  }

  /**
   * Get blog post notifications for blogs the user follows.
   * Queries followed blogs, then fetches recent posts from each. A blog whose
   * posts could not be read contributes none and is reported to
   * `onBlogReadFailure`; the rest still notify.
   */
  async getBlogPostNotifications(userId: string, sinceTimestamp: number, onBlogReadFailure?: (error: unknown) => void): Promise<RawNotification[]> {
    if (!blogIsAvailable()) return [];
    const { blogFollowService } = await import('./blog-follow-service');
    const { blogPostService } = await import('./blog-post-service');

    const followedBlogIds = await blogFollowService.getFollowedBlogIds(userId);
    if (followedBlogIds.length === 0) return [];

    const pages = await blogPostService.getPostsByBlogs(followedBlogIds, 10, onBlogReadFailure);
    return Array.from(pages.entries()).flatMap(([blogId, posts]) => posts
      // A draft is not a new post for the blog's followers.
      .filter(post => post.createdAt.getTime() > sinceTimestamp && isPublishedBlogPost(post))
      .map(post => ({
        id: `blogPost-${post.id}`, type: 'blogPost' as const, fromUserId: post.ownerId,
        postId: post.id, blogId, blogPostTitle: post.title, blogPostSlug: post.slug,
        createdAt: post.createdAt.getTime(),
      })));
  }

  /**
   * Comments other people left on the user's own blog posts — one page of the
   * v2 `postOwnerAndTime` index plus one by-id fetch for the posts they name
   * (needed for the link and the title). On v1 the index does not exist and the
   * source is empty.
   */
  async getBlogCommentNotifications(userId: string, sinceTimestamp: number): Promise<RawNotification[]> {
    if (!blogIsAvailable() || !blogIsV2()) return [];
    const { blogCommentService } = await import('./blog-comment-service');
    const { blogPostService } = await import('./blog-post-service');

    // Blog v10's comment index is not laned: a hidden comment is dropped here.
    const comments = withoutHiddenItems(await blogCommentService.getCommentsOnMyPosts(userId, sinceTimestamp, NOTIFICATION_QUERY_LIMIT), 'blog');
    if (comments.length === 0) return [];

    const posts = new Map(
      (await blogPostService.getMany(Array.from(new Set(comments.map(c => c.blogPostId)))))
        .map(post => [post.id, post])
    );
    return comments.flatMap(comment => {
      const post = posts.get(comment.blogPostId);
      // The index key is the post's own `$ownerId` (consensus-bound
      // `blogPostOwnerId` up to v5, derived through `blogPostId` from v6),
      // so a row on this index is by construction a comment on this user's
      // post — this drops only rows whose post did not come back (a read
      // failure), since there is no title or link to render without it, and
      // rows on a post its author has since deleted (a v7 tombstone).
      if (!post || isBlogPostTombstone(post) || isHiddenItem(post, 'blog')) return [];
      return [{
        id: `blogComment-${comment.id}`, type: 'blogComment' as const, fromUserId: comment.ownerId,
        postId: post.id, blogId: post.blogId, blogPostTitle: post.title, blogPostSlug: post.slug,
        blogCommentContent: comment.content, createdAt: comment.createdAt.getTime(),
      }];
    });
  }

  /**
   * Storefront events: new orders and reviews for a seller, status changes on
   * a buyer's orders (lib/services/store-notification-service.ts). A failed
   * read is reported to `onFailure`; the rest still notify.
   */
  async getStoreNotifications(userId: string, sinceTimestamp: number, onFailure: (error: unknown) => void): Promise<RawNotification[]> {
    // Before v6 there is no buyer feed: nothing to read, and no reason to load the storefront services.
    if (!storefrontIsAvailable() || !storefrontIsV6()) return [];
    const { storeNotificationService } = await import('./store-notification-service');
    return storeNotificationService.getNotifications(userId, sinceTimestamp, onFailure);
  }

  /**
   * Enrich raw notifications with user profiles and post data.
   * Uses Promise.allSettled for fault tolerance - partial failures don't block other notifications.
   */
  private async enrichNotifications(
    rawNotifications: RawNotification[],
    readIds: Set<string>
  ): Promise<Notification[]> {
    if (rawNotifications.length === 0) return [];

    // Collect unique user IDs (the first few likers of an aggregated like, any
    // of whom may be shown after a block) and post IDs
    const userIds = Array.from(new Set(rawNotifications.flatMap(n => n.likers?.slice(0, LIKER_PROFILES) ?? [n.fromUserId])));
    const postIds = Array.from(new Set(
      rawNotifications.flatMap(n => (
        n.postId && n.type !== 'blogPost' && n.type !== 'blogComment' && n.replyContent === undefined ? [n.postId] : []
      ))
    ));

    // Batch fetch all required data in parallel with fault tolerance
    const results = await Promise.allSettled([
      loadIdentityBatch(userIds),
      postIds.length > 0 ? this.fetchPostsByIds(postIds) : Promise.resolve(new Map<string, Post>())
    ]);

    // Extract results with fallbacks for failures
    const { usernames: usernameMap, profiles, avatars: avatarUrls } = results[0].status === 'fulfilled'
      ? results[0].value
      : { usernames: new Map<string, string | null>(), profiles: [], avatars: new Map<string, string>() };
    const posts = results[1].status === 'fulfilled'
      ? results[1].value
      : new Map<string, Post>();

    // Log any enrichment failures for debugging
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        const fetchTypes = ['identities', 'posts'];
        logger.error(`Failed to fetch ${fetchTypes[index]} for notification enrichment:`, result.reason);
      }
    });

    const { unifiedProfileService } = await import('./unified-profile-service');

    const userOf = (id: string): User => {
      const profile = profiles.find((p: { $ownerId: string }) => p.$ownerId === id);
      const username = usernameMap.get(id);
      return {
        id,
        username: username || '',
        displayName: profile?.displayName || username || this.truncateId(id),
        avatar: avatarUrls.get(id) || unifiedProfileService.getDefaultAvatarUrl(id),
        bio: profile?.bio,
        followers: 0,
        following: 0,
        joinedAt: new Date()
      };
    };

    // Transform to Notification type
    return rawNotifications.map(raw => {
      const user = userOf(raw.fromUserId);

      // For reply notifications (and v10 mentions made in a reply), use
      // pre-fetched data and ensure parentId is set for navigation
      let post: Post | undefined;
      if ((raw.type === 'reply' || raw.type === 'mention') && raw.replyContent !== undefined) {
        // Use pre-fetched reply data directly - more reliable than re-querying
        post = {
          id: raw.postId || '',
          targetKind: 'reply',
          author: user, // The reply author is the notification sender
          content: raw.replyContent,
          createdAt: new Date(raw.createdAt),
          likes: 0,
          reposts: 0,
          replies: 0,
          quotes: 0,
          views: 0,
          liked: false,
          reposted: false,
          bookmarked: false,
          parentId: raw.parentId, // Critical for UI navigation to the parent post
          rootPostId: raw.rootPostId,
          sensitive: raw.sensitive ? true : undefined
        };
      } else {
        // For other notification types, use fetched post data
        post = raw.postId ? posts.get(raw.postId) : undefined;
      }

      // Blog notifications have no social post: synthesise a card carrying the
      // post title (a new post) or the comment text (a comment on your post).
      if ((raw.type === 'blogPost' || raw.type === 'blogComment') && raw.blogPostTitle) {
        post = {
          id: raw.postId || '',
          author: user,
          content: raw.blogCommentContent ?? raw.blogPostTitle,
          createdAt: new Date(raw.createdAt),
          likes: 0,
          reposts: 0,
          replies: 0,
          quotes: 0,
          views: 0,
          liked: false,
          reposted: false,
          bookmarked: false,
        };
      }

      return {
        id: raw.id,
        type: raw.type,
        from: user,
        post,
        createdAt: new Date(raw.createdAt),
        read: readIds.has(raw.id),
        blogId: raw.blogId,
        blogPostSlug: raw.blogPostSlug,
        targetKind: raw.targetKind,
        ...(raw.likerCount !== undefined ? { likerCount: raw.likerCount } : {}),
        ...(raw.likers ? { likers: raw.likers.map(userOf) } : {}),
        ...(raw.timeless ? { timeless: true } : {}),
        ...(raw.store ? { store: raw.store } : {}),
      };
    });
  }

  /**
   * Fetch posts and replies by IDs for notification display.
   * First tries to fetch from posts collection, then fetches remaining IDs from replies.
   * For replies, includes parentId so UI can navigate to the parent post.
   * Handles chunking to avoid exceeding platform's 100-item "in" limit.
   */
  private async fetchPostsByIds(postIds: string[]): Promise<Map<string, Post>> {
    const result = new Map<string, Post>();
    if (postIds.length === 0) return result;

    try {
      const sdk = await getEvoSdk();

      // Helper to chunk an array into smaller arrays
      const chunkArray = <T>(arr: T[], size: number): T[][] => {
        const chunks: T[][] = [];
        for (let i = 0; i < arr.length; i += size) {
          chunks.push(arr.slice(i, i + size));
        }
        return chunks;
      };

      // First, try to fetch from posts collection (chunked to avoid platform limit)
      const postChunks = chunkArray(postIds, NOTIFICATION_QUERY_LIMIT);
      const postQueryPromises = postChunks.map(chunk => {
        const options: QueryDocumentsOptions = {
          dataContractId: YAPPR_CONTRACT_ID,
          documentTypeName: 'post',
          where: [['$id', 'in', chunk]],
          limit: chunk.length
        };
        return queryDocuments(sdk, options);
      });
      const { unifiedProfileService } = await import('./unified-profile-service');
      const postResponses = await Promise.all(postQueryPromises);
      const postDocuments = postResponses.flat();
      const foundPostIds = new Set<string>();

      for (const doc of postDocuments) {
        const docData = doc as Record<string, unknown>;
        const nestedData = docData.data as Record<string, unknown> | undefined;
        const id = docData.$id as string;
        const ownerId = docData.$ownerId as string;
        const createdAt = docData.$createdAt as number;
        // Check both top-level and nested locations for content
        const content = (docData.content as string) || (nestedData?.content as string) || '';

        // v18: a notification about a hidden post shows none of its text.
        if (dropsHidden({ mod: docData.mod ?? nestedData?.mod })) {
          foundPostIds.add(id);
          continue;
        }

        const post: Post = {
          id,
          author: {
            id: ownerId,
            username: '',
            displayName: this.truncateId(ownerId),
            avatar: unifiedProfileService.getDefaultAvatarUrl(ownerId),
            followers: 0,
            following: 0,
            joinedAt: new Date()
          },
          content,
          createdAt: new Date(createdAt),
          likes: 0,
          reposts: 0,
          replies: 0,
          quotes: 0,
          views: 0,
          liked: false,
          reposted: false,
          bookmarked: false,
          sensitive: (docData.sensitive ?? nestedData?.sensitive) === true ? true : undefined
        };
        result.set(id, post);
        foundPostIds.add(id);
      }

      // Find IDs not found in posts collection (these might be replies)
      const missingIds = postIds.filter(id => !foundPostIds.has(id));

      if (missingIds.length > 0) {
        // Try to fetch from replies collection (chunked to avoid platform limit)
        const replyChunks = chunkArray(missingIds, NOTIFICATION_QUERY_LIMIT);
        const replyQueryPromises = replyChunks.map(chunk => {
          const options: QueryDocumentsOptions = {
            dataContractId: YAPPR_CONTRACT_ID,
            documentTypeName: 'reply',
            where: [['$id', 'in', chunk]],
            limit: chunk.length
          };
          return queryDocuments(sdk, options);
        });
        const replyResponses = await Promise.all(replyQueryPromises);
        const replyDocuments = replyResponses.flat();

        for (const doc of replyDocuments) {
          const docData = doc as Record<string, unknown>;
          const nestedData = docData.data as Record<string, unknown> | undefined;
          const id = docData.$id as string;
          const ownerId = docData.$ownerId as string;
          const createdAt = docData.$createdAt as number;
          // Check both top-level and nested locations for content
          const content = (docData.content as string) || (nestedData?.content as string) || '';
          if (dropsHidden({ mod: docData.mod ?? nestedData?.mod })) continue;

          // Extract the reply's parent linkage in whichever fields this topology
          // declares, so the notification can link into the thread.
          const { root: rootField, replyToReply: replyToReplyField } = replyLinkage();
          const linkageId = (field: string): string | undefined => {
            const raw = docData[field] || nestedData?.[field];
            return raw ? identifierToBase58(raw) || undefined : undefined;
          };
          const rootPostId = replyToReplyField ? linkageId(rootField) : undefined;
          const parentId = replyToReplyField
            ? (linkageId(replyToReplyField) ?? rootPostId)
            : linkageId('parentId');

          // Create a Post object from the reply, including parentId for navigation
          const post: Post = {
            id,
            targetKind: 'reply',
            author: {
              id: ownerId,
              username: '',
              displayName: this.truncateId(ownerId),
              avatar: unifiedProfileService.getDefaultAvatarUrl(ownerId),
              followers: 0,
              following: 0,
              joinedAt: new Date()
            },
            content,
            createdAt: new Date(createdAt),
            likes: 0,
            reposts: 0,
            replies: 0,
            quotes: 0,
            views: 0,
            liked: false,
            reposted: false,
            bookmarked: false,
            parentId, // Include parentId so UI can navigate to the parent post
            rootPostId,
            sensitive: (docData.sensitive ?? nestedData?.sensitive) === true ? true : undefined
          };
          result.set(id, post);
        }
      }
    } catch (error) {
      logger.error('Error fetching posts by IDs:', error);
    }

    return result;
  }

  /**
   * Helper to truncate identity ID for display
   */
  private truncateId(id: string): string {
    return truncateId(id, 6, 4);
  }

  /**
   * `raw` without the notifications of actors the viewer blocks (own blocks and
   * followed block lists: `blockService.checkBlockedBatch`, one lookup for the
   * distinct actors). An aggregated like loses only its blocked likers, and
   * goes only when none is left. Fails soft like feeds: when the lookup
   * throws, everything is kept.
   */
  private async withoutBlockedActors(viewerId: string, raw: RawNotification[]): Promise<RawNotification[]> {
    if (raw.length === 0) return raw;
    try {
      const { blockService } = await import('./block-service');
      const actors = new Set(raw.flatMap(n => n.likers ?? [n.fromUserId]));
      const blocked = await blockService.checkBlockedBatch(viewerId, Array.from(actors));
      const isBlocked = (id: string) => blocked.get(id) === true;
      return raw.flatMap((n): RawNotification[] => {
        if (!n.likers) return isBlocked(n.fromUserId) ? [] : [n];
        const kept = n.likers.filter(id => !isBlocked(id));
        if (kept.length === 0) return [];
        const removed = n.likers.length - kept.length;
        return [{ ...n, fromUserId: kept[0], likers: kept, likerCount: (n.likerCount ?? n.likers.length) - removed }];
      });
    } catch (error) {
      logger.warn('Notification block lookup failed; showing notifications unfiltered:', error);
      return raw;
    }
  }

  /**
   * The actors among `held` that `viewerId` blocks now (own blocks and
   * followed block lists), every liker of an aggregated like included: what
   * to prune from notifications already on screen when blocks change. Null
   * when the lookup fails (keep what is shown, as feeds fail soft).
   */
  async blockedAmongHeld(viewerId: string, held: Notification[]): Promise<Set<string> | null> {
    const actors = Array.from(new Set(held.flatMap(n => n.likers?.map(liker => liker.id) ?? [n.from.id])));
    if (actors.length === 0) return new Set();
    try {
      const { blockService } = await import('./block-service');
      const blocked = await blockService.checkBlockedBatch(viewerId, actors);
      return new Set(actors.filter(id => blocked.get(id) === true));
    } catch (error) {
      logger.warn('Notification block re-check failed; keeping what is shown:', error);
      return null;
    }
  }

  /**
   * Get initial notifications (last 7 days)
   * Used on page load
   */
  async getInitialNotifications(
    userId: string,
    readIds: Set<string> = new Set()
  ): Promise<NotificationResult> {
    const sinceTimestamp = Date.now() - INITIAL_FETCH_MS;
    // The initial result replaces the list: every stored like batch belongs in it.
    this.deliveredLikeBatches.delete(userId);
    return this.fetchNotifications(userId, sinceTimestamp, readIds, Date.now());
  }

  /**
   * Poll for new notifications since last check
   * Used for background polling. `windowCursor` is the previous result's,
   * kept with the `latestTimestamp` passed here as `sinceTimestamp`.
   */
  async pollNewNotifications(
    userId: string,
    sinceTimestamp: number,
    readIds: Set<string> = new Set(),
    windowCursor?: NotificationWindowCursor
  ): Promise<NotificationResult> {
    return this.fetchNotifications(userId, sinceTimestamp, readIds, sinceTimestamp, windowCursor);
  }

  /**
   * Core notification fetching logic
   */
  private async fetchNotifications(
    userId: string,
    sinceTimestamp: number,
    readIds: Set<string>,
    fallbackTimestamp: number,
    windowCursor?: NotificationWindowCursor
  ): Promise<NotificationResult> {
    const failures = new SourceFailures(windowCursor);
    const [sourced, blogPosts, blogComments, storeEvents, privateFeedAccess] = await Promise.all([
      notificationsAreWindowed()
        ? this.fetchWindowedSources(userId, sinceTimestamp, failures)
        : this.fetchBundledSources(userId, sinceTimestamp, failures),
      failures.source('Error fetching blog post notifications:', this.getBlogPostNotifications(userId, sinceTimestamp, failures.tolerated)),
      failures.source('Error fetching blog comment notifications:', this.getBlogCommentNotifications(userId, sinceTimestamp)),
      failures.source('Error fetching store notifications:', this.getStoreNotifications(userId, sinceTimestamp, failures.tolerated)),
      failures.source('Error fetching private feed access notifications:', this.getPrivateFeedAccessNotifications(userId)),
    ]);

    const allRaw = [...sourced, ...blogPosts, ...blogComments, ...storeEvents, ...privateFeedAccess];

    // Drop self-notifications across every type (liking/reposting/replying to your
    // own content, mentioning yourself, your own posts in a blog you follow).
    // Newest first. On v10 the windowed sources come back in index order, so
    // this client-side sort is the only time ordering they get.
    // Then drop everything from identities the viewer blocks, their own blocks
    // and those of followed block lists, as feeds do. The watermark below still
    // moves past them, so they are not re-fetched on every poll.
    const rawNotifications = await this.withoutBlockedActors(userId, allRaw.filter(n => n.fromUserId !== userId));
    rawNotifications.sort((a, b) => b.createdAt - a.createdAt);

    const notifications = await this.enrichNotifications(rawNotifications, readIds);

    // The fetch completed: its timeless like batches are delivered.
    const delivered = this.deliveredLikeBatches.get(userId) ?? new Set<string>();
    for (const raw of allRaw) if (raw.timeless) delivered.add(raw.id);
    this.deliveredLikeBatches.set(userId, delivered);

    // Advance the poll watermark past self-actions too, so filtered-out events
    // aren't re-fetched on every poll. A timeless like's time is the device's
    // clock, not the chain's: it must not push the watermark past events of
    // other sources still being committed.
    // A failed source (it answered nothing) keeps the watermark where it was:
    // what that source missed must not end up behind it.
    const { failure } = failures;
    const timed = allRaw.filter(n => !n.timeless);
    // A windowed source limits it too: to `since` while a window's pages
    // continue next poll (its unread rows can be older than anything that came
    // back), otherwise to the block time its pages were read at.
    let latestTimestamp = fallbackTimestamp;
    if (failure !== undefined) latestTimestamp = sinceTimestamp;
    else if (timed.length > 0) latestTimestamp = Math.max(...timed.map(n => n.createdAt));
    const limit = failures.watermarkLimit;
    if (limit < latestTimestamp) latestTimestamp = Math.max(sinceTimestamp, limit);

    // Windows to continue exist only with the watermark held at `since`, the
    // `since` the next poll passes back with them.
    const { windowCursor: nextCursor } = failures;
    return {
      notifications,
      latestTimestamp,
      ...(nextCursor ? { windowCursor: nextCursor } : {}),
      ...(failure !== undefined ? { failure } : {}),
    };
  }

  /**
   * The permanent `[recipient, $createdAt]` notification sources, read
   * `$createdAt > since` newest first: follows, mentions (one source per
   * {@link mentionDocTypes}: `postMention`, or v10's `post` and `reply`),
   * follow requests and the likes of `kinds` (`like`, plus `likeReply` where
   * reply likes are split off; none on v10). `slice` cuts the bundle's
   * results back into those sources, in this order.
   */
  private permanentSources(userId: string, sinceTimestamp: number, kinds: TargetKind[]): {
    queries: QueryDocumentsOptions[];
    slice: (documents: Documents[]) => PermanentSourceResults;
  } {
    const mentionTypes = mentionDocTypes();
    const recent = (documentTypeName: string, ownerField: string) => recentQuery(userId, sinceTimestamp, documentTypeName, ownerField);
    const queries = [
      recent('follow', 'followingId'), ...mentionTypes.map(docType => recentMentionsQuery(userId, sinceTimestamp, docType)), recent('followRequest', 'targetId'),
      ...kinds.map(kind => { const index = likeIndexFor(kind); if (!index.ownerField) throw new Error('Notification index has no author field'); return recent(index.docType, index.ownerField); }),
    ];
    const requestsAt = 1 + mentionTypes.length;
    return {
      queries,
      slice: (documents) => ({
        follows: documents[0],
        mentions: documents.slice(1, requestsAt),
        followRequests: documents[requestsAt],
        likes: documents.slice(requestsAt + 1, requestsAt + 1 + kinds.length),
        rest: documents.slice(queries.length),
      }),
    };
  }

  /**
   * v2 and v9: every source is a permanent `[recipient, $createdAt]` index,
   * all read in one bundle.
   */
  private async fetchBundledSources(userId: string, sinceTimestamp: number, failures: SourceFailures): Promise<RawNotification[]> {
    const kinds: TargetKind[] = likeSurfacesAreSplit() ? ['post', 'reply'] : ['post'];
    const recent = (documentTypeName: string, ownerField: string) => recentQuery(userId, sinceTimestamp, documentTypeName, ownerField);
    // Newest first: a source with more than a page of events since the
    // watermark keeps its most recent ones. Oldest first returned the stale
    // end of the window, and the watermark (the newest event of ANY source)
    // then skipped everything the truncated source had not reached.
    const permanent = this.permanentSources(userId, sinceTimestamp, kinds);
    const { follows, mentions, followRequests, likes, rest: [reposts, replies] } = permanent.slice(await queryDocumentBundle([
      ...permanent.queries,
      recent('repost', 'postOwnerId'), recent('reply', 'parentOwnerId'),
    ], true, failures.tolerated));
    const perSource = await Promise.all([
      failures.source(FOLLOWS_FAILED, this.getNewFollowers(userId, sinceTimestamp, follows)),
      failures.source(MENTIONS_FAILED, this.getNewMentions(userId, sinceTimestamp, mentions)),
      failures.source(REQUESTS_FAILED, this.getPrivateFeedNotifications(userId, sinceTimestamp, followRequests)),
      failures.source(LIKES_FAILED, this.getLikeNotifications(userId, sinceTimestamp, likes)),
      failures.source(REPOSTS_FAILED, this.getRepostNotifications(userId, sinceTimestamp, reposts)),
      failures.source(REPLIES_FAILED, this.getReplyNotifications(userId, sinceTimestamp, replies)),
    ]);
    return perSource.flat();
  }

  /**
   * v10: follows, mentions (post and reply) and follow requests stay permanent
   * and ride one bundle (four members). Replies and quotes/reposts are two
   * open windows each, and `timeRange` is refused in a composite, so each
   * window is its own plain query, all in parallel: five requests a poll (seven
   * on v14, whose replies come from two windows of their own), plus a page per
   * full window, up to a budget per poll; a window past it continues next poll
   * and limits the watermark meanwhile. Likes (like design C) are per recent target,
   * outside the bundle ({@link likeNotificationsPinTarget}): per kind one
   * composite plus one read (v11, v12: plus liker reads only when a count
   * moved, {@link getTimelessLikeNotifications}).
   */
  private async fetchWindowedSources(userId: string, sinceTimestamp: number, failures: SourceFailures): Promise<RawNotification[]> {
    const kinds: TargetKind[] = likeSurfacesAreSplit() ? ['post', 'reply'] : ['post'];
    const bundledLikeKinds = likeNotificationsPinTarget() ? [] : kinds;
    const sources = this.permanentSources(userId, sinceTimestamp, bundledLikeKinds);
    const permanent = queryDocumentBundle(sources.queries, true, failures.tolerated).then(sources.slice);
    const perSource = await Promise.all([
      failures.source(FOLLOWS_FAILED, permanent.then(({ follows }) => this.getNewFollowers(userId, sinceTimestamp, follows))),
      failures.source(MENTIONS_FAILED, permanent.then(({ mentions }) => this.getNewMentions(userId, sinceTimestamp, mentions))),
      failures.source(REQUESTS_FAILED, permanent.then(({ followRequests }) => this.getPrivateFeedNotifications(userId, sinceTimestamp, followRequests))),
      failures.source(LIKES_FAILED, bundledLikeKinds.length > 0
        ? permanent.then(({ likes }) => this.getLikeNotifications(userId, sinceTimestamp, likes))
        : this.getLikeNotifications(userId, sinceTimestamp)),
      failures.windowedSource(REPOSTS_FAILED, (windows) => this.getRepostNotifications(userId, sinceTimestamp, undefined, windows)),
      failures.windowedSource(REPLIES_FAILED, (windows) => this.getReplyNotifications(userId, sinceTimestamp, undefined, windows)),
    ]);
    return perSource.flat();
  }
}

// Singleton instance
export const notificationService = new NotificationService();
