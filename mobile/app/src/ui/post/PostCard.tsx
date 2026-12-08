import { memo, useCallback, useMemo, useState, type ReactNode } from 'react';
import { AccessibilityInfo, Platform, Pressable, View, type AccessibilityActionEvent } from 'react-native';
import { ArrowPathIcon, EllipsisHorizontalIcon } from 'react-native-heroicons/outline';
import { LockClosedIcon } from 'react-native-heroicons/solid';

import {
  cn,
  formatNumber,
  normalizeDpnsUsername,
  truncateId,
} from '~/lib-allowlist';

import { showActionSheet } from '../action-sheet';
import { Avatar } from '../Avatar';
import { ContextMenu, type MenuItem } from '../ContextMenu';
import { handleOf, keepHandlesWhole } from '../handle';
import { IconButton } from '../IconButton';
import { LinkText } from '../LinkText';
import { RichText, type RichTextHandlers } from '../rich-text/RichText';
import { Skeleton } from '../Skeleton';
import { lightImpact } from '../haptics';
import { Text } from '../Text';
import { hitSlopFor, monoFont, tw, useColors, useLargeText } from '../tokens';
import { useMediaUrls } from '../media-url';
import { RelativeTime } from '../RelativeTime';
import { displayText, inlineTargets, splitUrl, stripLink, tagTarget, type InlinePart } from '../rich-text/parse';
import { WriteStatus, writeStatusLinks, type WriteStatusProps } from '../WriteStatus';
import { useRipple } from '../ripple';
import { useRelativeTime } from '../use-relative-time';
import { LinkPreviewCard } from './LinkPreviewCard';
import { MediaGrid, mediaKindLabel } from './MediaGrid';
import { PollCard } from './PollCard';
import { pickOption, pollBallot, pollSpokenLabel, usePollClock, usePollSelection } from './poll-ballot';
import { PostActionBar, plural, repostSplitParts, splitPartLabel } from './PostActionBar';
import { DeletedLine, PostStub, spokenStub, stubText } from './PostStub';
import { ModerationLabel, moderationLabelText } from './ModerationLabel';
import { PrivatePostPlaceholder } from './PrivatePostPlaceholder';
import { QuoteEmbed, QuoteSkeleton, embedCanBeCovered } from './QuoteEmbed';
import { SensitiveGate, useSensitiveReveal } from './SensitiveGate';
import type { CardKind, CardLinkPreview, CardPoll, CardPost, Loadable } from './types';

/** Feed cards clamp long text and link to the detail (UX_SPEC §2.4.4). */
const FEED_MAX_LINES = 12;

export type PostCardVariant = 'feed' | 'detail' | 'compact' | 'optimistic';

export interface PostCardActions extends RichTextHandlers {
  /** Open the post (feed) — the card's own tap. */
  onPress?: () => void;
  /** A long press, when there is no `menu`. */
  onLongPress?: () => void;
  onAuthorPress?: () => void;
  onReposterPress?: () => void;
  /** Copy a nameless author's identity id (PRD AUTH-15). */
  onCopyId?: () => void;
  onMore?: () => void;
  onReply?: () => void;
  onRepost?: () => void;
  onLike?: () => void;
  onBookmark?: () => void;
  onShare?: () => void;
  onQuotePress?: () => void;
  /** Open the reply's parent, from its embed under "Replying to". */
  onReplyParentPress?: () => void;
  onMediaPress?: (index: number) => void;
  onLinkPreviewPress?: (url: string) => void;
  onVotePress?: (choices: number[]) => void;
  /** Detail only: a count in the counts row, to open that engagements tab (UX_SPEC §4.9). */
  onCountPress?: (tab: EngagementCountTab) => void;
}

/** The counts row's entries, by the engagements tab each one opens. */
export type EngagementCountTab = 'reposts' | 'quotes' | 'likes';

/**
 * Detail only: the counts row's reposts and quotes told apart where
 * `post.stats` lumps them together (v10 keeps a bare repost as a quote
 * post). `truncated`: read off a list that filled up, so floors ("100+").
 */
export interface RepostQuoteCounts {
  reposts: number;
  quotes: number;
  truncated: boolean;
}

/**
 * Why a post that should be there is gone, as its removal lookup answers
 * (`moderation.missingStates`): removed by the moderators (with their reason,
 * when given), deleted by its author, unreadable or unavailable.
 */
export interface MissingStub {
  state: 'removed' | 'deleted' | 'failed' | 'unavailable';
  reason?: string;
}

/** A reply's parent that can't be shown: deleted by its author (still listed), or proved absent. */
export interface ReplyParentStub extends MissingStub {
  kind: CardKind;
}

export interface PostCardProps {
  post: CardPost;
  variant?: PostCardVariant;
  /** The signed-in identity: "You reposted". */
  viewerId?: string;
  /** Cover with the NSFW gate. The caller applies the viewer's NSFW mode; defaults to `post.sensitive`. */
  nsfwGated?: boolean;
  /** Media from someone the viewer doesn't follow (UX_SPEC §2.7). */
  mediaGated?: boolean;
  onRevealMedia?: () => void;
  linkPreview?: Loadable<CardLinkPreview>;
  poll?: Loadable<CardPoll>;
  /** The quoted post is still loading (shows the quote skeleton). */
  quoteLoading?: boolean;
  /** Why the quoted post is gone, once its removal lookup answers; until then, removed when `post.quotedRemoved`, else unavailable. */
  quoteStub?: MissingStub;
  /**
   * The text's first link is a post on yap.pr, embedded in the quote slot
   * (web's internal post embed): `shown` as `post.quoted`, or still loading.
   * Either way the link leaves the text.
   */
  linkEmbed?: 'loading' | 'shown';
  /** The quoted post under the viewer's NSFW mode; defaults to `post.quoted.sensitive`. */
  quoteNsfwGated?: boolean;
  /** The quoted author is media-gated for the viewer (their own follow state, not this author's). */
  quoteMediaGated?: boolean;
  /** How to name the parent, for "Replying to @carol" ("@name", or the truncated id `handleOf` gives). */
  replyingTo?: string;
  /** The parent is deleted or gone: its stub under "Replying to". */
  replyParentStub?: ReplyParentStub;
  /** The parent itself, embedded under "Replying to" as a quote is (a profile's Replies tab). */
  replyParent?: CardPost;
  /** The parent under the viewer's NSFW mode; defaults to `replyParent.sensitive`. */
  replyParentNsfwGated?: boolean;
  /** The parent's author is media-gated for the viewer. */
  replyParentMediaGated?: boolean;
  /** The author's name is still resolving: skeleton bars in the header. */
  authorPending?: boolean;
  /** Engine capabilities for this post's kind. */
  canRepost?: boolean;
  canBookmark?: boolean;
  /** The viewer's marks are still loading: like, repost and bookmark wait with a spinner (`PostActionBar`). */
  marksLoading?: boolean;
  /** The optimistic variant's write status. */
  writeStatus?: WriteStatusProps;
  /**
   * Detail only: the counts row's reposts and quotes, when `post.stats`
   * cannot tell them apart; `null` while they are unknown, which leaves
   * them out of the row. Omitted, the row reads `post.stats`.
   */
  repostQuoteCounts?: RepostQuoteCounts | null;
  /**
   * The post's menu (PRD ENG-08): the "⋯" dropdown, also shown as an
   * action sheet on a long press and for screen readers. Not a card-wide
   * UIContextMenu: the iOS menu view is a UIButton, which would swallow
   * every tap inside the card.
   */
  menu?: PostCardMenu;
  tagMaxLength?: number;
  actions?: PostCardActions;
  /**
   * A private post's body (the decrypted text, or why it doesn't open), in
   * place of the "Private post" panel.
   */
  privateBody?: ReactNode;
  /** The post a private post's text links to, as its body embeds it: spoken with the card, with its screen-reader actions. */
  privateLink?: PrivateLinkSummary;
  /** Whether Reply is offered; by default not on a private or deleted post. */
  canReply?: boolean;
  /** A private post's decrypted text, for the screen-reader summary. */
  privateText?: string;
  /**
   * What the viewer can do about a private post that doesn't open (request
   * access, try again…): the card is one element to a screen reader, so its
   * panel's button is offered as an action too.
   */
  privateAction?: { label: string; run: () => void };
  /** A private post's decrypted text carries an image (for the screen reader's "Show media"). */
  privateMedia?: boolean;
}

export interface PostCardMenu {
  items: MenuItem[];
  onSelect: (id: string) => void;
}

const noop = () => undefined;

/**
 * Long press and the screen-reader "More": the menu as an action sheet, after
 * a long-press haptic on Android (UX_SPEC §2.4). Not the "⋯" dropdown from
 * code: @react-native-menu's Android `show()` sends a null command argument,
 * which the New Architecture rejects with a native exception.
 */
function openPostMenu(menu: PostCardMenu) {
  if (Platform.OS === 'android') lightImpact();
  showMenuSheet(menu);
}

/** The menu as an action sheet. */
function showMenuSheet({ items, onSelect }: PostCardMenu) {
  showActionSheet({
    actions: items.map((item) => ({
      label: keepHandlesWhole(item.title),
      destructive: item.destructive,
      onPress: () => onSelect(item.id),
    })),
  });
}

function MoreButton({
  post,
  menu,
  onMore,
}: {
  post: CardPost;
  menu?: PostCardMenu;
  onMore?: () => void;
}) {
  const c = useColors();
  const ripple = useRipple('icon');
  const label = post.kind === 'reply' ? 'Reply options' : 'Post options';
  const testID = `more-btn-${post.id}`;
  if (!menu) {
    return (
      <IconButton
        icon={EllipsisHorizontalIcon}
        accessibilityLabel={label}
        onPress={onMore}
        testID={testID}
        className="-my-1.5 -mr-2"
      />
    );
  }
  // The native menu opens on the tap. The touch's JS target is the menu view itself (on iOS a
  // UIButton, which hides its children from React Native's hit test), so the no-op Pressable
  // around it is what claims the press: without it the card's own press would open the post.
  return (
    <Pressable
      android_ripple={ripple}
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={noop}
      testID={testID}
      // 44 pt, like IconButton's hit area (UX_SPEC §6.4), without growing the header.
      className="-my-2.5 -mr-3 h-11 w-11"
    >
      <ContextMenu items={menu.items} onSelect={menu.onSelect} testID={`more-menu-${post.id}`}>
        <View className="h-11 w-11 items-center justify-center">
          <EllipsisHorizontalIcon size={20} color={c.textSecondary} />
        </View>
      </ContextMenu>
    </Pressable>
  );
}

function RepostBanner({
  repostedBy,
  viewerId,
  onPress,
}: {
  repostedBy: NonNullable<CardPost['repostedBy']>;
  viewerId?: string;
  onPress?: () => void;
}) {
  const c = useColors();
  const name =
    repostedBy.id === viewerId
      ? 'You'
      : repostedBy.displayName || (repostedBy.username ? `@${repostedBy.username}` : 'Someone');
  return (
    <Pressable
      accessibilityRole="link"
      onPress={onPress}
      disabled={!onPress}
      testID="repost-banner"
      // Aligns the label with the text column: 48 avatar + 12 gap − 16 icon − 4 gap.
      className="mb-1 ml-10 flex-row items-center gap-1 self-start"
    >
      <ArrowPathIcon size={16} color={c.textSecondary} />
      <Text variant="subhead" tone="secondary">
        <Text variant="subheadStrong" tone="secondary">
          {name}
        </Text>{' '}
        reposted
      </Text>
    </Pressable>
  );
}

function Header({
  post,
  pending,
  more,
  actions,
}: {
  post: CardPost;
  pending: boolean;
  /** The "⋯" button, when the card has one. */
  more: ReactNode;
  actions: PostCardActions;
}) {
  const c = useColors();
  const largeText = useLargeText();
  const { author } = post;

  const name = pending ? (
    <Skeleton width={96} />
  ) : (
    <Text variant="subheadStrong" numberOfLines={1} style={{ flexShrink: 10 }}>
      {author.displayName}
    </Text>
  );
  const handle = pending ? (
    <Skeleton width={64} />
  ) : author.username ? (
    <Text variant="subhead" tone="secondary" numberOfLines={1} style={{ flexShrink: 1 }}>
      @{author.username}
    </Text>
  ) : (
    // A nameless author shows the identity id; tapping copies it.
    <Text
      variant="subhead"
      tone="secondary"
      numberOfLines={1}
      style={[monoFont, { flexShrink: 1 }]}
      onPress={actions.onCopyId}
      accessibilityRole={actions.onCopyId ? 'button' : undefined}
      accessibilityLabel={actions.onCopyId ? 'Copy identity ID' : undefined}
      suppressHighlighting
    >
      {truncateId(author.id)}
    </Text>
  );
  const timeText = (
    <RelativeTime date={post.createdAt} prefix="· " variant="subhead" tone="secondary" className="shrink-0" />
  );

  return (
    <View className="min-h-6 flex-row items-start gap-1">
      {/* At accessibility sizes the handle and time wrap under the name (UX_SPEC §6.1). */}
      <View className={cn('flex-1', largeText ? 'gap-0.5' : 'flex-row items-center gap-1')}>
        {name}
        {largeText ? (
          <View className="flex-row flex-wrap items-center gap-1">
            {handle}
            {timeText}
          </View>
        ) : (
          <>
            {handle}
            {timeText}
          </>
        )}
      </View>
      {post.encrypted ? (
        <View className="h-6 justify-center" accessibilityLabel="Private">
          <LockClosedIcon size={16} color={c.private} />
        </View>
      ) : null}
      {more}
    </View>
  );
}

/** Runs the handler a tap on that span would, normalized as RichText does. */
function pressInline(
  target: InlinePart,
  actions: PostCardActions,
  external: (url: string) => string | null,
  tagMaxLength?: number,
) {
  switch (target.type) {
    case 'mention':
      return actions.onMentionPress?.(normalizeDpnsUsername(target.value.slice(1)));
    case 'hashtag':
    case 'cashtag': {
      // inlineTargets leaves out a tag too long to index, so this always has one.
      const tag = tagTarget(target.value, tagMaxLength);
      if (tag === null) return undefined;
      return target.type === 'hashtag' ? actions.onHashtagPress?.(tag) : actions.onCashtagPress?.(tag);
    }
    case 'url': {
      const url = external(splitUrl(target.value).href);
      return url ? actions.onLinkPress?.(url) : undefined;
    }
  }
}

/** A quote proved gone, until its removal lookup says why. */
const REMOVED_QUOTE: MissingStub = { state: 'removed' };
const UNAVAILABLE_QUOTE: MissingStub = { state: 'unavailable' };

/** The parent's stub: the one given, or a deleted line for a parent that is itself deleted; none on a deleted reply. */
function parentStubOf(post: CardPost, stub?: ReplyParentStub, parent?: CardPost): ReplyParentStub | undefined {
  if (post.deleted) return undefined;
  if (stub) return stub;
  return parent?.deleted ? { state: 'deleted', kind: parent.kind } : undefined;
}

/** The parent embed, spoken: its blocked or hidden stub, or its author and (uncovered) text. */
function spokenParent(parent: CardPost, covered: boolean): string {
  if (parent.viewer?.authorBlocked) return `${stubText('blocked', parent.kind)}.`;
  if (parent.moderation?.withheld) return stubText('hidden', parent.kind);
  const hidden = covered || parent.encrypted;
  return `${parent.author.displayName}${hidden ? '' : `, ${parent.content}`}.`;
}

/** The screen-reader summary of a card (UX_SPEC §6.2). */
/** What a post card says of an embedded post: its stub, or its author and (unless covered) its text. */
function spokenEmbed(label: string, embed: CardPost, covered: boolean): string {
  if (embed.viewer?.authorBlocked) return `${stubText('blocked', 'post')}.`;
  if (embed.moderation?.withheld) return `${label}: ${stubText('hidden', embed.kind)}`;
  const hidden = covered || !embedCanBeCovered(embed);
  return `${label}: ${embed.author.displayName}${hidden ? '' : `, ${embed.content}`}.`;
}

/** A private post's linked post (`PostCardProps.privateLink`). */
export interface PrivateLinkSummary {
  post: CardPost;
  nsfwGated: boolean;
  mediaGated: boolean;
  /** Opens it; none for a stub. */
  open?: () => void;
}

function postAccessibilityLabel(
  post: CardPost,
  extras: {
    time: string;
    content: string;
    repostedBy?: string;
    replyingTo?: string;
    replyParentStub?: ReplyParentStub;
    replyParent?: CardPost;
    replyParentCovered: boolean;
    quoteCovered: boolean;
    /** `post.quoted` is the post the text links to (web's internal post embed), not a quote. */
    quoteLinked?: boolean;
    quoteStub?: MissingStub;
    /** Detail: the counts row's reposts and quotes, which the summary repeats (D-L4a-009). */
    repostSplit?: RepostQuoteCounts | null;
    /** A private post's decrypted text. */
    privateText?: string;
    privateLink?: PrivateLinkSummary;
    /** The linked post is under its own NSFW cover (not revealed this session). */
    privateLinkCovered: boolean;
    /** The poll, spoken (`pollSpokenLabel`). */
    poll?: string;
  },
): string {
  const parts = [`${post.author.displayName}, ${handleOf(post.author)}, ${extras.time}.`];
  if (extras.repostedBy) parts.push(`Reposted by ${extras.repostedBy}.`);
  const parentStub = parentStubOf(post, extras.replyParentStub, extras.replyParent);
  const parent = post.deleted || parentStub ? undefined : extras.replyParent;
  if (extras.replyingTo && !parentStub && !parent) parts.push(`Replying to ${extras.replyingTo}.`);
  const moderated = post.moderation ? moderationLabelText(post.moderation) : null;
  if (moderated) parts.push(`${moderated}.`);
  if (post.deleted) parts.push(stubText('deleted', post.kind));
  else if (post.encrypted) parts.push(extras.privateText ? `Private post: ${extras.privateText}.` : 'Private post.');
  else if (extras.content) parts.push(`${extras.content}.`);
  const linked = post.encrypted && !post.deleted ? extras.privateLink : undefined;
  if (linked) parts.push(spokenEmbed('Linked post', linked.post, extras.privateLinkCovered));
  if (post.quoted) parts.push(spokenEmbed(extras.quoteLinked ? 'Linked post' : 'Quote', post.quoted, extras.quoteCovered));
  else if (post.quotedPostId && !post.deleted) {
    const stub = extras.quoteStub ?? (post.quotedRemoved ? REMOVED_QUOTE : UNAVAILABLE_QUOTE);
    parts.push(`Quote: ${spokenStub(stub.state, post.quotedKind ?? 'post', stub.reason)}`);
  }
  for (const media of post.media) {
    const kind = mediaKindLabel(media.type);
    parts.push(`${kind}: ${media.alt || kind.toLowerCase()}.`);
  }
  if (extras.poll && !post.deleted && !post.encrypted) parts.push(extras.poll);
  if (parentStub) {
    if (extras.replyingTo) parts.push(`Replying to ${extras.replyingTo}.`);
    parts.push(
      parentStub.state === 'unavailable'
        ? `Replying to a ${parentStub.kind === 'reply' ? 'reply' : 'post'} that is unavailable.`
        : `${extras.replyingTo ? '' : 'Replying to: '}${spokenStub(parentStub.state, parentStub.kind, parentStub.reason)}`,
    );
  } else if (parent) {
    parts.push(`Replying to${extras.replyingTo ? ` ${extras.replyingTo}` : ''}: ${spokenParent(parent, extras.replyParentCovered)}`);
  }
  const { replies, reposts, quotes, likes } = post.stats;
  const split = repostSplitParts(extras.repostSplit);
  const shared = split ? split.map(splitPartLabel).join(', ') : plural(reposts + quotes, 'repost', 'reposts');
  parts.push(`${plural(replies, 'reply', 'replies')}, ${shared}, ${plural(likes, 'like', 'likes')}.`);
  return parts.join(' ');
}

/**
 * The post cell (UX_SPEC §2.4, web components/post/post-card.tsx), purely
 * presentational: data in, callbacks out. Variants: `feed` (clamped text),
 * `detail` (full text, larger type, absolute time and counts), `compact`
 * (no action bar; thread parents, compose preview) and `optimistic` (the
 * write-status line instead of the action bar).
 *
 * It is memoized: lists must pass stable props, above all a memoized
 * `actions` object (`useMemo` keyed by the post), or every card re-renders
 * on every list render. The live time is its own leaf (`RelativeTime`).
 */
export const PostCard = memo(function PostCard({
  post,
  variant = 'feed',
  viewerId,
  nsfwGated,
  mediaGated = false,
  onRevealMedia,
  linkPreview,
  poll,
  quoteLoading = false,
  quoteStub,
  linkEmbed,
  quoteNsfwGated,
  quoteMediaGated = false,
  replyingTo,
  replyParentStub,
  replyParent,
  replyParentNsfwGated,
  replyParentMediaGated = false,
  authorPending = false,
  canRepost = true,
  canBookmark = true,
  marksLoading = false,
  writeStatus,
  repostQuoteCounts,
  tagMaxLength,
  menu,
  actions = {},
  privateBody,
  privateLink,
  canReply: replyable,
  privateText,
  privateAction,
  privateMedia = false,
}: PostCardProps) {
  const [revealed, reveal] = useSensitiveReveal(post.id);
  // The linked post's own cover, shared with its embed (QuoteEmbed reads the same reveal).
  const [linkRevealed, revealLink] = useSensitiveReveal(privateLink?.post.id ?? '');
  const linkCovered = privateLink?.nsfwGated === true && !linkRevealed;
  // The quote's cover, shared with its embed in the same way; a deleted or private quote has none.
  const [quoteRevealed, revealQuote] = useSensitiveReveal(post.quoted?.id ?? '');
  const quoteCovered =
    post.quoted !== undefined &&
    (quoteNsfwGated ?? post.quoted.sensitive) &&
    !quoteRevealed &&
    embedCanBeCovered(post.quoted);
  // The embedded reply parent's cover, shared with its embed the same way.
  const [parentRevealed, revealParent] = useSensitiveReveal(replyParent?.id ?? '');
  const { external } = useMediaUrls();
  // A link's post shown in the quote slot is named as what it is.
  const quoteNoun = linkEmbed === 'shown' ? 'linked post' : 'quoted post';
  // Whether the feed text overflowed, keyed by post so a recycled cell re-measures.
  const [clampedId, setClampedId] = useState<string>();
  const clamped = clampedId === post.id;
  const postId = post.id;
  // Stable, so RichText's memo holds across renders.
  const measureClamp = useCallback(
    (lines: number) => {
      if (lines > FEED_MAX_LINES) setClampedId(postId);
    },
    [postId],
  );
  // A legacy poll post shows the poll, not its link (web stripPollrPollLink).
  const pollLink = post.poll?.linkUrl;
  const content = useMemo(
    () => (pollLink ? stripLink(post.content, pollLink) : post.content),
    [post.content, pollLink],
  );
  const previewShown = linkPreview !== undefined && linkPreview !== 'error' && !(typeof linkPreview === 'object' && linkPreview.gated);
  const firstUrlHidden = previewShown || linkEmbed !== undefined;

  const ripple = useRipple();
  // Live like the visible time, so the screen reader does not keep the first one.
  const spokenTime = useRelativeTime(post.createdAt, 'spoken');
  // The poll's picks, shared with PollCard: its options are picked here too, by screen-reader actions (D-957).
  const pollShown = poll === undefined || poll === 'loading' || poll === 'error' ? null : poll;
  const [pollSelected, setPollSelected] = usePollSelection(pollShown, viewerId);
  const pollClock = usePollClock(pollShown?.endsAt ?? null);
  if (post.viewer?.authorBlocked) {
    // The stub keeps a menu only where one is given for it (Bookmarks' "Remove bookmark", PRD ENG-04).
    const stubMenu = variant === 'compact' ? undefined : menu;
    return (
      <PostStub
        state="blocked"
        kind={post.kind}
        more={stubMenu ? <MoreButton post={post} menu={stubMenu} /> : undefined}
        onMore={stubMenu ? () => openPostMenu(stubMenu) : undefined}
      />
    );
  }

  if (post.moderation?.withheld) {
    // A post the moderators hid, reached by id or in a thread: its place, none of its content (never "removed").
    return <PostStub state="hidden" kind={post.kind} testID={`stub-hidden-${post.id}`} />;
  }

  const gated = (nsfwGated ?? post.sensitive) && !post.deleted;
  const parentStub = parentStubOf(post, replyParentStub, replyParent);
  const parent = post.deleted || parentStub ? undefined : replyParent;
  const parentEmbedded = parent && !parent.viewer?.authorBlocked && !parent.moderation?.withheld ? parent : undefined;
  const parentGated = (replyParentNsfwGated ?? parent?.sensitive) === true;
  const parentCovered = parentGated && !parentRevealed;
  const covered = gated && !revealed;
  const detail = variant === 'detail';
  const posting =
    variant === 'optimistic' &&
    (writeStatus?.status.state === 'posting' || writeStatus?.status.state === 'threadProgress');
  const showActionBar = (variant === 'feed' || detail) && !post.deleted;
  const canReply = replyable ?? (!post.encrypted && !post.deleted);
  const repostTotal = post.stats.reposts + post.stats.quotes;
  const reposter = post.repostedBy
    ? post.repostedBy.id === viewerId
      ? 'you'
      : post.repostedBy.displayName || post.repostedBy.username
    : undefined;

  // The post's own quote, under its text; a private post's too, as on web (its quote is not encrypted).
  let quoteSlot: ReactNode = null;
  if (!post.deleted) {
    if (post.quoted?.viewer?.authorBlocked) {
      quoteSlot = <PostStub state="blocked" variant="embed" />;
    } else if (post.quoted?.moderation?.withheld) {
      quoteSlot = <PostStub state="hidden" kind={post.quoted.kind} variant="embed" />;
    } else if (post.quoted) {
      quoteSlot = (
        <QuoteEmbed
          post={post.quoted}
          nsfwGated={quoteNsfwGated ?? post.quoted.sensitive}
          mediaGated={quoteMediaGated}
          onRevealMedia={onRevealMedia}
          onPress={actions.onQuotePress}
        />
      );
    } else if (post.quotedPostId && (post.quotedRemoved || quoteStub)) {
      const stub = quoteStub ?? REMOVED_QUOTE;
      quoteSlot = <PostStub state={stub.state} kind={post.quotedKind} reason={stub.reason} variant="embed" />;
    } else if (post.quotedPostId) {
      quoteSlot = quoteLoading ? <QuoteSkeleton /> : <PostStub state="unavailable" kind={post.quotedKind} variant="embed" />;
    } else if (linkEmbed === 'loading') {
      quoteSlot = <QuoteSkeleton />;
    }
  }

  let body: ReactNode;
  if (post.deleted) {
    body = <DeletedLine kind={post.kind} />;
  } else if (post.encrypted) {
    body = (
      <>
        {privateBody ?? <PrivatePostPlaceholder />}
        {quoteSlot}
      </>
    );
  } else {
    body = (
      <>
        <ModerationLabel moderation={post.moderation} />
        {content ? (
          <View className="mt-0.5">
            <RichText
              text={content}
              variant={detail ? 'bodyLarge' : 'body'}
              numberOfLines={clamped ? FEED_MAX_LINES : undefined}
              hideFirstUrl={firstUrlHidden}
              tagMaxLength={tagMaxLength}
              onLineCount={variant === 'feed' && !clamped ? measureClamp : undefined}
              onMentionPress={actions.onMentionPress}
              onHashtagPress={actions.onHashtagPress}
              onCashtagPress={actions.onCashtagPress}
              onLinkPress={actions.onLinkPress}
            />
            {clamped ? (
              <LinkText label="Show more" onPress={actions.onPress} className="mt-1" testID="show-more" />
            ) : null}
          </View>
        ) : null}
        {poll ? (
          <PollCard
            poll={poll}
            clock={pollClock}
            selected={pollSelected}
            onSelect={setPollSelected}
            onVotePress={actions.onVotePress}
          />
        ) : null}
        {quoteSlot}
        <MediaGrid
          media={post.media}
          gated={mediaGated}
          onReveal={onRevealMedia}
          onMediaPress={actions.onMediaPress}
        />
        {linkPreview ? (
          <LinkPreviewCard
            preview={linkPreview}
            mediaGated={mediaGated}
            onRevealMedia={onRevealMedia}
            onPress={actions.onLinkPreviewPress}
          />
        ) : null}
        {detail ? (
          <DetailMeta post={post} repostQuoteCounts={repostQuoteCounts} onCountPress={actions.onCountPress} />
        ) : null}
      </>
    );
  }

  let parentSlot: ReactNode = null;
  if (parentStub) {
    parentSlot = (
      <PostStub
        state={parentStub.state}
        kind={parentStub.kind}
        reason={parentStub.reason}
        variant="embed"
        testID={`stub-parent-${post.id}`}
      />
    );
  } else if (parent?.viewer?.authorBlocked) {
    parentSlot = <PostStub state="blocked" kind={parent.kind} variant="embed" testID={`stub-parent-${post.id}`} />;
  } else if (parent?.moderation?.withheld) {
    parentSlot = <PostStub state="hidden" kind={parent.kind} variant="embed" testID={`stub-parent-${post.id}`} />;
  } else if (parentEmbedded) {
    parentSlot = (
      <QuoteEmbed
        post={parentEmbedded}
        nsfwGated={parentGated}
        mediaGated={replyParentMediaGated}
        onRevealMedia={onRevealMedia}
        onPress={actions.onReplyParentPress}
        spokenAs="Replying to"
        testID={`parent-embed-${post.id}`}
      />
    );
  }

  // The card is one screen-reader element, so everything tappable inside it
  // that is actually shown is offered as a custom action (UX_SPEC §6.2).
  const pollBallotNow = pollShown
    ? pollBallot(pollShown, pollSelected, pollClock.closed, actions.onVotePress !== undefined)
    : null;
  const a11yActions: { name: string; label: string; run?: () => void }[] = [];
  // A private post's quote and parent come after its body's own action (Request access), as on the card.
  let afterPrivateBody: typeof a11yActions = [];
  if (covered) {
    a11yActions.push({ name: 'show', label: 'Show', run: reveal });
  } else {
    if (showActionBar) {
      a11yActions.push(
        { name: 'reply', label: 'Reply', run: canReply ? actions.onReply : undefined },
        { name: 'repost', label: 'Repost', run: canRepost ? actions.onRepost : undefined },
        { name: 'like', label: post.viewer?.liked ? 'Unlike' : 'Like', run: actions.onLike },
        {
          name: 'bookmark',
          label: post.viewer?.bookmarked ? 'Remove bookmark' : 'Bookmark',
          run: canBookmark ? actions.onBookmark : undefined,
        },
        { name: 'share', label: 'Share', run: actions.onShare },
      );
    }
    const openCounts = actions.onCountPress;
    if (detail && openCounts && !post.deleted) {
      a11yActions.push({ name: 'engagements', label: 'View post engagements', run: () => openCounts('likes') });
    }
    if (variant === 'optimistic' && writeStatus) {
      for (const link of writeStatusLinks(writeStatus))
        a11yActions.push({ name: link.label, label: link.label, run: link.onPress });
    }
    const previewImage =
      typeof linkPreview === 'object' && Boolean(linkPreview.gated || (linkPreview.youtubeVideoId ?? linkPreview.image));
    const { quoted } = post;
    const embedMediaHidden = (embed: CardPost | undefined, embedGated: boolean) =>
      embedGated &&
      embed !== undefined &&
      !embed.viewer?.authorBlocked &&
      !embed.moderation?.withheld &&
      embedCanBeCovered(embed) &&
      embed.media.length > 0;
    if (
      (mediaGated && (post.media.length > 0 || previewImage || privateMedia)) ||
      embedMediaHidden(quoted, quoteMediaGated) ||
      embedMediaHidden(parentEmbedded, replyParentMediaGated) ||
      (post.encrypted && privateLink !== undefined && embedMediaHidden(privateLink.post, privateLink.mediaGated))
    )
      a11yActions.push({ name: 'showMedia', label: 'Show media', run: onRevealMedia });
    // In the card's order: after the text's links, or after a private post's linked post.
    // A blocked or moderator-hidden quote is a stub, which opens nothing (web `HiddenContentStub`).
    const quoteActions =
      !post.deleted && post.quoted && !post.quoted.viewer?.authorBlocked && !post.quoted.moderation?.withheld
        ? [
            ...(quoteCovered ? [{ name: 'showQuote', label: `Show ${quoteNoun}`, run: revealQuote }] : []),
            { name: 'quote', label: `Open ${quoteNoun}`, run: actions.onQuotePress },
          ]
        : [];
    const linkOpen = post.encrypted && !post.deleted ? privateLink?.open : undefined;
    // Only an embed that can take the cover offers Show: for any other, it would change nothing.
    if (linkOpen && linkCovered && privateLink && embedCanBeCovered(privateLink.post)) {
      a11yActions.push({ name: 'showLinked', label: 'Show linked post', run: revealLink });
    }
    if (linkOpen) a11yActions.push({ name: 'linked', label: 'Open linked post', run: linkOpen });
    if (post.encrypted) afterPrivateBody = quoteActions;
    // Everything tappable inside the card, which VoiceOver can't reach on its own.
    if (!post.deleted && !post.encrypted) {
      for (const target of inlineTargets(displayText(content, firstUrlHidden), tagMaxLength)) {
        const label = `Open ${target.type === 'url' ? splitUrl(target.value).display : target.value}`;
        if (!a11yActions.some((a) => a.name === label)) {
          a11yActions.push({
            name: label,
            label,
            run: () => pressInline(target, actions, external, tagMaxLength),
          });
        }
      }
      a11yActions.push(...quoteActions);
      const openPreview = actions.onLinkPreviewPress;
      const previewUrl = typeof linkPreview === 'object' && !linkPreview.gated ? external(linkPreview.url) : null;
      if (openPreview && previewUrl) {
        a11yActions.push({ name: 'preview', label: 'Open link preview', run: () => openPreview(previewUrl) });
      }
      const openMedia = actions.onMediaPress;
      if (!mediaGated && openMedia) {
        post.media.forEach((media, i) =>
          a11yActions.push({
            name: `media-${i}`,
            label: `Open ${media.type === 'gif' ? 'GIF' : media.type} ${i + 1}`,
            run: () => openMedia(i),
          }),
        );
      }
      // The poll's options and Vote, as on the card: pick, then send (D-957).
      const vote = actions.onVotePress;
      if (pollShown && pollBallotNow?.canVote && vote) {
        const { multi, marked, saving, unchanged, voteLabel, voted } = pollBallotNow;
        pollShown.options.forEach((option, i) => {
          const picked = marked.includes(i);
          if (picked && !multi) return;
          a11yActions.push({
            name: `poll-option-${i}`,
            label: `${picked ? 'Deselect' : 'Select'} ${option.label}`,
            run: saving
              ? undefined
              : () => {
                  setPollSelected(pickOption(pollSelected, i, multi));
                  AccessibilityInfo.announceForAccessibility(`${option.label} ${picked ? 'deselected' : 'selected'}`);
                },
          });
        });
        a11yActions.push({
          name: 'poll-vote',
          label: voteLabel === 'Change vote' ? 'Change vote' : 'Vote',
          run: saving || pollSelected.length === 0 || unchanged ? undefined : () => vote(pollSelected),
        });
        if (voted && pollShown.voting === 'editable')
          a11yActions.push({ name: 'poll-withdraw', label: 'Withdraw vote', run: saving ? undefined : () => vote([]) });
      }
    }
    if (parentEmbedded) {
      const parentNoun = parentEmbedded.kind === 'reply' ? 'reply' : 'post';
      const parentActions = [
        ...(parentCovered && embedCanBeCovered(parentEmbedded)
          ? [{ name: 'showParent', label: `Show the ${parentNoun} it replies to`, run: revealParent }]
          : []),
        { name: 'parent', label: `Open the ${parentNoun} it replies to`, run: actions.onReplyParentPress },
      ];
      if (post.encrypted) afterPrivateBody = [...afterPrivateBody, ...parentActions];
      else a11yActions.push(...parentActions);
    }
  }
  const cardMenu = variant === 'compact' ? undefined : menu;
  const onMore = variant === 'compact' ? undefined : actions.onMore;
  // Long press and the screen-reader action: the "⋯" menu's items as an action sheet.
  const openMenu = cardMenu ? () => openPostMenu(cardMenu) : undefined;
  if (post.encrypted && !post.deleted && !covered && privateAction) a11yActions.push({ name: 'private', label: privateAction.label, run: privateAction.run });
  a11yActions.push(...afterPrivateBody);
  a11yActions.push(
    { name: 'profile', label: 'Open profile', run: actions.onAuthorPress },
    { name: 'more', label: 'More', run: openMenu ?? onMore },
  );
  const available = a11yActions.filter((a) => a.run);
  const onAccessibilityAction = (e: AccessibilityActionEvent) => {
    if (e.nativeEvent.actionName === 'activate') actions.onPress?.();
    else available.find((a) => a.name === e.nativeEvent.actionName)?.run?.();
  };

  return (
    <Pressable
      android_ripple={ripple}
      accessibilityRole="button"
      accessibilityLabel={
        covered
          ? 'NSFW post, hidden'
          : postAccessibilityLabel(post, {
              time: spokenTime,
              content,
              repostedBy: reposter,
              replyingTo,
              replyParentStub,
              replyParent,
              replyParentCovered: parentCovered,
              quoteCovered,
              quoteLinked: linkEmbed === 'shown',
              quoteStub,
              repostSplit: detail ? repostQuoteCounts : undefined,
              privateText,
              privateLink,
              privateLinkCovered: linkCovered,
              poll: pollShown && pollBallotNow ? pollSpokenLabel(pollShown, pollBallotNow, pollClock.endSpoken, formatNumber) : undefined,
            })
      }
      accessibilityActions={available.map(({ name, label }) => ({ name, label }))}
      onAccessibilityAction={onAccessibilityAction}
      onPress={actions.onPress}
      onLongPress={openMenu ?? actions.onLongPress}
      testID={`post-card-${post.id}`}
      className={cn('px-4 pt-3', tw.pressed, variant === 'compact' ? 'pb-3' : cn('border-b pb-1', tw.border))}
    >
      {post.repostedBy ? (
        <RepostBanner repostedBy={post.repostedBy} viewerId={viewerId} onPress={actions.onReposterPress} />
      ) : null}
      <View className="flex-row gap-3">
        <Avatar
          avatar={post.author.avatar}
          identityId={post.author.id}
          size="lg"
          name={post.author.displayName}
          onPress={actions.onAuthorPress}
          testID={`avatar-${post.id}`}
        />
        <View className="min-w-0 flex-1">
          <Header
            post={post}
            pending={authorPending}
            more={
              cardMenu || onMore ? <MoreButton post={post} menu={cardMenu} onMore={onMore} /> : null
            }
            actions={actions}
          />
          {parentSlot ? null : replyingTo ? (
            <Text variant="subhead" tone="secondary" numberOfLines={1}>
              Replying to{' '}
              <Text variant="subhead" tone="link">
                {replyingTo}
              </Text>
            </Text>
          ) : null}
          {/* Its own native parent, so the body doesn't move when the post lands (mobile/CLAUDE.md, "Native view structure"). */}
          <View collapsable={false} style={posting ? { opacity: 0.7 } : undefined}>
            <SensitiveGate active={gated} revealed={revealed} onReveal={reveal}>
              {body}
              {parentSlot ? (
                <View className="mt-3">
                  <Text variant="subhead" tone="secondary" numberOfLines={1}>
                    Replying to
                    {replyingTo ? (
                      <Text variant="subhead" tone="link">
                        {` ${replyingTo}`}
                      </Text>
                    ) : null}
                  </Text>
                  {parentSlot}
                </View>
              ) : null}
            </SensitiveGate>
          </View>
          {showActionBar ? (
            <PostActionBar
              postId={post.id}
              replies={post.stats.replies}
              reposts={repostTotal}
              repostSplit={detail ? repostQuoteCounts : undefined}
              likes={post.stats.likes}
              liked={post.viewer?.liked}
              reposted={post.viewer?.reposted}
              quoted={Boolean(post.viewer?.ownQuoteId) && !post.viewer?.ownQuoteBare}
              bookmarked={post.viewer?.bookmarked}
              canLike={viewerId !== post.author.id}
              canReply={canReply}
              canRepost={canRepost}
              canBookmark={canBookmark}
              marksLoading={marksLoading}
              onReply={actions.onReply}
              onRepost={actions.onRepost}
              onLike={actions.onLike}
              onBookmark={actions.onBookmark}
              onShare={actions.onShare}
            />
          ) : null}
          {variant === 'optimistic' && writeStatus ? <WriteStatus {...writeStatus} postId={post.id} /> : null}
        </View>
      </View>
    </Pressable>
  );
});

/** Detail only: the absolute time and the counts row, non-zero counts only (UX_SPEC §2.4.4, §4.9). */
function DetailMeta({
  post,
  repostQuoteCounts,
  onCountPress,
}: {
  post: CardPost;
  repostQuoteCounts?: RepostQuoteCounts | null;
  onCountPress?: (tab: EngagementCountTab) => void;
}) {
  const date = post.createdAt;
  const when = `${date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })} · ${date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`;
  const split = repostQuoteCounts === undefined ? { ...post.stats, truncated: false } : repostQuoteCounts;
  const floor = split?.truncated ? '+' : '';
  const counts = (
    [
      [split?.reposts ?? 0, floor, 'Repost', 'Reposts', 'reposts'],
      [split?.quotes ?? 0, floor, 'Quote', 'Quotes', 'quotes'],
      [post.stats.likes, '', 'Like', 'Likes', 'likes'],
    ] as const
  ).filter(([n]) => n > 0);
  return (
    <View className="mt-3 gap-3">
      <Text variant="subhead" tone="secondary">
        {when}
      </Text>
      {counts.length > 0 ? (
        <View className={cn('flex-row flex-wrap gap-x-4 gap-y-1 border-y py-3', tw.border)}>
          {counts.map(([n, plus, one, many, tab]) => {
            const label = (
              <Text variant="subhead" tone="secondary">
                <Text variant="subheadStrong" tabular>
                  {formatNumber(n)}
                  {plus}
                </Text>{' '}
                {n === 1 && !plus ? one : many}
              </Text>
            );
            return onCountPress ? (
              <Pressable
                key={tab}
                accessibilityRole="link"
                accessibilityLabel={`${formatNumber(n)}${plus} ${n === 1 && !plus ? one : many}`}
                hitSlop={hitSlopFor(20)}
                onPress={() => onCountPress(tab)}
                testID={`count-${tab}`}
              >
                {({ pressed }) => (
                  <View collapsable={false} className={pressed ? 'opacity-60' : undefined}>
                    {label}
                  </View>
                )}
              </Pressable>
            ) : (
              <View key={tab}>{label}</View>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}
