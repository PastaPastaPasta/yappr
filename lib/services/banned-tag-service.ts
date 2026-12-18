import { YAPPR_CONTRACT_ID } from '@/lib/constants'
import { tagsCanBeBanned } from '@/lib/contract-topology'
import { getEvoSdk } from './evo-sdk-service'
import { identifierToBase58, normalizeSDKResponse, type DocumentWhereClause } from './sdk-helpers'

/**
 * The moderators' table of banned tags (social v21, docs/SOCIAL_V21.md). One
 * `bannedTag` document per tag (`byTag [tag]` unique): `state` 1 while the ban
 * is in force, 2 once lifted, with the reason the team gave. Only a moderator
 * can add a row or change one.
 *
 * While a row is in force the contract refuses a new post naming its tag
 * (`noBannedTags`, a paid 10422), so the composer asks here first
 * ({@link assertNoBannedTags}). A ban is judged when a post is written: posts
 * written before it keep the tag, and so do their likes.
 */

export interface BannedTag {
  /** The `bannedTag` document's id. */
  id: string
  /** The tag in storage form (`dash`, `dash_cashtag`). */
  tag: string
  /** 1 in force, 2 lifted. */
  state: 1 | 2
  /** The team's public reason. */
  reason: string | null
  /** The member who last banned or lifted it, and when (ms), when stamped. */
  moderatedBy: string | null
  moderatedAt: number | null
}

/** Reads a stored `bannedTag` document; null when it is not one. */
export function toBannedTag(doc: Record<string, unknown>): BannedTag | null {
  const id = identifierToBase58(doc.$id ?? doc.id)
  const state = Number(doc.state)
  if (!id || typeof doc.tag !== 'string' || !doc.tag || (state !== 1 && state !== 2)) return null
  const at = doc.$moderatedAt
  const ms = typeof at === 'bigint' ? Number(at) : typeof at === 'number' ? at : NaN
  return {
    id,
    tag: doc.tag,
    state,
    reason: typeof doc.reason === 'string' && doc.reason ? doc.reason : null,
    moderatedBy: identifierToBase58(doc.$moderatedBy) ?? null,
    moderatedAt: Number.isFinite(ms) && ms > 0 ? ms : null,
  }
}

/** What a post naming banned tags is refused with, before anything is signed. */
export class BannedTagsError extends Error {
  constructor(readonly banned: readonly BannedTag[]) {
    super(bannedTagsMessage(banned.map((row) => row.tag)))
    this.name = 'BannedTagsError'
  }
}

/** The composer's copy for the banned tags of a post, in the order given. */
export function bannedTagsMessage(tags: readonly string[]): string {
  const named = tags.map((tag) => `#${tag}`).join(', ')
  return tags.length === 1
    ? `The moderators have banned the tag ${named}. Remove it to post.`
    : `The moderators have banned these tags: ${named}. Remove them to post.`
}

/**
 * The bans in force among `tags` (storage form), in tag order: one read through
 * `bannedTag.byState [state, tag]`. Empty where the cut keeps no table.
 * Rejects when the read fails.
 */
export async function bannedAmong(tags: readonly string[]): Promise<BannedTag[]> {
  const asked = Array.from(new Set(tags))
  if (!tagsCanBeBanned() || asked.length === 0) return []
  const sdk = await getEvoSdk()
  const response = await sdk.documents.query({
    dataContractId: YAPPR_CONTRACT_ID,
    documentTypeName: 'bannedTag',
    where: [['state', '==', 1], ['tag', 'in', asked]],
    orderBy: [['tag', 'asc']],
    limit: asked.length,
  })
  return normalizeSDKResponse(response).flatMap((doc) => {
    const row = toBannedTag(doc)
    return row?.state === 1 && asked.includes(row.tag) ? [row] : []
  })
}

/** The tag's row (in force or lifted), or null when it was never banned. Read through `bannedTag.byTag`. Rejects when the read fails. */
export async function readBannedTag(tag: string): Promise<BannedTag | null> {
  if (!tagsCanBeBanned() || !tag) return null
  const sdk = await getEvoSdk()
  const response = await sdk.documents.query({
    dataContractId: YAPPR_CONTRACT_ID,
    documentTypeName: 'bannedTag',
    where: [['tag', '==', tag]],
    limit: 1,
  })
  const [doc] = normalizeSDKResponse(response)
  return doc ? toBannedTag(doc) : null
}

/** How many bans one {@link listBannedTags} read returns at most. */
export const BANNED_TAGS_PAGE = 100

/**
 * The bans in force, in tag order, a page at a time: `more` says another page
 * follows the last row (`after`). Empty where the cut keeps no table. Rejects
 * when the read fails.
 */
export async function listBannedTags(after?: string): Promise<{ banned: BannedTag[]; more: boolean }> {
  if (!tagsCanBeBanned()) return { banned: [], more: false }
  const sdk = await getEvoSdk()
  const where: DocumentWhereClause[] = [['state', '==', 1]]
  if (after) where.push(['tag', '>', after])
  const response = await sdk.documents.query({
    dataContractId: YAPPR_CONTRACT_ID,
    documentTypeName: 'bannedTag',
    where,
    orderBy: [['tag', 'asc']],
    limit: BANNED_TAGS_PAGE,
  })
  const rows = normalizeSDKResponse(response)
  const banned = rows.flatMap((doc) => {
    const row = toBannedTag(doc)
    return row?.state === 1 ? [row] : []
  })
  return { banned, more: rows.length === BANNED_TAGS_PAGE }
}

/**
 * The first `pages` pages of {@link listBannedTags} as one list, each page
 * continuing after the last row of the one before: what a list that grows by
 * "show more" holds, read again from the top so a ban lifted or placed since
 * is reflected. Stops early when the table ends. Rejects when a read fails.
 */
export async function listBannedTagPages(pages: number): Promise<{ banned: BannedTag[]; more: boolean }> {
  const banned: BannedTag[] = []
  let more = true
  for (let page = 0; page < Math.max(1, pages) && more; page++) {
    const next = await listBannedTags(banned.at(-1)?.tag)
    banned.push(...next.banned)
    // A full page holding no row in force has nothing to continue after.
    more = next.more && next.banned.length > 0
  }
  return { banned, more }
}

/**
 * Throws {@link BannedTagsError} when a ban is in force on one of `tags`, so a
 * post the contract would refuse (and charge for) is never signed. A failed
 * read lets the post through: the contract judges it either way.
 */
export async function assertNoBannedTags(tags: readonly string[], onReadFailure?: (error: unknown) => void): Promise<void> {
  let banned: BannedTag[]
  try {
    banned = await bannedAmong(tags)
  } catch (error) {
    onReadFailure?.(error)
    return
  }
  if (banned.length > 0) throw new BannedTagsError(banned)
}
