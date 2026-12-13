import { describe, expect, it, vi } from 'vitest'
import { deleteOwnerPostAndReload } from './owner-post-delete'

const posts = [
  { id: 'a', slug: 'first' },
  { id: 'b', slug: 'second' },
]

describe('deleteOwnerPostAndReload', () => {
  it('shows the reloaded list after an accepted delete', async () => {
    const reloaded = [{ id: 'b', slug: 'second' }, { id: 'a', slug: 'first', deleted: true }]
    const update = await deleteOwnerPostAndReload('a', async () => true, async () => reloaded)
    expect(update(posts)).toBe(reloaded)
  })

  it('keeps an accepted delete when the reload fails', async () => {
    const update = await deleteOwnerPostAndReload('a', async () => true, () => Promise.reject(new Error('timeout')))
    expect(update(posts)).toEqual([
      { id: 'a', slug: 'first', deleted: true },
      { id: 'b', slug: 'second' },
    ])
  })

  it('fails without reloading when the delete is refused', async () => {
    const reload = vi.fn(async () => posts)
    await expect(deleteOwnerPostAndReload('a', async () => false, reload)).rejects.toThrow('not accepted')
    expect(reload).not.toHaveBeenCalled()
  })

  it('fails without reloading when the delete throws', async () => {
    const reload = vi.fn(async () => posts)
    await expect(deleteOwnerPostAndReload('a', () => Promise.reject(new Error('refused')), reload)).rejects.toThrow('refused')
    expect(reload).not.toHaveBeenCalled()
  })
})
