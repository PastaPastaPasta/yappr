import { describe, expect, it } from 'vitest'
import { authorName, dpnsRoot, hasRealProfile } from './author-name'

const id = '4JHQ5Hc3mDuKybE4BSnRnxf5L1uzAEVidkXScE2SUYtM'

describe('hasRealProfile', () => {
  it('rejects empty names and placeholders', () => {
    expect(hasRealProfile(undefined, id)).toBe(false)
    expect(hasRealProfile('', id)).toBe(false)
    expect(hasRealProfile('   ', id)).toBe(false)
    expect(hasRealProfile('Unknown User', id)).toBe(false)
    expect(hasRealProfile(`User ${id.slice(-6)}`, id)).toBe(false)
    expect(hasRealProfile(`User ${id.slice(-8)}`, id)).toBe(false)
    expect(hasRealProfile(`${id.slice(0, 8)}...`, id)).toBe(false)
    expect(hasRealProfile(`${id.slice(0, 8)}…`, id)).toBe(false)
  })

  it('accepts a profile name, even one that starts with "User "', () => {
    expect(hasRealProfile('Alice', id)).toBe(true)
    expect(hasRealProfile('User Research', id)).toBe(true)
  })
})

describe('dpnsRoot', () => {
  it('strips .dash and rejects placeholders', () => {
    expect(dpnsRoot('pasta.dash', id)).toBe('pasta')
    expect(dpnsRoot('Bob.DASH', id)).toBe('Bob')
    expect(dpnsRoot('carol', id)).toBe('carol')
    expect(dpnsRoot('user_placeholder', id)).toBe('')
    expect(dpnsRoot(`${id.slice(0, 8)}...`, id)).toBe('')
    expect(dpnsRoot(`${id.slice(0, 8)}…`, id)).toBe('')
    expect(dpnsRoot(null, id)).toBe('')
  })
})

describe('authorName', () => {
  it('uses the profile name when there is one', () => {
    expect(authorName({ id, username: 'alice.dash', displayName: 'Alice' })).toBe('Alice')
  })

  it('falls back to the DPNS label for an author without a profile or display name', () => {
    expect(authorName({ id, username: 'qa-staging-5719b.dash', displayName: '' })).toBe('qa-staging-5719b')
    expect(authorName({ id, username: 'qa-staging-5719b.dash', displayName: 'Unknown User' })).toBe('qa-staging-5719b')
    expect(authorName({ id, username: 'pasta.dash', displayName: `${id.slice(0, 8)}...` })).toBe('pasta')
    expect(authorName({ id, username: 'Bob.DASH' })).toBe('Bob')
    expect(authorName({ id, username: 'carol' })).toBe('carol')
  })

  it('falls back to the identity for an author with neither', () => {
    expect(authorName({ id, username: '', displayName: '' })).toBe(`User ${id.slice(-6)}`)
    expect(authorName({ id, username: null, displayName: 'Unknown User' })).toBe(`User ${id.slice(-6)}`)
    expect(authorName({ id, username: 'user_placeholder' })).toBe(`User ${id.slice(-6)}`)
    expect(authorName({ id, username: `${id.slice(0, 8)}...`, displayName: '' })).toBe(`User ${id.slice(-6)}`)
  })
})
