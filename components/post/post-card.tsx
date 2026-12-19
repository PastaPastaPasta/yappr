'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { ArrowPathIcon, ChatBubbleOvalLeftIcon, EllipsisHorizontalIcon, ExclamationTriangleIcon, EyeIcon, EyeSlashIcon, FlagIcon, LockOpenIcon, NoSymbolIcon, QueueListIcon, ShieldExclamationIcon, TrashIcon } from '@heroicons/react/24/outline'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import * as Tooltip from '@radix-ui/react-tooltip'
import toast from 'react-hot-toast'
import type { Post } from '@/lib/types'
import { useAuthorRestricted } from '@/hooks/use-author-restriction'
import { postHideTarget, useModeratorHideModal, type ModeratorHideAction } from '@/hooks/use-moderator-hide-modal'
import { useBulkHideModal } from '@/hooks/use-bulk-hide-modal'
import { useRecentModeration, useShownModeration } from '@/hooks/use-recent-moderation'
import { HiddenContentStub, ModerationLabel } from '@/components/moderation/moderation-label'
import { archivalBuild, isHidden, moderationViewAll } from '@/lib/moderation-view'
import { cn } from '@/lib/utils'
import { useAppStore, useSettingsStore } from '@/lib/store'
import { sessionGuard } from '@/lib/auth/session-generation'
import { composeGuard } from '@/lib/compose/drafts'
import { useAuth } from '@/contexts/auth-context'
import { useRequireAuth } from '@/hooks/use-require-auth'
import { useRelativeTime } from '@/hooks/use-relative-time'
import { useCopy } from '@/hooks/use-copy'
import { useTipModal } from '@/hooks/use-tip-modal'
import { useBlock } from '@/hooks/use-block'
import { useFollow } from '@/hooks/use-follow'
import { useMediaGate } from '@/hooks/use-media-gate'
import { useQuotedPost } from '@/hooks/use-quoted-post'
import { usePostFieldValidation } from '@/hooks/use-post-field-validation'
import { useRecoveryModal } from '@/hooks/use-recovery-modal'
import { useDeleteConfirmationModal } from '@/hooks/use-delete-confirmation-modal'
import { postRemovalTarget, useModeratorRemoveModal } from '@/hooks/use-moderator-remove-modal'
import { useReportPostModal } from '@/hooks/use-report-post-modal'
import { useModerationRole } from '@/hooks/use-is-moderator'
import { useCanReplyToPrivate } from '@/hooks/use-can-reply-to-private'
import { usePostEngagement } from '@/hooks/use-post-engagement'
import { isSensitivePost, shouldGateSensitive } from '@/lib/sensitive-content'
import { findPollrPollLink, getEmbeddedPollId, stripPollrPollLink } from '@/lib/poll-embed'
import { authorDeletesLeaveHoles, blocksAreAvailable, contractTakesReports, deletesAreTombstones, moderatorDeletableTypes, referencesMayDangle, repostsAreQuotes, selfLikesAreRefused, targetKindOf, tombstonesAreHidden, type TargetKind } from '@/lib/contract-topology'
import { quoteTargetOf } from '@/lib/feed/quote-targets'
import { isBareRepost } from '@/lib/feed/quote-reposts'
import { marksFor, postMarks, type ViewerMarks } from '@/lib/feed/viewer-marks'
import { isHiddenTombstone } from '@/lib/feed/hidden-tombstones'
import { shownReplyCount } from '@/lib/feed/visible-reply-counts'
import { logger } from '@/lib/logger'
import { categorizeError } from '@/lib/error-utils'
import { reportBarredWrite } from '@/components/moderation/barred-writer-notice'
import { stopPropagation } from '@/lib/utils/events'
import { IconButton } from '@/components/ui/icon-button'
import { UserAvatar } from '@/components/ui/avatar-image'
import { ProfileHoverCard } from '@/components/profile/profile-hover-card'
import { EmbeddedBlogPostCard, isEmbeddedBlogPostLike } from '@/components/blog/embedded-blog-post-card'
import { PollCard } from '@/components/poll/poll-card'
import { LikesModal } from './likes-modal'
import { PostContent } from './post-content'
import { PrivatePostContent, isPrivatePost, knownPrivateReadability, type PrivateReadability } from './private-post-content'
import { SensitiveContentGate } from './sensitive-content-gate'
import { EmbeddedPostCard, EmbeddedPostSkeleton, EmbeddedPostUnavailable } from './embedded-post-card'
import { AuthorDeletedStub, RemovedPostStub } from '@/components/moderation/removed-post-stub'
import { moderationService } from '@/lib/services/moderation-service'
import { bulkHideAvailable } from '@/lib/services/bulk-hide-service'
import { GatedPostMedia } from './gated-media'
import { PostActionBar, stopAndRun } from './post-action-bar'
import { PostAuthorLine, resolveUsernameState, type UsernameState } from './post-author-line'
import { authorName, hasRealProfile } from '@/lib/author-name'

/** What progressive loading has resolved so far for a card. */
export interface ProgressiveEnrichment {
  username: UsernameState
  displayName: string | undefined
  /** True once the profile lookup completed, even when no profile exists. Omitted = already resolved. */
  profileLoaded?: boolean
  avatarUrl: string | undefined
  stats: { likes: number; reposts: number; replies: number; quotes: number; views: number } | undefined
  /** The viewer's marks, with the viewer they were read for. */
  interactions: ViewerMarks | undefined
  /** The list is still reading the viewer's marks for this card. */
  marksPending?: boolean
  isBlocked: boolean | undefined
  isFollowing: boolean | undefined
  /** The viewer `isBlocked` and `isFollowing` were read for; unset when signed out or not read. */
  relationsFor?: string
  replyTo?: { id: string; authorId: string; authorUsername: string | null }
}

interface PostCardProps {
  post: Post
  /** Hide the avatar and author line, and make the like button show who liked instead. */
  hideAvatar?: boolean
  isOwnPost?: boolean
  /** Progressive enrichment data; preferred over `post` fields when present. */
  enrichment?: ProgressiveEnrichment
  /** For replies, the owner of the thread's root post; private-reply access is checked against them. */
  rootPostOwnerId?: string
  /** The post a reply answers, for cards rendered outside their thread. */
  parentPost?: Post
  /** True while `parentPost` is still being fetched, so the embed slot is held with a skeleton. */
  parentPostLoading?: boolean
  /** v10: the reply's parent, proved deleted; rendered as a deleted-parent stub in the parent slot. */
  missingParent?: { id: string; kind: TargetKind }
  /** Called after a successful delete so a list can drop the card. */
  onDelete?: (postId: string) => void
  /** Let a saved-post list coordinate removal with its other bookmark mutations. */
  bookmarkAction?: { active: boolean; loading: boolean; onClick: () => void }
  /**
   * Why nothing on this card can be replied to, when nothing can: a reply names
   * its thread's root, and consensus refuses one naming a root a moderator
   * removed (40120, paid). Set by a thread page whose root is gone.
   */
  replyBlockedReason?: string
  /**
   * Show this card even when it is a private post the viewer cannot read and
   * they chose to hide those: post detail and threads never grow holes.
   */
  keepIfUnreadable?: boolean
  /** A read already under way will bring the viewer's marks, so the card does not read them itself. */
  marksPending?: boolean
}

/**
 * How to address the author of a reply's parent: their DPNS handle when they
 * have one, their profile name otherwise, and a truncated identity for neither.
 */
function parentHandleOf(parent: Post): string {
  const { username, displayName, id } = parent.author
  if (username && !username.startsWith('user_')) return `@${username}`
  return hasRealProfile(displayName, id) ? displayName : `${id.slice(0, 8)}...`
}

const CARD_MENU_ITEM = 'px-4 py-2 text-sm hover:bg-gray-100 dark:hover:bg-gray-900 cursor-pointer outline-none'

/**
 * A post or reply card. A v10 bare repost (a quote post with nothing of its
 * own) renders as its target under an "X reposted" banner, the way a v9
 * `repost` document does, instead of as an empty quote card.
 */
export function PostCard(props: PostCardProps) {
  return isBareRepost(props.post) ? <BareRepostCard {...props} /> : <PostCardView {...props} />
}

/**
 * v10: a bare repost shown as the post it reposts. The target comes from the
 * batch quote pass (or the per-card fallback) and is enriched here, so its
 * counts and the viewer's marks are the target's, not the repost's; the
 * repost's own enrichment names the reposter.
 */
function BareRepostCard({ post, enrichment, onDelete, keepIfUnreadable }: PostCardProps) {
  const { user } = useAuth()
  const viewerId = user?.identityId
  const sensitiveContentMode = useSettingsStore((s) => s.sensitiveContentMode)
  const { quotedPost, loading, unavailable, hidden: quoteHidden } = useQuotedPost(post)
  const [enriched, setEnriched] = useState<Post | null>(null)
  // The target and viewer the last enrichment settled for; until it does, its
  // read brings the viewer's marks, so the target card does not read them too.
  const [enrichedFor, setEnrichedFor] = useState<string | null>(null)
  const [removed, setRemoved] = useState(false)
  const [removing, setRemoving] = useState(false)
  // What the target's removal lookup proved, by target id: a reply a moderator removed is proved here where no feed join ran.
  const [targetState, setTargetState] = useState<{ id: string; state: string } | null>(null)
  const onTargetState = useCallback((id: string, state: string) => setTargetState({ id, state }), [])

  // Keyed on the target's id, not the object: a feed replacing post objects
  // must not re-enrich. The ref hands the effect the current object. A new
  // viewer re-reads it, for their own block status of its author.
  const quotedRef = useRef(quotedPost)
  useEffect(() => {
    quotedRef.current = quotedPost
  })
  const quotedId = quotedPost?.id
  useEffect(() => {
    const target = quotedRef.current
    // A v11 tombstone renders as a stub (or not at all): no counts to read.
    if (!quotedId || !target || isHiddenTombstone(target)) return
    let current = true
    const key = `${quotedId}|${viewerId ?? ''}`
    import('@/lib/services/post-service')
      .then(({ postService }) => postService.enrichPostsBatch([target]))
      .then(([result]) => {
        if (current && result) setEnriched(result)
      })
      .catch((error) => logger.warn('Reposted post enrichment failed; showing it without counts', error))
      .finally(() => {
        if (current) setEnrichedFor(key)
      })
    return () => {
      current = false
    }
  }, [quotedId, viewerId])
  // The target renders at once and picks up its counts when they arrive.
  const target = enriched && enriched.id === quotedId ? enriched : quotedPost

  const username = resolveUsernameState(enrichment?.username, post.author)
  const reposter = {
    id: post.author.id,
    username: username || undefined,
    displayName: enrichment?.displayName ?? post.author.displayName,
  }

  const isOwnRepost = viewerId === post.author.id
  // The target is what shows, so a blocked author, or a sensitive target the
  // viewer hides, must not come back through someone else's repost. (Feeds
  // filter both before render; this covers every other list.)
  const targetRelations = enriched?._enrichment
  const targetBlocked = targetRelations?.viewerId === viewerId && targetRelations?.authorIsBlocked === true
  const targetHidden = target !== null && sensitiveContentMode === 'hide' && isSensitivePost(target) && target.author.id !== viewerId
  // A target proved removed leaves nothing to browse: only the reposter sees
  // the stub, to remove the repost.
  // v11: a target its author tombstoned is hidden like any tombstone; its
  // reposter still sees the stub, to undo the repost.
  const targetTombstoned = target !== null && isHiddenTombstone(target)
  const provedGone = !target && targetState?.id === quoteTargetOf(post)?.id && (targetState?.state === 'removed' || targetState?.state === 'deleted')
  // Where the viewer opened the repost itself (detail, bookmarks), the stub stays to say why.
  const targetGone = !keepIfUnreadable && (post.quotedPostRemoved === true || targetTombstoned || provedGone) && !isOwnRepost
  if (removed || targetBlocked || targetHidden || targetGone) return null

  const removeRepost = async () => {
    if (!viewerId || removing) return
    setRemoving(true)
    try {
      const { postService } = await import('@/lib/services/post-service')
      // v11: a tombstone, which frees the slot for a later repost.
      if (!(await postService.deleteOwnPost(post.id, viewerId))) throw new Error('Delete failed')
      toast.success('Removed repost')
      setRemoved(true)
      onDelete?.(post.id)
    } catch (error) {
      logger.error('Remove repost failed:', error)
      // v11 refuses a banned or suspended author the tombstone (41107/41108): say why.
      // v12 accepts it (retractedWhen), so there this only fires on another refusal.
      if (!reportBarredWrite(error, viewerId)) toast.error('Failed to remove the repost. Please try again.')
    } finally {
      setRemoving(false)
    }
  }

  if (target && !targetTombstoned) {
    return (
      <PostCardView
        post={{ ...target, repostedBy: reposter, repostTimestamp: post.createdAt, repostedByOthers: post.repostedByOthers }}
        // Deleting the target drops the repost that showed it.
        onDelete={onDelete ? () => onDelete(post.id) : undefined}
        keepIfUnreadable={keepIfUnreadable}
        marksPending={Boolean(viewerId) && enrichedFor !== `${quotedId}|${viewerId}`}
      />
    )
  }

  const quotedTarget = quoteTargetOf(post)
  return (
    <article data-testid={`post-card-${post.id}`} className="border-b border-gray-200 dark:border-gray-800 px-4 pt-3 pb-3">
      <Link href={`/user?id=${post.author.id}`} onClick={stopPropagation} className="flex items-center gap-2 text-sm text-gray-500 ml-9 hover:underline">
        <ArrowPathIcon className="h-4 w-4" />
        <span>{repostBanner(reposter, post.repostedByOthers)}</span>
      </Link>
      {target && targetTombstoned
        ? <AuthorDeletedStub documentId={target.id} kind={targetKindOf(target)} className="ml-9" />
        : unavailable && !loading
        ? quotedTarget && quotedTarget.where !== 'blogPost'
          ? quoteHidden
            ? <HiddenContentStub noun={quotedTarget.where === 'reply' ? 'reply' : 'post'} documentId={quotedTarget.id} variant="embed" className="ml-9" />
            : <RemovedPostStub documentId={quotedTarget.id} kind={quotedTarget.where} proven={post.quotedPostRemoved === true} onState={onTargetState} className="ml-9" />
          : <EmbeddedPostUnavailable className="ml-9" />
        : <EmbeddedPostSkeleton className="ml-9" />}
      {/* The reposted post is gone; its reposter can still delete the repost. */}
      {(targetTombstoned || (unavailable && !loading)) && isOwnRepost && (
        <button
          type="button"
          data-testid={`remove-repost-${post.id}`}
          onClick={(e) => stopAndRun(e, removeRepost)}
          disabled={removing}
          className="mt-2 ml-9 inline-flex items-center gap-1 text-sm text-red-500 hover:underline disabled:opacity-50"
        >
          <TrashIcon className="h-4 w-4" />
          Remove repost
        </button>
      )}
    </article>
  )
}

/** "@alice reposted", or "@alice and 2 others reposted" for a collapsed card. */
function repostBanner(reposter: { username?: string; displayName?: string }, others = 0): string {
  const name = reposter.username ? `@${reposter.username}` : reposter.displayName || 'Someone'
  if (others <= 0) return `${name} reposted`
  return `${name} and ${others} ${others === 1 ? 'other' : 'others'} reposted`
}

function PostCardView({
  post,
  hideAvatar = false,
  isOwnPost: isOwnPostProp,
  enrichment: progressiveEnrichment,
  rootPostOwnerId,
  parentPost,
  parentPostLoading = false,
  missingParent,
  onDelete,
  bookmarkAction,
  replyBlockedReason,
  keepIfUnreadable = false,
  marksPending = false,
}: PostCardProps) {
  const router = useRouter()
  const { user } = useAuth()
  const { requireAuth } = useRequireAuth()
  const copy = useCopy()
  const viewerId = user?.identityId
  const isOwnPost = isOwnPostProp ?? viewerId === post.author.id

  // Which document type this card shows. Every engagement dispatches on it: the
  // v9 topology gives posts and replies different interaction doctypes, and
  // forbids reposting or bookmarking a reply at all.
  const targetKind = targetKindOf(post)
  const isReply = targetKind === 'reply'
  // On v9 posts are permanent: "delete" blanks the document and flags it.
  const tombstones = deletesAreTombstones()
  const [locallyTombstoned, setLocallyTombstoned] = useState(false)
  // A moderator removed it from this card: the document is GONE (not a
  // tombstone), so the card renders the removed stub until the feed drops it.
  const [locallyRemoved, setLocallyRemoved] = useState(false)
  // v10: the author deleted it from this card, and the document is gone too.
  const [locallyDeleted, setLocallyDeleted] = useState(false)
  // v18: a moderator hid or unhid it from this card; undefined until then.
  // Recorded for every card on screen, from this card's menu or a bulk run (hooks/use-recent-moderation.ts):
  // the last change wins, until a read carries a later one.
  const recordModeration = useRecentModeration((state) => state.record)
  const moderation = useShownModeration(post.id, post.moderation, post.readVersion)
  const hiddenByModerators = isHidden(moderation)
  // A default build offers nothing to build on a hidden post (reply, repost, quote), even to the moderators who read it; an archival build keeps them.
  const hiddenOnThisBuild = hiddenByModerators && !archivalBuild()
  const hiddenActionReason = `This ${isReply ? 'reply' : 'post'} is hidden, so it can’t be replied to, reposted or quoted.`
  // v18: the moderator menu reads the author's restriction once the viewer
  // reaches for it (hover, focus or press of its trigger), so the answer is
  // usually in before the menu opens; until then its item holds its place.
  const [menuPrimed, setMenuPrimed] = useState(false)
  const primeMenu = () => setMenuPrimed(true)
  // Beats EVERY content branch (tip, poll, quote, media), or a freshly
  // tombstoned card keeps exposing its former attachments until Platform data arrives.
  const isTombstoned = Boolean(post.deleted) || locallyTombstoned

  // Author-flagged sensitive content gets an opaque gate over the whole content
  // region for the same reason. 'hide' filtering is a list's job; here it blurs.
  const sensitiveContentMode = useSettingsStore((s) => s.sensitiveContentMode)
  const gateSensitive = !isTombstoned && shouldGateSensitive(post, sensitiveContentMode)

  // Someone else's private post the viewer can't read, when they hide those:
  // the card stays mounted but out of sight while its decryption decides, so a
  // readable one appears and an unreadable one never flashes.
  const hideUnreadablePrivate = useSettingsStore((s) => s.hideUnreadablePrivatePosts)
  const setHideUnreadablePrivate = useSettingsStore((s) => s.setHideUnreadablePrivatePosts)
  const privatePost = isPrivatePost(post)
  const [privateReadability, setPrivateReadability] = useState<PrivateReadability>(() => knownPrivateReadability(post.id, viewerId))
  // A new viewer (a sign-in with the page open) decrypts afresh; the last viewer's answer is not theirs.
  useEffect(() => {
    setPrivateReadability(knownPrivateReadability(post.id, viewerId))
  }, [post.id, viewerId])
  const unreadablePrivate = privatePost && !isOwnPost && privateReadability === 'unreadable'
  const hiddenAsUnreadable = hideUnreadablePrivate && privatePost && !isOwnPost && !keepIfUnreadable && !isTombstoned && privateReadability !== 'readable'

  const legacyEnrichment = post._enrichment
  const displayName = progressiveEnrichment?.displayName ?? post.author.displayName
  const avatarUrl = progressiveEnrichment?.avatarUrl ?? legacyEnrichment?.authorAvatarUrl ?? post.author.avatar
  const usernameState = resolveUsernameState(progressiveEnrichment?.username, post.author)
  const shownAuthorName = authorName({ id: post.author.id, username: usernameState, displayName })
  // Callers that pass no progressive enrichment resolved the author before render.
  const profileLoaded = progressiveEnrichment?.profileLoaded ?? true

  const stats = {
    likes: progressiveEnrichment?.stats?.likes ?? post.likes,
    reposts: progressiveEnrichment?.stats?.reposts ?? post.reposts,
    // The proved count, or what this post's loaded thread showed (deleted replies hidden).
    replies: shownReplyCount(post.id, progressiveEnrichment?.stats?.replies ?? post.replies),
    quotes: progressiveEnrichment?.stats?.quotes ?? post.quotes,
    views: progressiveEnrichment?.stats?.views ?? post.views,
  }
  // A reply the viewer just sent counts at once. Each count read after it
  // already includes it, so a changed base drops the local bump.
  // A post's count is its whole thread where replies name their root (v9+),
  // so a reply anywhere under it counts; a reply's count is its direct replies.
  const [sentReplies, setSentReplies] = useState({ postId: post.id, base: stats.replies, count: 0 })
  useEffect(() => {
    const onReplyCreated = (event: Event) => {
      const reply = (event as CustomEvent<{ reply?: { parentId?: string; rootPostId?: string } }>).detail?.reply
      if (!reply || (reply.parentId !== post.id && (isReply || reply.rootPostId !== post.id))) return
      setSentReplies((sent) => ({
        postId: post.id,
        base: stats.replies,
        count: (sent.postId === post.id && sent.base === stats.replies ? sent.count : 0) + 1,
      }))
    }
    window.addEventListener('reply-created', onReplyCreated)
    return () => window.removeEventListener('reply-created', onReplyCreated)
  }, [post.id, isReply, stats.replies])
  const replyCount = stats.replies + (sentReplies.postId === post.id && sentReplies.base === stats.replies ? sentReplies.count : 0)

  // On v10 a repost IS a quote post, so the quote count is the whole repost
  // count and there is no separate repost count to add to it.
  const repostsAreQuotePosts = repostsAreQuotes()
  const engagement = usePostEngagement(
    post,
    viewerId,
    {
      likes: stats.likes,
      reposts: repostsAreQuotePosts ? stats.quotes : stats.reposts,
      // Whichever read named this viewer; usePostEngagement reads them itself otherwise.
      marks: marksFor(progressiveEnrichment?.interactions, viewerId) ?? postMarks(post),
      marksPending: marksPending || progressiveEnrichment?.marksPending === true,
    },
    targetKind
  )
  const { repostable, bookmarkable } = engagement
  // The repost control shows reposts plus quote-posts; where the topology
  // forbids reposting this kind there is no repost doctype to have counted.
  const totalReposts = repostsAreQuotePosts ? engagement.reposts : (repostable ? engagement.reposts : 0) + stats.quotes
  // v10: the viewer's one quote-or-repost slot for this target, when held.
  const ownQuote = repostsAreQuotePosts && engagement.reposted ? engagement.ownQuote : null

  // The resolved author travels with the post into compose, tip and navigation
  // so cached copies render without loading skeletons.
  const enrichedPost = useMemo(
    () => ({
      ...post,
      author: {
        ...post.author,
        username: usernameState || post.author.username,
        displayName: displayName || post.author.displayName,
        avatar: avatarUrl || post.author.avatar,
        hasDpns: usernameState !== undefined ? usernameState !== null : post.author.hasDpns,
      },
    }),
    [post, usernameState, displayName, avatarUrl]
  )

  const [showLikesModal, setShowLikesModal] = useState(false)
  // Selectors, not the whole store: the actions never change, whereas the
  // draft's state changes on every keystroke, and every mounted card would re-render with it.
  const openCompose = useAppStore((s) => s.openCompose)
  const { open: openTipModal } = useTipModal()
  const { open: openRecoveryModal } = useRecoveryModal()
  const { open: openDeleteModal } = useDeleteConfirmationModal()
  const { open: openModeratorRemoveModal } = useModeratorRemoveModal()
  // The contract's moderation team may delete someone else's post outright
  // (v9). Their own posts they tombstone like everyone else, and a post by a
  // protected identity (a moderator, or an ownerProtected owner) nobody
  // removes: Drive refuses it, paid (41102).
  // On v18 nobody deletes: the team hides and unhides instead, and restricts
  // the author or lifts the restriction.
  const { isModerator, isProtected, protectedIds } = useModerationRole()
  const hides = moderationService.hidesInsteadOfDeleting()
  const canModerate = isModerator && !isOwnPost && !protectedIds.has(post.author.id)
    && (hides ? moderationService.canHide(targetKind) : moderatorDeletableTypes().includes(targetKind))
  const { open: openModeratorHideModal } = useModeratorHideModal()
  const { open: openBulkHide } = useBulkHideModal()
  const authorRestrictedRead = useAuthorRestricted('social', post.author.id, canModerate && hides && menuPrimed && moderationService.canRestrict())
  const [authorRestrictedHere, setAuthorRestrictedHere] = useState<boolean | null>(null)
  const authorRestricted = authorRestrictedHere ?? authorRestrictedRead
  useEffect(() => {
    setAuthorRestrictedHere(null)
  }, [post.id, post.author.id])
  // Moderators and archival builds see a hidden post in full, labelled; everyone else a calm stub.
  const seesHidden = moderationViewAll() || isModerator
  const openHideAction = (action: ModeratorHideAction) => {
    openModeratorHideModal(postHideTarget(post, action), (outcome) => {
      if (outcome.restricted !== undefined) setAuthorRestrictedHere(outcome.restricted)
      // The shown marks keep the post's restriction flag from its read (useShownModeration).
      if (outcome.moderation !== undefined) {
        recordModeration(post.id, outcome.moderation, { proved: !outcome.unconfirmed, at: outcome.at, basis: post.readVersion })
      }
    })
  }
  const { open: openReportModal } = useReportPostModal()
  // Anyone but the author may report a live post or reply to the moderators
  // (v9); consensus refuses a self-report (10419) anyway. A moderator removes
  // it instead, and no identity protected from moderation (a moderator, or a
  // seated team's ownerProtected owner) may report: its report could never be
  // dismissed (41102).
  const canReport = contractTakesReports() && !isOwnPost && !isTombstoned && !isProtected
  // Whether each hashtag/mention index document actually landed on Platform.
  const { validations: hashtagValidations } = usePostFieldValidation('hashtag', post)
  const { validations: mentionValidations } = usePostFieldValidation('mention', post)
  // Block and follow status from a read for another viewer (the page stayed open through a sign-in) don't count.
  const relations = progressiveEnrichment?.relationsFor === viewerId ? progressiveEnrichment : undefined
  const legacyRelations = legacyEnrichment?.viewerId === viewerId ? legacyEnrichment : undefined
  const knownBlocked = relations?.isBlocked ?? legacyRelations?.authorIsBlocked
  const knownFollowing = relations?.isFollowing ?? legacyRelations?.authorIsFollowing
  const { isBlocked, isLoading: blockLoading, toggleBlock } = useBlock(post.author.id, { initialValue: knownBlocked })
  const { isFollowing, isLoading: followLoading, toggleFollow } = useFollow(post.author.id, { initialValue: knownFollowing })
  // Live follow state beats the enrichment snapshot as soon as useFollow
  // settles: the snapshot goes stale the moment the viewer unfollows, and a
  // stale true would leave this author's media ungated. While the hook is
  // resolving, the snapshot covers that window (undefined gates until then).
  const authorIsFollowing = followLoading ? knownFollowing : isFollowing
  const mediaGate = useMediaGate(post.author.id, authorIsFollowing)
  // Batch-resolved when the loader attached one, otherwise fetched here.
  const { quotedPost, loading: quotedPostLoading, unavailable: quotedPostUnavailable, hidden: quotedPostHidden } = useQuotedPost(post)
  // A blog quote that fails is "unavailable"; a social quote that fails on a
  // moderated contract is most likely a takedown, and the stub says so.
  const quotedTarget = quotedPostUnavailable ? quoteTargetOf(post) : null
  // For replies, access is checked against the root post owner, not the reply author.
  const { canReply: canReplyToPrivate, reason: cantReplyReason } = useCanReplyToPrivate(post, rootPostOwnerId)

  const createdAtLabel = useRelativeTime(post.createdAt, { compact: true })
  // toISOString() throws on an invalid Date.
  const createdAtDate = new Date(post.createdAt)
  const createdAtValid = Number.isFinite(createdAtDate.getTime())

  // A native poll embed, or a legacy post that only links to the Pollr web app.
  // On a native poll post a Pollr URL in the body points at some other poll.
  const nativePollId = getEmbeddedPollId(post)
  const pollLink = useMemo(() => (nativePollId ? null : findPollrPollLink(post.content)), [nativePollId, post.content])
  const embeddedPollId = nativePollId ?? pollLink?.pollId ?? null
  // A legacy poll link is rendered as the poll itself, so drop the raw URL.
  const displayContent = useMemo(() => (pollLink ? stripPollrPollLink(post.content, pollLink.url) : post.content), [post.content, pollLink])

  const handleLike = () => {
    // On "Your Posts" the like button shows who liked instead.
    if (hideAvatar) {
      setShowLikesModal(true)
      return
    }
    // A tombstone still exists on chain, so consensus accepts new engagement
    // with it; only undoing an existing like or repost is offered.
    if (isTombstoned && !engagement.liked) return
    if (!requireAuth()) return
    return engagement.toggleLike()
  }
  const handleRepost = async () => {
    if (isTombstoned && !engagement.reposted) return
    if (!requireAuth()) return
    // v10: undoing a quote WITH text deletes that text too, so the hook hands
    // it back instead, and it is confirmed like any other delete, quote shown.
    const quote = await engagement.toggleRepost()
    if (!quote) return
    const { postService } = await import('@/lib/services/post-service')
    const quotePost = await postService.getPostById(quote.id)
    // Never delete a quote's text unconfirmed: without the quote to show, stop.
    if (!quotePost) {
      toast.error('Could not load your quote. Try again in a moment.')
      return
    }
    openDeleteModal(quotePost, () => engagement.removeOwnQuote(quote))
  }
  const handleBookmark = () => {
    if (!requireAuth()) return
    return engagement.toggleBookmark()
  }
  const handleQuote = async () => {
    if (isTombstoned || !requireAuth()) return
    // v10 allows one quote or repost per author and target; a second would be
    // refused (40105), so the viewer is taken to their quote (a bare repost
    // hides this item: it is undone from the Repost item instead). Unknown
    // marks are read first, so the composer never opens on a held slot, and
    // the check holds the slot, so it is skipped while a repost of it is under way on any card.
    let held = ownQuote
    if (repostsAreQuotePosts) {
      // A late answer is dropped when the session or the composer changed meanwhile.
      const sameSession = sessionGuard()
      const sameCompose = composeGuard(useAppStore.getState)
      const marks = await engagement.checkQuoteSlot()
      if (!marks || !sameSession() || !sameCompose()) return
      if (marks.reposted && (!marks.ownQuote || marks.ownQuote.bare)) return
      held = marks.reposted ? marks.ownQuote ?? null : null
    }
    if (held) {
      router.push(`/post?id=${held.id}`)
      return
    }
    openCompose({ quotingPost: enrichedPost })
  }
  const handleReply = () => {
    if (isTombstoned || !requireAuth()) return
    if (replyBlockedReason) {
      toast.error(replyBlockedReason)
      return
    }
    if (!canReplyToPrivate) {
      toast.error(cantReplyReason || "Can't reply to this post")
      return
    }
    openCompose({ replyingTo: enrichedPost })
  }
  const handleHideUnreadablePrivate = () => {
    setHideUnreadablePrivate(true)
    toast((t) => (
      <span className="flex items-center gap-3 text-sm">
        Private posts you can&apos;t see are hidden
        <button
          type="button"
          onClick={() => {
            setHideUnreadablePrivate(false)
            toast.dismiss(t.id)
          }}
          className="font-semibold text-yappr-600 hover:underline"
        >
          Undo
        </button>
      </span>
    ), { id: 'hide-unreadable-private' })
  }
  const handleShare = () => copy(`${window.location.origin}${process.env.NEXT_PUBLIC_BASE_PATH || ''}/post/?id=${post.id}`, 'Link copied to clipboard')
  const handleTip = () => {
    if (isTombstoned || !requireAuth()) return
    openTipModal(enrichedPost)
  }

  const handleDelete = () => {
    const authedUser = requireAuth()
    if (!authedUser) return
    openDeleteModal(post, async () => {
      let ok: boolean
      try {
        if (isReply) {
          const { replyService } = await import('@/lib/services/reply-service')
          ok = await replyService.deleteOwnReply(post.id, authedUser.identityId)
        } else {
          const { postService } = await import('@/lib/services/post-service')
          ok = await postService.deleteOwnPost(post.id, authedUser.identityId)
        }
      } catch (error) {
        // v9/v11 delete by tombstone, a replace: a banned or suspended author
        // is refused it (41107/41108), so say that, with the moderators' reason,
        // and close the dialog: every retry would be another paid refusal.
        // v12 accepts a barred author's tombstone (retractedWhen).
        if (reportBarredWrite(error, authedUser.identityId)) return
        toast.error(categorizeError(error))
        throw error
      }
      if (!ok) {
        // The modal only logs a rejection; without this the user saw nothing.
        toast.error(`Could not delete this ${isReply ? 'reply' : 'post'}. Please try again.`)
        throw new Error('Delete operation failed')
      }
      toast.success(isReply ? 'Reply deleted' : 'Post deleted')
      // Detail and thread callers pass no onDelete, so the card must flip its
      // own rendering, or the pre-delete content would stay until a reload.
      if (tombstones) setLocallyTombstoned(true)
      else if (authorDeletesLeaveHoles()) setLocallyDeleted(true)
      onDelete?.(post.id)
    })
  }

  const prepareThreadNavigation = () => {
    // Hand the detail page what this card already shows, so it renders at once.
    useAppStore.getState().setPendingPostNavigation(enrichedPost, {
      username: usernameState,
      displayName,
      profileLoaded,
      avatarUrl,
      stats: progressiveEnrichment?.stats ?? stats,
      interactions: engagement.marks,
      isBlocked: blockLoading ? knownBlocked : isBlocked,
      isFollowing: authorIsFollowing,
      relationsFor: viewerId,
      replyTo: progressiveEnrichment?.replyTo,
    })
  }

  const handleCardClick = (e: React.MouseEvent) => {
    const url = `/post?id=${post.id}`
    if (e.ctrlKey || e.metaKey) {
      window.open(url, '_blank')
      return
    }
    prepareThreadNavigation()
    router.push(url)
  }

  const authorLabel = usernameState ? `@${usernameState}` : displayName
  const optionsLabel = isReply ? 'Reply options' : 'Post options'

  if (locallyRemoved) return <RemovedPostStub documentId={post.id} kind={targetKind} variant="card" removedByModerator />
  if (locallyDeleted) {
    return (
      <p data-testid={`deleted-${targetKind}-${post.id}`} className="px-4 py-3 border-b border-gray-200 dark:border-gray-800 text-sm italic text-gray-500 dark:text-gray-400">
        {isReply ? 'This reply was deleted.' : 'This post was deleted.'}
      </p>
    )
  }
  // v11: a tombstone is the author's delete. Lists drop it; where one still
  // renders (a thread parent with live replies, a direct link, a card the
  // author just deleted) it is a stub with nothing to like, reply to, quote,
  // repost or bookmark: consensus would accept all of those.
  if (isTombstoned && tombstonesAreHidden()) return <AuthorDeletedStub documentId={post.id} kind={targetKind} variant="card" />
  // v18: hidden by the moderators. Lists drop it; reached by link it is a
  // stub with nothing of its content, except to its moderators and on an
  // archival build, which show it in full with a label.
  if (hiddenByModerators && !seesHidden) {
    return <HiddenContentStub noun={isReply ? 'reply' : 'post'} moderation={moderation} documentId={post.id} variant="card" />
  }

  return (
    <article
      data-testid={`post-card-${post.id}`}
      onClick={handleCardClick}
      className={cn('border-b border-gray-200 dark:border-gray-800 px-4 pt-3 pb-1 hover:bg-gray-50 dark:hover:bg-gray-950 transition-colors cursor-pointer', hiddenAsUnreadable && 'hidden')}
    >
      {post.repostedBy && (
        <Link href={`/user?id=${post.repostedBy.id}`} onClick={stopPropagation} className="flex items-center gap-2 text-sm text-gray-500 mb-2 ml-9 hover:underline">
          <ArrowPathIcon className="h-4 w-4" />
          <span>{repostBanner(post.repostedBy, post.repostedByOthers)}</span>
        </Link>
      )}
      <div className="flex gap-3">
        {!hideAvatar && (
          <ProfileHoverCard userId={post.author.id} username={usernameState} displayName={displayName} avatarUrl={avatarUrl}>
            <Link href={`/user?id=${post.author.id}`} onClick={stopPropagation} aria-label={shownAuthorName} className="h-12 w-12 rounded-full overflow-hidden bg-white dark:bg-neutral-900 block flex-shrink-0">
              <UserAvatar userId={post.author.id} size="lg" alt={shownAuthorName} preloadedUrl={avatarUrl || undefined} />
            </Link>
          </ProfileHoverCard>
        )}

        <div className="flex-1 min-w-0">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1 text-sm min-w-0">
              {!hideAvatar && (
                <PostAuthorLine
                  author={post.author}
                  usernameState={usernameState}
                  displayName={displayName}
                  avatarUrl={avatarUrl}
                  profileLoaded={profileLoaded}
                />
              )}
              <Link href={`/post?id=${post.id}`} onClick={(event) => {
                event.stopPropagation()
                // Only a plain click opens the thread in this tab; a new tab or window reads it afresh.
                if (event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) prepareThreadNavigation()
              }} aria-label={`Read thread · ${createdAtLabel}`} className="text-gray-500 flex-shrink-0 rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-yappr-600">
                <time dateTime={createdAtValid ? createdAtDate.toISOString() : undefined} title={createdAtValid ? createdAtDate.toLocaleString() : undefined}>
                  {createdAtLabel}
                </time>
              </Link>
            </div>

            <div className="flex items-center gap-1 flex-shrink-0">
              <DropdownMenu.Root onOpenChange={(open) => { if (open) primeMenu() }}>
                <Tooltip.Provider>
                  <Tooltip.Root>
                    <Tooltip.Trigger asChild>
                      <DropdownMenu.Trigger asChild>
                        <IconButton data-testid={`more-btn-${post.id}`} aria-label={optionsLabel} onClick={stopPropagation}
                          onPointerEnter={primeMenu} onFocus={primeMenu} onPointerDown={primeMenu}>
                          <EllipsisHorizontalIcon className="h-5 w-5" />
                        </IconButton>
                      </DropdownMenu.Trigger>
                    </Tooltip.Trigger>
                    <Tooltip.Portal>
                      <Tooltip.Content className="z-50 bg-gray-800 dark:bg-gray-700 text-white text-xs px-2 py-1 rounded" sideOffset={5}>
                        {optionsLabel}
                      </Tooltip.Content>
                    </Tooltip.Portal>
                  </Tooltip.Root>
                </Tooltip.Provider>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content className="min-w-[200px] max-w-[min(24rem,calc(100vw-2rem))] bg-white dark:bg-neutral-900 rounded-xl shadow-lg border border-gray-200 dark:border-gray-800 py-2 z-50" sideOffset={5}>
                    {unreadablePrivate && !hideUnreadablePrivate && (
                      <DropdownMenu.Item
                        data-testid={`hide-unreadable-private-${post.id}`}
                        onClick={(e) => stopAndRun(e, handleHideUnreadablePrivate)}
                        className={cn(CARD_MENU_ITEM, 'flex items-center gap-2')}
                      >
                        <EyeSlashIcon className="h-4 w-4" />
                        Hide private posts I can&apos;t see
                      </DropdownMenu.Item>
                    )}
                    {!isOwnPost && (
                      <DropdownMenu.Item onClick={(e) => stopAndRun(e, toggleFollow)} disabled={followLoading} className={cn(CARD_MENU_ITEM, 'disabled:opacity-50')}>
                        {isFollowing ? 'Unfollow' : 'Follow'} {authorLabel}
                      </DropdownMenu.Item>
                    )}
                    <DropdownMenu.Item
                      onClick={(e) => {
                        e.stopPropagation()
                        // The engagements page needs the kind to know which doctypes to read.
                        router.push(`/post/engagements?id=${post.id}&kind=${targetKind}`)
                      }}
                      className={CARD_MENU_ITEM}
                    >
                      View post engagements
                    </DropdownMenu.Item>
                    {isOwnPost && (
                      <DropdownMenu.Item
                        onClick={(e) => {
                          e.stopPropagation()
                          handleDelete()
                        }}
                        className={cn(CARD_MENU_ITEM, 'flex items-center gap-2 text-red-500')}
                      >
                        <TrashIcon className="h-4 w-4" />
                        Delete {isReply ? 'reply' : 'post'}
                      </DropdownMenu.Item>
                    )}
                    {!isOwnPost && blocksAreAvailable() && (
                      <DropdownMenu.Item onClick={(e) => stopAndRun(e, toggleBlock)} disabled={blockLoading} className={cn(CARD_MENU_ITEM, 'text-red-500 disabled:opacity-50')}>
                        {isBlocked ? 'Unblock' : 'Block'} {authorLabel}
                      </DropdownMenu.Item>
                    )}
                    {canReport && (
                      <DropdownMenu.Item
                        data-testid={`report-${post.id}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          if (requireAuth()) openReportModal({ kind: targetKindOf(enrichedPost), post: enrichedPost })
                        }}
                        className={cn(CARD_MENU_ITEM, 'flex items-center gap-2')}
                      >
                        <FlagIcon className="h-4 w-4" />
                        Report {isReply ? 'reply' : 'post'}
                      </DropdownMenu.Item>
                    )}
                    {canModerate && hides && (
                      <>
                        <DropdownMenu.Item
                          data-testid={`moderator-${hiddenByModerators ? 'unhide' : 'hide'}-${post.id}`}
                          onClick={(e) => {
                            e.stopPropagation()
                            openHideAction(hiddenByModerators ? 'unhide' : 'hide')
                          }}
                          className={cn(CARD_MENU_ITEM, 'flex items-center gap-2', !hiddenByModerators && 'text-red-500')}
                        >
                          {hiddenByModerators ? <EyeIcon className="h-4 w-4" /> : <EyeSlashIcon className="h-4 w-4" />}
                          {hiddenByModerators ? `Unhide ${isReply ? 'reply' : 'post'}` : `Hide ${isReply ? 'reply' : 'post'}`}
                        </DropdownMenu.Item>
                        {/* Holds its place while the author's standing is read, so nothing shifts under the pointer. */}
                        {moderationService.canRestrict() && (
                          <DropdownMenu.Item
                            disabled={authorRestricted === null}
                            aria-busy={authorRestricted === null}
                            data-testid={`moderator-${authorRestricted ? 'lift' : 'restrict'}-${post.id}`}
                            onClick={(e) => {
                              e.stopPropagation()
                              if (authorRestricted !== null) openHideAction(authorRestricted ? 'lift' : 'restrict')
                            }}
                            className={cn(CARD_MENU_ITEM, 'flex items-center gap-2', authorRestricted === false && 'text-red-500', authorRestricted === null && 'opacity-50')}
                          >
                            {authorRestricted ? <LockOpenIcon className="h-4 w-4" /> : <NoSymbolIcon className="h-4 w-4" />}
                            {authorRestricted ? `Lift ${authorLabel}'s restriction` : `Restrict ${authorLabel}`}
                          </DropdownMenu.Item>
                        )}
                        {bulkHideAvailable() && (
                          <DropdownMenu.Item
                            data-testid={`moderator-bulk-hide-${post.id}`}
                            onClick={(e) => {
                              e.stopPropagation()
                              openBulkHide({ authorId: post.author.id, ...(usernameState ? { authorName: `@${usernameState}` } : {}) })
                            }}
                            className={cn(CARD_MENU_ITEM, 'flex items-center gap-2')}
                          >
                            <QueueListIcon className="h-4 w-4" />
                            Hide posts by {authorLabel}…
                          </DropdownMenu.Item>
                        )}
                        {moderationService.canWarn() && (
                          <DropdownMenu.Item
                            data-testid={`moderator-warn-${post.id}`}
                            onClick={(e) => {
                              e.stopPropagation()
                              router.push(`/settings?${new URLSearchParams({ section: 'moderation', contract: 'social', author: post.author.id, cite: `${targetKind}:${post.id}` }).toString()}`)
                            }}
                            className={cn(CARD_MENU_ITEM, 'flex items-center gap-2')}
                          >
                            <ExclamationTriangleIcon className="h-4 w-4" />
                            Warn {authorLabel}
                          </DropdownMenu.Item>
                        )}
                      </>
                    )}
                    {canModerate && !hides && (
                      <DropdownMenu.Item
                        data-testid={`moderator-remove-${post.id}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          openModeratorRemoveModal(postRemovalTarget(post), () => {
                            setLocallyRemoved(true)
                            onDelete?.(post.id)
                          })
                        }}
                        className={cn(CARD_MENU_ITEM, 'flex items-center gap-2 text-red-500')}
                      >
                        <ShieldExclamationIcon className="h-4 w-4" />
                        {moderationService.isSettled(targetKind, post.createdAt)
                          ? `Remove ${isReply ? 'reply' : 'post'} (settled: team only)`
                          : `Remove ${isReply ? 'reply' : 'post'} (moderator)`}
                      </DropdownMenu.Item>
                    )}
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
            </div>
          </div>

          {seesHidden && (hiddenByModerators || moderation?.restricted) && (
            <ModerationLabel moderation={moderation} restricted={moderation?.restricted === true} className="mt-1" />
          )}
          <SensitiveContentGate postId={post.id} active={gateSensitive}>
            {isTombstoned ? (
              <p className="mt-2 text-sm italic text-gray-500 dark:text-gray-400">{isReply ? 'This reply was deleted.' : 'This post was deleted.'}</p>
            ) : privatePost ? (
              <PrivatePostContent
                post={post}
                rootPostOwnerId={rootPostOwnerId}
                className="mt-1"
                onReadabilityChange={setPrivateReadability}
                hashtagValidations={hashtagValidations}
                onFailedHashtagClick={(hashtag) => openRecoveryModal('hashtag', post, hashtag)}
                mentionValidations={mentionValidations}
                onFailedMentionClick={(username) => openRecoveryModal('mention', post, username)}
                mediaGate={mediaGate}
              />
            ) : displayContent ? (
              <PostContent
                content={displayContent}
                className="mt-1"
                hashtagValidations={hashtagValidations}
                onFailedHashtagClick={(hashtag) => openRecoveryModal('hashtag', post, hashtag)}
                mentionValidations={mentionValidations}
                onFailedMentionClick={(username) => openRecoveryModal('mention', post, username)}
                mediaGate={mediaGate}
              />
            ) : null}

            {!isTombstoned && embeddedPollId && !privatePost && <PollCard pollId={embeddedPollId} postContent={displayContent} postAuthorId={post.author.id} nativeEmbed={nativePollId !== null} />}

            {!isTombstoned && quotedPostLoading && <EmbeddedPostSkeleton />}
            {!isTombstoned && quotedPostUnavailable && (quotedTarget && quotedTarget.where !== 'blogPost' && quotedPostHidden
              ? <HiddenContentStub noun={quotedTarget.where === 'reply' ? 'reply' : 'post'} documentId={quotedTarget.id} variant="embed" />
              : quotedTarget && quotedTarget.where !== 'blogPost' && referencesMayDangle()
              ? <RemovedPostStub documentId={quotedTarget.id} kind={quotedTarget.where} proven={post.quotedPostRemoved === true} />
              : <EmbeddedPostUnavailable />)}
            {!isTombstoned && quotedPost && (isEmbeddedBlogPostLike(quotedPost) ? <EmbeddedBlogPostCard post={quotedPost} /> : <EmbeddedPostCard post={quotedPost} />)}

            {!isTombstoned && post.media && post.media.length > 0 && (
              <div className={cn('mt-3 grid gap-1 rounded-xl overflow-hidden', post.media.length === 1 ? 'grid-cols-1' : 'grid-cols-2')}>
                {post.media.map((media, index) => (
                  <div key={media.id} className={cn('relative aspect-video bg-gray-100 dark:bg-gray-900', post.media?.length === 3 && index === 0 && 'row-span-2')}>
                    <GatedPostMedia media={media} gate={mediaGate} />
                  </div>
                ))}
              </div>
            )}

            {/* Last, so the reply's own content and media stay together, and
                labelled so the embed does not read as a quote. */}
            {!isTombstoned && (parentPost || parentPostLoading || missingParent) && (
              <div className="mt-3">
                <span className="flex items-center gap-1.5 text-sm text-gray-500">
                  <ChatBubbleOvalLeftIcon className="h-3.5 w-3.5 flex-shrink-0" />
                  <span className="truncate">Replying to{parentPost ? ` ${parentHandleOf(parentPost)}` : ''}</span>
                </span>
                {parentPost ? <EmbeddedPostCard post={parentPost} className="mt-1" />
                  : missingParent ? <RemovedPostStub documentId={missingParent.id} kind={missingParent.kind} proven className="mt-1" />
                  : <EmbeddedPostSkeleton className="mt-1" />}
              </div>
            )}
          </SensitiveContentGate>

          <PostActionBar
            postId={post.id}
            isOwnPost={isOwnPost}
            deleted={isTombstoned}
            reply={{
              count: replyCount,
              enabled: canReplyToPrivate && !isTombstoned && !replyBlockedReason && !hiddenOnThisBuild,
              reason: isTombstoned ? `This ${isReply ? 'reply' : 'post'} was deleted` : hiddenOnThisBuild ? hiddenActionReason : replyBlockedReason ?? cantReplyReason,
              onClick: handleReply,
            }}
            repost={{
              count: totalReposts,
              active: engagement.reposted,
              loading: engagement.repostLoading,
              allowed: repostable,
              unavailableReason: hiddenOnThisBuild ? hiddenActionReason : undefined,
              undoLabel: ownQuote && !ownQuote.bare ? 'Delete your quote' : undefined,
              onClick: handleRepost,
            }}
            like={{ count: engagement.likes, active: engagement.liked, loading: engagement.likeLoading, allowed: hideAvatar || !(isOwnPost && selfLikesAreRefused(targetKind)), onClick: handleLike }}
            bookmark={bookmarkable ? bookmarkAction ?? { active: engagement.bookmarked, loading: engagement.bookmarkLoading, onClick: handleBookmark } : undefined}
            onQuote={() => {
              handleQuote().catch((error: unknown) => logger.error('Quote failed:', error))
            }}
            // v10's one slot: a bare repost is undone from the Repost item (no
            // Quote, which would be refused); a quote with text is visited.
            quoteLabel={ownQuote ? (ownQuote.bare ? null : 'View your quote') : undefined}
            onTip={handleTip}
            onShare={handleShare}
          />
        </div>
      </div>

      <LikesModal isOpen={showLikesModal} onClose={() => setShowLikesModal(false)} postId={post.id} />
    </article>
  )
}
