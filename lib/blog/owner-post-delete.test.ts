import { describe, expect, it } from 'vitest'
import { ownerPostsAfterDelete } from './owner-post-delete'

const posts = [
  { id: 'a', slug: 'first', labels: ['news'] },
  { id: 'b', slug: 'second' },
]
const timedOut = () => Promise.reject(new Error('timeout'))

describe('ownerPostsAfterDelete', () => {
  it('shows the reloaded list', async () => {
    const reloaded = [{ id: 'b', slug: 'second' }]
    const update = await ownerPostsAfterDelete('a', async () => reloaded, false)
    expect(update(posts)).toBe(reloaded)
  })

  it('drops the post from a live-only list when the reload fails', async () => {
    const update = await ownerPostsAfterDelete('a', timedOut, false)
    expect(update(posts)).toEqual([{ id: 'b', slug: 'second' }])
  })

  it('marks the post deleted where the list shows deleted posts, when the reload fails', async () => {
    const update = await ownerPostsAfterDelete('a', timedOut, true)
    expect(update(posts)).toEqual([
      { id: 'a', slug: 'first', labels: [], deleted: true },
      { id: 'b', slug: 'second' },
    ])
  })

  it("leaves another blog's list opened meanwhile alone", async () => {
    const other = [{ id: 'c', slug: 'elsewhere' }]
    expect((await ownerPostsAfterDelete('a', async () => [{ id: 'b', slug: 'second' }], false))(other)).toBe(other)
    expect((await ownerPostsAfterDelete('a', timedOut, true))(other)).toBe(other)
  })
})
