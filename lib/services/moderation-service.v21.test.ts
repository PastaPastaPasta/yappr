/**
 * Banned tags (social v21, docs/SOCIAL_V21.md): a moderator bans a tag with a
 * `bannedTag` document (a create the first time, then field changes on the
 * same one) and lifts the ban by flipping its state. Runs the real v21
 * topology off the committed file; the SDK is mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const ids = vi.hoisted(() => {
  const ids = { social: 'Soc1111111111111111111111111111111111111111', blog: 'Blg1111111111111111111111111111111111111111' }
  process.env.NEXT_PUBLIC_YAPPR_CONTRACT_ID = ids.social
  process.env.NEXT_PUBLIC_CONTRACT_TOPOLOGY = 'v21'
  process.env.NEXT_PUBLIC_YAPPR_BLOG_CONTRACT_ID = ids.blog
  process.env.NEXT_PUBLIC_BLOG_TOPOLOGY = 'v11'
  return ids
})

const sdk = vi.hoisted(() => ({
  contracts: { fetch: vi.fn(), moderatorChangeDocumentFields: vi.fn() },
  identities: { fetch: vi.fn(), contractNonce: vi.fn() },
  documents: { query: vi.fn() },
  stateTransitions: { broadcastStateTransition: vi.fn(), waitForResponse: vi.fn() },
}))
const bannedTags = vi.hoisted(() => ({ readBannedTag: vi.fn() }))
const trending = vi.hoisted(() => ({ forgetTrending: vi.fn() }))
const built = vi.hoisted(() => ({ buildDocumentForCreate: vi.fn(), buildSignedCreateTransition: vi.fn() }))

vi.mock('./evo-sdk-service', () => ({ getEvoSdk: async () => sdk }))
// Signed in as the identity whose key is read (lib/auth/critical-key.ts checks it).
vi.mock('@/lib/auth/active-identity', () => ({ currentIdentityId: () => sdk.identities.fetch.mock.lastCall?.[0] ?? null }))
vi.mock('./identity-nonce', () => ({ withSdkSignedWrite: (_identity: string, _contract: string, run: () => Promise<unknown>) => run() }))
vi.mock('./signer-service', () => ({ signerService: { createSigner: async () => ({ signer: true }) } }))
vi.mock('../secure-storage', () => ({ getPrivateKey: () => 'wif' }))
vi.mock('@/lib/auth/signing-keys', () => ({ hasAppConnectSession: () => false }))
vi.mock('@/lib/crypto/keys', () => ({ matchIdentityKey: () => ({ ok: true, key: { keyId: 0 } }) }))
vi.mock('@dashevo/wasm-sdk', () => ({ Document: { fromBytes: vi.fn() }, PlatformVersion: { latest: () => 'latest' }, PrivateKey: { fromWIF: (wif: string) => ({ wif }) } }))
vi.mock('./banned-tag-service', () => bannedTags)
vi.mock('./hashtag-service', () => ({ hashtagService: trending }))
vi.mock('./document-builder-service', () => ({ documentBuilderService: { buildDocumentForCreate: built.buildDocumentForCreate } }))
vi.mock('@/lib/manual-batch', () => ({ buildSignedCreateTransition: built.buildSignedCreateTransition }))

import { moderationServiceFor, tagBanProblem } from './moderation-service'

const MODERATOR = 'Mod111111111111111111111111111111111111111'
const ROW = 'Row111111111111111111111111111111111111111'
const row = (state: 1 | 2) => ({ id: ROW, tag: 'spam', state, reason: 'A spam wave', moderatedBy: null, moderatedAt: null })

beforeEach(() => {
  for (const group of [sdk.contracts, sdk.identities, sdk.documents, sdk.stateTransitions]) {
    for (const fn of Object.values(group)) fn.mockReset()
  }
  for (const fn of [bannedTags.readBannedTag, trending.forgetTrending, built.buildDocumentForCreate, built.buildSignedCreateTransition]) fn.mockReset()
  sdk.identities.fetch.mockResolvedValue({ id: MODERATOR, publicKeys: [] })
  sdk.identities.contractNonce.mockResolvedValue(BigInt(6))
  sdk.contracts.moderatorChangeDocumentFields.mockResolvedValue({})
  built.buildDocumentForCreate.mockResolvedValue({ document: true })
  built.buildSignedCreateTransition.mockReturnValue({ transition: true })
})

const changeCall = () => sdk.contracts.moderatorChangeDocumentFields.mock.calls[0][0]

describe('abilities on v21', () => {
  it('bans tags on the social contract only, and still removes and bans accounts as v20 does', () => {
    const social = moderationServiceFor('social')
    expect(social.canBanTags()).toBe(true)
    expect([social.canBan(), social.canRestrict(), social.hidesInsteadOfDeleting()]).toEqual([true, false, false])
    expect(moderationServiceFor('blog').canBanTags()).toBe(false)
  })
})

describe('tagBanProblem', () => {
  it('takes a stored tag and a reason the contract will hold', () => {
    expect(tagBanProblem('spam', 'A spam wave')).toBeNull()
    expect(tagBanProblem('dash_cashtag', 'x')).toBeNull()
    expect(tagBanProblem('a'.repeat(61), 'x'.repeat(200))).toBeNull()
  })

  it.each(['', '#spam', 'Spam', 'two words', 'a'.repeat(62)])('refuses the tag %j', (tag) => {
    expect(tagBanProblem(tag, 'A spam wave')).toMatch(/lowercase letters/)
  })

  it('refuses no reason, and one the contract cannot hold', () => {
    expect(tagBanProblem('spam', '')).toMatch(/reason is public/)
    expect(tagBanProblem('spam', 'x'.repeat(201))).toMatch(/200 characters/)
    // 200 characters, 800 bytes: over `maxBytes`.
    expect(tagBanProblem('spam', '🚫'.repeat(200))).toMatch(/200 characters/)
  })
})

describe('ban and lift a tag', () => {
  it('creates the bannedTag document the first time: the tag, state 1, the public reason', async () => {
    bannedTags.readBannedTag.mockResolvedValue(null)
    expect(await moderationServiceFor('social').banTag(MODERATOR, 'spam', '  A spam wave ')).toEqual({ success: true })
    const [contractId, docType, ownerId, data, identity] = built.buildDocumentForCreate.mock.calls[0]
    expect([contractId, docType, ownerId]).toEqual([ids.social, 'bannedTag', MODERATOR])
    expect(data).toEqual({ tag: 'spam', state: 1, reason: 'A spam wave' })
    expect(identity.identityContractNonce).toBe(BigInt(7))
    expect(sdk.stateTransitions.broadcastStateTransition).toHaveBeenCalledWith({ transition: true })
    expect(sdk.stateTransitions.waitForResponse).toHaveBeenCalledWith({ transition: true })
    expect(sdk.contracts.moderatorChangeDocumentFields).not.toHaveBeenCalled()
  })

  it('bans a tag whose ban was lifted by flipping its document (byTag is unique), citing the reason', async () => {
    bannedTags.readBannedTag.mockResolvedValue(row(2))
    expect(await moderationServiceFor('social').banTag(MODERATOR, 'spam', 'Back again', { text: 'again', reasonDocumentId: 'Rsn1' })).toMatchObject({ success: true })
    expect(changeCall()).toMatchObject({ contractId: ids.social, documentTypeName: 'bannedTag', documentId: ROW, fields: { state: 1, reason: 'Back again' } })
    expect(built.buildDocumentForCreate).not.toHaveBeenCalled()
  })

  it('flips the other moderator\'s document when a create races it (40105)', async () => {
    bannedTags.readBannedTag.mockResolvedValueOnce(null).mockResolvedValueOnce(row(2))
    sdk.stateTransitions.broadcastStateTransition.mockRejectedValue(new Error('Document has duplicate unique properties (code=40105)'))
    expect(await moderationServiceFor('social').banTag(MODERATOR, 'spam', 'A spam wave')).toMatchObject({ success: true })
    expect(changeCall()).toMatchObject({ documentId: ROW, fields: { state: 1, reason: 'A spam wave' } })
  })

  it('says so when the tag is already banned, or not banned, and signs nothing', async () => {
    bannedTags.readBannedTag.mockResolvedValue(row(1))
    expect(await moderationServiceFor('social').banTag(MODERATOR, 'spam', 'A spam wave')).toMatchObject({ success: false, errorCode: 'TAG_ALREADY_BANNED' })
    bannedTags.readBannedTag.mockResolvedValue(row(2))
    expect(await moderationServiceFor('social').liftTagBan(MODERATOR, 'spam')).toMatchObject({ success: false, errorCode: 'TAG_NOT_BANNED' })
    bannedTags.readBannedTag.mockResolvedValue(null)
    expect(await moderationServiceFor('social').liftTagBan(MODERATOR, 'spam')).toMatchObject({ success: false, errorCode: 'TAG_NOT_BANNED' })
    expect(sdk.contracts.moderatorChangeDocumentFields).not.toHaveBeenCalled()
    expect(sdk.stateTransitions.broadcastStateTransition).not.toHaveBeenCalled()
  })

  it('refuses a tag or reason the contract would not hold before reading or signing', async () => {
    expect(await moderationServiceFor('social').banTag(MODERATOR, '#Spam', 'A spam wave')).toMatchObject({ success: false, errorCode: 'INVALID_TAG' })
    expect(await moderationServiceFor('social').banTag(MODERATOR, 'spam', '   ')).toMatchObject({ success: false, errorCode: 'INVALID_TAG' })
    expect(bannedTags.readBannedTag).not.toHaveBeenCalled()
  })

  it('lifts with state 2 alone', async () => {
    bannedTags.readBannedTag.mockResolvedValue(row(1))
    expect(await moderationServiceFor('social').liftTagBan(MODERATOR, 'spam', { text: 'The wave passed' })).toMatchObject({ success: true })
    expect(changeCall()).toMatchObject({ documentTypeName: 'bannedTag', documentId: ROW, fields: { state: 2 } })
  })

  it('forgets this session\'s cached trending lists after a ban and after a lift, and only then', async () => {
    bannedTags.readBannedTag.mockResolvedValue(null)
    await moderationServiceFor('social').banTag(MODERATOR, 'spam', 'A spam wave')
    expect(trending.forgetTrending).toHaveBeenCalledTimes(1)
    bannedTags.readBannedTag.mockResolvedValue(row(1))
    await moderationServiceFor('social').liftTagBan(MODERATOR, 'spam')
    expect(trending.forgetTrending).toHaveBeenCalledTimes(2)
    // Refused before anything was sent: the cached lists still stand.
    await moderationServiceFor('social').banTag(MODERATOR, 'spam', 'A spam wave')
    bannedTags.readBannedTag.mockResolvedValue(null)
    await moderationServiceFor('social').liftTagBan(MODERATOR, 'spam')
    expect(trending.forgetTrending).toHaveBeenCalledTimes(2)
  })

  it('is refused on the blog, which keeps no table', async () => {
    expect(await moderationServiceFor('blog').banTag(MODERATOR, 'spam', 'A spam wave')).toMatchObject({ success: false, errorCode: 'NOT_MODERATED' })
    expect(await moderationServiceFor('blog').liftTagBan(MODERATOR, 'spam')).toMatchObject({ success: false, errorCode: 'NOT_MODERATED' })
  })
})
