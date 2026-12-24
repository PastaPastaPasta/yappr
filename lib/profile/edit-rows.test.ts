import { describe, expect, it } from 'vitest'
import { changesYapprFields, checkLinkRows, checkTipRows, normalizeWebsite, splitPaymentUri, tipRowFromUri } from './edit-rows'

const testnetAddress = 'yWUs17ht6ZcAw2EgZkEetnaLW9uX3aWfsw'
const bitcoinAddress = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT'
const label = (value: string) => value.replace(':', '')

describe('splitPaymentUri', () => {
  it('splits a pasted URI on an approved scheme, case-insensitively', () => {
    expect(splitPaymentUri(` BITCOIN:${bitcoinAddress} `)).toEqual({ scheme: 'bitcoin:', address: bitcoinAddress })
  })

  it('files legacy xrb: and nano:// / xrb:// Nano links under nano:', () => {
    const nano = 'nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3'
    const xrb = nano.replace('nano_', 'xrb_')
    expect(splitPaymentUri(`xrb:${xrb}`)).toEqual({ scheme: 'nano:', address: xrb })
    expect(splitPaymentUri(`xrb://${xrb}`)).toEqual({ scheme: 'nano:', address: xrb })
    expect(splitPaymentUri(`nano://${nano}`)).toEqual({ scheme: 'nano:', address: nano })
  })

  it('leaves bare addresses and unknown schemes alone', () => {
    expect(splitPaymentUri(testnetAddress)).toBeNull()
    expect(splitPaymentUri('https://example.com')).toBeNull()
  })
})

describe('tipRowFromUri', () => {
  it('keeps the fallback scheme for a value without one', () => {
    expect(tipRowFromUri(`tdash:${testnetAddress}`, 'dash:')).toEqual({ scheme: 'tdash:', address: testnetAddress })
    expect(tipRowFromUri(testnetAddress, 'tdash:')).toEqual({ scheme: 'tdash:', address: testnetAddress })
  })
})

describe('checkTipRows', () => {
  it('keeps valid addresses, drops blank rows and flags bad and repeated ones', () => {
    const result = checkTipRows([
      { scheme: 'tdash:', address: ` ${testnetAddress} ` },
      { scheme: 'bitcoin:', address: '' },
      { scheme: 'bitcoin:', address: 'nope' },
      { scheme: 'tdash:', address: testnetAddress },
    ], label)
    expect(result.values).toEqual([`tdash:${testnetAddress}`])
    expect(result.errors).toEqual([null, null, "That doesn't look like a bitcoin address", 'Already added'])
  })
})

describe('checkLinkRows', () => {
  it('trims handles, drops blank rows and flags invalid and repeated links', () => {
    const result = checkLinkRows([
      { platform: 'github', handle: ' octocat ' },
      { platform: 'email', handle: '   ' },
      { platform: 'email', handle: 'not-an-email' },
      { platform: 'github', handle: 'octocat' },
    ], label)
    expect(result.values).toEqual([{ platform: 'github', handle: 'octocat' }])
    expect(result.errors).toEqual([null, null, 'Invalid email address', 'This link is already added'])
  })
})

describe('saved rows', () => {
  it('keeps a saved link unchanged even if it breaks the handle rules, but not an edited one', () => {
    const saved = [{ platform: 'email', handle: 'old style' }]
    expect(checkLinkRows([{ platform: 'email', handle: 'old style' }], label, saved).errors).toEqual([null])
    expect(checkLinkRows([{ platform: 'email', handle: 'old styles' }], label, saved).errors).toEqual(['Invalid email address'])
    expect(checkLinkRows([{ platform: 'email', handle: 'old style' }, { platform: 'email', handle: 'old style' }], label, saved).errors)
      .toEqual([null, 'This link is already added'])
  })

  it('keeps a saved payment URI unchanged even if it no longer parses', () => {
    const saved = ['bitcoin:legacy']
    const result = checkTipRows([tipRowFromUri('bitcoin:legacy', 'tdash:')], label, saved)
    expect(result).toEqual({ values: ['bitcoin:legacy'], errors: [null] })
    expect(checkTipRows([{ scheme: 'bitcoin:', address: 'legacy2' }], label, saved).errors).toEqual(["That doesn't look like a bitcoin address"])
  })
})

describe('normalizeWebsite', () => {
  it('adds https:// to a bare domain and keeps explicit schemes', () => {
    expect(normalizeWebsite(' example.com ')).toBe('https://example.com')
    expect(normalizeWebsite('http://example.com')).toBe('http://example.com')
    expect(normalizeWebsite('')).toBe('')
  })

  it('leaves the value alone when the scheme would not fit', () => {
    expect(normalizeWebsite('a'.repeat(195), 200)).toBe('a'.repeat(195))
  })
})

describe('changesYapprFields', () => {
  const stored = {
    displayName: 'Ava', bio: 'hi', location: 'Lisbon', website: 'x.com', pronouns: '', nsfw: false,
    paymentUris: [`dash:${testnetAddress}`], socialLinks: [{ platform: 'twitter', handle: ' foo ' }],
  }
  // What the form hands back for that profile untouched: the website with its scheme, the links through the row checks.
  const untouched = {
    ...stored,
    website: normalizeWebsite(stored.website),
    paymentUris: checkTipRows(stored.paymentUris.map((uri) => tipRowFromUri(uri, 'dash:')), label, stored.paymentUris).values,
    socialLinks: checkLinkRows(stored.socialLinks, label, stored.socialLinks).values,
  }

  it('reads a form that only changed the name and bio as leaving the Yappr profile alone', () => {
    const renamed = { ...untouched, displayName: 'Ava B', bio: 'hello' }
    expect(changesYapprFields(renamed, stored)).toBe(false)
  })

  it('sees each Yappr field that changed', () => {
    expect(changesYapprFields({ ...untouched, location: 'Porto' }, stored)).toBe(true)
    expect(changesYapprFields({ ...untouched, nsfw: true }, stored)).toBe(true)
    expect(changesYapprFields({ ...untouched, paymentUris: [] }, stored)).toBe(true)
    expect(changesYapprFields({ ...untouched, socialLinks: [{ platform: 'twitter', handle: 'bar' }] }, stored)).toBe(true)
  })
})
