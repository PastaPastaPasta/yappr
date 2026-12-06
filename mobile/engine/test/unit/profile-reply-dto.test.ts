import { describe, expect, it } from 'vitest'

import { profileReplyDTO, validate } from '../../src/dto/validate'

const keyErrors = (value: object) => validate(profileReplyDTO, value).filter(error => error.includes('parentRemovedKind'))

describe('profileReplyDTO', () => {
  it('takes the kind of a parent proved gone, and nothing else there', () => {
    expect(keyErrors({ parentRemoved: true, parentRemovedKind: 'reply' })).toEqual([])
    expect(keyErrors({ parentRemoved: true, parentRemovedKind: 'post' })).toEqual([])
    expect(keyErrors({ parentRemoved: true, parentRemovedKind: 'blog' })).not.toEqual([])
  })
})
