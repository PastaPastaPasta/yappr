import { afterEach, describe, expect, it, vi } from 'vitest'
import { DASHPAY_CONTRACT_ID, YAPPR_CONTRACT_ID, YAPPR_PROFILE_CONTRACT_ID } from '@/lib/constants'
import socialContractV10 from '@/contracts/yappr-social-contract-v10.json'

/** The topology descriptor is cached per module registry, so each cut needs a fresh one. */
async function profileModule(topology: string) {
  vi.resetModules()
  vi.stubEnv('NEXT_PUBLIC_CONTRACT_TOPOLOGY', topology)
  return import('./v10-profile')
}

afterEach(() => vi.unstubAllEnvs())

const recipe = JSON.stringify({ seed: 'seed', style: 'thumbs' })
const digest = { hash: new Uint8Array(32).fill(1), fingerprint: new Uint8Array(8).fill(2) }

describe('profile sources', () => {
  it.each(['v2', 'v9'])('reads one profile document from the profile contract on %s', async (topology) => {
    const v = await profileModule(topology)
    expect(v.profileSources()).toEqual([{ role: 'base', source: { contractId: YAPPR_PROFILE_CONTRACT_ID, documentType: 'profile' } }])
    expect(v.profileExtensionSource()).toBeNull()
    expect(v.profileTextLimits()).toEqual({ displayName: 50, bio: 160 })
    expect(v.avatarSeedMaxLength()).toBe(100)
  })

  it('reads the DashPay profile, then the social extension, on v10', async () => {
    const v = await profileModule('v10')
    expect(v.profileSources()).toEqual([
      { role: 'base', source: { contractId: DASHPAY_CONTRACT_ID, documentType: 'profile' } },
      { role: 'extension', source: { contractId: YAPPR_CONTRACT_ID, documentType: 'yapprProfile' } },
    ])
    expect(v.profileTextLimits()).toEqual({ displayName: 25, bio: 140 })
  })

  it('keeps the longest custom seed recipe within the extension avatar field', async () => {
    const v = await profileModule('v10')
    const maxLength = (socialContractV10.documentSchemas.yapprProfile.properties.avatar as { maxLength: number }).maxLength
    const longest = JSON.stringify({ seed: 'x'.repeat(v.avatarSeedMaxLength()), style: 'adventurer-neutral' })
    expect(longest.length).toBe(maxLength)
  })
})

describe('mergeV10ProfileRecords', () => {
  const base = { $id: 'dash', $ownerId: 'owner', $createdAt: 1, $revision: 3, displayName: 'Ava', publicMessage: 'hi' }
  const extension = { $id: 'ext', $ownerId: 'owner', $createdAt: 2, $revision: 1, location: 'Lisbon', avatar: recipe, nsfw: false }

  it('takes the name and bio from DashPay and the rest, with the system fields, from the extension', async () => {
    const { mergeV10ProfileRecords } = await profileModule('v10')
    expect(mergeV10ProfileRecords(base, extension)).toEqual({
      $id: 'ext', $ownerId: 'owner', $createdAt: 2, $revision: 1,
      displayName: 'Ava', bio: 'hi', location: 'Lisbon', avatar: recipe, nsfw: false,
    })
  })

  it("shows an avatar chosen for Yappr alone over DashPay's picture, and DashPay's picture over any other recipe", async () => {
    const { mergeV10ProfileRecords, placeholderAvatar, ownAvatarOf, avatarSourcesOf } = await profileModule('v10')
    const dash = { ...base, avatarUrl: 'https://x/a.png' }
    const placeholder = placeholderAvatar('owner')
    expect(placeholder).toBe('{"seed":"owner","style":"thumbs"}')
    expect(mergeV10ProfileRecords(dash, { ...extension, avatar: placeholder })?.avatar).toBe('https://x/a.png')
    expect(mergeV10ProfileRecords(base, { ...extension, avatar: placeholder })?.avatar).toBe(placeholder)
    // A seed-first recipe is the placeholder or one saved before a picture could be kept apart
    // from DashPay's (a later upload left it in place): it never covers the picture.
    expect(mergeV10ProfileRecords(dash, extension)?.avatar).toBe('https://x/a.png')
    expect(mergeV10ProfileRecords(base, extension)?.avatar).toBe(recipe)
    // Chosen for Yappr alone: an image, or a recipe written style first.
    const chosen = JSON.stringify({ style: 'bottts', seed: 'seed' })
    expect(mergeV10ProfileRecords(dash, { ...extension, avatar: chosen })?.avatar).toBe(chosen)
    expect(mergeV10ProfileRecords(dash, { ...extension, avatar: 'ipfs://own' })?.avatar).toBe('ipfs://own')

    expect(ownAvatarOf({ avatar: placeholder })).toBeNull()
    expect(ownAvatarOf({ avatar: recipe })).toBeNull()
    expect(ownAvatarOf({ location: 'Lisbon' })).toBeNull()
    expect(ownAvatarOf(null)).toBeNull()
    expect(avatarSourcesOf(dash, { avatar: chosen })).toEqual({ dash: 'https://x/a.png', yappr: chosen })
    expect(avatarSourcesOf({ data: { avatarUrl: 'https://x/a.png' } }, { avatar: placeholder })).toEqual({ dash: 'https://x/a.png', yappr: null })
    expect(avatarSourcesOf(null, null)).toEqual({ dash: null, yappr: null })
  })

  it('reads records nested under data, and either document alone', async () => {
    const { mergeV10ProfileRecords } = await profileModule('v10')
    expect(mergeV10ProfileRecords({ $id: 'dash', $ownerId: 'owner', data: { displayName: 'Ava' } }, null))
      .toEqual({ $id: 'dash', $ownerId: 'owner', displayName: 'Ava' })
    expect(mergeV10ProfileRecords(null, extension)).toMatchObject({ $id: 'ext', displayName: '', location: 'Lisbon' })
    expect(mergeV10ProfileRecords(null, null)).toBeNull()
  })
})

describe('planV10ProfileWrite', () => {
  it('creates the DashPay profile and the extension for a new user', async () => {
    const { planV10ProfileWrite } = await profileModule('v10')
    expect(planV10ProfileWrite({
      base: null, extension: null, fallbackAvatar: recipe,
      patch: { displayName: ' Ava ', bio: 'hi', location: 'Lisbon', avatar: recipe, paymentUris: ['dash:x'], socialLinks: [] },
    })).toEqual({
      base: { displayName: 'Ava', publicMessage: 'hi' },
      extension: { location: 'Lisbon', avatar: recipe, paymentUris: ['dash:x'] },
    })
  })

  it('keeps a stored tip for the other network that this build never showed (M1)', async () => {
    // A testnet build (the test default): the stored mainnet tip is hidden, so an edit cannot remove it.
    const { planV10ProfileWrite } = await profileModule('v10')
    const base = { $id: 'dash', displayName: 'Ava', publicMessage: 'hi' }
    const mainnetTip = 'dash:XdZgS6gbprXuu2SpRgv2ygVL9FNqBrWAHJ'
    const testnetTip = 'dash:yWUs17ht6ZcAw2EgZkEetnaLW9uX3aWfsw'
    const plan = planV10ProfileWrite({
      base, extension: { $id: 'ext', paymentUris: [testnetTip, mainnetTip] }, fallbackAvatar: recipe,
      patch: { paymentUris: [] },
    })
    expect(plan.extension?.paymentUris).toEqual([mainnetTip])
  })

  it('leaves an existing DashPay profile alone and only adds the extension', async () => {
    const { planV10ProfileWrite } = await profileModule('v10')
    const base = { $id: 'dash', displayName: 'Ava', publicMessage: 'hi', avatarUrl: 'https://x/a.png', avatarHash: 'AQ==', avatarFingerprint: [2] }
    expect(planV10ProfileWrite({
      base, extension: null, fallbackAvatar: recipe,
      patch: { displayName: 'Ava', bio: 'hi', avatar: 'https://x/a.png' },
    })).toEqual({ base: null, extension: { avatar: recipe } })
  })

  it('replaces DashPay with the hash and fingerprint of a new image avatar, keeping the fields Yappr does not edit', async () => {
    const { avatarNeedingDigest, planV10ProfileWrite } = await profileModule('v10')
    const address = new Uint8Array(21).fill(9)
    const base = { displayName: 'Ava', corePaymentAddress: address }
    const patch = { avatar: 'ipfs://new' }
    expect(avatarNeedingDigest(base, patch)).toBe('ipfs://new')
    expect(planV10ProfileWrite({ base, extension: { avatar: recipe }, fallbackAvatar: recipe, patch, avatarDigest: digest })).toEqual({
      base: { displayName: 'Ava', corePaymentAddress: address, avatarUrl: 'ipfs://new', avatarHash: digest.hash, avatarFingerprint: digest.fingerprint },
      extension: null,
    })
  })

  it("carries every DashPay field Yappr does not edit through a replace, but none of the record's metadata", async () => {
    const { planV10ProfileWrite } = await profileModule('v10')
    const shielded = new Uint8Array(43).fill(7)
    const platform = new Uint8Array(21).fill(8)
    const stored = {
      $id: 'dash', $ownerId: 'owner', $revision: 4, $createdAt: 1, $updatedAt: 2, ownerId: 'owner', revision: 4,
      displayName: 'Ava', shieldedAddress: shielded, platformPaymentAddress: Array.from(platform),
    }
    expect(planV10ProfileWrite({ base: stored, extension: { avatar: recipe }, fallbackAvatar: recipe, patch: { bio: 'hi' } })).toEqual({
      base: { displayName: 'Ava', publicMessage: 'hi', shieldedAddress: shielded, platformPaymentAddress: platform },
      extension: null,
    })
  })

  it('carries the moderators\' mod and modLabel through an edit unchanged (v18: dropping one is refused, 41124)', async () => {
    const { planV10ProfileWrite } = await profileModule('v18')
    const base = { displayName: 'Ava' }
    // Hidden: both set.
    expect(planV10ProfileWrite({ base, extension: { $id: 'ext', location: 'Lisbon', avatar: recipe, mod: 1, modLabel: 3 }, fallbackAvatar: recipe, patch: { location: 'Porto' } }))
      .toEqual({ base: null, extension: { location: 'Porto', avatar: recipe, mod: 1, modLabel: 3 } })
    // Unhidden: mod cleared, modLabel left behind.
    expect(planV10ProfileWrite({ base, extension: { $id: 'ext', avatar: recipe, modLabel: 2 }, fallbackAvatar: recipe, patch: { pronouns: 'she/her' } }))
      .toEqual({ base: null, extension: { avatar: recipe, pronouns: 'she/her', modLabel: 2 } })
    // They decide nothing about whether the author changed it, and a patch cannot set them.
    expect(planV10ProfileWrite({ base, extension: { $id: 'ext', avatar: recipe, mod: 1, modLabel: 3 }, fallbackAvatar: recipe, patch: { avatar: recipe } }).extension).toBeNull()
    expect(planV10ProfileWrite({ base, extension: { $id: 'ext', avatar: recipe }, fallbackAvatar: recipe, patch: { location: 'Porto' } }).extension)
      .toEqual({ avatar: recipe, location: 'Porto' })
  })

  it('keeps an image that could not be fingerprinted in the extension, and drops DashPay\'s old one', async () => {
    const { planV10ProfileWrite } = await profileModule('v10')
    const base = { displayName: 'Ava', avatarUrl: 'https://x/a.png', avatarHash: digest.hash, avatarFingerprint: digest.fingerprint }
    expect(planV10ProfileWrite({ base, extension: { avatar: recipe }, fallbackAvatar: recipe, patch: { avatar: 'https://cors.example/b.svg' } }))
      .toEqual({ base: { displayName: 'Ava' }, extension: { avatar: 'https://cors.example/b.svg' } })
    expect(() => planV10ProfileWrite({ base, extension: null, fallbackAvatar: recipe, patch: { avatar: `https://x/${'a'.repeat(130)}` } }))
      .toThrow(/could not be read to fingerprint it/)
  })

  it('keeps the stored name for a blank one, and edits a wallet profile that has no name', async () => {
    const { planV10ProfileWrite } = await profileModule('v10')
    expect(planV10ProfileWrite({ base: { displayName: 'Ava' }, extension: { nsfw: false }, fallbackAvatar: recipe, patch: { displayName: '  ', nsfw: false } }))
      .toEqual({ base: null, extension: null })
    const wallet = { avatarUrl: 'https://x/a.png', avatarHash: digest.hash, avatarFingerprint: digest.fingerprint }
    expect(planV10ProfileWrite({ base: wallet, extension: { avatar: recipe }, fallbackAvatar: recipe, patch: { bio: 'hi' } }))
      .toEqual({ base: { ...wallet, publicMessage: 'hi' }, extension: null })
  })

  it('drops all three DashPay avatar fields when the user switches to a generated avatar', async () => {
    const { planV10ProfileWrite } = await profileModule('v10')
    const base = { displayName: 'Ava', avatarUrl: 'https://x/a.png', avatarHash: digest.hash, avatarFingerprint: digest.fingerprint }
    const other = JSON.stringify({ seed: 'other', style: 'bottts' })
    expect(planV10ProfileWrite({ base, extension: { avatar: recipe }, fallbackAvatar: recipe, patch: { avatar: other } }))
      .toEqual({ base: { displayName: 'Ava' }, extension: { avatar: other } })
  })

  it('removes cleared extension fields but never writes an empty extension', async () => {
    const { planV10ProfileWrite } = await profileModule('v10')
    const extension = { location: 'Lisbon', paymentUris: ['dash:x'] }
    expect(planV10ProfileWrite({
      base: { displayName: 'Ava' }, extension, fallbackAvatar: recipe, patch: { location: ' ', paymentUris: [] },
    })).toEqual({ base: null, extension: { avatar: recipe } })
  })

  it('writes nothing for an edit that changes nothing', async () => {
    const { planV10ProfileWrite } = await profileModule('v10')
    expect(planV10ProfileWrite({
      base: { displayName: 'Ava' }, extension: { nsfw: true, socialLinks: ['github:a'] }, fallbackAvatar: recipe,
      patch: { displayName: 'Ava', nsfw: true, socialLinks: ['github:a'] },
    })).toEqual({ base: null, extension: null })
  })

  it("refuses what DashPay or the extension would refuse, before signing", async () => {
    const { planV10ProfileWrite } = await profileModule('v10')
    const plan = (patch: Record<string, unknown>) => () =>
      planV10ProfileWrite({ base: null, extension: null, fallbackAvatar: recipe, patch: { displayName: 'Ava', ...patch } })
    expect(plan({ displayName: 'x'.repeat(26) })).toThrow(/at most 25/)
    expect(plan({ bio: 'x'.repeat(141) })).toThrow(/at most 140/)
    expect(plan({ displayName: ' ' })).toThrow(/required/)
    expect(plan({ avatar: JSON.stringify({ seed: 'x'.repeat(107), style: 'thumbs' }) })).toThrow(/at most 128/)
    // yapprProfile's URL patterns, which the retired profile contract did not check.
    expect(plan({ website: 'example.com' })).toThrow(/Website must start with/)
    expect(plan({ bannerUri: 'ftp://x/b.png' })).toThrow(/Banner image must be/)
    expect(plan({ website: ' https://example.com ', bannerUri: 'ipfs://cid' })).not.toThrow()
    // 25 characters of emoji are 50 UTF-16 units, and still fit.
    expect(plan({ displayName: '😀'.repeat(25) })).not.toThrow()
  })
})

describe('dashpayKeyBoundsRefusal', () => {
  it('explains a DashPay write refused because the signing key is bound to another contract', async () => {
    const { dashpayKeyBoundsRefusal } = await profileModule('v10')
    expect(dashpayKeyBoundsRefusal(new Error('Broadcast refused (code=20014)'))?.message).toMatch(/limited to Yappr/)
    expect(dashpayKeyBoundsRefusal({ code: 20014, message: 'refused' })).not.toBeNull()
    expect(dashpayKeyBoundsRefusal(new Error('ContractBoundedKeyOutOfBoundsError: key 3'))).not.toBeNull()
    expect(dashpayKeyBoundsRefusal(new Error('Broadcast refused (code=40120)'))).toBeNull()
    expect(dashpayKeyBoundsRefusal(new Error('timeout'))).toBeNull()
  })
})

describe('an avatar edit that says where it goes', () => {
  const picture = { avatarUrl: 'https://x/a.png', avatarHash: digest.hash, avatarFingerprint: digest.fingerprint }
  const base = { displayName: 'Ava', ...picture }
  const placeholder = JSON.stringify({ seed: 'owner', style: 'thumbs' })
  const other = JSON.stringify({ seed: 'other', style: 'bottts' })
  const otherChosen = JSON.stringify({ style: 'bottts', seed: 'other' })

  it("keeps an image or a recipe for Yappr alone in the extension and leaves DashPay's picture as it is", async () => {
    const { avatarNeedingDigest, mergeV10ProfileRecords, planV10ProfileWrite } = await profileModule('v10')
    expect(avatarNeedingDigest(base, { avatar: 'ipfs://own', avatarTarget: 'yappr' })).toBeNull()
    expect(planV10ProfileWrite({ base, extension: { location: 'Lisbon' }, fallbackAvatar: placeholder, patch: { avatar: 'ipfs://own', avatarTarget: 'yappr' } }))
      .toEqual({ base: null, extension: { location: 'Lisbon', avatar: 'ipfs://own' } })
    // A recipe is written style first, which is what marks it as chosen; the placeholder's own recipe too.
    const plan = planV10ProfileWrite({ base, extension: { avatar: placeholder }, fallbackAvatar: placeholder, patch: { avatar: other, avatarTarget: 'yappr' } })
    expect(plan).toEqual({ base: null, extension: { avatar: otherChosen } })
    expect(mergeV10ProfileRecords(base, plan.extension)?.avatar).toBe(otherChosen)
    expect(planV10ProfileWrite({ base, extension: { avatar: placeholder }, fallbackAvatar: placeholder, patch: { avatar: placeholder, avatarTarget: 'yappr' } }).extension)
      .toEqual({ avatar: '{"style":"thumbs","seed":"owner"}' })
    // Saved again unchanged, it writes nothing.
    expect(planV10ProfileWrite({ base, extension: { avatar: otherChosen }, fallbackAvatar: placeholder, patch: { avatar: other, avatarTarget: 'yappr' } }))
      .toEqual({ base: null, extension: null })
  })

  it("drops the avatar chosen for Yappr alone, to show DashPay's picture again", async () => {
    const { planV10ProfileWrite } = await profileModule('v10')
    expect(planV10ProfileWrite({ base, extension: { location: 'Lisbon', avatar: otherChosen }, fallbackAvatar: placeholder, patch: { avatar: '', avatarTarget: 'yappr' } }))
      .toEqual({ base: null, extension: { location: 'Lisbon' } })
    expect(planV10ProfileWrite({ base, extension: { avatar: 'ipfs://own' }, fallbackAvatar: placeholder, patch: { avatar: '', avatarTarget: 'yappr' } }))
      .toEqual({ base: null, extension: { avatar: placeholder } })
  })

  it('takes the avatar chosen for Yappr alone away when DashPay gets a picture, and leaves a seed-first recipe', async () => {
    const { planV10ProfileWrite } = await profileModule('v10')
    const next = { displayName: 'Ava', avatarUrl: 'ipfs://new', avatarHash: digest.hash, avatarFingerprint: digest.fingerprint }
    for (const avatarTarget of ['dash', undefined] as const) {
      expect(planV10ProfileWrite({ base, extension: { location: 'Lisbon', avatar: otherChosen }, fallbackAvatar: placeholder, patch: { avatar: 'ipfs://new', avatarTarget }, avatarDigest: digest }))
        .toEqual({ base: next, extension: { location: 'Lisbon' } })
      // What the planner did before there was a target: the stored recipe stays, and DashPay's picture shows.
      expect(planV10ProfileWrite({ base, extension: { location: 'Lisbon', avatar: other }, fallbackAvatar: placeholder, patch: { avatar: 'ipfs://new', avatarTarget }, avatarDigest: digest }))
        .toEqual({ base: next, extension: null })
    }
    // The picture DashPay already has, chosen again for everywhere: only the own avatar goes.
    expect(planV10ProfileWrite({ base, extension: { avatar: 'ipfs://own' }, fallbackAvatar: placeholder, patch: { avatar: 'https://x/a.png', avatarTarget: 'dash' } }))
      .toEqual({ base: null, extension: { avatar: placeholder } })
  })

  it('refuses an image for the Dash profile that could not be read, rather than keeping it somewhere else', async () => {
    const { AvatarUnreadableError, planV10ProfileWrite } = await profileModule('v10')
    const plan = () => planV10ProfileWrite({ base, extension: null, fallbackAvatar: placeholder, patch: { avatar: 'https://no-cors.example/b.png', avatarTarget: 'dash' } })
    expect(plan).toThrow(AvatarUnreadableError)
    expect(plan).toThrow(/Try an image from another host/)
  })

  it('refuses a generated avatar for the Dash profile, and says a long address is too long to keep only on Yappr', async () => {
    const { planV10ProfileWrite } = await profileModule('v10')
    expect(() => planV10ProfileWrite({ base, extension: null, fallbackAvatar: placeholder, patch: { avatar: other, avatarTarget: 'dash' } }))
      .toThrow(/can only be kept on Yappr/)
    expect(() => planV10ProfileWrite({ base, extension: null, fallbackAvatar: placeholder, patch: { avatar: `https://x/${'a'.repeat(130)}`, avatarTarget: 'yappr' } }))
      .toThrow(/too long to keep only on Yappr/)
  })
})

describe('a profile edit while the Yappr profile is closed', () => {
  const placeholder = JSON.stringify({ seed: 'owner', style: 'thumbs' })
  const closed = { fallbackAvatar: placeholder, extensionWritable: false }

  it('writes the DashPay profile alone and creates no extension', async () => {
    const { planV10ProfileWrite } = await profileModule('v10')
    expect(planV10ProfileWrite({ base: null, extension: null, ...closed, patch: { displayName: 'Ava', bio: 'hi' } }))
      .toEqual({ base: { displayName: 'Ava', publicMessage: 'hi' }, extension: null })
    expect(planV10ProfileWrite({ base: { displayName: 'Ava' }, extension: null, ...closed, patch: { avatar: 'ipfs://new', avatarTarget: 'dash' }, avatarDigest: digest }))
      .toEqual({ base: { displayName: 'Ava', avatarUrl: 'ipfs://new', avatarHash: digest.hash, avatarFingerprint: digest.fingerprint }, extension: null })
  })

  it('leaves an extension that does not change alone', async () => {
    const { planV10ProfileWrite } = await profileModule('v10')
    expect(planV10ProfileWrite({ base: { displayName: 'Ava' }, extension: { location: 'Lisbon' }, ...closed, patch: { bio: 'hi', location: 'Lisbon' } }))
      .toEqual({ base: { displayName: 'Ava', publicMessage: 'hi' }, extension: null })
  })

  it('refuses, before either write, an edit that needs the extension', async () => {
    const { YapprProfileClosedError, planV10ProfileWrite } = await profileModule('v10')
    const refused = (patch: Record<string, unknown>, extension: Record<string, unknown> | null = null) =>
      () => planV10ProfileWrite({ base: { displayName: 'Ava' }, extension, ...closed, patch })
    expect(refused({ bio: 'hi', location: 'Lisbon' })).toThrow(YapprProfileClosedError)
    expect(refused({ bannerUri: 'ipfs://banner' })).toThrow(/opens with posting/)
    expect(refused({ avatar: JSON.stringify({ seed: 's', style: 'bottts' }), avatarTarget: 'yappr' })).toThrow(YapprProfileClosedError)
    expect(refused({ avatar: 'ipfs://own', avatarTarget: 'yappr' })).toThrow(YapprProfileClosedError)
    expect(refused({ location: '' }, { location: 'Lisbon' })).toThrow(YapprProfileClosedError)
    expect(refused({ nsfw: true })).toThrow(YapprProfileClosedError)
  })

  it('takes a whole draft that changes only the name: empty fields and "not adult content" ask for nothing', async () => {
    const { planV10ProfileWrite } = await profileModule('v10')
    const draft = { displayName: 'Ava B', bio: '', location: '', website: '', pronouns: '', nsfw: false, paymentUris: [], socialLinks: [] }
    expect(planV10ProfileWrite({ base: { displayName: 'Ava' }, extension: null, ...closed, patch: draft }))
      .toEqual({ base: { displayName: 'Ava B' }, extension: null })
  })
})

describe('the v17 profile URL rules', () => {
  it('refuses an http website, banner or image avatar before any write on v17, and takes them on v16', async () => {
    const plan = (patch: Record<string, string>) => ({ base: null, extension: null, fallbackAvatar: recipe, patch: { displayName: 'Ava', ...patch } })
    const v17 = await profileModule('v17')
    expect(() => v17.planV10ProfileWrite(plan({ website: 'http://example.com' }))).toThrow(/must start with https:\/\//)
    expect(() => v17.planV10ProfileWrite(plan({ bannerUri: 'http://example.com/b.png' }))).toThrow(/https:\/\/ or ipfs:\/\//)
    expect(() => v17.planV10ProfileWrite(plan({ avatar: 'http://example.com/a.png' }))).toThrow(/Avatar image must be an https/)
    expect(v17.planV10ProfileWrite(plan({ website: 'https://example.com', avatar: recipe })).extension).toMatchObject({ website: 'https://example.com', avatar: recipe })
    const v16 = await profileModule('v16')
    expect(v16.planV10ProfileWrite(plan({ website: 'http://example.com' })).extension).toMatchObject({ website: 'http://example.com' })
  })
})

describe('the v17 profile byte caps', () => {
  it('refuses an over-long value in bytes before any write on v17, and not on v16', async () => {
    const plan = (patch: Record<string, string>) => ({ base: null, extension: null, fallbackAvatar: recipe, patch: { displayName: 'Ava', ...patch } })
    const longWebsite = `https://example.com/${'界'.repeat(70)}`
    const v17 = await profileModule('v17')
    expect(() => v17.planV10ProfileWrite(plan({ website: longWebsite }))).toThrow(/Website is too long/)
    expect(() => v17.planV10ProfileWrite(plan({ location: '😀'.repeat(40) }))).toThrow(/Location is too long/)
    expect(v17.planV10ProfileWrite(plan({ location: '界'.repeat(50) })).extension).toMatchObject({ location: '界'.repeat(50) })
    const v16 = await profileModule('v16')
    expect(v16.planV10ProfileWrite(plan({ website: longWebsite })).extension).toMatchObject({ website: longWebsite })
  })
})
