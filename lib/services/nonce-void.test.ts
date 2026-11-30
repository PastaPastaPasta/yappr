/**
 * The no-op that spends a stuck nonce (#777) deletes a missing document of a
 * type its owner may delete by id at no extra cost.
 */
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'

vi.mock('./evo-sdk-service', () => ({ getEvoSdk: vi.fn() }))
vi.mock('@/lib/auth/signing-keys', () => ({ resolveSigningKey: vi.fn() }))

import { voidableDocumentType } from './nonce-void'

function schemasOf(file: string): Record<string, object> {
  const contract = JSON.parse(readFileSync(`contracts/${file}`, 'utf8')) as { documentSchemas?: Record<string, object> } & Record<string, object>
  return contract.documentSchemas ?? contract
}

describe('voidableDocumentType', () => {
  it.each([
    ['yappr-social-contract-v2.json', 'block'],
    ['yappr-social-contract-v19.json', 'bookmark'],
    ['yappr-social-contract-v20.json', 'bookmark'],
    ['yappr-blocks-contract.json', 'block'],
    ['yappr-dm-contract-v5.json', expect.any(String)],
    ['yappr-blog-contract-v11.json', 'blogFollow'],
    ['yappr-storefront-contract-v12.json', expect.any(String)],
  ])('finds one in %s', (file, expected) => {
    expect(voidableDocumentType(schemasOf(file))).toEqual(expected)
  })

  it('finds none in Pollr, whose poll deletes are constrained and votes are never deleted: a stuck Pollr nonce stays held', () => {
    expect(voidableDocumentType(schemasOf('pollr-contract.json'))).toBeNull()
  })

  it('passes over types a delete of a missing document could be refused on unpaid, or pay more for', () => {
    expect(voidableDocumentType({
      post: { canBeDeleted: false },
      like: { indexOnly: true },
      tip: { tokenCost: { delete: {} } },
      report: { deleteConstraints: [] },
      comment: { actionFees: {} },
      reply: { moderatorAbilities: {} },
      blogPost: { retractedWhen: {} },
    })).toBeNull()
    expect(voidableDocumentType({ post: { canBeDeleted: false }, bookmark: { documentsMutable: false } })).toBe('bookmark')
  })
})
