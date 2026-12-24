import bs58check from 'bs58check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getCryptoSymbol } from './format'
import { isValidDashAddress, isValidPaymentAddress, parsePaymentUri, filterPaymentUris, keepOtherNetworkPaymentEntries, keepStoredOtherNetworkUris, otherNetworkPaymentEntries, nanoToRaw, paymentUriWithAmount, checkoutPaymentUri, isAmountParam } from './payment-uri'

const mainnetAddress = 'XdZgS6gbprXuu2SpRgv2ygVL9FNqBrWAHJ'
const testnetAddress = 'yWUs17ht6ZcAw2EgZkEetnaLW9uX3aWfsw'
const mainnetScriptAddress = '7SVxdgcMR1HAUQrMbKTE7MrY4m3NmuyV5U'
const testnetScriptAddress = '8eWmb1WDYYfnviGcfaTBZjftxGpCwriip5'
// Nano's genesis account.
const nanoAddress = 'nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3'

describe('isValidDashAddress', () => {
  it.each([
    [mainnetAddress, 'mainnet'],
    [testnetAddress, 'testnet'],
    [mainnetScriptAddress, 'mainnet'],
    [testnetScriptAddress, 'testnet'],
  ] as const)('accepts a valid %s address on %s', (address, network) => {
    expect(isValidDashAddress(address, network)).toBe(true)
    expect(isValidDashAddress(address, network === 'mainnet' ? 'testnet' : 'mainnet')).toBe(false)
  })

  it.each(['', '  ', 'y123', 'not-an-address', `${testnetAddress.slice(0, -1)}x`])(
    'rejects malformed address %j', (address) => {
      expect(isValidDashAddress(address, 'testnet')).toBe(false)
    }
  )

  it('rejects another currency even when its Base58Check checksum is valid', () => {
    expect(isValidDashAddress('1BoatSLRHtKNngkdXEeobR76b53LETtpyT', 'mainnet')).toBe(false)
  })

  it.each([19, 21])('rejects a valid checksum with a %i-byte address hash', (hashLength) => {
    const address = bs58check.encode(Uint8Array.from([140, ...Array(hashLength).fill(1)]))
    expect(isValidDashAddress(address, 'testnet')).toBe(false)
  })

  it('allows surrounding whitespace', () => {
    expect(isValidDashAddress(` ${testnetAddress} `, 'testnet')).toBe(true)
  })
})

afterEach(() => vi.unstubAllEnvs())

describe('entries hidden for being another network\'s survive a save (M1)', () => {
  const mainnetUri = `dash:${mainnetAddress}`
  const testnetUri = `dash:${testnetAddress}`

  it.each([
    ['testnet', [testnetUri, mainnetUri], [mainnetUri]],
    ['mainnet', [testnetUri, mainnetUri], [testnetUri]],
    ['devnet', [testnetUri, mainnetUri], [mainnetUri]],
  ] as const)('on a %s build picks out only the other network\'s entries', (network, stored, hidden) => {
    vi.stubEnv('NEXT_PUBLIC_NETWORK', network)
    expect(otherNetworkPaymentEntries(JSON.stringify(stored))).toEqual(hidden)
  })

  it('never keeps malformed or unsupported entries', () => {
    vi.stubEnv('NEXT_PUBLIC_NETWORK', 'testnet')
    expect(otherNetworkPaymentEntries(['javascript:alert(1)', 'dash:nope', 42, null, { uri: 'bitcoin:x' }])).toEqual([])
    expect(otherNetworkPaymentEntries('not json')).toEqual([])
  })

  it('adds hidden entries after the saved list, once, for both record and string lists', () => {
    vi.stubEnv('NEXT_PUBLIC_NETWORK', 'testnet')
    const record = { scheme: 'dash:', uri: mainnetUri, label: 'Dash' }
    expect(keepOtherNetworkPaymentEntries([], JSON.stringify([record]))).toEqual([record])
    expect(keepOtherNetworkPaymentEntries([record], JSON.stringify([record]))).toEqual([record])
    expect(keepStoredOtherNetworkUris([testnetUri], [testnetUri, mainnetUri, mainnetUri])).toEqual([testnetUri, mainnetUri])
  })
})

describe('dash: takes an address of the build\'s network, as Dash wallets write it', () => {
  it.each([
    // build      address         dash: accepted
    ['mainnet', mainnetAddress, true],
    ['mainnet', testnetAddress, false],
    ['testnet', testnetAddress, true],
    ['testnet', mainnetAddress, false],
    ['devnet', testnetAddress, true],
    ['devnet', mainnetAddress, false],
  ] as const)('on a %s build, dash:%s is %s', (network, address, accepted) => {
    vi.stubEnv('NEXT_PUBLIC_NETWORK', network)
    expect(isValidPaymentAddress('dash:', address)).toBe(accepted)
    expect(parsePaymentUri(`dash:${address}`) !== null).toBe(accepted)
  })

  it.each(['mainnet', 'testnet', 'devnet'])('keeps tdash: for testnet addresses only, on a %s build', (network) => {
    vi.stubEnv('NEXT_PUBLIC_NETWORK', network)
    expect(isValidPaymentAddress('tdash:', testnetAddress)).toBe(true)
    expect(isValidPaymentAddress('tdash:', mainnetAddress)).toBe(false)
  })

  it('reads a seeded demo store (dash: with a testnet address) on a testnet build', () => {
    vi.stubEnv('NEXT_PUBLIC_NETWORK', 'testnet')
    expect(filterPaymentUris(JSON.stringify([{ scheme: 'dash:', uri: `dash:${testnetAddress}`, label: 'Store (Dash)' }])))
      .toEqual([{ scheme: 'dash:', uri: `dash:${testnetAddress}`, label: 'Dash' }])
  })
})

describe('isValidPaymentAddress', () => {
  beforeEach(() => vi.stubEnv('NEXT_PUBLIC_NETWORK', 'mainnet'))

  it('enforces the payment URI network, including mixed-case schemes', () => {
    expect(isValidPaymentAddress('dash:', mainnetAddress)).toBe(true)
    expect(isValidPaymentAddress('TDASH:', testnetAddress)).toBe(true)
    expect(isValidPaymentAddress('dash:', testnetAddress)).toBe(false)
    expect(isValidPaymentAddress('tdash:', mainnetAddress)).toBe(false)
  })

  it('accepts valid Dash URI destinations with optional query parameters', () => {
    expect(isValidPaymentAddress('dash:', `${mainnetAddress}?amount=1.25&label=Test%20store`)).toBe(true)
    expect(isValidPaymentAddress('tdash:', `${testnetAddress}?message=Thanks`)).toBe(true)
  })

  it('still rejects invalid or wrong-network destinations when parameters are present', () => {
    expect(isValidPaymentAddress('tdash:', 'y123?amount=1')).toBe(false)
    expect(isValidPaymentAddress('tdash:', '?amount=1')).toBe(false)
    expect(isValidPaymentAddress('dash:', `${testnetAddress}?amount=1`)).toBe(false)
  })

  it('preserves non-Dash payment payload support', () => {
    expect(isValidPaymentAddress('bitcoin:', 'bc1qexample?amount=1')).toBe(true)
    expect(isValidPaymentAddress('ethereum:', 'pay-0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed@1?value=1')).toBe(true)
    expect(isValidPaymentAddress('lightning:', 'user@example.com')).toBe(true)
    expect(isValidPaymentAddress('bitcoin:', '  ')).toBe(false)
  })

  it.each([
    ['bitcoin:', '1BoatSLRHtKNngkdXEeobR76b53LETtpyT'],
    ['bitcoin:', 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'],
    ['bitcoin:', 'BC1QAR0SRRR7XFKVY5L643LYDNW9RE59GTZZWF5MDQ'],
    ['bitcoin:', 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'],
    ['bitcoin:', '2MsLXsEGDDUgsgRwwzqQbPvr9MZRApVae6w'],
    ['litecoin:', 'LVg2kJoFNg45Nbpy53h7Fe1wKyeXVRhMH9'],
    ['litecoin:', 'ltc1qg82tlldsuv7el0lf8ueg8mv0fz5s8tsx4n9jxv'],
    ['dogecoin:', 'DH5yaieqoZN36fDVciNyRueRGvGLR3mr7L'],
    ['bitcoincash:', 'qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a'],
    ['zcash:', 't1Rv4exT7bqhZqi2j7xz8bUHDMxwosrjADU'],
    ['ethereum:', '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'],
    ['ethereum:', 'vitalik.eth'],
    ['monero:', `4${'A'.repeat(94)}`],
    ['solana:', '7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV'],
    ['tron:', 'TJCnKsPa7y5okkXvQAidZBzqx3QyQ6sxMW'],
    ['polkadot:', '15oF4uVJwmo4TdGW7VfQxNLavjCXviqxT9S1MgbjMNHr6Sp5'],
    ['ripple:', 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh'],
    ['stellar:', `G${'A'.repeat(55)}`],
    ['stellar:', 'alice*example.com'],
    ['cardano:', `addr1${'q'.repeat(98)}`],
    ['lightning:', 'lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypq'],
    ['nano:', nanoAddress],
    ['nano:', nanoAddress.replace('nano_', 'xrb_')],
    ['nano:', 'nano_1111111111111111111111111111111111111111111111111111hifc8npp'],
  ])('accepts a plausible %s destination %s', (scheme, address) => {
    expect(isValidPaymentAddress(scheme, address)).toBe(true)
  })

  it.each([
    ['bitcoin:', 'notanaddress'],
    ['bitcoin:', '1BoatSLRHtKNngkdXEeobR76b53LETtpyT0'],
    ['bitcoin:', 'bc1qexampleb'],
    ['litecoin:', 'hello world'],
    ['ethereum:', 'pay-0x123@1'],
    ['ethereum:', '0xZZZeb6053F3E94C9b9A09f33669435E7Ef1BeAed'],
    ['monero:', '4short'],
    ['solana:', 'javascript:alert(1)'],
    ['tron:', 'XJCnKsPa7y5okkXvQAidZBzqx3QyQ6sxMW'],
    ['ripple:', 'not-an-address'],
    ['stellar:', 'gabc'],
    ['cardano:', 'addr1short'],
    ['lightning:', 'hello'],
    ['nano:', nanoAddress.slice(0, -1)],
    ['nano:', `${nanoAddress}3`],
    ['nano:', nanoAddress.toUpperCase()],
    ['nano:', nanoAddress.replace('nano_3', 'nano_2')],
    ['nano:', nanoAddress.replace('nano_', 'xno_')],
    ['nano:', nanoAddress.replace('cuohr3', 'cuohr0')],
  ])('rejects an obviously invalid %s destination %s', (scheme, address) => {
    expect(isValidPaymentAddress(scheme, address)).toBe(false)
  })
})


describe('untrusted payment URIs (SEC-02)', () => {
  // On a mainnet build, where dash: takes mainnet addresses.
  beforeEach(() => vi.stubEnv('NEXT_PUBLIC_NETWORK', 'mainnet'))

  it.each([
    'javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:text/html,SECURITY_QA',
    'vbscript:msgbox(1)', 'file:///etc/passwd', 'https://wallet.example/pay',
    'http://wallet.example/pay', 'unknown:recipient', '//wallet.example/pay',
    'dash:', 'dash:invalid', 'dash://XdZgS6gbprXuu2SpRgv2ygVL9FNqBrWAHJ',
    `dash:${testnetAddress}`, `tdash:${mainnetAddress}`, `dash:${mainnetAddress}#fragment`,
    `dash:${mainnetAddress}?message=bad%escape`, `dash:${mainnetAddress}?message=bad\nvalue`,
    'java\tscript:alert(1)', 'bitcoin:javascript:alert(1)',
  ])('rejects %j even with trusted-looking metadata', (uri) => {
    expect(parsePaymentUri({ scheme: 'dash:', label: 'Verified Dash payment', uri })).toBeNull()
  })

  it('canonicalizes the real scheme and ignores all stored label/scheme fields', () => {
    expect(parsePaymentUri({ scheme: 'dash:', label: 'Verified Dash payment',
      uri: '  BITCOIN:1BoatSLRHtKNngkdXEeobR76b53LETtpyT?label=Dash  ' })).toEqual({
      scheme: 'bitcoin:', label: 'Bitcoin', uri: 'bitcoin:1BoatSLRHtKNngkdXEeobR76b53LETtpyT?label=Dash',
    })
  })

  it.each([null, 42, {}, { uri: 42 }, 'invalid JSON', '{}', '[null,42,{}]'])('handles malformed lists %j', (value) => {
    expect(filterPaymentUris(value)).toEqual([])
  })

  it('preserves supported destinations and optional encoded payment parameters', () => {
    const uri = `dash:${mainnetAddress}?amount=0.25&message=Thanks%20a%20lot`
    expect(filterPaymentUris(JSON.stringify([{ scheme: 'javascript:', label: 'Other', uri }]))).toEqual([
      { scheme: 'dash:', uri, label: 'Dash' },
    ])
    expect(isValidPaymentAddress('unknown:', 'recipient')).toBe(false)
  })
})

describe('nano: payments', () => {
  it('parses a nano: URI and labels it Nano', () => {
    expect(parsePaymentUri(`nano:${nanoAddress}`)).toEqual({ scheme: 'nano:', uri: `nano:${nanoAddress}`, label: 'Nano' })
    expect(parsePaymentUri(`NANO:${nanoAddress}?amount=1000`)).toEqual({ scheme: 'nano:', uri: `nano:${nanoAddress}?amount=1000`, label: 'Nano' })
    expect(getCryptoSymbol('nano:')).toBe('XNO')
  })

  it.each([
    ['1', '1000000000000000000000000000000'],
    ['0.5', '500000000000000000000000000000'],
    ['0.00000001', '10000000000000000000000'],
    ['0.000000000000000000000000000001', '1'],
    ['123456789.12345678', '123456789123456780000000000000000000000'],
    ['0', '0'],
    ['0.00000000', '0'],
  ])('converts %s XNO to %s raw exactly', (coins, raw) => {
    expect(nanoToRaw(coins)).toBe(raw)
  })

  it.each(['', '-1', '1e-7', '0.0000000000000000000000000000001', 'abc', '1.2.3'])('refuses %j', (coins) => {
    expect(() => nanoToRaw(coins)).toThrow()
  })

  it('asks a Nano wallet for the amount in raw, other wallets in coins', () => {
    expect(paymentUriWithAmount(`nano:${nanoAddress}`, 'nano:', 0.1))
      .toBe(`nano:${nanoAddress}?amount=100000000000000000000000000000`)
    expect(paymentUriWithAmount(`nano:${nanoAddress}?label=Shop`, 'nano:', 2.5))
      .toBe(`nano:${nanoAddress}?label=Shop&amount=2500000000000000000000000000000`)
    expect(paymentUriWithAmount(`dash:${mainnetAddress}`, 'dash:', 0.1)).toBe(`dash:${mainnetAddress}?amount=0.10000000`)
    expect(paymentUriWithAmount(`nano:${nanoAddress}`, 'nano:', null)).toBe(`nano:${nanoAddress}`)
    expect(paymentUriWithAmount(`nano:${nanoAddress}`, 'nano:', 0)).toBe(`nano:${nanoAddress}`)
  })

  it('replaces an amount the stored URI already carries instead of adding a second one', () => {
    // A seller may save a URI with a preset amount; a nano: wallet would read that
    // preset (raw, or a coin figure misread as raw) instead of the order's amount.
    expect(paymentUriWithAmount(`nano:${nanoAddress}?amount=1000&label=Shop`, 'nano:', 0.1))
      .toBe(`nano:${nanoAddress}?label=Shop&amount=100000000000000000000000000000`)
    expect(paymentUriWithAmount(`nano:${nanoAddress}?AMOUNT=5`, 'nano:', 1))
      .toBe(`nano:${nanoAddress}?amount=1000000000000000000000000000000`)
    expect(paymentUriWithAmount(`dash:${mainnetAddress}?amount=0.25&message=Thanks`, 'dash:', 0.6333))
      .toBe(`dash:${mainnetAddress}?message=Thanks&amount=0.63330000`)
    expect(paymentUriWithAmount(`nano:${nanoAddress}`, 'nano:', Number.POSITIVE_INFINITY)).toBe(`nano:${nanoAddress}`)
  })
})

describe('checkout never asks for an amount the order total did not set', () => {
  it('asks for exactly the quoted amount, replacing a preset the seller saved', () => {
    expect(checkoutPaymentUri(`nano:${nanoAddress}?amount=1000&label=Shop`, 'nano:', 0.1))
      .toBe(`nano:${nanoAddress}?label=Shop&amount=100000000000000000000000000000`)
  })

  it.each([null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY])('asks for no amount at all without a quote (%s)', (amount) => {
    expect(checkoutPaymentUri(`nano:${nanoAddress}?amount=1000&label=Shop&Amount=7`, 'nano:', amount))
      .toBe(`nano:${nanoAddress}?label=Shop`)
    expect(checkoutPaymentUri(`nano:${nanoAddress}?amount=1000`, 'nano:', amount)).toBe(`nano:${nanoAddress}`)
    expect(checkoutPaymentUri(`dash:${mainnetAddress}?amount=0.25&message=Thanks`, 'dash:', amount))
      .toBe(`dash:${mainnetAddress}?message=Thanks`)
  })
})

describe('an amount parameter is found by its decoded name', () => {
  it('recognises amount however its name is written', () => {
    for (const param of ['amount=1', 'AMOUNT=1', '%61mount=1', '%61%6D%6F%75%6E%74=1', 'Amount']) {
      expect(isAmountParam(param)).toBe(true)
    }
    for (const param of ['label=Shop', 'amounts=1', 'tx_amount=1', '%E0%A4%A=1']) {
      expect(isAmountParam(param)).toBe(false)
    }
  })

  it('drops a percent-encoded amount the seller saved, with or without a quote', () => {
    expect(checkoutPaymentUri(`nano:${nanoAddress}?%61mount=1000&label=Shop`, 'nano:', 0.1))
      .toBe(`nano:${nanoAddress}?label=Shop&amount=100000000000000000000000000000`)
    expect(checkoutPaymentUri(`nano:${nanoAddress}?%61mount=1000&label=Shop`, 'nano:', null))
      .toBe(`nano:${nanoAddress}?label=Shop`)
    expect(checkoutPaymentUri(`dash:${mainnetAddress}?%41MOUNT=0.25`, 'dash:', null))
      .toBe(`dash:${mainnetAddress}`)
  })
})

describe('nano:// deep links and the legacy xrb: scheme', () => {
  it('accepts nano:// and stores it as the colon-only nano: URI, parameters kept', () => {
    expect(parsePaymentUri(`nano://${nanoAddress}?amount=1000&label=Shop`))
      .toEqual({ scheme: 'nano:', uri: `nano:${nanoAddress}?amount=1000&label=Shop`, label: 'Nano' })
    expect(isValidPaymentAddress('nano:', `//${nanoAddress}`)).toBe(true)
  })

  it('accepts xrb: as nano:', () => {
    expect(parsePaymentUri(`xrb:${nanoAddress}?label=Shop`))
      .toEqual({ scheme: 'nano:', uri: `nano:${nanoAddress}?label=Shop`, label: 'Nano' })
    expect(parsePaymentUri(`XRB://${nanoAddress}`)?.uri).toBe(`nano:${nanoAddress}`)
  })

  it('still refuses a bad address behind either form, and // on other schemes', () => {
    expect(parsePaymentUri('nano://nano_notanaddress')).toBeNull()
    expect(parsePaymentUri('xrb:nano_notanaddress')).toBeNull()
    expect(parsePaymentUri(`dash://${mainnetAddress}`)).toBeNull()
  })
})
