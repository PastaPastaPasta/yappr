import { describe, expect, it } from 'vitest'
import { authorName, hasRealProfile } from './author-name'

const id = '4JHQ5Hc3mDuKybE4BSnRnxf5L1uzAEVidkXScE2SUYtM'

describe('hasRealProfile', () => {
  it('rejects empty names and placeholders', () => {
    expect(hasRealProfile(undefined, id)).toBe(false)
    expect(hasRealProfile('', id)).toBe(false)
    expect(hasRealProfile('Unknown User', id)).toBe(false)
    expect(hasRealProfile(`User ${id.slice(-6)}`, id)).toBe(false)
    expect(hasRealProfile(`User ${id.slice(-8)}`, id)).toBe(false)
  })

  it('accepts a profile name, even one that starts with "User "', () => {
    expect(hasRealProfile('Alice', id)).toBe(true)
    expect(hasRealProfile('User Research', id)).toBe(true)
  })
})

describe('authorName', () => {
  it('uses the profile name when there is one', () => {
    expect(authorName({ id, username: 'alice.dash', displayName: 'Alice' })).toBe('Alice')
  })

  it('falls back to the DPNS label for an author without a profile', () => {
    expect(authorName({ id, username: 'qa-staging-5719b.dash', displayName: '' })).toBe('qa-staging-5719b')
    expect(authorName({ id, username: 'qa-staging-5719b.dash', displayName: 'Unknown User' })).toBe('qa-staging-5719b')
    expect(authorName({ id, username: 'Bob.DASH' })).toBe('Bob')
    expect(authorName({ id, username: 'carol' })).toBe('carol')
  })

  it('falls back to the identity for an author with neither', () => {
    expect(authorName({ id, username: '', displayName: '' })).toBe(`User ${id.slice(-6)}`)
    expect(authorName({ id, username: null, displayName: 'Unknown User' })).toBe(`User ${id.slice(-6)}`)
    expect(authorName({ id, username: 'user_placeholder' })).toBe(`User ${id.slice(-6)}`)
  })
})
