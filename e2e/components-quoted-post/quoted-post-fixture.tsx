import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { useQuotedPost } from '@/hooks/use-quoted-post'
import { bumpGeneration } from '@/lib/feed/quote-targets'
import type { Post } from '@/lib/types'
import { answerQuotedPost, clearQuotedPosts, seedQuotedPost } from './quoted-post-mocks'

const TARGET = 'quoted-target'
const author = { id: 'author', username: 'author', displayName: 'Author', avatar: '' }
const post = (id: string, extra: Partial<Post> = {}): Post =>
  ({ id, author, content: id, createdAt: new Date(0), likes: 0, reposts: 0, replies: 0, views: 0, ...extra }) as Post

const renders: string[] = []
;(window as unknown as { quoteRenders: string[] }).quoteRenders = renders

function Card({ quoting }: { quoting: Post }) {
  const { quotedPost, loading, unavailable } = useQuotedPost(quoting)
  const state = quotedPost ? `quote:${quotedPost.content}` : loading ? 'loading' : unavailable ? 'unavailable' : 'none'
  renders.push(state)
  return <output data-testid="state">{state}</output>
}

function Fixture() {
  const [quoting, setQuoting] = useState(() => {
    seedQuotedPost(post(TARGET, { content: 'before the refresh' }))
    return post('quoting', { quotedPostId: TARGET })
  })
  return (
    <main>
      <button
        type="button"
        onClick={() => {
          clearQuotedPosts()
          bumpGeneration(TARGET)
          renders.push('refresh')
          setQuoting({ ...quoting })
        }}
      >
        Refresh
      </button>
      <button type="button" onClick={() => answerQuotedPost(null)}>Answer gone</button>
      <Card quoting={quoting} />
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<Fixture />)
