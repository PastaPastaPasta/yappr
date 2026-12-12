import { describe, expect, it } from 'vitest'
import { cryptoQuoteKey } from './use-crypto-price'

describe('cryptoQuoteKey', () => {
  it('differs when the coin changes, so the previous coin\'s amount is never shown for the new one', () => {
    expect(cryptoQuoteKey(25, 'USD', 'dash:')).not.toBe(cryptoQuoteKey(25, 'USD', 'nano:'))
    expect(cryptoQuoteKey(25, 'USD', 'nano:')).not.toBe(cryptoQuoteKey(30, 'USD', 'nano:'))
    expect(cryptoQuoteKey(25, 'USD', 'nano:')).not.toBe(cryptoQuoteKey(25, 'EUR', 'nano:'))
  })

  it('treats case alone as the same request', () => {
    expect(cryptoQuoteKey(25, 'usd', 'NANO:')).toBe(cryptoQuoteKey(25, 'USD', 'nano:'))
  })
})
