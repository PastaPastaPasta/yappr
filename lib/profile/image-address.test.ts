import { describe, expect, it } from 'vitest'
import { imageAddressError } from './image-address'

const LIMITS = { maxLength: 80, maxBytes: 80 }

describe('imageAddressError', () => {
  it('accepts the addresses Yappr can show', () => {
    expect(imageAddressError('https://images.example/me.png?size=200', LIMITS)).toBeNull()
    expect(imageAddressError('ipfs://QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG', LIMITS)).toBeNull()
  })

  it.each(['h', 'https://', 'images.example/me.png', 'http://images.example/me.png', 'http://ipfs.io/ipfs/QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG', 'data:image/png;base64,AAAA', '/me.png', 'javascript:alert(1)'])(
    'refuses %s', (address) => {
      expect(imageAddressError(address, LIMITS)).toBe('Enter a link that starts with https://')
    })

  it('refuses an address longer than its field holds', () => {
    expect(imageAddressError(`https://images.example/${'a'.repeat(80)}`, LIMITS)).toContain('too long')
    expect(imageAddressError(`https://images.example/${'a'.repeat(3000)}`, { maxLength: 2048, maxBytes: 2048 })).toContain('too long')
  })

  it('does not ask for https:// on a link that has it', () => {
    expect(imageAddressError('https://user@images.example/me.png', LIMITS)).toBe('Yappr can\'t show this link. Try another one.')
  })
})
