import { beforeEach, describe, expect, it, vi } from 'vitest'

const sdk = vi.hoisted(() => ({ documents: { query: vi.fn() } }))
vi.mock('./evo-sdk-service', () => ({ getEvoSdk: async () => sdk }))

const SOCIAL = '11111111111111111111111111111114'
const ROW = '11111111111111111111111111111115'
const MODERATOR = '11111111111111111111111111111116'

async function serviceOn(topology: string) {
  vi.resetModules()
  vi.stubEnv('NEXT_PUBLIC_CONTRACT_TOPOLOGY', topology)
  vi.stubEnv('NEXT_PUBLIC_YAPPR_CONTRACT_ID', SOCIAL)
  return import('./banned-tag-service')
}

const row = (tag: string, state: number, extra: Record<string, unknown> = {}) => ({ $id: ROW, tag, state, reason: 'A spam wave', ...extra })

beforeEach(() => {
  sdk.documents.query.mockReset().mockResolvedValue([])
})

describe('toBannedTag', () => {
  it('reads a row in force with its reason and who placed it', async () => {
    const { toBannedTag } = await serviceOn('v21')
    expect(toBannedTag(row('spam', 1, { $moderatedBy: MODERATOR, $moderatedAt: 1794000000000n }))).toEqual({
      id: ROW, tag: 'spam', state: 1, reason: 'A spam wave', moderatedBy: MODERATOR, moderatedAt: 1794000000000,
    })
  })

  it('reads a lifted row, and refuses what is not a row', async () => {
    const { toBannedTag } = await serviceOn('v21')
    expect(toBannedTag(row('spam', 2))?.state).toBe(2)
    expect(toBannedTag(row('spam', 3))).toBeNull()
    expect(toBannedTag({ $id: ROW, state: 1 })).toBeNull()
    expect(toBannedTag({ tag: 'spam', state: 1 })).toBeNull()
  })
})

describe('bannedAmong', () => {
  it('asks once for the bans in force among the tags, through byState', async () => {
    const { bannedAmong } = await serviceOn('v21')
    sdk.documents.query.mockResolvedValue([row('spam', 1)])
    expect((await bannedAmong(['dash', 'spam', 'dash'])).map((banned) => banned.tag)).toEqual(['spam'])
    expect(sdk.documents.query).toHaveBeenCalledExactlyOnceWith({
      dataContractId: SOCIAL,
      documentTypeName: 'bannedTag',
      where: [['state', '==', 1], ['tag', 'in', ['dash', 'spam']]],
      orderBy: [['tag', 'asc']],
      limit: 2,
    })
  })

  it('counts only a row in force on a tag that was asked for', async () => {
    const { bannedAmong } = await serviceOn('v21')
    sdk.documents.query.mockResolvedValue([row('spam', 2), row('other', 1), { junk: true }])
    expect(await bannedAmong(['spam'])).toEqual([])
  })

  it('reads nothing for an untagged post', async () => {
    const { bannedAmong } = await serviceOn('v21')
    expect(await bannedAmong([])).toEqual([])
    expect(sdk.documents.query).not.toHaveBeenCalled()
  })

  it.each(['v17', 'v19', 'v20'])('reads nothing on %s, which keeps no table', async (topology) => {
    const { bannedAmong } = await serviceOn(topology)
    expect(await bannedAmong(['spam'])).toEqual([])
    expect(sdk.documents.query).not.toHaveBeenCalled()
  })
})

describe('readBannedTag and listBannedTags', () => {
  it('reads one tag\'s row through byTag, whatever its state', async () => {
    const { readBannedTag } = await serviceOn('v21')
    sdk.documents.query.mockResolvedValue([row('spam', 2)])
    expect(await readBannedTag('spam')).toMatchObject({ tag: 'spam', state: 2 })
    expect(sdk.documents.query).toHaveBeenCalledExactlyOnceWith({ dataContractId: SOCIAL, documentTypeName: 'bannedTag', where: [['tag', '==', 'spam']], limit: 1 })
    sdk.documents.query.mockResolvedValue([])
    expect(await readBannedTag('dash')).toBeNull()
  })

  it('lists the bans in force in tag order, and continues after the last row', async () => {
    const { listBannedTags, BANNED_TAGS_PAGE } = await serviceOn('v21')
    sdk.documents.query.mockResolvedValue([row('scam', 1), row('spam', 1)])
    expect(await listBannedTags()).toMatchObject({ banned: [{ tag: 'scam' }, { tag: 'spam' }], more: false })
    expect(sdk.documents.query).toHaveBeenLastCalledWith({
      dataContractId: SOCIAL, documentTypeName: 'bannedTag', where: [['state', '==', 1]], orderBy: [['tag', 'asc']], limit: BANNED_TAGS_PAGE,
    })
    sdk.documents.query.mockResolvedValue(Array.from({ length: BANNED_TAGS_PAGE }, (_, index) => row(`t${index}`, 1)))
    expect((await listBannedTags('spam')).more).toBe(true)
    expect(sdk.documents.query).toHaveBeenLastCalledWith(expect.objectContaining({ where: [['state', '==', 1], ['tag', '>', 'spam']] }))
  })

  it('reads as many pages as the list holds, each after the last row of the one before', async () => {
    const { listBannedTagPages, BANNED_TAGS_PAGE } = await serviceOn('v21')
    const page = (prefix: string, rows: number) => Array.from({ length: rows }, (_, index) => row(`${prefix}${String(index).padStart(3, '0')}`, 1))
    sdk.documents.query.mockResolvedValueOnce(page('a', BANNED_TAGS_PAGE)).mockResolvedValueOnce(page('b', BANNED_TAGS_PAGE)).mockResolvedValueOnce(page('c', 3))
    // Two pages shown: two reads, and more follow.
    const two = await listBannedTagPages(2)
    expect([two.banned.length, two.more]).toEqual([2 * BANNED_TAGS_PAGE, true])
    expect(sdk.documents.query).toHaveBeenCalledTimes(2)
    expect(sdk.documents.query.mock.calls[0][0].where).toEqual([['state', '==', 1]])
    expect(sdk.documents.query.mock.calls[1][0].where).toEqual([['state', '==', 1], ['tag', '>', 'a099']])
  })

  it('stops at the end of the table however many pages were asked for', async () => {
    const { listBannedTagPages } = await serviceOn('v21')
    sdk.documents.query.mockResolvedValue([row('scam', 1), row('spam', 1)])
    expect(await listBannedTagPages(5)).toMatchObject({ banned: [{ tag: 'scam' }, { tag: 'spam' }], more: false })
    expect(sdk.documents.query).toHaveBeenCalledTimes(1)
  })

  it('reads nothing on v20', async () => {
    const { listBannedTags, readBannedTag } = await serviceOn('v20')
    expect(await readBannedTag('spam')).toBeNull()
    expect(await listBannedTags()).toEqual({ banned: [], more: false })
    expect(sdk.documents.query).not.toHaveBeenCalled()
  })
})

describe('assertNoBannedTags', () => {
  it('lets a post through when none of its tags is banned', async () => {
    const { assertNoBannedTags } = await serviceOn('v21')
    await expect(assertNoBannedTags(['dash', 'yappr'])).resolves.toBeUndefined()
  })

  it('refuses a post naming a banned tag, and names the tag', async () => {
    const { assertNoBannedTags, BannedTagsError } = await serviceOn('v21')
    sdk.documents.query.mockResolvedValue([row('spam', 1)])
    const refusal = await assertNoBannedTags(['dash', 'spam']).catch((error: unknown) => error)
    expect(refusal).toBeInstanceOf(BannedTagsError)
    expect((refusal as Error).message).toBe('The moderators have banned the tag #spam. Remove it to post.')
  })

  it('names every banned tag of the post', async () => {
    const { bannedTagsMessage } = await serviceOn('v21')
    expect(bannedTagsMessage(['spam', 'scam'])).toBe('The moderators have banned these tags: #spam, #scam. Remove them to post.')
  })

  it('lets the contract judge the post when the table cannot be read', async () => {
    const { assertNoBannedTags } = await serviceOn('v21')
    const failure = new Error('DAPI unavailable')
    sdk.documents.query.mockRejectedValue(failure)
    const onReadFailure = vi.fn()
    await expect(assertNoBannedTags(['spam'], onReadFailure)).resolves.toBeUndefined()
    expect(onReadFailure).toHaveBeenCalledExactlyOnceWith(failure)
  })
})
