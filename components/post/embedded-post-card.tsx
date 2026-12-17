'use client'

import Link from 'next/link'
import type { Post } from '@/lib/types'
import { cn } from '@/lib/utils'
import { useRelativeTime } from '@/hooks/use-relative-time'
import { UserAvatar } from '@/components/ui/avatar-image'
import { PostContent } from './post-content'
import { PrivateQuotedPostContent, isQuotedPostPrivate } from './private-quoted-post-content'
import { SensitiveContentGate } from './sensitive-content-gate'
import { shouldGateSensitive } from '@/lib/sensitive-content'
import { targetKindOf, tombstonesAreHidden } from '@/lib/contract-topology'
import { AuthorDeletedStub } from '@/components/moderation/removed-post-stub'
import { useSettingsStore } from '@/lib/store'
import { useMediaGate } from '@/hooks/use-media-gate'
import { authorName } from '@/lib/author-name'

export interface EmbeddedPostCardProps {
  post: Post
  className?: string
}

export interface EmbeddedPostSkeletonProps {
  className?: string
}

const EMBED_CONTAINER_CLASS = 'mt-3 block border border-gray-200 dark:border-gray-700 rounded-xl p-3 hover:bg-gray-50 dark:hover:bg-gray-900/50 hover:border-gray-400 dark:hover:border-gray-500 transition-all cursor-pointer'

export function EmbeddedPostCard({ post, className = '' }: EmbeddedPostCardProps) {
  const createdAtLabel = useRelativeTime(post.createdAt, { compact: true })
  const sensitiveContentMode = useSettingsStore((s) => s.sensitiveContentMode)
  // Quoted authors have no enrichment hint here; the shared follow cache and
  // own-post check still lift the gate, otherwise media is click-to-reveal.
  const mediaGate = useMediaGate(post.author.id)
  // v11: the quoted post's author tombstoned it. Nothing of it is left to
  // show or open, so the quote says only that.
  if (post.deleted && tombstonesAreHidden()) {
    return <AuthorDeletedStub documentId={post.id} kind={targetKindOf(post)} className={className} />
  }
  if (isQuotedPostPrivate(post)) {
    return <PrivateQuotedPostContent quotedPost={post} className={className} />
  }

  // A quote of a sensitive post gates the inner content independently of the
  // quoting card — the mini author row stays visible, the content does not.
  const gateSensitive = shouldGateSensitive(post, sensitiveContentMode)
  const name = authorName(post.author)

  return (
    <Link
      href={`/post?id=${post.id}`}
      onClick={(e) => e.stopPropagation()}
      className={cn(EMBED_CONTAINER_CLASS, className)}
    >
      <div className="flex items-center gap-2 text-sm text-gray-500">
        <UserAvatar userId={post.author.id} size="sm" alt={name} />
        <span className="font-semibold text-gray-900 dark:text-gray-100">
          {name}
        </span>
        {post.author.username && !post.author.username.startsWith('user_') ? (
          <span className="text-gray-500">@{post.author.username}</span>
        ) : (
          <span className="text-gray-500 font-mono text-xs">
            {post.author.id.slice(0, 8)}...
          </span>
        )}
        <span>·</span>
        <span>{createdAtLabel}</span>
      </div>
      {post.deleted ? (
        // A tombstone has no content left, so say so instead of rendering a blank box.
        <p className="mt-1 text-sm italic text-gray-500 dark:text-gray-400">
          {targetKindOf(post) === 'reply' ? 'This reply was deleted.' : 'This post was deleted.'}
        </p>
      ) : (
        <SensitiveContentGate postId={post.id} active={gateSensitive} variant="embedded">
          <PostContent content={post.content} className="mt-1 text-sm" disableInternalPostEmbed mediaGate={mediaGate} />
        </SensitiveContentGate>
      )}
    </Link>
  )
}

/**
 * Shown when a quote's target could not be loaded (deleted, or the lookup
 * failed) — an explicit terminal state instead of a skeleton that never
 * resolves.
 */
export function EmbeddedPostUnavailable({ className = '' }: EmbeddedPostSkeletonProps) {
  return (
    <div className={cn('mt-3 border border-gray-200 dark:border-gray-700 rounded-xl p-3 text-sm text-gray-500', className)}>
      This post is unavailable
    </div>
  )
}

export function EmbeddedPostSkeleton({ className = '' }: EmbeddedPostSkeletonProps) {
  return (
    <div className={cn('mt-3 border border-gray-200 dark:border-gray-700 rounded-xl p-3 animate-pulse', className)}>
      <div className="flex items-center gap-2">
        <div className="w-5 h-5 rounded-full bg-gray-200 dark:bg-gray-700" />
        <div className="h-3 w-24 bg-gray-200 dark:bg-gray-700 rounded" />
        <div className="h-3 w-16 bg-gray-200 dark:bg-gray-700 rounded" />
      </div>
      <div className="mt-2 space-y-2">
        <div className="h-3 w-full bg-gray-200 dark:bg-gray-700 rounded" />
        <div className="h-3 w-3/4 bg-gray-200 dark:bg-gray-700 rounded" />
      </div>
    </div>
  )
}
