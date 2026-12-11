import type { Post } from '@/lib/types'

const cache = new Map<string, Post>()
let pending: ((post: Post | null) => void) | null = null
let answered: { post: Post | null } | null = null

export function seedQuotedPost(post: Post): void {
  cache.set(post.id, post)
}

export function clearQuotedPosts(): void {
  cache.clear()
}

export function answerQuotedPost(post: Post | null): void {
  if (pending) {
    pending(post)
    pending = null
  } else {
    answered = { post }
  }
}

export function getCachedQuotedPost(id: string): Post | null {
  return cache.get(id) ?? null
}

export function resolveQuotedPost(): Promise<Post | null> {
  if (answered) {
    const { post } = answered
    answered = null
    return Promise.resolve(post)
  }
  return new Promise((resolve) => {
    pending = resolve
  })
}
