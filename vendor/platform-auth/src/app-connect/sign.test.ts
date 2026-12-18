import { readFileSync } from 'node:fs'
import { hexToBytes } from '@noble/hashes/utils.js'
import { describe, expect, it } from 'vitest'
import { AppConnectRequestError } from './request'
import {
  SIGN_MAX_LINKED_URI_BYTES,
  SIGN_MAX_SCANNED_URI_BYTES,
  SIGN_MAX_TRANSITION_BYTES,
  buildSignUri,
  checkSignExpiry,
  parseSignUri,
  signUriScannable,
} from './sign'

const vector = JSON.parse(readFileSync(new URL('./sign-vector.json', import.meta.url), 'utf8'))
const APP = vector.inputs.appId as string
const EXP = 1798761600

function refusal(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    if (error instanceof AppConnectRequestError) return error.code
    throw error
  }
  throw new Error('not refused')
}

describe('dashpay://sign URIs', () => {
  it('builds the published vector byte for byte and parses it back', () => {
    const transition = hexToBytes(vector.transition)
    expect(buildSignUri({ transition, network: 'testnet', expiresAt: EXP, appId: APP, callbackUrl: vector.inputs.callbackUrl })).toBe(vector.uri)
    expect(parseSignUri(vector.uri)).toEqual({ transition, network: 'testnet', expiresAt: EXP, appId: APP, callbackUrl: vector.inputs.callbackUrl })
  })

  it('writes the parameters in the order the DIP gives, leaving out what is not asked for', () => {
    const uri = buildSignUri({ transition: new Uint8Array([1, 2, 3]), network: 'mainnet', expiresAt: EXP })
    expect(uri).toBe(`dashpay://sign?v=2&n=m&exp=${EXP}&st=AQID`)
  })

  it('takes parameters in any order and the host in any case, as wallets do', () => {
    expect(parseSignUri(`DashPay://SIGN/?st=AQID&exp=${EXP}&n=d&v=2&extra=ignored`)).toEqual({
      transition: new Uint8Array([1, 2, 3]), network: 'devnet', expiresAt: EXP, appId: undefined, callbackUrl: undefined,
    })
  })

  it('refuses what a wallet refuses', () => {
    const base = `dashpay://sign?v=2&n=t&exp=${EXP}&st=AQID`
    expect(refusal(() => parseSignUri(base.replace('v=2', 'v=3')))).toBe('unsupported')
    expect(refusal(() => parseSignUri(base.replace('sign?', 'connect?')))).toBe('invalid')
    expect(refusal(() => parseSignUri(`${base}&st=AQID`))).toBe('invalid')
    expect(refusal(() => parseSignUri(`${base}#x`))).toBe('invalid')
    expect(refusal(() => parseSignUri(base.replace('st=AQID', 'st=AQID=')))).toBe('invalid')
    expect(refusal(() => parseSignUri(base.replace('st=AQID', 'st=AQJ')))).toBe('invalid')
    expect(refusal(() => parseSignUri(base.replace('st=AQID', 'st=')))).toBe('invalid')
    expect(refusal(() => parseSignUri(base.replace(`exp=${EXP}`, 'exp=123456789012')))).toBe('invalid')
    expect(refusal(() => parseSignUri(base.replace(`exp=${EXP}`, 'exp=-1')))).toBe('invalid')
    expect(refusal(() => parseSignUri(`${base}&app=notbase58!`))).toBe('invalid')
    expect(refusal(() => parseSignUri(`${base}&cb=${encodeURIComponent('http://yap.pr/')}`))).toBe('invalid')
  })

  it('refuses to build a transition that is empty or larger than Platform takes', () => {
    expect(refusal(() => buildSignUri({ transition: new Uint8Array(0), network: 'testnet', expiresAt: EXP }))).toBe('invalid')
    expect(refusal(() => buildSignUri({ transition: new Uint8Array(SIGN_MAX_TRANSITION_BYTES + 1), network: 'testnet', expiresAt: EXP }))).toBe('invalid')
    // The largest transition fits a link: 20,480 bytes are 27,307 base64url characters, under 28 KiB with the rest of the URI.
    const largest = buildSignUri({ transition: new Uint8Array(SIGN_MAX_TRANSITION_BYTES), network: 'testnet', expiresAt: EXP, appId: APP })
    expect(largest.length).toBeLessThanOrEqual(SIGN_MAX_LINKED_URI_BYTES)
    expect(signUriScannable(largest)).toBe(false)
  })

  it('tells a URI a wallet scanner takes from one that only works as a link', () => {
    const small = buildSignUri({ transition: new Uint8Array(100), network: 'testnet', expiresAt: EXP })
    expect(signUriScannable(small)).toBe(true)
    expect(signUriScannable('x'.repeat(SIGN_MAX_SCANNED_URI_BYTES))).toBe(true)
    expect(signUriScannable('x'.repeat(SIGN_MAX_SCANNED_URI_BYTES + 1))).toBe(false)
  })

  it("applies the wallet's exp rule: in the future, and at most an hour and 2 minutes ahead", () => {
    expect(checkSignExpiry(EXP, EXP)).toBe('stale')
    expect(checkSignExpiry(EXP, EXP - 1)).toBeNull()
    expect(checkSignExpiry(EXP, EXP - 3720)).toBeNull()
    expect(checkSignExpiry(EXP, EXP - 3721)).toBe('stale')
  })
})
