import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Post } from './types'

const APP_CONTRACT = 'GBCR8JqtXNMZa4B16ZAYm3RkNHrPcU3D36jcAoYWvr8E'
const DEVNET_CONTRACT = 'BX94nj87AZ61KpU2Vqv4oPUu5N4b4YrKrvHvfB833Q3z'

async function load(topology: string, contractId: string) {
  vi.stubEnv('NEXT_PUBLIC_POLLR_TOPOLOGY', topology)
  vi.stubEnv('NEXT_PUBLIC_POLLR_CONTRACT_ID', contractId)
  return (await import('./poll-embed')).pollMissingMeansDeleted
}

beforeEach(() => vi.resetModules())
afterEach(() => vi.unstubAllEnvs())

describe('pollMissingMeansDeleted', () => {
  it('reads a missing native poll on v7 as deleted', async () => {
    const missingMeansDeleted = await load('v7', DEVNET_CONTRACT)
    expect(missingMeansDeleted(true)).toBe(true)
    // A legacy link names a poll in the standalone app's contract, which a
    // devnet clone cannot see: not deleted, just unavailable here.
    expect(missingMeansDeleted(false)).toBe(false)
  })

  it('trusts a legacy link when the app reads this same contract', async () => {
    const missingMeansDeleted = await load('v7', APP_CONTRACT)
    expect(missingMeansDeleted(false)).toBe(true)
  })

  it('never says deleted on v3, where polls are permanent', async () => {
    const missingMeansDeleted = await load('v3', DEVNET_CONTRACT)
    expect(missingMeansDeleted(true)).toBe(false)
  })
})

describe('poll embeds on a build without a polls contract', () => {
  const pollId = '9hZwi4W3qqNtHFygjkgDvgud4EmE3dUxQUk5NjTYsdqN'
  const link = `https://pastapastapasta.github.io/pollr/poll?id=${pollId}`

  it('shows a native embed and a legacy link as a poll where polls exist', async () => {
    vi.stubEnv('NEXT_PUBLIC_POLLR_CONTRACT_ID', DEVNET_CONTRACT)
    const { getEmbeddedPollId, findPollrPollLink } = await import('./poll-embed')
    const post = { embedContractId: DEVNET_CONTRACT, embedDocType: 'poll', embedId: pollId } as Post
    expect(getEmbeddedPollId(post)).toBe(pollId)
    expect(findPollrPollLink(`vote here ${link}`)).toEqual({ url: link, pollId })
  })

  it.each(['', '  '])('names no poll for any post when the contract id is %j', async (blank) => {
    vi.stubEnv('NEXT_PUBLIC_POLLR_CONTRACT_ID', blank)
    const { getEmbeddedPollId, findPollrPollLink } = await import('./poll-embed')
    for (const embedContractId of [DEVNET_CONTRACT, blank, undefined]) {
      expect(getEmbeddedPollId({ embedContractId, embedDocType: 'poll', embedId: pollId } as Post)).toBeNull()
    }
    expect(findPollrPollLink(`vote here ${link}`)).toBeNull()
  })
})
