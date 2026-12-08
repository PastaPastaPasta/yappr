import type { RankingWindow } from '@engine/api/dto';
import type { FeedTab } from '@engine/api/feed';
import type { NotificationFilter } from '@engine/api/notifications';
import type { EngagementTab } from '@engine/api/posts';
import type { ProfileTab } from '@engine/api/profiles';

import { engineNetworkKey } from '~/engine';

/**
 * The one query-key factory for engine data (src/data/README.md). Every key
 * starts with `['engine', <network>]`, so a cache can never serve another
 * network's data, and keys nest so a prefix invalidates a family:
 * `queryKeys.post.detail(id)` covers that post's thread, engagements and
 * stats too.
 *
 * Shared file: add new keys at the end of their section, and don't reorder.
 */

const root = ['engine', engineNetworkKey] as const;

type Sort = 'recent' | 'top';

/** A sorted list's defaults, filled in so `{ tab }` and `{ tab, sort: 'recent' }` share a key. */
const sorted = <Q extends { sort?: Sort; window?: RankingWindow }>(q: Q) => ({
  ...q,
  sort: q.sort ?? 'recent',
  window: q.window ?? 'all',
});

export const queryKeys = {
  /** Every engine query on this network. */
  all: root,
  store: {
    all: [...root, 'store'] as const,
    discover: (sort: 'newest' | 'topRated' | 'mostOrdered' = 'newest') => [...root, 'store', 'discover', sort] as const,
    detail: (id: string) => [...root, 'store', id] as const,
    items: (id: string) => [...root, 'store', id, 'items'] as const,
    item: (id: string) => [...root, 'store', 'item', id] as const,
    reviews: (id: string) => [...root, 'store', id, 'reviews'] as const,
    /** The store with its rating (`store.detail`). */
    page: (id: string) => [...root, 'store', id, 'page'] as const,
    zones: (id: string) => [...root, 'store', id, 'zones'] as const,
    itemReviews: (id: string) => [...root, 'store', 'item', id, 'reviews'] as const,
    /** The device's cart. Never persisted: the engine keeps it. */
    cart: () => [...root, 'store', 'cart'] as const,
    /** A store's checkout quote, by what it was asked for (never persisted: it holds the address). */
    checkout: (storeId: string, ask: unknown) => [...root, 'store', 'checkout', storeId, ask] as const,
    /** The coin amount for an order total with one payment method (a live price). */
    // The private inputs sit in an object: diagnostic labels name a key's scalars, never its objects.
    paymentAmount: (paymentUri: string, total: number, currency: string) => [...root, 'store', 'paymentAmount', { paymentUri, total, currency }] as const,
    /** Decrypted orders: never persisted (MMKV is not encrypted). */
    orders: () => [...root, 'store', 'orders'] as const,
    sellerOrders: () => [...root, 'store', 'orders', 'seller'] as const,
    order: (id: string) => [...root, 'store', 'orders', 'one', id] as const,
    deliveryPlan: (orderId: string) => [...root, 'store', 'orders', 'one', orderId, 'plan'] as const,
    manage: () => [...root, 'store', 'manage'] as const,
    kit: (itemId: string) => [...root, 'store', 'manage', 'kit', itemId] as const,
    ownReport: (targetId: string) => [...root, 'store', 'report', targetId] as const,
    reviewsOpen: () => [...root, 'store', 'reviews-open'] as const,
  },

  feed: {
    all: [...root, 'feed'] as const,
    /** `feed.home`. */
    home: (q: { tab: FeedTab; sort?: Sort; window?: RankingWindow }) =>
      [...root, 'feed', 'home', sorted(q)] as const,
    /** `feed.hashtag` (storage-form tag). */
    hashtag: (q: { tag: string; sort?: Sort; window?: RankingWindow }) =>
      [...root, 'feed', 'hashtag', sorted(q)] as const,
    /** `feed.checkNew`: posts newer than `since` (epoch ms) for the new-posts pill. Never persisted. */
    newPosts: (tab: FeedTab, since: number) => [...root, 'feed', 'newPosts', { tab, since }] as const,
  },

  post: {
    all: [...root, 'post'] as const,
    /** `posts.get`. A prefix of everything below for the same id. */
    detail: (id: string) => [...root, 'post', id] as const,
    /** `posts.thread` (cumulative pages). */
    thread: (id: string) => [...root, 'post', id, 'thread'] as const,
    /** `posts.engagements`. */
    engagements: (id: string, tab: EngagementTab) => [...root, 'post', id, 'engagements', tab] as const,
    /** `posts.engagementCounts`. */
    engagementCounts: (id: string) => [...root, 'post', id, 'engagementCounts'] as const,
    /** `engage.stats` for one target, stored as `{ id, stats, viewer }` (optimistic updates find it). */
    stats: (id: string) => [...root, 'post', id, 'stats'] as const,
    /** `posts.poll`. */
    poll: (pollId: string) => [...root, 'poll', pollId] as const,
    /** Every `posts.poll`: a prefix of the key above. */
    pollAll: [...root, 'poll'] as const,
    /** `safety.ownReport`: the viewer's report on this post or reply. */
    ownReport: (id: string) => [...root, 'post', id, 'ownReport'] as const,
    /** `posts.get` for a post linked in another's text (its embed), apart from the detail, so a refresh reads every embed again. */
    linked: (id: string) => [...root, 'linkedPost', id] as const,
    /**
     * The same read for a link in a private post: never persisted, and the id sits in an object part,
     * which `describeQueryKey` leaves out of the diagnostics log.
     */
    privateLinked: (id: string) => [...root, 'linkedPost', { id }] as const,
    /** Every linked-post embed: a prefix of the keys above. */
    linkedAll: [...root, 'linkedPost'] as const,
  },

  profile: {
    all: [...root, 'profile'] as const,
    /** `profiles.get` (identity id or DPNS name). */
    detail: (idOrName: string) => [...root, 'profile', idOrName] as const,
    /** `safety.ownReport`: the viewer's report on this profile. */
    ownReport: (identityId: string) => [...root, 'profile', identityId, 'ownReport'] as const,
    /** `profiles.posts`. */
    posts: (id: string, tab: ProfileTab, window?: RankingWindow) =>
      [...root, 'profile', id, 'posts', { tab, window: window ?? 'all' }] as const,
    /** `graph.followers` / `graph.following`. */
    followers: (id: string) => [...root, 'profile', id, 'followers'] as const,
    following: (id: string) => [...root, 'profile', id, 'following'] as const,
  },

  explore: {
    all: [...root, 'explore'] as const,
    trending: (window: RankingWindow = 'all') => [...root, 'explore', 'trending', window] as const,
    topPosts: (window: RankingWindow = 'all') => [...root, 'explore', 'topPosts', window] as const,
    topCreators: (window: RankingWindow = 'all') => [...root, 'explore', 'topCreators', window] as const,
    search: (kind: 'users' | 'hashtags' | 'posts', q: string) => [...root, 'explore', 'search', kind, q] as const,
    /** `posts.mentionCandidates` (compose's @-suggestions). */
    mentions: (prefix: string) => [...root, 'explore', 'mentions', prefix.toLowerCase()] as const,
  },

  blog: {
    /** Every blog query: a prefix that invalidates them all. */
    all: [...root, 'blogs'] as const,
    /** `blogs.info`: the cut's capabilities, limits and theme presets. */
    info: [...root, 'blogs', 'info'] as const,
    /** `blogs.discover`. */
    discover: [...root, 'blogs', 'discover'] as const,
    /** `blogs.latestPosts`. */
    latestPosts: [...root, 'blogs', 'latestPosts'] as const,
    /** `blogs.followed` (the viewer's). */
    followed: [...root, 'blogs', 'followed'] as const,
    /** `blogs.mine`. */
    mine: [...root, 'blogs', 'mine'] as const,
    /** `blogs.myPosts`. */
    myPosts: [...root, 'blogs', 'myPosts'] as const,
    /** `blogs.get`; a prefix of the blog's posts and follow state. */
    detail: (id: string) => [...root, 'blogs', 'blog', id] as const,
    /** `blogs.posts`. */
    posts: (id: string) => [...root, 'blogs', 'blog', id, 'posts'] as const,
    /** `blogs.manage`: the owner's copy, never persisted (a hidden blog is whole in it). Under `detail`, so a blog write refreshes it. */
    manage: (id: string) => [...root, 'blogs', 'blog', id, 'manage'] as const,
    /** `blogs.followState`. */
    follow: (id: string) => [...root, 'blogs', 'blog', id, 'follow'] as const,
    /** `blogs.post`; a prefix of its comments. */
    post: (id: string) => [...root, 'blogs', 'post', id] as const,
    /** `blogs.postBySlug`. */
    postBySlug: (blogId: string, slug: string) => [...root, 'blogs', 'slug', blogId, slug] as const,
    /** `blogs.managePost`: the owner's copy for the editor, never persisted. Under `postBySlug`, so a post write refreshes it. */
    managePost: (blogId: string, slug: string) => [...root, 'blogs', 'slug', blogId, slug, 'manage'] as const,
    /** Every `blogs.postBySlug` of one blog: a prefix. */
    slugs: (blogId: string) => [...root, 'blogs', 'slug', blogId] as const,
    /** `blogs.comments`. */
    comments: (postId: string) => [...root, 'blogs', 'post', postId, 'comments'] as const,
    /** `blogs.reportsOpen`. */
    reportsOpen: [...root, 'blogs', 'reportsOpen'] as const,
    /** `blogs.ownReport`. */
    ownReport: (docType: string, id: string) => [...root, 'blogs', 'ownReport', docType, id] as const,
  },

  /** `engage.bookmarks`. */
  bookmarks: [...root, 'bookmarks'] as const,

  /** `notifications.list`. Never persisted. */
  notifications: (filter: NotificationFilter = 'all') => [...root, 'notifications', filter] as const,
  /** Every `notifications.list` filter: a prefix of the key above. */
  notificationsAll: [...root, 'notifications'] as const,

  /** `safety.blocked`. */
  blocked: [...root, 'blocked'] as const,
  /** `safety.isBlocked` for one account (batched by the caller). */
  blockStatus: (userId: string) => [...root, 'blockStatus', userId] as const,
  /** Every `blockStatus`: a prefix of the key above. */
  blockStatusAll: [...root, 'blockStatus'] as const,
  /** `safety.followedBlockLists`: how many block lists the viewer follows. */
  blockLists: [...root, 'blockLists'] as const,
  /** `safety.blockListChoices`: followed accounts and whether their block lists are followed. */
  blockListChoices: [...root, 'blockListChoices'] as const,
  /** `dpns.registration`: whether usernames are registered here or in the wallet. */
  dpnsRegistration: [...root, 'dpnsRegistration'] as const,
  /** `safety.reportsOpen`: whether a report can be filed now, or goes by email. */
  reportsOpen: [...root, 'reportsOpen'] as const,

  /** `settings.get`. */
  settings: [...root, 'settings'] as const,

  /** Direct messages. Never persisted: decrypted text must not reach MMKV. */
  dm: {
    all: [...root, 'dm'] as const,
    status: [...root, 'dm', 'status'] as const,
    conversations: [...root, 'dm', 'conversations'] as const,
    messages: (key: string) => [...root, 'dm', 'messages', key] as const,
    /** `profiles.batch` for conversation members and blocked people, in the order given. */
    people: (ids: readonly string[]) => [...root, 'dm', 'people', ids.join(',')] as const,
    /** Every `people` read, whatever the ids. */
    peopleAll: [...root, 'dm', 'people'] as const,
  },

  /** `session.appConnectConnections`: the keys the account's wallets granted Yappr. Never persisted. */
  walletConnections: (identityId: string) => [...root, 'walletConnections', identityId] as const,

  /** Private feeds. Never persisted: decrypted text must not reach MMKV. */
  privateFeed: {
    /** Every private-feed read: a prefix of the keys below. */
    all: [...root, 'privateFeed'] as const,
    /** `privateFeed.read`: one private post or reply, decrypted or why not. */
    post: (id: string) => [...root, 'privateFeed', 'post', id] as const,
    /** Every `post` read: a prefix of the key above. */
    posts: [...root, 'privateFeed', 'post'] as const,
    /** `privateFeed.access`: where the viewer stands with one owner's private feed. */
    access: (ownerId: string) => [...root, 'privateFeed', 'access', ownerId] as const,
    /** Every `access` read: a prefix of the key above. */
    accessAll: [...root, 'privateFeed', 'access'] as const,
    /** `privateFeed.hasFeed`: whether one owner has a private feed, for a signed-out viewer. */
    exists: (ownerId: string) => [...root, 'privateFeed', 'exists', ownerId] as const,
    /** `privateFeed.replySource`: whether a reply to this private post is private (its thread is). */
    replySource: (id: string) => [...root, 'privateFeed', 'replySource', id] as const,
    /** The viewer's own feed: `overview`, `requests`, `followers` and `renewal`. */
    owner: [...root, 'privateFeed', 'owner'] as const,
    overview: [...root, 'privateFeed', 'owner', 'overview'] as const,
    requests: [...root, 'privateFeed', 'owner', 'requests'] as const,
    followers: [...root, 'privateFeed', 'owner', 'followers'] as const,
    renewal: [...root, 'privateFeed', 'owner', 'renewal'] as const,
  },
  /** `moderation.postingOpening`: when posting opens, while the contract waits for its first team. */
  postingOpening: [...root, 'moderation', 'postingOpening'] as const,
  /** `moderation.missingStates`: why each missing post (a thread's, a quote, a reply's parent) is gone, per `kind:proven:id`. */
  missingStates: (targets: readonly string[]) => [...root, 'moderation', 'missingStates', ...targets] as const,
  /**
   * `linkPreviews.get`: a link's preview card, read from the link alone when `network` is false. Never
   * persisted. The link is in an object part, which `describeQueryKey` leaves out of the diagnostics log.
   */
  linkPreview: (url: string, network: boolean) => [...root, 'linkPreview', { url, network }] as const,
  /** Every link preview: a prefix of the key above. */
  linkPreviewAll: [...root, 'linkPreview'] as const,
} as const;
