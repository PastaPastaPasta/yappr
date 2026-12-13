import { describe, expect, it, vi } from 'vitest'
import { deleteOwnerPostAndReload } from './owner-post-delete'

const posts = [
  { id: 'a', slug: 'first', labels: ['news'] },
  { id: 'b', slug: 'second' },
]
const timedOut = () => Promise.reject(new Error('timeout'))

describe('deleteOwnerPostAndReload', () => {
  it('shows the reloaded list after an accepted delete', async () => {
    const reloaded = [{ id: 'b', slug: 'second' }]
    const update = await deleteOwnerPostAndReload('a', async () => true, async () => reloaded, false)
    expect(update(posts)).toBe(reloaded)
  })

  it('keeps an accepted delete when the reload fails, dropping the post from a live-only list', async () => {
    const update = await deleteOwnerPostAndReload('a', async () => true, timedOut, false)
    expect(update(posts)).toEqual([{ id: 'b', slug: 'second' }])
  })

  it('keeps an accepted delete when the reload fails, marking the post deleted where the list shows deleted posts', async () => {
    const update = await deleteOwnerPostAndReload('a', async () => true, timedOut, true)
    expect(update(posts)).toEqual([
      { id: 'a', slug: 'first', labels: [], deleted: true },
      { id: 'b', slug: 'second' },
    ])
  })

  it('fails without reloading when the delete is refused', async () => {
    const reload = vi.fn(async () => posts)
    await expect(deleteOwnerPostAndReload('a', async () => false, reload, false)).rejects.toThrow('not accepted')
    expect(reload).not.toHaveBeenCalled()
  })

  it('fails without reloading when the delete throws', async () => {
    const reload = vi.fn(async () => posts)
    await expect(deleteOwnerPostAndReload('a', () => Promise.reject(new Error('refused')), reload, false)).rejects.toThrow('refused')
    expect(reload).not.toHaveBeenCalled()
  })
})
