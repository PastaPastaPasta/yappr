import { describe, expect, it } from 'vitest'

const { platformInfo } = await import('../../src/dto/capabilities')

describe('capabilities.groupMembers', () => {
  it("is the DM v5 engine's group cap, the owner included", () => {
    expect(platformInfo().capabilities.groupMembers).toBe(100)
  })
})
