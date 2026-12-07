import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  moderatedTypeOpen: vi.fn(),
  getStatus: vi.fn(),
  readRemovals: vi.fn(),
  provenAbsent: vi.fn(),
  authorsDelete: true,
}))

vi.mock('@/lib/contract-topology', async (load) => ({
  ...await load<object>(),
  authorDeletesLeaveHoles: () => m.authorsDelete,
  moderatorsCannotDelete: () => false,
}))
vi.mock('@/lib/feed/prove-absent', () => ({ provenAbsent: m.provenAbsent }))
vi.mock('@/lib/services/moderation-service', async (load) => ({
  ...await load<object>(),
  moderationServiceFor: () => ({ moderatedTypeOpen: m.moderatedTypeOpen }),
  moderationService: { readRemovals: m.readRemovals },
}))
vi.mock('@/lib/services/moderation-election-service', async (load) => ({
  ...await load<object>(),
  moderationElectionService: { getStatus: m.getStatus },
}))

const { moderation, forgetPostingOpening } = await import('../../src/api/moderation')
const { platformInfo } = await import('../../src/dto/capabilities')
const { missingStatesDTO, validate } = await import('../../src/dto/validate')

const status = (overrides: Record<string, unknown> = {}) => ({
  declaration: { interim: 'notYetUsable' },
  seated: null,
  contest: null,
  failures: [],
  ...overrides,
})

beforeEach(() => {
  vi.clearAllMocks()
  forgetPostingOpening()
  m.authorsDelete = true
})

describe('moderation.postingOpening', () => {
  it('is open without the election walk when the type is open (a team is seated)', async () => {
    m.moderatedTypeOpen.mockResolvedValue(true)
    expect(await moderation.postingOpening()).toEqual({ kind: 'open' })
    expect(m.moderatedTypeOpen).toHaveBeenCalledWith('post')
    expect(m.getStatus).not.toHaveBeenCalled()
  })

  it('gives the contest\'s end as the date posting opens', async () => {
    m.moderatedTypeOpen.mockResolvedValue(false)
    const end = Date.now() + 3_600_000
    m.getStatus.mockResolvedValue(status({ contest: { winner: null, endsAtMs: end } }))
    expect(await moderation.postingOpening()).toEqual({ kind: 'at', atMs: end })
  })

  it('says soon once the contest is decided, pending with no charter, unknown when the seat could not be read', async () => {
    m.moderatedTypeOpen.mockResolvedValue(false)
    m.getStatus.mockResolvedValueOnce(status({ contest: { winner: {}, endsAtMs: null } }))
    expect(await moderation.postingOpening()).toEqual({ kind: 'soon' })
    forgetPostingOpening()
    m.getStatus.mockResolvedValueOnce(status())
    expect(await moderation.postingOpening()).toEqual({ kind: 'pending' })
    forgetPostingOpening()
    m.getStatus.mockResolvedValueOnce(status({ failures: ['seatedTeam'] }))
    expect(await moderation.postingOpening()).toEqual({ kind: 'unknown' })
  })

  it('shares one answer for a minute, and does not keep a failure', async () => {
    m.moderatedTypeOpen.mockResolvedValue(false)
    m.getStatus.mockResolvedValue(status())
    await moderation.postingOpening()
    await moderation.postingOpening()
    expect(m.getStatus).toHaveBeenCalledTimes(1)

    forgetPostingOpening()
    m.moderatedTypeOpen.mockRejectedValueOnce(new Error('offline'))
    await expect(moderation.postingOpening()).rejects.toThrow('offline')
    await expect(moderation.postingOpening()).resolves.toEqual({ kind: 'pending' })
  })
})

const A = '1'.repeat(43)
const B = '2'.repeat(43)
const C = '3'.repeat(43)
const removal = (documentId: string, overrides: Record<string, unknown> = {}) => ({
  documentId, documentOwnerId: C, moderatorId: C, reason: 'Spam', removedAt: 1, documentHash: 'ab', restoredAt: null, restoredBy: null, kept: {},
  ...overrides,
})
const removals = (...entries: ReturnType<typeof removal>[]) => new Map(entries.map(entry => [entry.documentId, entry]))

describe('moderation.missingStates', () => {
  it('names a moderator removal with its reason, and a proven hole with no record the author\'s delete', async () => {
    m.readRemovals.mockResolvedValue(removals(removal(A)))
    const states = await moderation.missingStates([{ id: A, kind: 'reply', proven: true }, { id: B, kind: 'reply', proven: true }])
    expect(states).toEqual({ [A]: { state: 'removed', reason: 'Spam' }, [B]: { state: 'deleted' } })
    expect(m.readRemovals).toHaveBeenCalledTimes(1)
    expect(m.readRemovals).toHaveBeenCalledWith('reply', [A, B])
    expect(m.provenAbsent).not.toHaveBeenCalled()
    expect(validate(missingStatesDTO, states)).toEqual([])
  })

  it('leaves out an empty reason', async () => {
    m.readRemovals.mockResolvedValue(removals(removal(A, { reason: '' })))
    expect(await moderation.missingStates([{ id: A, kind: 'reply', proven: true }])).toEqual({ [A]: { state: 'removed' } })
  })

  it('never claims the author\'s delete when the record read fails', async () => {
    m.readRemovals.mockRejectedValue(new Error('offline'))
    const states = await moderation.missingStates([{ id: A, kind: 'reply', proven: true }, { id: B, kind: 'post', proven: false }])
    expect(states).toEqual({ [A]: { state: 'unavailable' }, [B]: { state: 'unavailable' } })
    expect(m.provenAbsent).not.toHaveBeenCalled()
  })

  it('keeps one group\'s answer when another group\'s removal read fails in the same call', async () => {
    m.readRemovals.mockImplementation(async (kind: string) => {
      if (kind === 'post') throw new Error('offline')
      return removals(removal(A))
    })
    expect(await moderation.missingStates([
      { id: A, kind: 'reply', proven: true },
      { id: B, kind: 'reply', proven: true },
      { id: C, kind: 'post', proven: true },
    ])).toEqual({ [A]: { state: 'removed', reason: 'Spam' }, [B]: { state: 'deleted' }, [C]: { state: 'unavailable' } })
  })

  it('proves an unproven hole absent before calling it the author\'s delete, as web\'s root stub does', async () => {
    m.readRemovals.mockResolvedValue(new Map())
    m.provenAbsent.mockResolvedValueOnce(new Set([A]))
    expect(await moderation.missingStates([{ id: A, kind: 'post', proven: false }])).toEqual({ [A]: { state: 'deleted' } })
    expect(m.provenAbsent).toHaveBeenCalledWith('post', [A])

    m.provenAbsent.mockResolvedValueOnce(new Set())
    expect(await moderation.missingStates([{ id: A, kind: 'post', proven: false }])).toEqual({ [A]: { state: 'unavailable' } })
  })

  it('skips the proof for a standing record, and keeps a restored one from claiming a takedown', async () => {
    m.readRemovals.mockResolvedValue(removals(removal(A), removal(B, { restoredAt: 2, restoredBy: C })))
    m.provenAbsent.mockResolvedValue(new Set())
    expect(await moderation.missingStates([{ id: A, kind: 'post', proven: false }, { id: B, kind: 'post', proven: false }]))
      .toEqual({ [A]: { state: 'removed', reason: 'Spam' }, [B]: { state: 'failed' } })
    expect(m.provenAbsent).toHaveBeenCalledWith('post', [B])
  })

  it('where authors cannot delete (v9), an unproven hole with no record stays unavailable', async () => {
    m.authorsDelete = false
    m.readRemovals.mockResolvedValue(new Map())
    expect(await moderation.missingStates([{ id: A, kind: 'post', proven: false }, { id: B, kind: 'reply', proven: true }]))
      .toEqual({ [A]: { state: 'unavailable' }, [B]: { state: 'removed' } })
    expect(m.provenAbsent).not.toHaveBeenCalled()
  })

  it('reads each document type once, a hundred ids at a time', async () => {
    m.readRemovals.mockResolvedValue(new Map())
    const digits = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
    const ids = Array.from({ length: 101 }, (_, index) => `${digits[Math.floor(index / 58)]}${digits[index % 58]}${'4'.repeat(41)}`)
    await moderation.missingStates([...ids.map(id => ({ id, kind: 'reply' as const, proven: true })), { id: A, kind: 'post', proven: true }])
    expect(m.readRemovals.mock.calls.map(([kind, batch]) => [kind, batch.length])).toEqual([['reply', 100], ['reply', 1], ['post', 1]])
  })

  it('reads both types for a target of unknown kind, and never proves it the author\'s delete', async () => {
    m.readRemovals.mockImplementation(async (kind: string) => (kind === 'reply' ? removals(removal(A)) : new Map()))
    expect(await moderation.missingStates([{ id: A, proven: false }, { id: B, proven: false }]))
      .toEqual({ [A]: { state: 'removed', reason: 'Spam' }, [B]: { state: 'unavailable' } })
    expect(m.readRemovals.mock.calls).toEqual([['post', [A, B]], ['reply', [A, B]]])
    expect(m.provenAbsent).not.toHaveBeenCalled()
  })

  it('still names a takedown of unknown kind when the other type\'s read fails', async () => {
    m.readRemovals.mockImplementation(async (kind: string) => {
      if (kind === 'reply') throw new Error('offline')
      return removals(removal(A))
    })
    expect(await moderation.missingStates([{ id: A, proven: false }, { id: B, proven: false }]))
      .toEqual({ [A]: { state: 'removed', reason: 'Spam' }, [B]: { state: 'unavailable' } })
  })

  it('rejects a malformed target', async () => {
    await expect(moderation.missingStates([{ id: 'nope', kind: 'reply', proven: true }])).rejects.toThrow('base58')
    await expect(moderation.missingStates([{ id: A, kind: 'blog' as 'post', proven: true }])).rejects.toThrow('kind')
  })
})

describe('capabilities for moderation', () => {
  it('reports whether posting may be closed by an interim, and whether moderators hide', () => {
    const { capabilities } = platformInfo()
    expect(typeof capabilities.postingMayBeClosed).toBe('boolean')
    expect(typeof capabilities.moderatorsHide).toBe('boolean')
    expect(typeof capabilities.storefrontModeratorsHide).toBe('boolean')
  })
})
