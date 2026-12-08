import { beforeEach, describe, expect, it, vi } from 'vitest'

const { query } = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock('./evo-sdk-service', () => ({ getEvoSdk: async () => ({ documents: { query } }) }))
import { fetchFollowRequest, fetchGrantsTo, fetchNewestGrant, readGrantsTo } from './private-feed-reads'

const owner = '11111111111111111111111111111111'
const viewer = '22222222222222222222222222222222'

beforeEach(() => query.mockReset().mockResolvedValue(new Map()))

describe('grant reads', () => {
  it('shares one read between private posts of one owner asking together', async () => {
    await Promise.all([readGrantsTo(owner, viewer), readGrantsTo(owner, viewer)])
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('never lets a decision after a write join a read that started before it', async () => {
    let answer: (docs: Map<string, unknown>) => void = () => undefined
    query.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
    const before = readGrantsTo(owner, viewer)
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(1))
    // A grant is written, then a revocation check reads: a read of its own.
    await fetchGrantsTo(owner, viewer)
    expect(query).toHaveBeenCalledTimes(2)
    answer(new Map())
    await before
  })
})

describe('fresh access reads', () => {
  it.each([
    ['newest grant', () => fetchNewestGrant(owner, viewer)],
    ['follow request', () => fetchFollowRequest(owner, viewer)],
  ])('shares one plain %s read between callers asking together', async (_name, read) => {
    await Promise.all([read(), read()])
    expect(query).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['newest grant', (fresh?: boolean) => fetchNewestGrant(owner, viewer, { fresh })],
    ['follow request', (fresh?: boolean) => fetchFollowRequest(owner, viewer, { fresh })],
    ['decrypting grants', (fresh?: boolean) => readGrantsTo(owner, viewer, { fresh })],
  ])('shares one fresh %s read between private posts of one pull', async (_name, read) => {
    await Promise.all([read(true), read(true)])
    expect(query).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['newest grant', (fresh?: boolean) => fetchNewestGrant(owner, viewer, { fresh })],
    ['follow request', (fresh?: boolean) => fetchFollowRequest(owner, viewer, { fresh })],
    ['decrypting grants', (fresh?: boolean) => readGrantsTo(owner, viewer, { fresh })],
  ])('never joins a %s read that started before a pull to refresh', async (_name, read) => {
    let answer: (docs: Map<string, unknown>) => void = () => undefined
    query.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
    const before = read()
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(1))
    await read(true)
    expect(query).toHaveBeenCalledTimes(2)
    answer(new Map())
    await before
  })
})
