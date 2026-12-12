import { TtlMap } from '@/lib/caches/ttl-map'
import { YAPPR_CONTRACT_ID } from '@/lib/constants'
import { dpnsService } from '@/lib/services/dpns-service'
import { followService } from '@/lib/services/follow-service'
import { assertAtMost, loadUserSummaries, readFailure, requireViewer } from '../dto/hydrate'
import { pageOfList } from '../dto/paging'
import { assertId, badRequest, relationProbe, signer, ticketIdentity } from '../writes/handler-kit'
import { createdDocument, fromTransitionResult } from '../writes/lib-results'
import type { TicketStore } from '../writes/tickets'
import type { WriteTicket } from '../writes/types'
import type { Page, UserSummaryDTO } from './dto'

/** Lists are read whole (every id) on web as here; both page the hydration. */
const CONNECTIONS_PAGE = 30

const connectionIds = new TtlMap<string, string[]>(60_000)

/**
 * One page of a followers or following list, as
 * `components/profile/connection-list-page.tsx` builds it: each user's
 * primary name, profile and follower/following counts, and, signed in,
 * whether the viewer follows them. A failed list read rejects.
 */
function connections(kind: 'followers' | 'following', id: string, cursor: string | null | undefined): Promise<Page<UserSummaryDTO>> {
  return pageOfList({
    kind,
    // Per list: both tabs of one profile stay mounted and page independently.
    key: `${kind}:${id}`,
    cursor,
    size: CONNECTIONS_PAGE,
    cache: connectionIds,
    load: async () => kind === 'following'
      ? (await followService.getFollowing(id, { throwOnError: true })).map(follow => follow.followingId).filter(Boolean)
      : (await followService.getFollowers(id, { throwOnError: true })).map(follow => follow.$ownerId).filter(Boolean),
    hydrate: async (ids) => {
      const names = await dpnsService.getAllUsernamesSortedBatch(ids)
      const usernames = new Map(ids.map(userId => [userId, names.get(userId)?.[0] ?? null]))
      const users = await loadUserSummaries(ids, { counts: true, usernames })
      return ids.flatMap(userId => users.get(userId) ?? [])
    },
  })
}

export const graph = {
  async followers(id: string, cursor?: string | null): Promise<Page<UserSummaryDTO>> {
    return connections('followers', id, cursor)
  },

  async following(id: string, cursor?: string | null): Promise<Page<UserSummaryDTO>> {
    return connections('following', id, cursor)
  },

  /**
   * Whether the signed-in viewer follows each of up to 100 identities (`getFollowStatusBatch`).
   * lib answers a failed read with no entries; that rejects, never "not following".
   */
  async status(ids: string[]): Promise<Record<string, boolean>> {
    assertAtMost(ids, 100, 'ids')
    const status = await followService.getFollowStatusBatch(ids, requireViewer('Follow status'))
    if (ids.some(id => !status.has(id))) throw readFailure(new Error('Follow status could not be read'))
    return Object.fromEntries(ids.map(id => [id, status.get(id) === true]))
  },
}

interface FollowArgs {
  targetId: string
}

/**
 * Follow and unfollow (`hooks/use-follow.ts`), one ticket each. `check`
 * reads the viewer's following list strictly (a failed read proves nothing).
 */
export function createGraphWrites(tickets: TicketStore) {
  const follows = (expected: boolean) => relationProbe<FollowArgs>(async ({ viewer, ticket }) => {
    const targetId = ticketIdentity(ticket)
    return (await followService.getFollowing(viewer, { throwOnError: true })).some(follow => follow.followingId === targetId)
  }, expected)

  tickets.register<FollowArgs>('follow', {
    persistArgs: true,
    async run({ targetId }, ctx) {
      const result = await followService.followUser(signer(ctx), targetId)
      return fromTransitionResult(result, createdDocument(result, YAPPR_CONTRACT_ID, 'follow'))
    },
    probe: follows(true),
  })
  tickets.register<FollowArgs>('unfollow', {
    persistArgs: true,
    async run({ targetId }, ctx) {
      return fromTransitionResult(await followService.unfollowUser(signer(ctx), targetId))
    },
    probe: follows(false),
  })

  function submit(op: 'follow' | 'unfollow', targetId: string): WriteTicket {
    assertId(targetId, 'targetId')
    // followUser refuses a self-follow before broadcasting (v9 consensus would too).
    if (requireViewer('Following') === targetId) throw badRequest('You cannot follow yourself')
    return tickets.submit<FollowArgs>({ op, args: { targetId }, target: { identityId: targetId } })
  }

  return {
    follow: async (targetId: string): Promise<WriteTicket> => submit('follow', targetId),
    unfollow: async (targetId: string): Promise<WriteTicket> => submit('unfollow', targetId),
  }
}
