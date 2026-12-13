'use client'

import { Suspense, useEffect, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { ArrowLeftIcon } from '@heroicons/react/24/outline'
import { Sidebar } from '@/components/layout/sidebar'
import { ElectionBannerSlot } from '@/components/moderation/election-banner'
import { RightSidebar } from '@/components/layout/right-sidebar'
import { withAuth, useAuth } from '@/contexts/auth-context'
import { useSdk } from '@/contexts/sdk-context'
import { dpnsService } from '@/lib/services/dpns-service'
import { normalizeDpnsUsername } from '@/lib/post-helpers'
import { blogService, blogPostService } from '@/lib/services'
import type { Blog, BlogPost } from '@/lib/types'
import { BlogDiscovery } from '@/components/blog/blog-discovery'
import { MyBlogsList } from '@/components/blog/my-blogs-list'
import { BlogSettings } from '@/components/blog/blog-settings'
import { ComposePost } from '@/components/blog/compose-post'
import { BlogHome } from '@/components/blog/blog-home'
import { BlogPostView } from '@/components/blog/blog-post-view'
import { BlogHomeSkeleton, BlogPostSkeleton } from '@/components/blog/blog-view-skeleton'
import { ThemeEditor } from '@/components/blog/theme-editor'
import { DeletedBlogPost } from '@/components/blog/deleted-blog-post'
import { ownerPostsAfterDelete } from '@/lib/blog/owner-post-delete'
import { Button } from '@/components/ui/button'
import { BetaPill } from '@/components/ui/beta-pill'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { blogIsV7, blogIsV9 } from '@/lib/constants'
import { logger } from '@/lib/logger'
import { cn } from '@/lib/utils'
import { blogPostDate, formatLabels, getBlogPostUrl, isBlogPostTombstone, isPublishedBlogPost } from '@/lib/blog/content-utils'
import { normalizeBlogThemeConfig, type BlogThemeConfig } from '@/lib/blog/theme-types'
import toast from 'react-hot-toast'
import { ModerationClosedBanner } from '@/components/moderation/moderation-closed-notice'
import { reportModerationRefusal } from '@/components/moderation/barred-writer-notice'

/** How the author's dashboard badges a post. */
const POST_STATUS = {
  published: { label: 'Published', className: 'bg-green-500/10 text-green-700 dark:text-green-400' },
  draft: { label: 'Draft', className: 'bg-amber-500/10 text-amber-700 dark:text-amber-400' },
  deleted: { label: 'Deleted', className: 'bg-gray-500/10 text-gray-600 dark:text-gray-400' },
} as const

function postStatus(post: BlogPost): keyof typeof POST_STATUS {
  if (isBlogPostTombstone(post)) return 'deleted'
  return isPublishedBlogPost(post) ? 'published' : 'draft'
}

function BlogPageContent() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const { user } = useAuth()
  const { isReady: sdkReady } = useSdk()

  const blogIdParam = searchParams.get('blog')
  const postSlugParam = searchParams.get('post')

  const [selectedBlog, setSelectedBlog] = useState<Blog | null>(null)
  const [ownerPosts, setOwnerPosts] = useState<BlogPost[]>([])
  const [editingPost, setEditingPost] = useState<BlogPost | null>(null)
  const [activeTab, setActiveTab] = useState<'posts' | 'compose' | 'settings' | 'theme'>('posts')
  const [deletingPost, setDeletingPost] = useState<BlogPost | null>(null)
  const [isDeletingPost, setIsDeletingPost] = useState(false)

  const [viewBlog, setViewBlog] = useState<Blog | null>(null)
  const [viewPost, setViewPost] = useState<BlogPost | null>(null)
  // The owner's username, tagged with whose it is so another blog's name never shows.
  // Until the lookup for this blog's owner settles, handles show a placeholder rather than a fallback.
  const [ownerName, setOwnerName] = useState<{ ownerId: string; username: string | null } | null>(null)
  const [loading, setLoading] = useState(Boolean(blogIdParam))
  // The post (on a post's page) loads beside the blog, not after it.
  const [postLoading, setPostLoading] = useState(Boolean(postSlugParam))
  const [error, setError] = useState<string | null>(null)

  const isViewMode = Boolean(blogIdParam)

  useEffect(() => {
    if (!sdkReady) return

    let cancelled = false

    const load = async () => {
      if (!blogIdParam) {
        if (cancelled) return
        setViewBlog(null)
        setViewPost(null)
        setOwnerName(null)
        setError(null)
        return
      }

      setLoading(true)
      setPostLoading(Boolean(postSlugParam))
      setViewPost(null)
      setError(null)
      try {
        // Each part shows as it arrives: the blog (its home renders straight
        // away), the post (looked up by the blog id in the URL, so it need not
        // wait for the blog), and the owner's username last of all.
        const postRead = postSlugParam ? blogPostService.getPostBySlug(blogIdParam, postSlugParam) : Promise.resolve(null)
        postRead.catch(() => undefined)
        const blog = await blogService.getBlog(blogIdParam)
        if (cancelled) return
        if (!blog) {
          setViewBlog(null)
          setError('This blog is no longer available')
          return
        }
        setViewBlog(blog)
        setLoading(false)
        // A failed lookup settles too: the handle then falls back instead of waiting forever.
        const settleOwnerName = (username: string | null) => { if (!cancelled) setOwnerName({ ownerId: blog.ownerId, username }) }
        dpnsService.resolveUsername(blog.ownerId).then(
          (resolved) => settleOwnerName(resolved ? normalizeDpnsUsername(resolved) : null),
          () => settleOwnerName(null),
        )

        if (!postSlugParam) return
        const post = await postRead
        if (cancelled) return
        // A draft is only readable by its owner (from the dashboard, as a preview).
        // A deleted post's link still resolves, to say it was deleted.
        const visible = post && post.blogId === blog.id && (isPublishedBlogPost(post) || isBlogPostTombstone(post) || post.ownerId === user?.identityId) ? post : null
        if (!visible) {
          setError('Post not found')
          return
        }
        setViewPost(visible)
      } catch {
        if (cancelled) return
        setError('Failed to load blog')
      } finally {
        if (!cancelled) {
          setLoading(false)
          setPostLoading(false)
        }
      }
    }

    load().catch(() => {
      if (!cancelled) {
        setLoading(false)
        setPostLoading(false)
        setError('Failed to load blog')
      }
    })

    return () => {
      cancelled = true
    }
  }, [sdkReady, blogIdParam, postSlugParam, user?.identityId])

  useEffect(() => {
    let cancelled = false

    if (!selectedBlog || !user?.identityId) return

    const loadPosts = async () => {
      const posts = await blogPostService.getPostsByBlog(selectedBlog.id, { limit: 100 })
      if (cancelled) return
      setOwnerPosts(posts)
    }

    loadPosts().catch(() => {
      if (!cancelled) {
        setOwnerPosts([])
      }
    })

    return () => {
      cancelled = true
    }
  }, [selectedBlog, user?.identityId])

  const deselectBlog = () => {
    setOwnerPosts([])
    setSelectedBlog(null)
    setEditingPost(null)
    setActiveTab('posts')
  }

  const navigateToPosts = () => {
    setEditingPost(null)
    setActiveTab('posts')
  }

  const refreshPosts = async () => {
    if (!selectedBlog) return
    const posts = await blogPostService.getPostsByBlog(selectedBlog.id, { limit: 100 })
    setOwnerPosts(posts)
  }

  /** The author's delete (blog v7): the post becomes a tombstone, which cannot be undone. */
  const confirmDeletePost = async () => {
    if (!deletingPost || !selectedBlog || !user?.identityId) return
    const { id: postId } = deletingPost
    const { id: blogId } = selectedBlog
    setIsDeletingPost(true)
    try {
      const deleted = await blogPostService.deletePost(postId, user.identityId)
      if (!deleted) throw new Error('The delete was not accepted')
    } catch (error) {
      logger.error('Failed to delete blog post:', error)
      if (!reportModerationRefusal(error, user.identityId, 'blog')) toast.error('Failed to delete the post. Please try again.')
      return
    } finally {
      setIsDeletingPost(false)
    }
    toast.success('Post deleted')
    setDeletingPost(null)
    setOwnerPosts(await ownerPostsAfterDelete(postId, () => blogPostService.getPostsByBlog(blogId, { limit: 100 }), !blogIsV9()))
  }

  const handleThemeSave = async (themeConfig: BlogThemeConfig) => {
    if (!selectedBlog || !user?.identityId) return
    try {
      const updated = await blogService.updateBlog(selectedBlog.id, user.identityId, {
        themeConfig,
      })
      toast.success('Theme updated')
      setSelectedBlog(updated)
    } catch (error) {
      if (!reportModerationRefusal(error, user.identityId, 'blog')) toast.error('Failed to update theme')
    }
  }

  const isComposeMode = !isViewMode && selectedBlog !== null && activeTab === 'compose' && !editingPost
  const isWideMode = !isViewMode && selectedBlog !== null && (activeTab === 'theme' || isComposeMode)

  const renderCenter = () => {
    if (isViewMode) {
      if (error) {
        return <p className="p-6 text-sm text-gray-500">{error}</p>
      }
      // Shaped like the page that replaces it, so the blog and post fill in without a jump.
      if (loading) return postSlugParam ? <BlogPostSkeleton /> : <BlogHomeSkeleton />
      if (!viewBlog) {
        return <p className="p-6 text-sm text-gray-500">Blog not found.</p>
      }
      // Once the blog is known, the post's skeleton takes its theme's column width.
      if (postSlugParam && (postLoading || !viewPost)) return <BlogPostSkeleton narrow={normalizeBlogThemeConfig(viewBlog.themeConfig).layout === 'narrow'} />
      const nameKnown = ownerName?.ownerId === viewBlog.ownerId
      const username = (nameKnown && ownerName.username) || ''
      const usernamePending = !nameKnown
      if (viewPost) {
        if (isBlogPostTombstone(viewPost)) return <DeletedBlogPost blog={viewBlog} />
        return <BlogPostView blog={viewBlog} post={viewPost} username={username} usernamePending={usernamePending} />
      }

      return <BlogHome blog={viewBlog} username={username} usernamePending={usernamePending} />
    }

    if (!selectedBlog) {
      return (
        <div className="p-4">
          <ModerationClosedBanner product="blog" docType="blog" className="mb-4" />
          {user && (
            <MyBlogsList
              ownerId={user?.identityId}
              onSelectBlog={(blog) => {
                setSelectedBlog(blog)
                setEditingPost(null)
                setActiveTab('posts')
              }}
            />
          )}
          <BlogDiscovery sdkReady={sdkReady} showHeader={!user} initialView={searchParams.get('view') === 'posts' ? 'posts' : 'blogs'} />
        </div>
      )
    }

    if (!user) return null

    const tabs: { key: typeof activeTab; label: string }[] = [
      { key: 'posts', label: `Posts (${ownerPosts.length})` },
      { key: 'compose', label: editingPost ? 'Edit Post' : 'New Post' },
      { key: 'settings', label: 'Settings' },
      { key: 'theme', label: 'Theme' },
    ]

    return (
      <div>
        {/* Blog dashboard header — hidden during focused compose */}
        {!isComposeMode && (
          <div className="border-b border-gray-200 dark:border-gray-800/60 px-5 pb-0 pt-5">
            <div className="mb-4 flex items-center justify-between">
              <div className="min-w-0">
                <h1 className="truncate text-lg font-semibold text-gray-900 dark:text-white">{selectedBlog.name}</h1>
                {selectedBlog.description && (
                  <p className="mt-0.5 truncate text-sm text-gray-500">{selectedBlog.description}</p>
                )}
              </div>
              <button
                type="button"
                className="shrink-0 rounded-full bg-gray-100 dark:bg-gray-800/60 px-3 py-1.5 text-xs text-gray-600 dark:text-gray-400 transition-colors hover:bg-gray-200 dark:hover:bg-gray-800 hover:text-gray-900 dark:hover:text-gray-300"
                onClick={deselectBlog}
              >
                All Blogs
              </button>
            </div>

            <nav className="grid grid-cols-4 gap-1" role="tablist">
              {tabs.map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === tab.key}
                  onClick={() => setActiveTab(tab.key)}
                  className={cn(
                    'relative min-w-0 break-words px-1 py-2.5 text-sm font-medium transition-colors',
                    activeTab === tab.key
                      ? 'text-gray-900 dark:text-white'
                      : 'text-gray-500 hover:text-gray-900 dark:hover:text-gray-300'
                  )}
                >
                  {tab.label}
                  {activeTab === tab.key && (
                    <div className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-yappr-500" />
                  )}
                </button>
              ))}
            </nav>
          </div>
        )}

        {/* Tab content */}
        <div className={isComposeMode ? '' : 'p-5'}>
          {activeTab === 'posts' && (
            <section>
              <div className="mb-4 flex items-center justify-between">
                <p className="text-xs font-medium uppercase tracking-wider text-gray-500">
                  {ownerPosts.length === 0 ? 'No posts yet' : `${ownerPosts.length} post${ownerPosts.length !== 1 ? 's' : ''}`}
                </p>
                <Button
                  size="sm"
                  onClick={() => {
                    setEditingPost(null)
                    setActiveTab('compose')
                  }}
                >
                  New Post
                </Button>
              </div>

              {ownerPosts.length === 0 ? (
                <div className="rounded-xl border border-dashed border-gray-200 dark:border-gray-800 py-12 text-center">
                  <p className="text-sm text-gray-500">Start writing your first post.</p>
                  <button
                    type="button"
                    className="mt-3 text-sm font-medium text-yappr-700 dark:text-yappr-400 transition-colors hover:text-yappr-800 dark:hover:text-yappr-300"
                    onClick={() => {
                      setEditingPost(null)
                      setActiveTab('compose')
                    }}
                  >
                    Create a post
                  </button>
                </div>
              ) : (
                <div className="divide-y divide-gray-200 dark:divide-gray-800/60">
                  {ownerPosts.map((post) => {
                    const status = postStatus(post)
                    const isDeleted = status === 'deleted'
                    return (
                      <div key={post.id} className="group flex items-start gap-3 py-3.5 first:pt-0 last:pb-0">
                        <button
                          type="button"
                          className="min-w-0 flex-1 text-left"
                          onClick={() => router.push(getBlogPostUrl(post.blogId, post.slug))}
                        >
                          <div className="flex items-center gap-2">
                            <p className="truncate font-medium text-gray-900 dark:text-gray-100 group-hover:text-black dark:group-hover:text-white transition-colors">{isDeleted ? post.slug : post.title}</p>
                            <span className={cn('shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium', POST_STATUS[status].className)}>
                              {POST_STATUS[status].label}
                            </span>
                          </div>
                          <div className="mt-1 flex items-center gap-2">
                            <span className="text-xs text-gray-500">{blogPostDate(post).toLocaleDateString()}</span>
                            {post.labels && (
                              <span className="text-xs text-gray-600">{formatLabels(post.labels)}</span>
                            )}
                          </div>
                        </button>
                        {!isDeleted && (
                          <>
                            <button
                              type="button"
                              className="shrink-0 rounded-full px-3 py-1 text-xs text-gray-500 transition-all group-hover:bg-gray-100 dark:group-hover:bg-gray-800/60 group-hover:text-gray-900 dark:group-hover:text-gray-300"
                              onClick={() => {
                                setEditingPost(post)
                                setActiveTab('compose')
                              }}
                            >
                              Edit
                            </button>
                            {blogIsV7() && (
                              <button
                                type="button"
                                className="shrink-0 rounded-full px-3 py-1 text-xs text-gray-500 transition-all hover:bg-red-500/10 hover:text-red-600 dark:hover:text-red-400"
                                onClick={() => setDeletingPost(post)}
                              >
                                Delete
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </section>
          )}

          <ConfirmDialog
            isOpen={deletingPost !== null}
            onClose={() => { if (!isDeletingPost) setDeletingPost(null) }}
            onConfirm={() => { confirmDeletePost().catch(() => {}) }}
            title="Delete post"
            message={`"${deletingPost?.title ?? ''}" will be deleted: its text is removed, its comments close, and its link will say it was deleted. This cannot be undone.`}
            confirmText="Delete post"
            variant="danger"
            isLoading={isDeletingPost}
          />

          {activeTab === 'compose' && (
            <ComposePost
              key={editingPost?.id ?? 'new'}
              blog={selectedBlog}
              onBack={navigateToPosts}
              editPost={editingPost ?? undefined}
              ownerId={editingPost ? user.identityId : undefined}
              onPublished={(post) => {
                if (editingPost) {
                  navigateToPosts()
                  refreshPosts().catch(() => {})
                } else {
                  setOwnerPosts((prev) => [post, ...prev])
                  setActiveTab('posts')
                }
              }}
            />
          )}

          {activeTab === 'settings' && (
            <BlogSettings
              blog={selectedBlog}
              ownerId={user.identityId}
              onUpdated={(updated) => setSelectedBlog(updated)}
              onDeleted={deselectBlog}
            />
          )}

          {activeTab === 'theme' && (
            <ThemeEditor
              key={`${selectedBlog.id}:${selectedBlog.$revision || 0}`}
              initialThemeConfig={selectedBlog.themeConfig}
              blogName={selectedBlog.name}
              blogDescription={selectedBlog.description}
              onSave={handleThemeSave}
            />
          )}
        </div>
      </div>
    )
  }

  if (isViewMode) {
    return (
      <div className="min-h-screen bg-white dark:bg-neutral-950 transition-colors">
        <nav className="sticky top-0 z-50 border-b border-gray-200 bg-white dark:border-gray-800 dark:bg-neutral-950">
          <div className="mx-auto flex items-center justify-between px-4 py-3 sm:px-6 lg:px-8">
            <button onClick={() => router.push(postSlugParam && blogIdParam ? `/blog?blog=${blogIdParam}` : '/blog')} className="inline-flex items-center gap-1.5 text-sm text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-white transition-colors">
              <ArrowLeftIcon className="h-4 w-4" />
              {postSlugParam ? 'Posts' : 'Blogs'}
            </button>
            <Link href="/" className="text-sm font-bold text-gray-900 dark:text-white">
              Yappr
            </Link>
          </div>
        </nav>
        <main className="mx-auto px-4 py-6 sm:px-6 lg:px-8">
          {renderCenter()}
        </main>
      </div>
    )
  }

  return (
    <div className="min-h-screen flex">
      <Sidebar />
      <div className="flex-1 flex justify-center min-w-0">
        <main className={cn(
          "w-full border-gray-200 dark:border-gray-800",
          isWideMode ? "max-w-[1100px]" : "max-w-[700px] md:border-x"
        )}>
          <ElectionBannerSlot />
          {!isComposeMode && (
            <header className="sticky top-0 z-40 border-b border-gray-200 bg-white p-4 dark:border-gray-800 dark:bg-neutral-900">
              <h1 className="flex items-center gap-2 text-xl font-bold">
                Blog
                <BetaPill product="blog" />
              </h1>
            </header>
          )}
          {renderCenter()}
        </main>
      </div>
      {!isWideMode && <RightSidebar />}
    </div>
  )
}

function LoadingFallback() {
  return (
    <div className="flex min-h-screen items-center justify-center">
      <p className="text-sm text-gray-500">Loading blog...</p>
    </div>
  )
}

function BlogPage() {
  return (
    <Suspense fallback={<LoadingFallback />}>
      <BlogPageContent />
    </Suspense>
  )
}

export default withAuth(BlogPage, { optional: true })
