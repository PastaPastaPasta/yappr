'use client';

import { Post } from '@/lib/types';
import ErrorBoundary from '@/components/error-boundary';
import { LoadingState } from '@/components/ui/loading-state';
import { InfiniteScrollSentinel } from '@/components/ui/infinite-scroll-sentinel';
import { useInfiniteScroll } from '@/hooks/use-infinite-scroll';
import { usePostingClosed } from '@/hooks/use-moderator-elections';
import { PostCard } from '@/components/post/post-card';
import { useSettingsStore } from '@/lib/store';
import { useAuth } from '@/contexts/auth-context';
import { filterHiddenSensitive } from '@/lib/sensitive-content';
import { collapseReposts } from '@/lib/feed/quote-reposts';
import type { ViewerMarks } from '@/lib/feed/viewer-marks';

interface FeedPostListProps {
  posts: Post[] | null;
  isLoading: boolean;
  error: string | null;
  activeTab: 'forYou' | 'following';
  hasMore: boolean;
  isLoadingMore: boolean;
  pendingNewPosts: Post[];
  onShowNewPosts: () => void;
  onLoadMore: () => Promise<void>;
  onRetry: () => void;
  onPostDelete: (postId: string) => void;
  getPostEnrichment: (post: Post) => {
    username: string | null | undefined;
    displayName: string | undefined;
    avatarUrl: string | undefined;
    stats: { likes: number; reposts: number; replies: number; quotes: number; views: number } | undefined;
    interactions: ViewerMarks | undefined;
    marksPending?: boolean;
    isBlocked: boolean | undefined;
    isFollowing: boolean | undefined;
    relationsFor?: string;
    replyTo?: { id: string; authorId: string; authorUsername: string | null };
  };
}

export function FeedPostList({
  posts,
  isLoading,
  error,
  activeTab,
  hasMore,
  isLoadingMore,
  pendingNewPosts,
  onShowNewPosts,
  onLoadMore,
  onRetry,
  onPostDelete,
  getPostEnrichment,
}: FeedPostListProps) {
  const sensitiveContentMode = useSettingsStore((s) => s.sensitiveContentMode);
  const { user } = useAuth();
  const postingClosed = usePostingClosed();
  // 'hide' filters at render time so pagination cursors stay untouched — a
  // short page is fine, a broken cursor is not.
  // v10: one card per reposted target (render time too, for the same reason).
  const visiblePosts = posts && collapseReposts(filterHiddenSensitive(posts, sensitiveContentMode, user?.identityId), user?.identityId);

  const { sentinelRef, isSuspended, loadMore } = useInfiniteScroll({
    hasMore,
    isLoading: isLoadingMore || isLoading,
    onLoadMore,
    resetKey: activeTab,
  });
  const hasVisiblePosts = Boolean(visiblePosts && visiblePosts.length > 0);
  // A first load that failed leaves `posts` null: that is an error to show
  // with its retry, not a load still in progress.
  const awaitingFirstPage = posts === null && !error;

  return (
    <ErrorBoundary level="component">
      {pendingNewPosts.length > 0 && (
        <button
          onClick={onShowNewPosts}
          className="w-full py-3 text-center text-yappr-500 hover:bg-yappr-50 dark:hover:bg-yappr-900/20 font-medium transition-colors border-b border-gray-200 dark:border-gray-800"
        >
          Show {pendingNewPosts.length} new {pendingNewPosts.length === 1 ? 'post' : 'posts'}
        </button>
      )}

      <LoadingState
        loading={(isLoading || awaitingFirstPage) && !hasVisiblePosts}
        error={hasVisiblePosts ? null : error}
        isEmpty={!isLoading && visiblePosts !== null && visiblePosts.length === 0}
        onRetry={onRetry}
        loadingText="Loading posts…"
        emptyText={activeTab === 'following' ? 'Your following feed is empty' : 'No posts yet'}
        emptyDescription={
          activeTab === 'following'
            ? 'Follow some people to see their posts here!'
            : postingClosed
              ? 'Posts will show up here once posting opens.'
              : 'Be the first to share something!'
        }
      >
        <div data-testid="feed-post-list">
          {error && hasVisiblePosts && (
            <div
              role="alert"
              className="flex items-center justify-between gap-4 border-b border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300"
            >
              <span>{error}</span>
              <button
                type="button"
                onClick={onRetry}
                className="shrink-0 rounded-md bg-red-600 px-3 py-1.5 font-medium text-white transition-colors hover:bg-red-700"
              >
                Try Again
              </button>
            </div>
          )}

          {visiblePosts?.map((post) => (
            <ErrorBoundary key={post.id} level="component">
              <PostCard
                post={post}
                enrichment={getPostEnrichment(post)}
                onDelete={onPostDelete}
              />
            </ErrorBoundary>
          ))}

          {hasMore && posts && posts.length > 0 && (
            <InfiniteScrollSentinel
              sentinelRef={sentinelRef}
              isLoading={isLoadingMore}
              isSuspended={isSuspended}
              onLoadMore={loadMore}
              className="border-t border-gray-200 dark:border-gray-800"
            />
          )}

          {!hasMore && posts && posts.length > 0 && (
            <div className="p-6 border-t border-gray-200 dark:border-gray-800 text-center">
              <p className="text-sm text-gray-500">You&apos;ve reached the end.</p>
            </div>
          )}
        </div>
      </LoadingState>
    </ErrorBoundary>
  );
}
