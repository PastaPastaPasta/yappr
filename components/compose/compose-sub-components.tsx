'use client'

import { logger } from '@/lib/logger';
import { useState, useEffect, useCallback, useRef } from 'react'
import type { Post } from '@/lib/types'
import { Avatar, AvatarImage, AvatarFallback } from '@/components/ui/avatar'
import { getInitials, formatTimeCompact, truncateId } from '@/lib/utils'
import { privateContentOf } from '@/lib/services/private-feed-reader'
import { decryptQuote, useRetryWhenKeysArrive, type QuoteDecryptionState } from '@/hooks/use-quote-decryption'
import { LockClosedIcon, LockOpenIcon } from '@heroicons/react/24/outline'
import { Spinner } from '@/components/ui/spinner'
import { LockClosedIcon as LockClosedIconSolid } from '@heroicons/react/24/solid'
import { useAuth } from '@/contexts/auth-context'
import { isPrivatePost } from '@/components/post/private-post-content'
import { authorName } from '@/lib/author-name'

// Formatting button for the compose toolbar
interface FormatButtonProps {
  onClick: () => void
  title: string
  children: React.ReactNode
  disabled?: boolean
}

export function FormatButton({ onClick, title, children, disabled = false }: FormatButtonProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={title}
      className="p-1.5 rounded-md text-gray-500 hover:text-gray-700 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
    >
      {children}
    </button>
  )
}

// Character count includes any attachment URL appended to the post.
interface CharacterCounterProps {
  current: number
  limit: number
  sizeLimitReached?: boolean
  tooLong?: boolean
}

/** Whether the counter shows: from 100 characters left, or once the size cap bites. */
export function showsCharacterCounter({ current, limit, sizeLimitReached = false, tooLong = false }: CharacterCounterProps): boolean {
  return limit - current <= 100 || sizeLimitReached || tooLong
}
const RING_RADIUS = 8
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

/**
 * Like X: nothing until the post nears its limit, then a ring that fills and
 * the characters left, amber in the last 20 and red past the limit.
 */
export function CharacterCounter({ current, limit, sizeLimitReached = false, tooLong = false }: CharacterCounterProps) {
  const remaining = limit - current
  const sizeMessage = tooLong ? 'Too long' : sizeLimitReached && remaining > 0 ? 'Character limit reached' : null
  const over = remaining < 0 || tooLong
  const tone = over
    ? 'text-red-600 dark:text-red-400'
    : remaining <= 20 || sizeLimitReached
    ? 'text-amber-600 dark:text-amber-400'
    : 'text-yappr-500'
  const filled = over || sizeLimitReached ? 1 : Math.min(current / limit, 1)

  return (
    <output
      aria-live="off"
      className={`inline-flex items-center gap-1.5 whitespace-nowrap tabular-nums ${tone}`}
      aria-label={sizeMessage ?? `${current} of ${limit} characters${remaining < 0 ? `, ${-remaining} over limit` : ''}`}
    >
      <svg aria-hidden="true" viewBox="0 0 20 20" className="h-5 w-5 -rotate-90">
        <circle cx="10" cy="10" r={RING_RADIUS} fill="none" strokeWidth="2" className="stroke-gray-200 dark:stroke-gray-700" />
        <circle
          cx="10" cy="10" r={RING_RADIUS} fill="none" strokeWidth="2" stroke="currentColor" strokeLinecap="round"
          strokeDasharray={RING_CIRCUMFERENCE} strokeDashoffset={RING_CIRCUMFERENCE * (1 - filled)}
        />
      </svg>
      {sizeMessage ?? remaining}
    </output>
  )
}

// Icons as simple SVG components
function RetryIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
      />
    </svg>
  )
}

function ThreadIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M4 6h16M4 12h16m-7 6h7"
      />
    </svg>
  )
}

export interface PostingProgress {
  current: number
  total: number
  status: string
}

export type PostButtonState =
  | { type: 'posting-progress'; progress: PostingProgress }
  | { type: 'posting' }
  | { type: 'retry'; unpostedCount: number }
  | { type: 'reply' }
  | { type: 'thread'; postCount: number }
  | { type: 'post' }

interface PostButtonContentProps {
  state: PostButtonState
}

/**
 * Renders the appropriate content for the post button based on state.
 */
export function PostButtonContent({ state }: PostButtonContentProps) {
  switch (state.type) {
    case 'posting-progress':
      return (
        <span className="flex items-center gap-2">
          <Spinner size="sm" className="border-current" />
          <span>
            {state.progress.current}/{state.progress.total}
          </span>
        </span>
      )

    case 'posting':
      return (
        <span className="flex items-center gap-2">
          <Spinner size="sm" className="border-current" />
          <span>Posting</span>
        </span>
      )

    case 'retry':
      return (
        <span className="flex items-center gap-1.5">
          <RetryIcon className="w-4 h-4" />
          Retry ({state.unpostedCount})
        </span>
      )

    // Plain words, as on X and Bluesky: the send glyph read as a warning sign.
    case 'reply':
      return <span>Reply</span>

    case 'thread':
      return (
        <span className="flex items-center gap-1.5">
          <ThreadIcon className="w-4 h-4" />
          Post all ({state.postCount})
        </span>
      )

    case 'post':
      return <span>Post</span>
  }
}

/**
 * Determines the post button state based on component state.
 */
export function getPostButtonState(
  isPosting: boolean,
  postingProgress: PostingProgress | null,
  hasPostedPosts: boolean,
  unpostedCount: number,
  isReply: boolean,
  threadPostCount: number
): PostButtonState {
  if (isPosting && postingProgress && postingProgress.total > 1) {
    return { type: 'posting-progress', progress: postingProgress }
  }
  if (isPosting) {
    return { type: 'posting' }
  }
  if (hasPostedPosts) {
    return { type: 'retry', unpostedCount }
  }
  if (isReply) {
    return { type: 'reply' }
  }
  if (threadPostCount > 1) {
    return { type: 'thread', postCount: threadPostCount }
  }
  return { type: 'post' }
}

interface PostingProgressBarProps {
  progress: PostingProgress
}

/**
 * Shows posting progress with status message.
 */
export function PostingProgressBar({ progress }: PostingProgressBarProps) {
  const percentage = (progress.current / progress.total) * 100

  return (
    <div className="px-4 py-2 bg-yappr-50 dark:bg-yappr-950/30 border-b border-yappr-200 dark:border-yappr-800">
      <div className="flex items-center gap-3">
        <div className="flex-1">
          <div className="h-1.5 bg-gray-200 dark:bg-gray-700 rounded-full overflow-hidden">
            <div
              className="h-full bg-yappr-500 rounded-full transition-all duration-300"
              style={{ width: `${percentage}%` }}
            />
          </div>
        </div>
        <span className="text-xs text-yappr-600 dark:text-yappr-400 font-medium whitespace-nowrap">
          {progress.status}
        </span>
      </div>
    </div>
  )
}

interface QuotedPostPreviewProps {
  post: Post
}

// Shared header component for post previews
interface PostPreviewHeaderProps {
  author: Post['author']
  createdAt: Date
  showLockIcon?: boolean
  /** For private posts, show truncated username for non-@prefixed displays */
  authorDisplayOverride?: string
}

function PostPreviewHeader({ author, createdAt, showLockIcon, authorDisplayOverride }: PostPreviewHeaderProps) {
  // Compute username display, avoiding "@undefined" for users without DPNS
  const hasValidUsername = author.username &&
    author.username !== 'undefined' &&
    !author.username.startsWith('user_')

  const usernameDisplay = authorDisplayOverride?.startsWith('@')
    ? authorDisplayOverride
    : hasValidUsername
      ? `@${author.username}`
      : (authorDisplayOverride || '')
  const name = authorName(author)

  return (
    <div className="flex items-center gap-1.5 text-sm min-w-0">
      <Avatar className="h-5 w-5 flex-shrink-0">
        <AvatarImage src={author.avatar} />
        <AvatarFallback>{getInitials(name)}</AvatarFallback>
      </Avatar>
      <span className="font-semibold text-gray-900 dark:text-gray-100 truncate">
        {name}
      </span>
      {usernameDisplay && <span className="text-gray-500 truncate min-w-[4ch] shrink-[4]">{usernameDisplay}</span>}
      <span className="text-gray-500 flex-shrink-0">·</span>
      <span className="text-gray-500 flex-shrink-0 whitespace-nowrap">{formatTimeCompact(createdAt)}</span>
      {showLockIcon && <LockClosedIcon className="h-3.5 w-3.5 text-gray-500 flex-shrink-0" />}
    </div>
  )
}

// Container wrapper for quoted post previews
function QuotedPostContainer({ children }: { children: React.ReactNode }) {
  return (
    <div className="mt-4 border border-gray-200 dark:border-gray-700 rounded-xl p-3 bg-gray-50 dark:bg-neutral-950">
      {children}
    </div>
  )
}

/**
 * Shows a preview of the post being quoted.
 * PRD 5.3: Handles both public and private quoted posts.
 * For private posts, attempts decryption and shows locked state if unable.
 */
export function QuotedPostPreview({ post }: QuotedPostPreviewProps) {
  const { user } = useAuth()
  const [state, setState] = useState<QuoteDecryptionState>({ status: 'idle' })

  // Request ID ref to prevent stale async updates
  const requestIdRef = useRef(0)

  const isPrivate = isPrivatePost(post)
  const hasTeaser = post.content && post.content.length > 0

  // Attempt decryption for private posts
  const attemptDecryption = useCallback(async () => {
    if (!isPrivate) return

    // Capture request ID to detect stale responses
    const currentRequestId = ++requestIdRef.current

    const content = privateContentOf(post)
    const isCurrent = () => currentRequestId === requestIdRef.current
    if (!content || !user) {
      if (isCurrent()) setState({ status: content ? 'locked' : 'error' })
      return
    }

    setState({ status: 'loading' })

    try {
      const next = await decryptQuote(post, user.identityId)
      if (isCurrent()) setState(next)
    } catch (error) {
      logger.error('Error decrypting quoted post preview:', error)
      if (isCurrent()) setState({ status: 'error' })
    }
  }, [isPrivate, post, user])

  // Reset state when post or user changes to avoid stale decryption data
  useEffect(() => {
    // Increment request ID to invalidate any in-flight requests
    requestIdRef.current++
    setState({ status: 'idle' })
  }, [post.id, user?.identityId])

  useEffect(() => {
    if (isPrivate && state.status === 'idle') {
      attemptDecryption().catch(err => logger.error('Failed to decrypt:', err))
    }
  }, [isPrivate, state.status, attemptDecryption])

  useRetryWhenKeysArrive(state, setState)

  // Get author display for private posts (shows truncated ID as fallback)
  const authorDisplay = post.author.username && !post.author.username.startsWith('user_')
    ? `@${post.author.username}`
    : post.author.displayName !== 'Unknown User' && !post.author.displayName?.startsWith('User ')
      ? post.author.displayName
      : `${post.author.id.slice(0, 8)}...`

  // Public post - simple display
  if (!isPrivate) {
    return (
      <QuotedPostContainer>
        <PostPreviewHeader author={post.author} createdAt={post.createdAt} />
        <p className="mt-2 text-sm text-gray-700 dark:text-gray-300 line-clamp-3">
          {post.content}
        </p>
      </QuotedPostContainer>
    )
  }

  // Private post - loading state
  if (state.status === 'idle' || state.status === 'loading') {
    return (
      <QuotedPostContainer>
        <PostPreviewHeader
          author={post.author}
          createdAt={post.createdAt}
          showLockIcon
          authorDisplayOverride={authorDisplay}
        />
        <div className="mt-2 flex items-center gap-2 text-gray-500">
          <LockOpenIcon className="h-4 w-4 animate-pulse" />
          <span className="text-sm">Decrypting...</span>
        </div>
        {hasTeaser && (
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400 line-clamp-2">
            {post.content}
          </p>
        )}
      </QuotedPostContainer>
    )
  }

  // Private post - decrypted state
  if (state.status === 'decrypted') {
    return (
      <QuotedPostContainer>
        <PostPreviewHeader
          author={post.author}
          createdAt={post.createdAt}
          showLockIcon
          authorDisplayOverride={authorDisplay}
        />
        {hasTeaser && (
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400 line-clamp-1">
            {post.content}
          </p>
        )}
        <p className="mt-1 text-sm text-gray-700 dark:text-gray-300 line-clamp-3">
          {state.content}
        </p>
      </QuotedPostContainer>
    )
  }

  // Private post - locked/error state
  return (
    <QuotedPostContainer>
      <PostPreviewHeader
        author={post.author}
        createdAt={post.createdAt}
        showLockIcon
        authorDisplayOverride={authorDisplay}
      />
      {hasTeaser && (
        <p className="mt-2 text-sm text-gray-500 dark:text-gray-400 line-clamp-2">
          {post.content}
        </p>
      )}
      <div className="mt-2 flex items-center gap-2 p-2 bg-gray-100 dark:bg-gray-800 rounded-lg">
        <LockClosedIconSolid className="h-4 w-4 text-gray-500" />
        <span className="text-sm text-gray-600 dark:text-gray-400">
          Private post from {authorDisplay}
        </span>
      </div>
    </QuotedPostContainer>
  )
}

interface ReplyContextProps {
  author: Post['author']
}

/**
 * Shows who the user is replying to.
 */
export function ReplyContext({ author }: ReplyContextProps) {
  const displayName = getAuthorDisplayName(author)

  return (
    <div className="px-4 py-3 bg-gray-50 dark:bg-neutral-950 border-b border-gray-200 dark:border-gray-800">
      <div className="flex items-center gap-2 text-sm">
        <span className="text-gray-500">Replying to</span>
        <span className="text-yappr-500 font-medium">{displayName}</span>
      </div>
    </div>
  )
}

/**
 * Gets a display-friendly name for an author, preferring username over truncated ID.
 */
function getAuthorDisplayName(author: Post['author']): string {
  // Prefer username if it's meaningful (not a generated placeholder)
  if (author.username && !author.username.startsWith('user_')) {
    return `@${author.username}`
  }

  // Fall back to display name if meaningful
  if (
    author.displayName &&
    author.displayName !== 'Unknown User' &&
    !author.displayName.startsWith('User ')
  ) {
    return author.displayName
  }

  // Last resort: truncated identity ID
  return truncateId(author.id)
}

/**
 * Gets the accessibility title for the dialog.
 */
export function getDialogTitle(isReply: boolean, isQuote: boolean): string {
  if (isReply) return 'Reply to post'
  if (isQuote) return 'Quote post'
  return 'Create a new post'
}

/**
 * Gets the accessibility description for the dialog.
 */
export function getDialogDescription(isReply: boolean, isQuote: boolean): string {
  if (isReply) return 'Write your reply to the post'
  if (isQuote) return 'Add your thoughts to this quote'
  return 'Share your thoughts with the community'
}
