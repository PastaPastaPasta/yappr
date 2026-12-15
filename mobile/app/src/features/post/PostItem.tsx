import type { CapabilitiesDTO, PostDTO, TargetRef } from '@engine/api';
import { RpcErrorCode } from '@engine/protocol/envelope';
import { isCancelledError, onlineManager } from '@tanstack/react-query';
import { router } from 'expo-router';
import { memo, useMemo } from 'react';

import { queryKeys } from '~/data/keys';
import { usePostRemoved } from '~/data/optimistic';
import { useEngineQuery, type EngineRemote } from '~/data/queries';
import { NO_READ_RETRY, PRIVATE_READ } from '~/data/read-retry';
import { requireAuth } from '~/data/require-auth';
import { useCapabilities, useProvisionalViewerId, useViewerId } from '~/data/session';
import { errorCode, sendWrite, useLandingIntent } from '~/data/writes';
import { appendLog } from '~/engine/logs';
import { usePendingWriteStatus } from '~/features/compose/pending-posts';
import {
  lockedForViewer,
  PendingPrivateBody,
  usePrivateBody,
  usePrivateLinkText,
  type PrivateLinkEmbed,
} from '~/features/private-feed/PrivatePostBody';
import { usePrivatePost } from '~/features/private-feed/private-feed-data';
import { tagMaxLength } from '~/features/compose/text';
import { useContentSettings } from '~/features/safety/content-settings';
import { usePostSafety } from '~/features/safety/use-post-safety';
import { describeQueryKey, queryClient } from '~/state/query-client';
import { showActionSheet, type SheetAction } from '~/ui/action-sheet';
import type { MenuItem } from '~/ui/ContextMenu';
import { confirmAlert } from '~/ui/Dialog';
import { lightImpact, mediumImpact } from '~/ui/haptics';
import { useMediaUrls } from '~/ui/media-url';
import {
  PostCard,
  type EngagementCountTab,
  type PostCardActions,
  type PostCardProps,
} from '~/ui/post/PostCard';
import { useSensitiveReveal } from '~/ui/post/SensitiveGate';
import type { CardKind, CardPoll, Loadable } from '~/ui/post/types';
import { extractFirstUrl, stripLink } from '~/ui/rich-text/parse';
import { toast } from '~/ui/toast';

import {
  copyText,
  openHashtag,
  openLinkedPost,
  openPost,
  openPostLink,
  openUser,
  postLink,
  postWebUrl,
  sharePost,
  type PostLink,
} from './post-navigation';
import { addedToBookmarksMessage } from './bookmark-notice';
import { HIDE_PRIVATE_LABEL, hidePrivateFromMenu, useHideUnreadablePrivate } from './hidden-private';
import { usePostLinkPreview } from './link-preview';
import { pollVoteKey, pollVoteWrite } from './poll-vote';
import { readEngageStats } from './post-stats';
import { useMissingStub } from './missing-stub';
import { useRepostQuoteCounts } from './repost-quote-counts';
import { bookmarkWrite, deleteWrite, followWrite, likeWrite, repostWrite, targetOf } from './post-writes';

export interface PostItemProps
  extends Omit<
    PostCardProps,
    'post' | 'actions' | 'menu' | 'viewerId' | 'canRepost' | 'canBookmark' | 'poll' | 'quoteStub'
  > {
  post: PostDTO;
  /**
   * The reply's parent was proved absent (a profile's Replies tab): its stub
   * says why once its removal lookup answers (removed, with the moderators'
   * reason, or deleted), and "unavailable" until then. `kind` when known.
   */
  replyParentMissing?: { id: string; kind?: CardKind };
  /**
   * A post this device deleted: `hide` (default) leaves lists at once;
   * `stub` shows the "deleted" line in its place, for threads (replies
   * below it keep their parent), detail screens (which should pop when
   * their root is deleted: `usePostRemoved(id)`) and Bookmarks (PRD ENG-04).
   * A blocked author's post goes the same way: hidden, or its blocked stub.
   */
  removal?: 'hide' | 'stub';
  /**
   * The Bookmarks screen's "Remove bookmark" in the card's menu (PRD ENG-04,
   * UX_SPEC §4.24), called with the listed post; a blocked author's stub
   * keeps it as its only item.
   */
  onRemoveBookmark?: (post: PostDTO) => void;
  /**
   * Leave out a private post the viewer can't read (locked for them, not
   * their own): for lists, behind a "hide private posts I can't see" setting.
   */
  hideUnreadablePrivate?: boolean;
}

/**
 * Plain values in closures throughout: React Compiler reads a closure's
 * property paths (`target.id`) while rendering, so `target!.id` on a maybe-
 * undefined value throws during render.
 */

/**
 * A v10 bare repost shows its target, attributed to the reposter (web
 * `BareRepostCard`). The target's counts and the viewer's marks on it come
 * from `engage.stats`: a quoted post arrives without them.
 */
function useShownPost(post: PostDTO): {
  post: PostDTO;
  marksPending: boolean;
  marksLoading: boolean;
  reloadMarks: (() => void) | null;
} {
  const target = post.bareRepost ? post.quoted : undefined;
  const targetId = target?.id ?? '';
  const targetKind = target?.kind ?? 'post';
  const { data: fresh, isError, isFetching, refetch } = useEngineQuery(
    queryKeys.post.stats(targetId),
    async () => {
      const stats = await readEngageStats(targetId, targetKind);
      return stats ? { id: targetId, ...stats } : null;
    },
    { enabled: target !== undefined, meta: NO_READ_RETRY },
  );
  const shown = useMemo(() => {
    if (!target) return post;
    // Only what is known: `engage.stats` carries the marks, never the follow or block state.
    const viewer =
      fresh?.viewer || target.viewer ? ({ ...target.viewer, ...fresh?.viewer } as PostDTO['viewer']) : undefined;
    return {
      ...target,
      stats: fresh?.stats ?? target.stats,
      viewer,
      repostedBy: {
        id: post.author.id,
        username: post.author.username ?? undefined,
        displayName: post.author.displayName,
        others: post.repostedBy?.others,
      },
      repostTimestamp: post.createdAt,
    };
  }, [post, target, fresh]);
  // Until `engage.stats` answers, a bare repost's like, repost and bookmark state is unknown.
  const marksPending = target !== undefined && fresh === undefined;
  return {
    post: shown,
    marksPending,
    // While it loads, those buttons wait with a spinner; a failed read leaves them tappable.
    marksLoading: marksPending && (isFetching || !isError),
    // A failed read is asked again on the next press, rather than blocking the controls for good.
    reloadMarks: isError ? () => refetch().catch(() => undefined) : null,
  };
}

/** `posts.get` for the post a card's text links to. */
function useLinkedPostRead(link: PostLink | null) {
  const id = link?.id ?? '';
  return useEngineQuery(queryKeys.post.linked(id), (api) => api.posts.get(id, { fresh: true }), {
    enabled: link !== null,
    staleTime: LINKED_STALE_MS,
    meta: NO_READ_RETRY,
  });
}

const LINKED_STALE_MS = 5 * 60_000;

/** A private link's answer: the post, none, or `failed` (the plain link until a read gets through). */
interface PrivateLinkRead {
  post: PostDTO | null;
  failed: boolean;
}

const linkedPostOf = (read: PrivateLinkRead) => read.post;

/**
 * {@link useLinkedPostRead} for a link in a private post's text: it stays in
 * memory, and neither the engine nor the query log records the ids it names
 * or the engine's message.
 */
function usePrivateLinkedPostRead(link: PostLink | null) {
  const id = link?.id ?? '';
  return useEngineQuery<PrivateLinkRead, PostDTO | null>(queryKeys.post.privateLinked(id), (api) => readPrivateLinked(api, id), {
    enabled: link !== null,
    // A failed read stays stale, so reconnecting or showing the card again reads it once more;
    // a confirmed miss keeps its answer.
    staleTime: (query) => (query.state.data?.failed ? 0 : LINKED_STALE_MS),
    select: linkedPostOf,
    meta: PRIVATE_READ,
  });
}

/**
 * A private link's read: a failure answers no post (the plain link), so no
 * earlier answer outlives it in the cache for an optimistic patch to bring
 * back. Logged as the query log logs a `PRIVATE_READ`: its code, no message.
 * A read that fails after the phone came back online during it is read once
 * more after its plain link is shown: the reconnect's own refetch joined the
 * read that was stalled.
 */
async function readPrivateLinked(api: EngineRemote, id: string): Promise<PrivateLinkRead> {
  let reconnected = false;
  const unsubscribe = onlineManager.subscribe((online) => {
    if (online) reconnected = true;
  });
  try {
    return { post: await api.posts.get(id, { fresh: true, private: true }), failed: false };
  } catch (error) {
    const code = errorCode(error);
    if (isCancelledError(error) || code === RpcErrorCode.Aborted) throw error;
    const queryKey = queryKeys.post.privateLinked(id);
    appendLog('warn', 'host', `Read ${describeQueryKey(queryKey)} failed${code ? ` (${code})` : ''}`);
    if (reconnected) {
      setTimeout(() => {
        queryClient.refetchQueries({ queryKey, exact: true, type: 'active' }, { cancelRefetch: false }).catch(() => undefined);
      }, 0);
    }
    return { post: null, failed: true };
  } finally {
    unsubscribe();
  }
}

/**
 * Web's internal post embed: when the text's first link (after a legacy
 * poll's, which the card leaves out) is a post on this build's yap.pr, a post
 * that quotes none embeds it in the quote slot. While it loads the slot
 * waits; a post that can't be read leaves the link as it is. With Link
 * previews off nothing is read and the link stays (PRD FEED-12).
 */
function useLinkedPost(post: PostDTO): { post: PostDTO; linkEmbed?: 'loading' | 'shown'; link: PostLink | null } {
  const { linkPreviews } = useContentSettings();
  const embeddable =
    linkPreviews &&
    !post.quoted &&
    !post.quotedPostId &&
    !post.encrypted &&
    !post.deleted &&
    !post.moderation?.withheld &&
    !post.viewer?.authorBlocked;
  const { content } = post;
  const pollLink = post.poll?.linkUrl;
  const link = useMemo(
    () => (embeddable ? postLink(extractFirstUrl(pollLink ? stripLink(content, pollLink) : content)) : null),
    [embeddable, content, pollLink],
  );
  const { data, isLoading } = useLinkedPostRead(link);
  return useMemo(() => {
    if (link === null) return { post, link };
    if (data) return { post: { ...post, quoted: data }, linkEmbed: 'shown', link };
    return isLoading ? { post, linkEmbed: 'loading', link } : { post, link };
  }, [post, link, data, isLoading]);
}

/**
 * A private post's internal post embed (web `PrivatePostContent`): the first
 * link to a post in `text` (`usePrivateLinkText`). The private body shows
 * it, apart from any post the private post quotes.
 */
function usePrivateLinkedPost(post: PostDTO, text: string | null): { link: PostLink | null; linked?: PostDTO; loading: boolean } {
  const { linkPreviews } = useContentSettings();
  const embeddable =
    linkPreviews && text !== null && !post.deleted && !post.moderation?.withheld && !post.viewer?.authorBlocked;
  const link = useMemo(() => (embeddable ? postLink(extractFirstUrl(text ?? '')) : null), [embeddable, text]);
  const { data, isLoading } = usePrivateLinkedPostRead(link);
  return { link, linked: link ? (data ?? undefined) : undefined, loading: link !== null && isLoading };
}

/** What the private body embeds for the post its text links to: nothing for no link, or a read that found none. */
function privateLinkEmbed(
  link: PostLink | null,
  linked: PostDTO | undefined,
  loading: boolean,
  gates: { nsfwGated: boolean; mediaGated: boolean } | undefined,
  onRevealMedia: () => void,
): PrivateLinkEmbed | undefined {
  if (link === null || (!linked && !loading)) return undefined;
  return {
    post: linked,
    nsfwGated: gates?.nsfwGated,
    mediaGated: gates?.mediaGated ?? false,
    onRevealMedia,
    onPress: linked ? () => openLinkedPost(link, linked) : undefined,
  };
}

/** The poll a post shows (`posts.poll`), as the card renders it, with how the viewer can vote on it. */
function usePoll(post: PostDTO): Loadable<CardPoll> | undefined {
  const poll = post.poll;
  const pollId = poll?.id ?? '';
  const contractId = post.embed?.contractId;
  const { data, isError } = useEngineQuery(
    queryKeys.post.poll(pollId),
    (api) => api.posts.poll({ contractId, id: pollId }),
    { enabled: poll !== undefined, meta: NO_READ_RETRY },
  );
  const voting = useCapabilities()?.pollVoting ?? null;
  const saving = useLandingIntent(poll ? pollVoteKey(poll.id) : undefined) !== undefined;
  return useMemo(() => {
    if (!poll) return undefined;
    if (isError || data === null) return 'error';
    if (!data) return 'loading';
    const options = data.options.map((o) => ({ label: o.text, votes: o.votes }));
    return {
      id: data.id,
      question: data.question,
      options,
      totalVotes: data.totalVotes ?? options.reduce((sum, o) => sum + o.votes, 0),
      endsAt: data.endsAt,
      multiChoice: data.multiChoice,
      voting,
      myVotes: data.myVotes,
      saving,
    };
  }, [poll, data, isError, voting, saving]);
}

/** The repost button's sheet (PRD ENG-02), by the viewer's slot. */
function repostSheet(
  post: PostDTO,
  capabilities: CapabilitiesDTO | null,
  run: { repost: () => void; undo: () => void; quote: () => void; deleteQuote: () => void },
): SheetAction[] {
  const viewer = post.viewer;
  const slotRules = capabilities?.repostsAreQuotes === true;
  const canQuote = !post.encrypted;
  const quote = canQuote ? [{ label: 'Quote', onPress: run.quote }] : [];
  // v10's one slot holds a quote with text (`reposted` too, as on web): it is deleted as a post, or visited.
  const ownQuote = slotRules && viewer?.ownQuoteBare === false ? viewer.ownQuoteId : null;
  if (ownQuote) {
    return [
      { label: 'Delete your quote', destructive: true, onPress: run.deleteQuote },
      { label: 'View your quote', onPress: () => openPost(ownQuote) },
    ];
  }
  if (viewer?.reposted) {
    // v10's one slot holds the repost: no quote beside it.
    return [{ label: 'Undo repost', onPress: run.undo }, ...(slotRules ? [] : quote)];
  }
  return [{ label: 'Repost', onPress: run.repost }, ...quote];
}

const REMOVE_BOOKMARK: MenuItem = { id: 'remove-bookmark', title: 'Remove bookmark', systemImage: 'bookmark.slash' };

/** The ⋯ and long-press menu (PRD ENG-08), in its order; a screen's own item (Bookmarks) after "Share…". */
function menuItems(
  post: PostDTO,
  own: boolean,
  followKnown: boolean,
  removeBookmark: boolean,
  offerHidePrivate: boolean,
): MenuItem[] {
  const handle = post.author.username ? `@${post.author.username}` : post.author.displayName;
  const follows = post.viewer?.followsAuthor === true;
  const noun = post.kind === 'reply' ? 'reply' : 'post';
  const items: MenuItem[] = [];
  // A blocked author's post is its stub: nothing to follow, block or report.
  if (post.viewer?.authorBlocked) return removeBookmark ? [REMOVE_BOOKMARK] : items;
  if (!own && followKnown) {
    items.push({
      id: 'follow',
      title: `${follows ? 'Unfollow' : 'Follow'} ${handle}`,
      systemImage: follows ? 'person.badge.minus' : 'person.badge.plus',
    });
  }
  items.push(
    { id: 'engagements', title: 'View post engagements', systemImage: 'chart.bar' },
    { id: 'copy-link', title: 'Copy link', systemImage: 'link' },
    { id: 'share', title: 'Share…', systemImage: 'square.and.arrow.up' },
  );
  if (removeBookmark) items.push(REMOVE_BOOKMARK);
  if (offerHidePrivate) items.push({ id: 'hide-private', title: HIDE_PRIVATE_LABEL, systemImage: 'eye.slash' });
  if (own && !post.deleted) {
    items.push({ id: 'delete', title: `Delete ${noun}`, systemImage: 'trash', destructive: true });
  }
  if (!own) {
    items.push(
      { id: 'block', title: `Block ${handle}`, systemImage: 'nosign', destructive: true },
      { id: 'report', title: `Report ${noun}`, systemImage: 'flag' },
    );
  }
  return items;
}

/**
 * The delete confirmation's body: one sentence on every contract, as on web
 * (DeleteConfirmationModal). Whether the document is erased or blanked is
 * the network's business; either way replies and quotes show the delete.
 */
const DELETE_MESSAGE = "This can't be undone. Replies and quotes will show that it was deleted.";

const DELETED_TOAST = { post: 'Post deleted', reply: 'Reply deleted', quote: 'Quote deleted' } as const;

/** The viewer's quote in the repost slot could not be found to delete it (UX_SPEC §5.4). */
const UNDO_REPOST_FAILED = "Couldn't undo your repost. Try again.";

/** The native delete confirmation (UX_SPEC §2.13), then the optimistic delete (PRD ENG-06). */
async function confirmDelete(
  target: TargetRef,
  noun: keyof typeof DELETED_TOAST,
  quotedPostId?: string,
  parentId?: string,
): Promise<void> {
  const kind = noun === 'reply' ? 'reply' : 'post';
  const confirmed = await confirmAlert({
    title: `Delete ${kind}?`,
    message: DELETE_MESSAGE,
    confirmText: 'Delete',
    destructive: true,
  });
  if (confirmed) sendWrite(deleteWrite, { target, quotedPostId, parentId }, DELETED_TOAST[noun]);
}

/**
 * A post wired to the engine: the design system's `PostCard` with every
 * action (PRD ENG-01 – ENG-08). Likes, reposts, bookmarks and follows are
 * optimistic everywhere the post is cached; signed out, each opens the
 * sign-in sheet. Feed, thread, profile and bookmark lists all render this.
 * Pass card props (`variant`, `replyingTo`, ...) through.
 */
export const PostItem = memo(function PostItem({
  post: listed,
  removal = 'hide',
  onRemoveBookmark,
  hideUnreadablePrivate = false,
  replyParent: listedParent,
  replyParentMissing,
  ...cardProps
}: PostItemProps) {
  const { post: repostTarget, marksPending, marksLoading, reloadMarks } = useShownPost(listed);
  // A post compose is still publishing: the optimistic card with its write status (PRD COMP-10).
  const pending = usePendingWriteStatus(listed.id);
  const privateLinkText = usePrivateLinkText(repostTarget, !pending);
  const { post: shownPost, linkEmbed, link: embedLink } = useLinkedPost(repostTarget);
  const privateLink = usePrivateLinkedPost(repostTarget, privateLinkText);
  const poll = usePoll(shownPost);
  const listedRemoved = usePostRemoved(listed.id);
  const shownRemoved = usePostRemoved(shownPost.id);
  const removed = listedRemoved || shownRemoved;
  const asStub = removed && removal === 'stub';
  const viewerId = useViewerId();
  // While the engine restores the session, the cached feed is the last account's: its own and followed
  // media stay ungated meanwhile (SAFE-07), and with nobody signed in last time everything is gated.
  const safetyViewerId = useProvisionalViewerId();
  // Blocks, the NSFW mode and the media gate (PRD G-6, SAFE-06, SAFE-07).
  const safety = usePostSafety(listed, shownPost, removal, safetyViewerId, listedParent, privateLink.linked);
  const safePost = safety.post;
  // The parent deleted on this device: its stub at once, as its own card goes.
  const parentDeletedLocally = usePostRemoved(safety.parent?.id ?? '');
  const replyParent = useMemo(
    () => (parentDeletedLocally && safety.parent ? { ...safety.parent, deleted: true } : safety.parent),
    [parentDeletedLocally, safety.parent],
  );
  // The quoted post deleted on this device: its embed is the deleted line at once, as its own card goes.
  const quotedDeletedLocally = usePostRemoved(safePost.quoted?.id ?? '');
  const post = useMemo(() => {
    const quoted = quotedDeletedLocally && safePost.quoted ? { ...safePost.quoted, deleted: true } : safePost.quoted;
    const shown = quoted === safePost.quoted ? safePost : { ...safePost, quoted };
    return asStub ? { ...shown, deleted: true } : shown;
  }, [asStub, quotedDeletedLocally, safePost]);
  // A private post the reader can't open, left out of a list that hides those (undecided while it is read).
  const privateRead = usePrivatePost(post, !pending);
  const hiddenUnreadable =
    hideUnreadablePrivate &&
    post.encrypted &&
    post.author.id !== viewerId &&
    (privateRead.isLoading || lockedForViewer(post, privateRead.data, viewerId));
  // Removal lookups for the stubs this card shows: none for a card that is not drawn, deleted or blocked.
  const stubsShown =
    !pending && !safety.hidden && !(removed && !asStub) && !hiddenUnreadable && !post.deleted && !post.viewer?.authorBlocked;
  const quoteStub = useMissingStub(
    stubsShown && !post.quoted && post.quotedPostId
      ? { id: post.quotedPostId, kind: post.quotedKind, proven: post.quotedRemoved }
      : undefined,
  );
  const parentFound = useMissingStub(
    stubsShown && replyParentMissing
      ? { id: replyParentMissing.id, kind: replyParentMissing.kind, proven: true }
      : undefined,
  );
  const replyParentStub =
    cardProps.replyParentStub ??
    (replyParentMissing
      ? { kind: replyParentMissing.kind ?? 'post', ...(parentFound ?? { state: 'unavailable' as const }) }
      : undefined);
  const linkedDeletedLocally = usePostRemoved(safety.linked?.post.id ?? '');
  const privateLinked = useMemo(() => {
    const linked = safety.linked?.post;
    return linked && linkedDeletedLocally ? { ...linked, deleted: true } : linked;
  }, [safety.linked, linkedDeletedLocally]);
  const mediaGated = cardProps.mediaGated ?? safety.gates.mediaGated;
  // The card's NSFW cover, as PostCard draws it: the preview reads nothing over the network until Show (PRD FEED-12).
  const [nsfwRevealed] = useSensitiveReveal(post.id);
  const nsfwCovered = (cardProps.nsfwGated ?? safety.gates.nsfwGated) === true && !post.deleted && !nsfwRevealed;
  const linkPreview = usePostLinkPreview(post, {
    mediaGated,
    nsfwCovered,
    enabled: !pending && !safety.hidden && !(removed && !asStub),
  });
  const capabilities = useCapabilities();
  const { external } = useMediaUrls();

  const own = viewerId !== null && viewerId === post.author.id;
  const detail = cardProps.variant === 'detail';
  const hidingPrivate = useHideUnreadablePrivate();
  const repostQuoteCounts = useRepostQuoteCounts(post, detail && capabilities?.repostsAreQuotes === true);
  // A bare repost's target comes without the viewer's follow of its author: offer no follow item then.
  const followKnown =
    viewerId === null || !listed.bareRepost || typeof listed.quoted?.viewer?.followsAuthor === 'boolean';

  const { actions, onSelect } = useMemo(() => {
    // A bare repost's marks are unknown until engage.stats answers: acting on a guess would send a
    // duplicate. Its buttons wait with a spinner meanwhile (`marksLoading`); after a failed read a
    // press reads them again. Signed out, the sign-in sheet comes first either way.
    const known = (action: () => void) => () =>
      requireAuth(() => {
        if (marksPending) reloadMarks?.();
        else action();
      });

    const like = own ? undefined : known(() => sendWrite(likeWrite, { post, like: !post.viewer?.liked }));

    const deleteQuote = () => {
      if (!viewerId) return;
      const ask = (quoteId: string) => {
        const target: TargetRef = { id: quoteId, kind: 'post', ownerId: viewerId, rootPostId: null };
        confirmDelete(target, 'quote', post.id).catch(() => undefined);
      };
      const known = post.viewer?.ownQuoteId;
      if (known) {
        ask(known);
        return;
      }
      // The quote in the viewer's slot is not loaded yet (the engine refused the repost for it):
      // read it, then ask. Only a read that cannot find it says anything.
      readEngageStats(post.id, post.kind)
        .then((stats) => {
          const quoteId = stats?.viewer?.ownQuoteId;
          if (quoteId) ask(quoteId);
          else toast.error(UNDO_REPOST_FAILED);
        })
        .catch(() => toast.error(UNDO_REPOST_FAILED));
    };

    const repost = (on: boolean) => {
      mediumImpact();
      sendWrite(repostWrite, { post, repost: on, onQuoteHasText: deleteQuote }, on ? 'Reposted!' : 'Removed repost');
    };

    const quote = () => requireAuth(() => router.push({ pathname: '/compose', params: { quote: post.id } }));

    const bookmark = known(() => {
      const on = !post.viewer?.bookmarked;
      sendWrite(bookmarkWrite, { post, bookmark: on }, on ? addedToBookmarksMessage : 'Removed from bookmarks');
    });

    const follow = () =>
      requireAuth(() => {
        const on = post.viewer?.followsAuthor !== true;
        if (on) lightImpact();
        sendWrite(followWrite, { authorId: post.author.id, follow: on });
      });

    const openEngagements = (tab?: EngagementCountTab) =>
      router.push({ pathname: '/post/[id]/engagements', params: { id: post.id, kind: post.kind, ...(tab ? { tab } : {}) } });

    const menuActions: Record<string, () => void> = {
      follow,
      engagements: () => openEngagements(),
      'copy-link': () => copyText(postWebUrl(post), 'Link copied to clipboard'),
      share: () => sharePost(post),
      delete: () => {
        // A v10 quote holds the viewer's one slot on the post it quotes: deleting it frees that.
        const quotedPostId = capabilities?.repostsAreQuotes ? post.quotedPostId : undefined;
        confirmDelete(targetOf(post), post.kind, quotedPostId, post.kind === 'reply' ? post.parentId : undefined).catch(() => undefined);
      },
      block: () => requireAuth(() => router.push({ pathname: '/block/[userId]', params: { userId: post.author.id } })),
      report: () => {
        const openReport = () =>
          router.push({ pathname: '/report/[postId]', params: { postId: post.id, kind: post.kind } });
        // Where the contract takes no reports, the sheet offers an email, which needs no account (PRD SAFE-05).
        if (capabilities?.reports === false) openReport();
        else requireAuth(openReport);
      },
      ...(onRemoveBookmark ? { 'remove-bookmark': () => onRemoveBookmark(listed) } : {}),
      'hide-private': hidePrivateFromMenu,
    };
    const onSelect = (id: string) => menuActions[id]?.();

    const reposterId = post.repostedBy?.id;
    const quoted = post.quoted;
    const actions: PostCardActions = {
      // The detail card is the open post: tapping it again would push it twice.
      // The detail is seeded with the post as it is: a seeded quote would show beside the link.
      onPress: detail ? undefined : () => openPost(linkEmbed === 'shown' ? { ...post, quoted: undefined } : post),
      onCountPress: openEngagements,
      onAuthorPress: () => openUser(post.author.id),
      onReposterPress: reposterId ? () => openUser(reposterId) : undefined,
      onCopyId: () => copyText(post.author.id, 'Identity ID copied'),
      onReply: () => requireAuth(() => router.push({ pathname: '/compose', params: { replyTo: post.id } })),
      onRepost: known(() =>
        showActionSheet({
          actions: repostSheet(post, capabilities, {
            repost: () => repost(true),
            undo: () => repost(false),
            quote,
            deleteQuote,
          }),
        }),
      ),
      onLike: like,
      onBookmark: bookmark,
      onShare: () => sharePost(post),
      onQuotePress: quoted
        ? () => (linkEmbed === 'shown' && embedLink ? openLinkedPost(embedLink, quoted) : openPost(quoted))
        : undefined,
      onReplyParentPress: replyParent ? () => openPost(replyParent) : undefined,
      onMediaPress: (index) => router.push({ pathname: '/media', params: { postId: post.id, index: String(index) } }),
      onLinkPress: (url) => openPostLink(url, external),
      onLinkPreviewPress: (url) => openPostLink(url, external),
      onMentionPress: openUser,
      onHashtagPress: openHashtag,
      onCashtagPress: openHashtag,
      onVotePress: (choices) => {
        const pollId = post.poll?.id;
        if (pollId) requireAuth(() => sendWrite(pollVoteWrite, { pollId, choices }));
      },
    };
    return { actions, onSelect };
  }, [post, own, marksPending, reloadMarks, viewerId, capabilities, external, detail, onRemoveBookmark, listed, replyParent, linkEmbed, embedLink]);
  // A private post: decrypted for the viewer, or why not (and what to do about it).
  const privateCard = usePrivateBody(post, {
    variant: detail ? 'detail' : 'feed',
    tagMaxLength: tagMaxLength(capabilities?.hashtagsInline === true),
    handlers: actions,
    // A post still publishing is its optimistic card: nothing on the chain to read yet.
    enabled: !pending,
    // The card's own gate (its props win over the safety gates, as PostCard spreads them).
    mediaGated,
    onRevealMedia: cardProps.onRevealMedia ?? safety.gates.onRevealMedia,
    linkEmbed: privateLinkEmbed(privateLink.link, privateLinked, privateLink.loading, safety.linked, cardProps.onRevealMedia ?? safety.gates.onRevealMedia),
  });
  // A private post locked for the viewer offers to leave them all out of feeds, until they do.
  const offerHidePrivate = privateCard.unreadable === true && !hidingPrivate;
  const menu = useMemo(() => {
    const items = menuItems(post, own, followKnown, onRemoveBookmark !== undefined, offerHidePrivate);
    return items.length > 0 ? { items, onSelect } : undefined;
  }, [post, own, followKnown, onRemoveBookmark, offerHidePrivate, onSelect]);

  // A bare repost whose target its removal lookup proved gone (a reply a moderator removed, which no feed
  // join proves): it leaves browsing lists for everyone but its reposter, as one the join proved does.
  const repostOfGone =
    removal === 'hide' &&
    post.bareRepost &&
    !post.quoted &&
    safetyViewerId !== post.author.id &&
    (quoteStub?.state === 'removed' || quoteStub?.state === 'deleted');
  if ((removed && !asStub) || safety.hidden || repostOfGone) return null;
  const { unreadable, ...privateProps } = privateCard;
  if (hideUnreadablePrivate && unreadable) return null;

  if (pending) {
    return (
      <PostCard
        {...safety.gates}
        {...cardProps}
        replyParent={replyParent}
        variant="optimistic"
        post={post}
        linkEmbed={linkEmbed}
        viewerId={viewerId ?? undefined}
        writeStatus={pending}
        actions={{ onAuthorPress: actions.onAuthorPress }}
        privateBody={post.encrypted ? <PendingPrivateBody post={post} /> : undefined}
      />
    );
  }

  return (
    <PostCard
      {...safety.gates}
      linkPreview={linkPreview}
      {...cardProps}
      replyParent={replyParent}
      replyParentStub={replyParentStub}
      quoteStub={quoteStub}
      post={post}
      viewerId={viewerId ?? undefined}
      canRepost={capabilities?.repostable[post.kind] ?? true}
      canBookmark={capabilities?.bookmarkable[post.kind] ?? true}
      // Signed out, the sign-in sheet comes first: the marks don't matter.
      marksLoading={marksLoading && viewerId !== null}
      // A tag longer than the contract stores (61 characters on dev, 63 elsewhere) shows as plain text.
      tagMaxLength={tagMaxLength(capabilities?.hashtagsInline === true)}
      poll={poll}
      linkEmbed={linkEmbed}
      repostQuoteCounts={repostQuoteCounts}
      actions={actions}
      menu={menu}
      {...privateProps}
      canReply={cardProps.canReply === false ? false : (privateProps.canReply ?? cardProps.canReply)}
    />
  );
});
