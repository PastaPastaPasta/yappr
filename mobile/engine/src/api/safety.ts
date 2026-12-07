import { invalidateBlockCache } from '@/lib/caches/block-cache'
import { TtlMap } from '@/lib/caches/ttl-map'
import { YAPPR_CONTRACT_ID } from '@/lib/constants'
import { blocksContractId, contractTakesReports, profilesAreReportable, reportShape } from '@/lib/contract-topology'
import { isReportGoneError, isReportResolvedError, reportCanBeWithdrawn, reportInputProblem, withdrawFailureMessage, type ReportStatus } from '@/lib/reports'
import { blockService, type BlockWriteResult } from '@/lib/services/block-service'
import { followService } from '@/lib/services/follow-service'
import { moderationService } from '@/lib/services/moderation-service'
import { reportService } from '@/lib/services/report-service'
import type { Post } from '@/lib/types'
import { privatePostOf } from '../dto/private-content'
import { loadPostProved } from './posts'
import type { WriteNotice } from '../writes/types'
import { RpcError } from '../protocol/envelope'
import { assertAtMost, badRequest, loadUserSummaries, notSupported, readFailure, requireViewer } from '../dto/hydrate'
import { pageOfList } from '../dto/paging'
import { assertId, assertReportTarget, characters, relationProbe, signer, socialDoc, ticketIdentity, ticketReportTarget } from '../writes/handler-kit'
import { createdDocument, fromTransitionResult } from '../writes/lib-results'
import { ownBlockExists } from '../writes/strict-reads'
import { ownBlocks, type OwnBlock } from './own-blocks'
import { NotSentError, type TicketStore } from '../writes/tickets'
import type { ReportTargetRef, WriteTicket } from '../writes/types'
import type { BlockListChoiceDTO, BlockSourceDTO, Page, UserSummaryDTO } from './dto'

/** `block.message` (`blockService.blockUser` keeps the first 280). */
const BLOCK_MESSAGE_MAX = 280
/** `components/settings/blocked-users.tsx` reads the list whole; the engine pages it. */
const BLOCKED_PAGE = 30

/** `use-block.ts`: an unblock that leaves the user blocked by a followed block list. */
const STILL_BLOCKED_BY_LIST = 'A block list you follow still blocks this user. Manage block lists in Settings.'

export interface BlockedUserDTO extends UserSummaryDTO {
  /** The public reason the viewer gave when blocking, if any. */
  message: string | null
}

/** The viewer's own report on a target (`reportService.getOwnReport`). */
export interface OwnReportDTO {
  id: string
  reason: number
  note: string | null
  createdAt: Date
  /** v10: how the moderators resolved it; `null` while open (and always on v9). */
  status: ReportStatus | null
  resolution: string | null
  moderatedAt: Date | null
  /**
   * Whether the viewer may still withdraw it: false on v14 once the
   * moderators resolved it (the network refuses that delete, paid), so the
   * UI offers no Withdraw. Always true before v14.
   */
  withdrawable: boolean
}

interface BlockArgs {
  targetId: string
  message?: string
}
interface BlockListFollowArgs { targetId: string }
/** `blockService.followUserBlocks`' refusal at its cap (`MAX_BLOCK_FOLLOWS`). */
const BLOCK_LIST_CAP = /^Maximum \d+ block follows reached$/

interface ReportArgs {
  target: ReportTargetRef
  reason: number
  note?: string
  /** The target is a private post or reply (`PostDTO.encrypted`): its report carries the moderators' box. */
  encrypted?: boolean
}

interface WithdrawReportArgs {
  reportId: string
}

const blockLists = new TtlMap<string, OwnBlock[]>(60_000)

/**
 * A block or unblock lib stopped before sending anything, because reading
 * the viewer's block on the account failed: a read failure, so the write is
 * failed and may be tried again, never confirmed or "may have landed".
 */
function throwIfSentNothing(result: BlockWriteResult): void {
  if (!result.success && result.lookupFailed) throw new NotSentError(readFailure(new Error(result.error)))
}

/**
 * Whether `docType` can be written now: false while the registered contract's
 * interim is `notYetUsable` (mainnet v13) and no team is seated, as web's
 * `useModeratedTypeOpen` reads it. A failed read rejects.
 */
async function moderatedTypeOpen(docType: string): Promise<boolean> {
  try {
    return await moderationService.moderatedTypeOpen(docType)
  } catch (error) {
    throw readFailure(error)
  }
}

/**
 * Blocks and reports (`hooks/use-block.ts`, `components/settings/blocked-users.tsx`,
 * `components/moderation/report-post-modal.tsx`). The NSFW and media gates
 * run in RN; following other users' block lists is post-1.0.
 */
/**
 * The moderators' box for a report of a private post or reply (web
 * `ReportPostModal.sealForModerators`): the content's key, sealed to the
 * moderation team, so they can read what was reported. Null where reports
 * carry no box. Filed without one when no key or no moderator can take it,
 * as web does, with a notice saying so. A failed read of the post or the
 * team throws before anything is sent: a private post's report never goes
 * out boxless because a read failed.
 */
async function reportBoxFor(reporterId: string, targetId: string): Promise<{ box?: Uint8Array; notice?: WriteNotice } | null> {
  if (reportShape().boxMaxBytes === null) return null
  const notSent = (error: unknown): never => {
    throw new NotSentError(error)
  }
  const post = privatePostOf(targetId) ?? (await loadPostProved(targetId).catch(notSent))
  if (!post) throw new NotSentError(new RpcError('This post is gone, so there is nothing to report.', 'TARGET_GONE'))
  if (post.encryptedContent === undefined) return null
  const { buildReportBox } = await import('@/lib/services/report-box-service')
  const outcome = await buildReportBox(reporterId, post as Post).catch(notSent)
  switch (outcome.kind) {
    case 'sealed': return { box: outcome.box }
    case 'no-key': return { notice: 'unsealed-no-key' }
    case 'no-recipients': return { notice: 'unsealed-no-moderators' }
    default: return null
  }
}

export function createSafetyModule(tickets: TicketStore) {
  /** The viewer's own block on the ticket's account; `getBlockProvenance` rejects when that list cannot be read. */
  // The block document itself: lib's block status answers from a cache its own write fills, even unconfirmed.
  const ownBlock = (expected: boolean) => relationProbe<BlockArgs>(({ viewer, ticket }) => ownBlockExists(viewer, ticketIdentity(ticket)), expected)

  // A settled block or unblock may have changed the viewer's list (an unblock that ends
  // STILL_BLOCKED did delete the own block): drop it, so the next page read (any cursor) re-reads it.
  tickets.observe(ticket => {
    if ((ticket.op === 'block' || ticket.op === 'unblock') && ticket.identityId && ticket.state !== 'pending') {
      blockLists.delete(ticket.identityId)
    }
    // A block-list change confirmed by its call or by a later check: lib drops its cache (followed
    // lists, merged filter) only when its own call succeeded, so block status would answer from the old lists.
    if ((ticket.op === 'block-list.follow' || ticket.op === 'block-list.unfollow') && ticket.identityId && ticket.state === 'confirmed') {
      invalidateBlockCache(ticket.identityId)
    }
  })

  tickets.register<BlockArgs>('block', {
    persistArgs: true,
    async run({ targetId, message }, ctx) {
      const result = await blockService.blockUser(signer(ctx), targetId, message)
      throwIfSentNothing(result)
      // v13: the block lands in the blocks contract (blockUser refuses when there is none).
      return fromTransitionResult(result, createdDocument(result, blocksContractId() ?? YAPPR_CONTRACT_ID, 'block'))
    },
    probe: ownBlock(true),
  })
  tickets.register<BlockArgs>('unblock', {
    persistArgs: true,
    async run({ targetId }, ctx) {
      const viewer = signer(ctx)
      const result = await blockService.unblockUser(viewer, targetId)
      throwIfSentNothing(result)
      if (!result.success) return fromTransitionResult(result)
      // Only the viewer's own block can be deleted: a followed block list keeps blocking (use-block.ts).
      const after = await blockService.getBlockProvenance(targetId, viewer).catch(() => null)
      if (after?.isBlocked) return { state: 'failed', error: new RpcError(STILL_BLOCKED_BY_LIST, 'STILL_BLOCKED') }
      return fromTransitionResult(result)
    },
    probe: ownBlock(false),
  })
  for (const follow of [true, false]) {
    tickets.register<BlockListFollowArgs>(follow ? 'block-list.follow' : 'block-list.unfollow', {
      persistArgs: true,
      async run({ targetId }, ctx) {
        const viewer = signer(ctx)
        const result = follow ? await blockService.followUserBlocks(viewer, targetId) : await blockService.unfollowUserBlocks(viewer, targetId)
        // lib's one refusal before it sends anything that the user can act on: the list cap.
        if (!result.success && result.error && BLOCK_LIST_CAP.test(result.error)) {
          return { state: 'failed', error: new RpcError('You can use up to 100 block lists. Stop using one first.', 'BAD_REQUEST') }
        }
        return fromTransitionResult(result)
      },
      probe: relationProbe<BlockListFollowArgs>(
        async ({ viewer, ticket }) => (await blockService.getBlockFollow(viewer))?.followedUserIds.includes(ticketIdentity(ticket)) ?? false,
        follow,
      ),
    })
  }
  tickets.register<ReportArgs>('report', {
    persistArgs: true,
    async run({ target, reason, note, encrypted }, ctx) {
      const reporter = signer(ctx)
      const sealed = encrypted === true ? await reportBoxFor(reporter, target.id) : null
      const result = await reportService.fileReport(reporter, {
        kind: target.kind, targetId: target.id, targetOwnerId: target.ownerId, reason, note, ...(sealed?.box ? { box: sealed.box } : {}),
      })
      const settled = fromTransitionResult(result, createdDocument(result, YAPPR_CONTRACT_ID, 'report'))
      return sealed?.notice && settled.state !== 'failed' ? { ...settled, notice: sealed.notice } : settled
    },
    // getOwnReport throws on a failed read, so a missing report is a proved absence.
    probe: relationProbe(async ({ viewer, ticket }) => {
      const target = ticketReportTarget(ticket)
      return (await reportService.getOwnReport(viewer, target.kind, target.id)) !== null
    }, true),
  })

  tickets.register<WithdrawReportArgs>('report.withdraw', {
    persistArgs: true,
    async run({ reportId }, ctx) {
      const result = await reportService.withdrawReport(signer(ctx), reportId)
      // 40101: a moderator dismissed it (v9), or it was withdrawn from another device. Web says so.
      if (!result.success && isReportGoneError(result.error)) {
        return { state: 'failed', error: new RpcError(withdrawFailureMessage(result.error), 'REPORT_GONE') }
      }
      // v14: resolved since the sheet read it (refused before signing, or a paid 40147).
      if (!result.success && isReportResolvedError(result.error)) {
        return { state: 'failed', error: new RpcError(withdrawFailureMessage(result.error), 'REPORT_RESOLVED') }
      }
      return fromTransitionResult(result)
    },
    // The default probe: the report proved absent (its `delete` document).
  })

  function submitBlock(op: 'block' | 'unblock', targetId: string, message?: string): WriteTicket {
    assertId(targetId, 'targetId')
    if (requireViewer(op === 'block' ? 'Blocking' : 'Unblocking') === targetId) throw badRequest('You cannot block yourself')
    if (message !== undefined && typeof message !== 'string') throw badRequest('message must be a string')
    const trimmed = message?.trim()
    if (trimmed && characters(trimmed) > BLOCK_MESSAGE_MAX) throw badRequest(`Keep the message to ${BLOCK_MESSAGE_MAX} characters`)
    return tickets.submit<BlockArgs>({ op, args: { targetId, ...(trimmed ? { message: trimmed } : {}) }, target: { identityId: targetId } })
  }

  return {
    /** Block an account, with an optional public message (at most 280 characters). */
    block: async (targetId: string, options?: { message?: string } | null): Promise<WriteTicket> => submitBlock('block', targetId, options?.message),

    /**
     * Delete the viewer's own block. Fails with `STILL_BLOCKED` when a block
     * list the viewer follows (set up on web) still blocks the account, as web does.
     */
    unblock: async (targetId: string): Promise<WriteTicket> => submitBlock('unblock', targetId),

    /**
     * Every account the viewer blocked, as the web settings page lists them,
     * 30 a page, each with the message given. Rejects when the list cannot be
     * read (never an empty list). A block or unblock that settles drops the
     * list held for paging, so no page is stale.
     */
    async blocked(cursor?: string | null): Promise<Page<BlockedUserDTO>> {
      const viewer = requireViewer('The blocked list')
      return pageOfList({
        kind: 'blocked',
        key: viewer,
        cursor,
        size: BLOCKED_PAGE,
        cache: blockLists,
        load: () => ownBlocks(viewer),
        hydrate: async (slice) => {
          const users = await loadUserSummaries(slice.map(block => block.blockedId))
          return slice.flatMap(block => {
            const user = users.get(block.blockedId)
            return user ? [{ ...user, message: block.message || null }] : []
          })
        },
      })
    },

    /**
     * Whether the viewer blocks each of up to 100 accounts (own blocks and
     * followed lists; `checkBlockedBatch`). `blockedBy` tells the two apart.
     */
    async isBlocked(ids: string[]): Promise<Record<string, boolean>> {
      assertAtMost(ids, 100, 'ids')
      const blocked = await blockService.checkBlockedBatch(requireViewer('Block status'), ids)
      return Object.fromEntries(ids.map(id => [id, blocked.get(id) === true]))
    },

    /**
     * Where each of up to 100 accounts' block comes from
     * (`getBlockSourcesBatch`): `'self'` (the viewer's own block, which
     * `unblock` deletes; it wins when both apply), `'list'` (only a block list
     * the viewer follows: `unblock` cannot lift it), or `null` (not blocked).
     */
    async blockedBy(ids: string[]): Promise<Record<string, BlockSourceDTO | null>> {
      assertAtMost(ids, 100, 'ids')
      const sources = await blockService.getBlockSourcesBatch(requireViewer('Block status'), ids)
      return Object.fromEntries(ids.map(id => {
        const source = sources.get(id)
        return [id, source === 'own' ? 'self' : source === 'inherited' ? 'list' : null]
      }))
    },

    /**
     * Report a post, a reply or (`capabilities.profileReports`, v13 `about: 1`)
     * a profile to the contract's moderators. A profile target names the
     * reported identity as both `id` and `ownerId`, and carries no box. `reason` is a code
     * from `lib/reports.ts` `REPORT_REASONS` up to `capabilities.reportReasonMax`
     * (0–8, and 9 on v13); "something else" (8) needs a note, and a note is at
     * most 500 characters. One report per reporter and target: a second fails
     * `DUPLICATE`, so read `ownReport` first, as web's dialog does. On v13 a
     * report pays `capabilities.reportFeeCredits` to the moderators. The engine
     * seals the moderators' box for a private target (`options.encrypted`). Gated by
     * `capabilities.reports`.
     */
    async report(target: ReportTargetRef, reason: number, note?: string, options: { encrypted?: boolean } = {}): Promise<WriteTicket> {
      assertReportTarget(target)
      const viewer = requireViewer('Reporting')
      if (!contractTakesReports()) throw notSupported('Reporting')
      const profile = target.kind === 'profile'
      if (profile && !profilesAreReportable()) throw notSupported('Reporting a profile')
      if (note !== undefined && typeof note !== 'string') throw badRequest('note must be a string')
      const problem = reportInputProblem(Number.isInteger(reason) ? reason : null, note ?? '')
      if (problem) throw badRequest(problem)
      // Consensus refuses a report naming the reporter as the target's author (10419).
      if (target.ownerId === viewer) throw badRequest(profile ? 'You cannot report yourself' : 'You cannot report your own post')
      const trimmed = note?.trim()
      const encrypted = !profile && options?.encrypted === true
      return tickets.submit<ReportArgs>({ op: 'report', args: { target, reason, ...(trimmed ? { note: trimmed } : {}), ...(encrypted ? { encrypted } : {}) }, target })
    },

    /**
     * Withdraw the viewer's own report (`ownReport().id`) on a target: the
     * reporter deletes it (`reportService.withdrawReport`), and the
     * moderators never see it again. A report that is already gone fails
     * `REPORT_GONE`, with web's message. On v14 only an unresolved report can
     * be withdrawn (`ownReport().withdrawable`): one resolved meanwhile fails
     * `REPORT_RESOLVED`, with web's message. Gated by `capabilities.reports`.
     */
    async withdrawReport(target: ReportTargetRef, reportId: string): Promise<WriteTicket> {
      assertReportTarget(target)
      assertId(reportId, 'reportId')
      requireViewer('Withdrawing a report')
      if (!contractTakesReports()) throw notSupported('Withdrawing a report')
      return tickets.submit<WithdrawReportArgs>({
        op: 'report.withdraw',
        args: { reportId },
        target,
        documents: [socialDoc('report', reportId, 'delete')],
      })
    },

    /**
     * How many accounts' block lists the viewer follows (set up on web), so
     * the Blocked list mentions them only to someone who follows any.
     * Rejects when it cannot be read.
     */
    async followedBlockLists(): Promise<number> {
      const viewer = requireViewer('Block lists')
      try {
        return (await blockService.getBlockFollow(viewer))?.followedUserIds.length ?? 0
      } catch (error) {
        throw readFailure(error)
      }
    },

    /**
     * Web's Settings → Block lists: everyone the viewer follows, and anyone
     * whose list they still follow after unfollowing them, each with whether
     * its block list is followed. Rejects when either list can't be read
     * (never "following none").
     */
    async blockListChoices(): Promise<BlockListChoiceDTO[]> {
      const viewer = requireViewer('Block lists')
      const [follows, blockFollow] = await Promise.all([
        followService.getFollowing(viewer, { throwOnError: true }),
        blockService.getBlockFollow(viewer),
      ]).catch((error: unknown) => {
        throw readFailure(error)
      })
      const following = follows.map(follow => follow.followingId)
      const listed = new Set(blockFollow?.followedUserIds ?? [])
      const ids = [...new Set([...listed, ...following])].filter(id => id && id !== viewer)
      const users = await loadUserSummaries(ids, { viewerFollows: false })
      return ids.flatMap(id => {
        const user = users.get(id)
        return user ? [{ ...user, listFollowed: listed.has(id) }] : []
      })
    },

    /** Follow (or stop following) `targetId`'s block list: whoever they block is hidden from the viewer too. */
    async setBlockListFollowed(targetId: string, follow: boolean): Promise<WriteTicket> {
      assertId(targetId, 'targetId')
      const viewer = requireViewer('Block lists')
      if (follow && viewer === targetId) throw badRequest('You cannot follow your own blocks')
      return tickets.submit<BlockListFollowArgs>({
        op: follow ? 'block-list.follow' : 'block-list.unfollow', args: { targetId }, target: { identityId: targetId },
      })
    },

    /**
     * Whether a report can be filed now. False where the contract takes no
     * reports, and where it refuses them until an elected moderation team is
     * seated (a `notYetUsable` interim, `MODERATION_NOT_SEATED`) and none is,
     * so the sheet offers email before the form instead of after it. Every
     * other contract answers without a read. Rejects when the team cannot be read.
     */
    async reportsOpen(): Promise<boolean> {
      if (!contractTakesReports()) return false
      return moderatedTypeOpen('report')
    },

    /**
     * Whether posts and replies can be written now: false while the contract
     * refuses them until its first elected moderation team is seated (a
     * `notYetUsable` interim, mainnet v13), when RN shows "posting opens when
     * moderators are elected" instead of the composer. Every other contract
     * answers without a read. Rejects when the team cannot be read.
     */
    async postingOpen(): Promise<boolean> {
      return moderatedTypeOpen('post')
    },

    /** The viewer's own report on a target, or `null`. Rejects when it cannot be read, so the UI never offers a second (paid) report. */
    async ownReport(target: ReportTargetRef): Promise<OwnReportDTO | null> {
      assertReportTarget(target)
      const viewer = requireViewer('Your report')
      if (!contractTakesReports()) return null
      const report = await reportService.getOwnReport(viewer, target.kind, target.id)
      if (!report) return null
      return {
        id: report.id,
        reason: report.reason,
        note: report.note,
        createdAt: new Date(report.createdAt),
        status: report.status,
        resolution: report.resolution,
        moderatedAt: report.moderatedAt === null ? null : new Date(report.moderatedAt),
        withdrawable: reportCanBeWithdrawn(report),
      }
    },
  }
}
