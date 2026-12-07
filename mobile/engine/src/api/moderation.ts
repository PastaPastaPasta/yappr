import { YAPPR_CONTRACT_ID } from '@/lib/constants'
import { authorDeletesLeaveHoles, type TargetKind } from '@/lib/contract-topology'
import { provenAbsent } from '@/lib/feed/prove-absent'
import { postingOpening, type PostingOpening } from '@/lib/posting-opens'
import { moderationElectionService } from '@/lib/services/moderation-election-service'
import { missingDocumentState, moderationService, moderationServiceFor, type DocumentRemoval } from '@/lib/services/moderation-service'
import { chunk } from '@/lib/services/pagination-utils'
import { assertId, badRequest } from '../writes/handler-kit'

/**
 * When posting opens (the web banner's answer, `lib/posting-opens.ts`):
 * `open` (a team is seated, or the contract is not closed by an interim),
 * `at` (a team can be seated at `atMs`), `soon`, `pending` (no charter has
 * entered the contest, so no date) or `unknown` (the status could not be read
 * well enough to say; show nothing). The host formats the date.
 */
export type PostingOpeningDTO = PostingOpening

/**
 * A post or reply the thread expected and the chain no longer has. `proven`:
 * the hole counts as proved absent (a reply stub, a missing parent). A removed
 * thread root is asked unproven, as web's page stub does, so where authors
 * cannot delete it reads "unavailable" without a record, and where they can
 * it is proved here before it may read as the author's delete. `kind` is
 * omitted when the caller cannot tell a post from a reply (a direct link, as
 * web's detail page): both types' records are read and nothing is proved, so
 * it never reads as the author's delete.
 */
export interface MissingTargetDTO {
  id: string
  kind?: TargetKind
  proven: boolean
}

/**
 * What a missing document's stub may claim (`missingDocumentState`, web
 * `removed-post-stub.tsx`): `removed` by moderators, `deleted` by its author,
 * `failed`, or `unavailable`. `reason`: a removal's, when its record gives one.
 */
export interface MissingStateDTO {
  state: 'removed' | 'deleted' | 'failed' | 'unavailable'
  reason?: string
}

/** Removal records are read 100 ids at a time. */
const REMOVALS_PER_READ = 100

/** Every removal record of `ids`, or `null` when a read failed (then no hole may be called the author's delete). */
async function readRemovals(kind: TargetKind, ids: string[]): Promise<Map<string, DocumentRemoval> | null> {
  try {
    const pages = await Promise.all(chunk(ids, REMOVALS_PER_READ).map(batch => moderationService.readRemovals(kind, batch)))
    return new Map(pages.flatMap(page => [...page]))
  } catch {
    return null
  }
}

const KINDS: TargetKind[] = ['post', 'reply']

async function missingStatesOf(kind: TargetKind | undefined, proven: boolean, ids: string[]): Promise<Array<[string, MissingStateDTO]>> {
  const reads = await Promise.all((kind ? [kind] : KINDS).map(k => readRemovals(k, ids)))
  const recordsRead = reads.every(read => read !== null)
  const removalOf = (id: string) => reads.map(read => read?.get(id)).find(Boolean) ?? null
  const unclaimed = kind && recordsRead && !proven && authorDeletesLeaveHoles()
    ? ids.filter(id => removalOf(id)?.restoredAt !== null)
    : []
  const provedHere = kind && unclaimed.length > 0 ? await provenAbsent(kind, unclaimed) : new Set<string>()
  return ids.map((id) => {
    const removal = removalOf(id)
    const state = missingDocumentState(removal, proven || provedHere.has(id), { recordsRead })
    if (state === 'removed') return [id, removal?.reason ? { state, reason: removal.reason } : { state }]
    return [id, { state: state === 'loadFailed' ? 'failed' : state }]
  })
}

function assertMissingTargets(targets: unknown): asserts targets is MissingTargetDTO[] {
  if (!Array.isArray(targets)) throw badRequest('targets must be an array')
  for (const target of targets as Partial<MissingTargetDTO>[]) {
    if (typeof target !== 'object' || target === null) throw badRequest('each target must be an object')
    assertId(target.id, 'target.id')
    if (target.kind !== undefined && target.kind !== 'post' && target.kind !== 'reply') {
      throw badRequest('target.kind must be "post", "reply" or omitted')
    }
    if (typeof target.proven !== 'boolean') throw badRequest('target.proven must be a boolean')
  }
}

/** The election status is several reads; callers share one answer for this long (as the web banner). */
const SHARE_MS = 60_000

let shared: { at: number; answer: Promise<PostingOpeningDTO> } | null = null

/**
 * One cheap read first (the moderation service's cached team read): an open
 * contract never pays for the election walk. Rejects when a read fails.
 */
async function readOpening(): Promise<PostingOpeningDTO> {
  if (await moderationServiceFor('social').moderatedTypeOpen('post')) return { kind: 'open' }
  return postingOpening(await moderationElectionService.getStatus(YAPPR_CONTRACT_ID), Date.now())
}

export const moderation = {
  /**
   * Whether posting is closed on the social contract and when it opens
   * (`capabilities.postingMayBeClosed` says whether to ask at all). A failed
   * read rejects and is not kept.
   */
  postingOpening(): Promise<PostingOpeningDTO> {
    if (!shared || Date.now() - shared.at >= SHARE_MS) {
      const entry = { at: Date.now(), answer: readOpening() }
      shared = entry
      entry.answer.catch(() => {
        if (shared === entry) shared = null
      })
    }
    return shared.answer
  },

  /**
   * Why each missing post or reply is gone, for its stub: its removal record
   * when there is one, read in batches per document type. A failed read does
   * not reject: it answers what web's stub shows then, which never calls a
   * hole the author's delete.
   */
  async missingStates(targets: MissingTargetDTO[]): Promise<Record<string, MissingStateDTO>> {
    assertMissingTargets(targets)
    const groups = new Map<string, { kind: TargetKind | undefined; proven: boolean; ids: Set<string> }>()
    for (const { id, kind, proven } of targets) {
      const key = `${kind ?? 'any'}:${proven}`
      const group = groups.get(key) ?? { kind, proven, ids: new Set<string>() }
      group.ids.add(id)
      groups.set(key, group)
    }
    const answers = await Promise.all([...groups.values()].map(({ kind, proven, ids }) => missingStatesOf(kind, proven, [...ids])))
    return Object.fromEntries(answers.flat())
  },
}

/** Forgets the shared answer (tests). */
export function forgetPostingOpening(): void {
  shared = null
}
