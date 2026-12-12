import type { PreloadedEnrichment } from '@/hooks/use-progressive-enrichment'
import { extractErrorMessage, isRateLimitedError, isTimeoutError } from '@/lib/error-utils'
import { withoutHiddenTombstones } from '@/lib/feed/hidden-tombstones'
import { isBareRepost, repostedAuthorIdOf } from '@/lib/feed/quote-reposts'
import { attachQuotedPosts, forgetQuotedPosts } from '@/lib/feed/resolve-quoted-posts'
import { quoteTargetOf } from '@/lib/feed/quote-targets'
import { blockService } from '@/lib/services/block-service'
import { charterReasonText } from '@/lib/services/charter-reasons'
import { dpnsService } from '@/lib/services/dpns-service'
import { followService } from '@/lib/services/follow-service'
import { loadIdentityBatch } from '@/lib/services/identity-batch'
import { postService } from '@/lib/services/post-service'
import { replyService } from '@/lib/services/reply-service'
import { getCurrentUserId } from '@/lib/services/sdk-helpers'
import { unifiedProfileService } from '@/lib/services/unified-profile-service'
import { filterHiddenSensitive } from '@/lib/sensitive-content'
import { useSettingsStore } from '@/lib/store'
import { getPrimaryUsername } from '@/lib/utils/username'
import type { Post } from '@/lib/types'
import { RpcError } from '../protocol/envelope'
import type { ModeratedContractKey } from '@/lib/moderated-contracts'
import {
  avatarFromField, toPostDTO, toUserSummaryDTO,
  type AvatarDTO, type ModerationDTO, type PostDTO, type UserSummaryDTO,
} from '../api/dto'

/**
 * The steps every read shares on its way from lib's `Post`s to DTOs: the
 * enrichment, the viewer filters web applies to browsing lists, avatars and
 * user rows.
 */

export const viewerId = (): string | null => getCurrentUserId()

export function requireViewer(what: string): string {
  const viewer = viewerId()
  if (!viewer) throw new RpcError(`${what} needs a signed-in account`, 'NOT_SIGNED_IN')
  return viewer
}

/** `BAD_REQUEST` beyond `max` entries (the batch reads' cap, Drive's `in` limit). */
export function assertAtMost(list: readonly unknown[], max: number, what: string): void {
  if (list.length > max) throw new RpcError(`At most ${max} ${what}`, 'BAD_REQUEST')
}

export function notSupported(what: string): RpcError {
  return new RpcError(`${what} is not available on this contract topology`, 'NOT_SUPPORTED')
}

export function badRequest(message: string): RpcError {
  return new RpcError(message, 'BAD_REQUEST')
}

/**
 * A read that failed, as the host sees it: `RATE_LIMITED`, `TIMEOUT` or else
 * `NETWORK`, with the original message (a stale-quorum failure must keep its
 * text for `retryReadsOnStaleQuorum`). An `RpcError` passes through.
 */
export function readFailure(error: unknown): RpcError {
  if (error instanceof RpcError) return error
  const code = isRateLimitedError(error) ? 'RATE_LIMITED' : isTimeoutError(error) ? 'TIMEOUT' : 'NETWORK'
  return Object.assign(new RpcError(extractErrorMessage(error), code), { cause: error })
}

/** Base58 of 32 bytes: 43 or 44 characters. */
const IDENTITY_ID = /^[1-9A-HJ-NP-Za-km-z]{43,44}$/

export const isIdentityId = (value: unknown): value is string => typeof value === 'string' && IDENTITY_ID.test(value)

/**
 * Timeline documents arrive with "Unknown User" placeholders (`hasDpns:
 * false`). Reset them to lib's loading shape (`withLoadingAuthor`), so a
 * failed enrichment reads as unresolved rather than as a name.
 */
export function withLoadingAuthor(post: Post): Post {
  return { ...post, author: { ...post.author, username: '', displayName: '', avatar: '', hasDpns: undefined } }
}

/**
 * The stored avatar of each identity that has a profile document. The reads
 * hit lib's profile cache, which enrichment has just filled; identities left
 * out fall back to lib's avatar URL in the mapper.
 */
export async function avatarsOf(ids: string[]): Promise<Map<string, AvatarDTO>> {
  const docs = await unifiedProfileService.getProfilesByIdentityIds(Array.from(new Set(ids.filter(Boolean))))
  return new Map(docs.map(doc => [doc.$ownerId, avatarFromField(doc.avatar, doc.$ownerId)]))
}

/** One identity's stored avatar, or its default. */
export async function avatarOf(id: string): Promise<AvatarDTO> {
  return (await avatarsOf([id])).get(id) ?? avatarFromField(undefined, id)
}

/**
 * A bare repost is shown as its target, so a target that is itself a quote
 * needs its own quote too, or its card says the quoted post is unavailable
 * (web's card resolves it on its own), read fresh like a page's own quote
 * targets. The repost and its target are copied: lists and lib's quote cache
 * keep the objects they hand out.
 */
async function withRepostedQuotes(posts: Post[]): Promise<Post[]> {
  const targets: Post[] = []
  const shown = posts.map(post => {
    const target = post.quotedPost
    if (!target || !isBareRepost(post) || target.quotedPost || !quoteTargetOf(target)) return post
    const copy = { ...target }
    targets.push(copy)
    return { ...post, quotedPost: copy }
  })
  // A page forgets only its own quote targets (RC16-I-04), so these are read again here.
  rereadQuotedPosts(quoteTargetIds(targets))
  await attachQuotedPosts(targets)
  return shown
}

/** Map already-enriched posts (and their quoted posts) to DTOs. */
export async function toPostDTOs(listed: Post[]): Promise<PostDTO[]> {
  const posts = await withRepostedQuotes(listed)
  const ids = posts.flatMap(post => [post.author.id, post.quotedPost?.author.id ?? '', post.quotedPost?.quotedPost?.author.id ?? ''])
  const options = { signedIn: viewerId() !== null, avatars: await avatarsOf(ids) }
  const dtos = posts.map(post => toPostDTO(post, options))
  await withModerationReasons(dtos)
  return dtos
}

/**
 * The text of each moderated post's `label` (the seated charter's reason,
 * read once per session; `charterReasonText` never rejects), set as
 * `moderation.reason`, quoted posts included. Only an archival build carries
 * a label, so an official one reads nothing. A label the charter does not
 * resolve gets no reason: the host says "Hidden by moderators", never a number.
 */
async function withModerationReasons(dtos: PostDTO[]): Promise<void> {
  const marks: (ModerationDTO | undefined)[] = []
  const collect = (dto: PostDTO | undefined) => {
    if (!dto) return
    marks.push(dto.moderation)
    collect(dto.quoted)
  }
  dtos.forEach(collect)
  await withReasons('social', marks)
}

/** Sets `reason` on each of `marks` that carries a `label`, from `contract`'s seated charter (see above). */
export async function withReasons(contract: ModeratedContractKey, marks: readonly (ModerationDTO | undefined)[]): Promise<void> {
  const labelled = marks.filter((moderation): moderation is ModerationDTO => moderation?.label !== undefined)
  if (labelled.length === 0) return
  const labels = Array.from(new Set(labelled.flatMap(moderation => moderation.label ?? [])))
  const texts = new Map(await Promise.all(labels.map(async label => [label, await charterReasonText(contract, label)] as const)))
  for (const moderation of labelled) {
    const text = moderation.label === undefined ? null : texts.get(moderation.label)
    if (text) moderation.reason = text
  }
}

/** The quote target ids a page of raw posts references, deduped. */
export function quoteTargetIds(posts: readonly Post[]): string[] {
  return Array.from(new Set(posts.flatMap(post => quoteTargetOf(post)?.id ?? [])))
}

/**
 * Quoted posts in `ids` read again on the next enrichment. lib keeps a
 * resolved quote target for the session and its document reads for two
 * minutes, so without this a quote of a post deleted since kept showing the
 * text it had until the app restarted (RC16-I-04). A delete forgets its post;
 * a page's load (first page or further pages) forgets only the quote targets
 * that page's own posts reference, via {@link quoteTargetIds}.
 */
export function rereadQuotedPosts(ids: readonly string[]): void {
  forgetQuotedPosts(ids)
  for (const id of ids) {
    postService.clearCache(id)
    replyService.clearCache(id)
  }
}

/** lib's batch enrichment (authors, stats, viewer marks, relations, quoted posts), then DTOs. */
export async function enrichToDTOs(posts: Post[], preloaded?: PreloadedEnrichment): Promise<PostDTO[]> {
  if (posts.length === 0) return []
  return toPostDTOs(await postService.enrichPostsBatch(posts, preloaded))
}

/**
 * Drop posts whose author the viewer blocked, including the author shown
 * behind a v10 bare repost (`use-feed-data.ts` `filteredPosts`). Block
 * lookups fail soft to "not blocked", as on web.
 */
async function dropBlocked(posts: Post[]): Promise<Post[]> {
  const viewer = viewerId()
  if (!viewer || posts.length === 0) return posts
  const ids = Array.from(new Set(posts.flatMap(post => [post.author.id, repostedAuthorIdOf(post) ?? '']).filter(Boolean)))
  const blocked = await blockService.checkBlockedBatch(viewer, ids).catch(() => new Map<string, boolean>())
  return posts.filter(post => !blocked.get(post.author.id) && !blocked.get(repostedAuthorIdOf(post) ?? ''))
}

/**
 * The viewer filters web applies to browsing lists (feeds, tags, explore,
 * profile tabs) on enriched posts: drop v11's author tombstones
 * (`withoutHiddenTombstones`, as `use-feed-data.ts` and
 * `use-profile-replies.ts` do), then blocked authors, then the NSFW `hide`
 * preference (`filterHiddenSensitive`; threads and single posts render the
 * gate instead). Then DTOs, without hidden posts (withheld ones; an archival
 * build keeps and labels them).
 */
export async function visibleDTOs(posts: Post[], options: { dropBlocked?: boolean } = {}): Promise<PostDTO[]> {
  // A profile's own tabs keep a blocked author's posts: the page shows the block instead.
  const live = withoutHiddenTombstones(posts)
  const unblocked = options.dropBlocked === false ? live : await dropBlocked(live)
  const visible = filterHiddenSensitive(unblocked, useSettingsStore.getState().sensitiveContentMode, viewerId())
  // A hidden post that reached a list anyway (a ranked or cached read) is not listed on an official build.
  return (await toPostDTOs(visible)).filter(dto => dto.moderation?.withheld !== true)
}

/** A browsing list from lib documents: batch enrichment, then {@link visibleDTOs}. */
export async function listToDTOs(posts: Post[], preloaded?: PreloadedEnrichment, options?: { dropBlocked?: boolean }): Promise<PostDTO[]> {
  if (posts.length === 0) return []
  return visibleDTOs(await postService.enrichPostsBatch(posts, preloaded), options)
}

/**
 * User rows from lib's batch identity reads (`loadIdentityBatch`: names,
 * profiles), as the engagements and followers pages build them. `counts` adds
 * follower/following counts; signed in, `viewerFollows` is set where the
 * follow read answered (unknown, so no follow button, when it failed). lib answers a
 * failed profile or name read as "none", so a row is `resolved` only when
 * both reads answered (lib cached the document or its proven absence):
 * otherwise its name is a fallback, such as the handle standing in for a
 * display name that did not load (QA rc16 A-06).
 */
export async function loadUserSummaries(
  ids: string[],
  options: { counts?: boolean; usernames?: ReadonlyMap<string, string | null>; viewerFollows?: boolean } = {},
): Promise<Map<string, UserSummaryDTO>> {
  const unique = Array.from(new Set(ids.filter(Boolean)))
  if (unique.length === 0) return new Map()
  // Search, mentions and leaderboards show no follow button on web, so they skip the read.
  const viewer = options.viewerFollows === false ? null : viewerId()
  // With the names known, only the profiles are read (loadIdentityBatch would also render every avatar).
  const identities = options.usernames
    ? unifiedProfileService.getProfilesByIdentityIds(unique).then(profiles => ({ usernames: options.usernames, profiles }))
    : loadIdentityBatch(unique)
  const [{ usernames, profiles }, followerCounts, followingCounts, follows] = await Promise.all([
    identities,
    options.counts ? followService.countFollowersBatch(unique) : undefined,
    options.counts ? followService.countFollowingBatch(unique) : undefined,
    viewer ? followService.getFollowStatusBatch(unique, viewer) : undefined,
  ])
  const profileOf = new Map(profiles.map(profile => [profile.$ownerId, profile]))
  const answered = (id: string) =>
    (options.usernames !== undefined || dpnsService.hasCachedUsername(id)) && unifiedProfileService.hasCachedProfile(id)
  return new Map(unique.map(id => [id, toUserSummaryDTO({
    id,
    resolved: answered(id),
    username: usernames?.get(id),
    profile: profileOf.get(id),
    followers: followerCounts?.get(id) ?? (options.counts ? 0 : undefined),
    following: followingCounts?.get(id) ?? (options.counts ? 0 : undefined),
    viewerFollows: follows?.get(id),
  })]))
}

/**
 * Users whose DPNS name starts with `prefix`, one row per identity named by
 * the best of its matching names (`getPrimaryUsername`), as web's search
 * page and mention autocomplete build them. `exactFallback` adds an exact
 * name resolution when the prefix search finds nothing (search page).
 * A failed name read rejects (`readFailure`), so an empty list always means
 * no one matched, and a stale quorum reaches `retryReadsOnStaleQuorum`.
 */
export async function searchUserSummaries(prefix: string, limit: number, exactFallback = false): Promise<UserSummaryDTO[]> {
  const results = await findNames(prefix, limit, exactFallback).catch((error: unknown) => {
    throw readFailure(error)
  })
  const namesOf = new Map<string, string[]>()
  for (const { username, ownerId } of results) {
    if (ownerId) namesOf.set(ownerId, [...(namesOf.get(ownerId) ?? []), username])
  }
  const usernames = new Map(Array.from(namesOf, ([id, names]) => [id, getPrimaryUsername(names) ?? names[0]]))
  const users = await loadUserSummaries(Array.from(namesOf.keys()), { usernames, viewerFollows: false })
  return Array.from(namesOf.keys()).flatMap(id => users.get(id) ?? [])
}

async function findNames(prefix: string, limit: number, exactFallback: boolean): Promise<Array<{ username: string; ownerId: string }>> {
  const results = await dpnsService.findUsernamesByPrefix(prefix, limit)
  if (results.length > 0 || !exactFallback) return results
  const ownerId = await dpnsService.findIdentityByName(prefix)
  return ownerId ? [{ username: `${prefix.toLowerCase().replace(/\.dash$/, '')}.dash`, ownerId }] : []
}
