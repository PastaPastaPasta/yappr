import type { PollrTopology } from '@/lib/pollr-rules'
import type { LanePin } from '@/lib/contract-topology'

/**
 * Application constants
 */

export const HIDE_MODERATION_CUTS = { social: 'v18', blog: 'v10', storefront: 'v11' } as const

// Contract IDs
export const YAPPR_CONTRACT_ID = process.env.NEXT_PUBLIC_YAPPR_CONTRACT_ID || '9oDC6xdg8WRixTD2j3FCBq3vtsrf6bRGjXSJbhtFoma9' // Testnet - v2 (protocol v12: count trees + YAPP token + tokenCost; documentsCountable + countable byOwner on post)

/**
 * The standalone blocks contract (`contracts/yappr-blocks-contract.json`):
 * `block`, `blockFilter` and `blockFollow` moved out of social v13. Read only
 * where the topology says so (`blocksContractId()` in lib/contract-topology);
 * on v2 and v9-v12 the three types live in the social contract. Blank where
 * the deployment has no blocks contract.
 */
export const YAPPR_BLOCKS_CONTRACT_ID = process.env.NEXT_PUBLIC_YAPPR_BLOCKS_CONTRACT_ID ?? ''

/**
 * The passkey vault (`contracts/yappr-passkey-vault-contract.json`,
 * docs/PASSKEY_VAULT.md), an App Connect group member. Blank where the
 * deployment has none: passkey sign-in is then not offered.
 */
export const YAPPR_PASSKEY_VAULT_CONTRACT_ID = process.env.NEXT_PUBLIC_YAPPR_PASSKEY_VAULT_CONTRACT_ID ?? ''

// YAPP token (defined at position 0 of the v2 social contract)
export const YAPP_TOKEN_POSITION = 0
// Contract-owner / token authority identity (signs freeze/unfreeze/slash on
// cuts whose YAPP declares them; social v17 lets no one, see
// `yappCanBeFrozen()` in lib/contract-topology). Per-deployment: the devnet
// contract is owned by a different maker identity, so the settings moderation
// gate must compare against that owner there.
export const YAPP_TOKEN_AUTHORITY_ID = process.env.NEXT_PUBLIC_YAPP_TOKEN_AUTHORITY_ID || 'hbGEcFcXKJ2W9Di24ekiozTWfFszrjqkxbjfEep3D8A'
// Per-action token cost baked into the contract's tokenCost.create (immutable ratio).
// Used as the `maximumTokenCost` guard when creating token-paid documents.
//
// A doctype MISSING from this table gets no token-payment agreement attached, and
// consensus then rejects its create outright — so every doctype that declares a
// tokenCost on any deployed contract must appear here, keyed by document type
// name. `likeReply` only exists on the v9 topology; on v2 nothing looks it up.
export const YAPP_TOKEN_COSTS = {
  post: 10,
  reply: 3,
  like: 1,
  likeReply: 1,
  repost: 1,
} as const
// Storefront v2–v5 reviews are priced in YAPP too (v6 charges an action fee), charged from the social
// contract's token through `tokenCost.create.contractId` (a cross-contract
// token cost), so their payment agreement must name the social contract.
export const STOREFRONT_YAPP_TOKEN_COSTS = {
  storeReview: 3,
  itemReview: 1,
} as const
// ---- tips (YAPP token transfers) — owned by the tips work, edit here only ----
// The SYSTEM token-history contract. Platform writes one `transfer` document
// into it for every transfer of a token whose config sets
// `keepsTransferHistory` (YAPP does), owned by the sender and carrying the
// exact amount, the recipient and the sender's `publicNote`. That document IS
// the tip proof — see docs/archive/NON_SOCIAL_CONTRACTS_PRE_RELEASE.md.
//
// System contracts share an id across chains, so this is hardcoded; overridable
// all the same for a devnet genesised with a different registration.
export const TOKEN_HISTORY_CONTRACT_ID =
  process.env.NEXT_PUBLIC_TOKEN_HISTORY_CONTRACT_ID ?? '43gujrzZgXqcKBiScLa4T8XTDnRhenR9BLx8GWVHjPxF'
/** Minimum YAPP per tip. Whole tokens (YAPP has decimals=0). */
/** Platform credits in one DASH. */
export const CREDITS_PER_DASH = 100_000_000_000

export const MIN_YAPP_TIP = BigInt(1)
// ---- end tips block ----

export const YAPPR_PROFILE_CONTRACT_ID = process.env.NEXT_PUBLIC_YAPPR_PROFILE_CONTRACT_ID || 'FZSnZdKsLAuWxE7iZJq12eEz6xfGTgKPxK7uZJapTQxe' // Unified profile contract
// Optional contracts use ?? (not ||) so a deployment can EXPLICITLY BLANK one
// (e.g. .env.devnet sets them empty until devnet copies are provisioned): the
// preload and every isConfigured() gate treat an empty id as "not available",
// which fails closed instead of querying an id that does not exist on-chain.
export const YAPPR_DM_CONTRACT_ID = process.env.NEXT_PUBLIC_YAPPR_DM_CONTRACT_ID ?? 'J7MP9YU1aEGNAe7bjB45XdrjDLBsevFLPK1t1YwFS4ck' // Testnet - DM contract v3 (simplified readReceipt)
// ---- DM topology — owned by the DM v4 work, edit here only ----
// `v3` is the testnet contract: no count flags, so the conversation list has to
// download a 100-message page per conversation and count unread in JS. `v4`
// (contracts/yappr-dm-contract.json, docs/archive/NON_SOCIAL_CONTRACTS_PRE_RELEASE.md) adds countable +
// rangeCountable to directMessage's conversation index, so unread is a count
// query and the list fetches only each conversation's newest message.
//
// Unlike the storefront switch, this one changes READS ONLY — v4 writes are
// byte-identical to v3 writes, so a mismatch is never rejected by consensus.
// It is not harmless, though: point `v4` at a contract WITHOUT the count flags
// (the id and this switch are separate env vars) and every count query fails,
// so unread reads as 0 everywhere and the badge silently never appears. The
// service logs a warning naming this cause on each failed count.
//
// `v5` (docs/DM_V5.md) moves NEW conversations to the separate unlinkable DM v5
// contract (`NEXT_PUBLIC_YAPPR_DM_V5_CONTRACT_ID`) and its client in
// lib/services/dm-v5/. The contract at `NEXT_PUBLIC_YAPPR_DM_CONTRACT_ID` stays
// the LEGACY one, read-only in the UI and merged into the same timeline (§10),
// and it is assumed to be the v4 re-cut: v5 was cut after v4 on every network
// that runs it, so the legacy reads keep v4's count-tree path.
export type DmTopology = 'v3' | 'v4' | 'v5'
export const DM_TOPOLOGY: DmTopology =
  process.env.NEXT_PUBLIC_DM_TOPOLOGY === 'v5' ? 'v5' : process.env.NEXT_PUBLIC_DM_TOPOLOGY === 'v4' ? 'v4' : 'v3'
/** The legacy DM contract has v4's count flags (true for v4, and for v5's legacy contract). */
export const dmIsV4 = () => DM_TOPOLOGY !== 'v3'
export const YAPPR_DM_V5_CONTRACT_ID = process.env.NEXT_PUBLIC_YAPPR_DM_V5_CONTRACT_ID ?? ''
/** New conversations use DM v5. Needs both the flag and a v5 contract id, so a half-configured build stays on v4. */
export const dmIsV5 = () => DM_TOPOLOGY === 'v5' && YAPPR_DM_V5_CONTRACT_ID !== ''
// ---- end DM topology block ----
// DPNS is a system contract, so its id is normally identical on every chain.
// Overridable all the same: a freshly genesised devnet can be brought up with a
// different DPNS registration, and `/devnet` must not preload a missing id.
export const DPNS_CONTRACT_ID = process.env.NEXT_PUBLIC_DPNS_CONTRACT_ID || 'GWRSAVFMjXx8HpQFaNJMqBV7MBgMK4br5UESsB4S31Ec'
export const YAPPR_STOREFRONT_CONTRACT_ID = process.env.NEXT_PUBLIC_YAPPR_STOREFRONT_CONTRACT_ID ?? '2AUBj86MGTsXP7A3ekD62YoTeDwtJe5b9MxwkWwdg6Ba' // Testnet - legacy storefront (v1 topology, with savedAddress)
// Storefront contract topology. `v1` is the testnet contract: plain indexes,
// no reference integrity, no itemReview, no token cost — aggregates are
// client-side scans, and nothing stops a stranger writing a status update or a
// review on someone else's order. `v2` (contracts/yappr-storefront-contract.json,
// docs/archive/NON_SOCIAL_CONTRACTS_PRE_RELEASE.md) adds the proved rating trees, the refersTo chain with
// WRITER GATES (only a store's owner lists under it, only an order's seller
// posts its status, only its buyer reviews it) and YAPP-priced reviews; writes
// differ and consensus rejects v2 writes on a v1 contract, so the switch must
// match the deployed contract.
// `v3` (4.2.0-beta.3) is v2's write surface exactly, plus contract moderation:
// the contract keeps a banlist and a suspension list, and `storeReview`/
// `itemReview` are moderator-deletable (docs/archive/SOCIAL_V8.md). Nothing references
// a review, so no read or write changes: the value records which cut is
// deployed (the moderation UI for feature contracts is a follow-up).
// `v4` (4.2.0-beta.4, docs/archive/SOCIAL_V9.md) is v3 plus a warning list,
// `storeItem.tags`/`imageUrls` as typed string ARRAYS (v1–v3 store JSON
// strings; each cut refuses the other's encoding) and `storeReview.sellerId`
// distinct from the reviewer.
// `v5` (4.2.0-beta.7, docs/archive/SOCIAL_V10.md) is v4 in the beta.7 grammar plus
// QA D-25: an order carries `storeStatus`, consensus-bound to its store's
// `status` and required to be `active`, so a paused or closed store cannot be
// ordered from (10422 `storeIsOpen`; 40127 if the copy is stale). v8 drops the
// copy (below).
// `v6` is v5 plus digital products: `storeItem.fulfillment` (`shipped` |
// `digital`), the seller's encrypted `itemDeliverable` kit per digital item
// (writer-gated to the item's owner) and the seller-written, buyer-bound
// `orderDelivery` that carries the encrypted goods (docs/DIGITAL_PRODUCTS.md).
// Below v6 the digital UI is hidden: the doctypes do not exist and v5 refuses
// the unknown `fulfillment` property.
// v6 is also the mainnet re-cut (docs/archive/NON_SOCIAL_CONTRACTS_PRE_RELEASE.md): no YAPP at
// all (`store`/`storeItem`/`storeReview`/`itemReview` creates carry an
// action-fee agreement instead), elected moderators who may delete stores
// and items, a required `store.category` slug with proved discovery indexes
// (`byStatus`, `byCategory`), seller order lists and counts on `storeId`, no
// stored `buyerId` on status updates or deliveries (the buyer's feeds are
// derived `orderId.$ownerId` indexes), item ratings only per store
// (`storeItemRating`), smaller encrypted payloads and variants (5,120 B),
// and an order's seller can never be its buyer.
// `v7` (docs/archive/STOREFRONT_V7.md) is v6 with `storeItem.variants` as a typed
// table instead of a JSON string: options with stable ids, one byte-array
// selector per combination, and aligned price, stock, SKU, weight and image
// lists, kept aligned by consensus (10422); up to 12 image URLs. v1–v6 keep
// the JSON string (lib/storefront/legacy-variants.ts).
// `v8` (5.0.0-beta.5) is v7 with the store-status check moved into the
// reference: `storeOrder.storeStatus` and its `storeIsOpen` rule are gone, and
// `storeId.refersTo.where` carries the condition `status: {const: 'active'}`.
// An order at a paused or closed store is refused 40127, and the client writes
// no copy.
// `v9` (docs/STOREFRONT_V9.md) is v8 plus `storeItem.shippingZoneIds`: up to
// 16 of the store's shipping zones a shipped item ships under (absent: every
// zone). Zones stay store-level; checkout prices each zone's lines as their
// own shipment. Only an optional property is added, so a registered v8
// contract takes it as an update. Below v9 the per-item zone UI and CSV
// column are hidden, and nothing writes the field (v8 refuses it).
// `v10` (the testnet production cut, docs/STOREFRONT_V10.md) is v9 with no
// plaintext on a status update: `orderStatusUpdate` drops `trackingNumber`,
// `trackingCarrier` and `message` and carries them sealed to the order
// (`encryptedPayload` + `nonce`, keyed like `orderDelivery`); a store's items
// listed by status (`storeStatusAndTime`); https/ipfs-only item images; and a
// `report` type the storefront's moderators resolve.
// `v11` (docs/SOCIAL_V18.md, "hide, don't delete") is v10 whose moderators
// never delete: store, item and review listings carry the moderator-only `mod`
// lane (`byStatus [status, mod, $createdAt]`, `byCategory [status, mod,
// category, $createdAt]`, `storeAndTime`/`storeStatusAndTime [storeId, mod,
// …]`, `storeReviews`/`itemReviews [<id>, mod, $createdAt]`), the rating trees
// are keyed `[mod, storeId(, itemId)]` and `[storeId, mod, rating]`, so a
// hidden review leaves the averages, and every reference at a store or item is
// a `permanentDocument` reference. Warnings only: no banlist, no suspensions.
// `v12` is v10 with recoverable removal system values (docs/STOREFRONT_V12.md).
export const STOREFRONT_TOPOLOGIES = ['v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7', 'v8', 'v9', 'v10', 'v11', 'v12'] as const
export type StorefrontTopology = (typeof STOREFRONT_TOPOLOGIES)[number]
export const STOREFRONT_TOPOLOGY: StorefrontTopology =
  STOREFRONT_TOPOLOGIES.find((topology) => topology === process.env.NEXT_PUBLIC_STOREFRONT_TOPOLOGY) ?? 'v1'
/** True on v2 and every later cut (the v2 write surface). */
export const storefrontIsV2 = () => STOREFRONT_TOPOLOGY !== 'v1'
const storefrontTopologyAtLeast = (topology: StorefrontTopology) =>
  STOREFRONT_TOPOLOGIES.indexOf(STOREFRONT_TOPOLOGY) >= STOREFRONT_TOPOLOGIES.indexOf(topology)
/** True on v4 and later: `storeItem.tags`/`imageUrls` are written as lists, not JSON strings. */
export const storefrontArraysAreTyped = () => storefrontTopologyAtLeast('v4')
/**
 * True on v5-v7: an order must copy its store's `status` into `storeStatus`, and
 * only an active store takes orders. v8 checks the store's status through the
 * `storeId` reference instead and has no such property.
 */
export const storefrontOrdersCarryStoreStatus = () => storefrontTopologyAtLeast('v5') && !storefrontIsV8()
/** True on v8 and later: only the `storeId` reference's `status: active` condition stops an order at a paused or closed store (40127). */
export const storefrontIsV8 = () => storefrontTopologyAtLeast('v8')
/** True on v6 and later: the mainnet re-cut's fees, indexes and write shapes (see above). */
export const storefrontIsV6 = () => storefrontTopologyAtLeast('v6')
/** True on v7 and later: `storeItem.variants` is the typed table, not a JSON string. */
export const storefrontVariantsAreTyped = () => storefrontTopologyAtLeast('v7')
/** True on v6 and later: items can be digital, and sellers deliver them on chain. */
export const storefrontSupportsDigital = () => storefrontIsV6()
/** True on v9 and later: a shipped item may name which of its store's shipping zones it ships under. */
export const storefrontSupportsItemZones = () => storefrontTopologyAtLeast('v9')
/** True on v10 and later: a store's items can be listed by status (`storeStatusAndTime`), and the contract takes reports. */
export const storefrontIsV10 = () => storefrontTopologyAtLeast('v10')
/** True only on v11: listings and rating trees carry the moderator-only `mod` lane, read `mod == null` by default, and moderators hide instead of deleting. */
export const storefrontListingsCarryModLane = () => STOREFRONT_TOPOLOGY === HIDE_MODERATION_CUTS.storefront
/** True on v10 and later: a status update's tracking and note are sealed to the order, never plaintext. */
export const storefrontStatusIsSealed = () => storefrontIsV10()
/** True on v2–v5: store and item reviews cost YAPP (v6 charges an action fee instead). */
export const storefrontReviewsCostYapp = () => storefrontIsV2() && !storefrontIsV6()
export const DASHPAY_CONTRACT_ID = 'Bwr4WHCPz5rFVAD87RqTs3izo4zpzwsEdKPWUT1NS1C7' // Dash Pay contacts contract
export const KEY_EXCHANGE_CONTRACT_ID = process.env.NEXT_PUBLIC_KEY_EXCHANGE_CONTRACT_ID ?? '7UaqHGBJBbRLJ4fUWS45cnud8PPUugJWoGTt1SKwHJ2P' // Key exchange protocol contract
export const YAPPR_BLOG_CONTRACT_ID = process.env.NEXT_PUBLIC_YAPPR_BLOG_CONTRACT_ID ?? '9jfarXPwRoKXK4v2JBDaiFg3j78diQuLnHMyVqBZfZNc' // Testnet - Blog contract v4 (BlockNote 0.47 upgrade)
// ---- blog v2 topology — owned by the blog work, edit here only ----
// `v1` is the testnet contract: plain indexes, no reference integrity, no token
// cost — comment counts and follower counts are client-side page scans, and a
// comment can name any post owner it likes. `v2`
// (contracts/yappr-blog-contract.json, docs/archive/NON_SOCIAL_CONTRACTS_PRE_RELEASE.md) adds the refersTo
// chain (a comment's `blogPostOwnerId` is bound by consensus to the post's own
// `$ownerId`), the countable/ranked comment and follower trees, frozen
// `blogId`/`publishedAt`, and YAPP-priced comments; writes carry the v2 fields
// and consensus rejects them on a v1 contract, so the switch must match the
// deployed contract.
//
// Read at CALL time (like `getContractTopology`, unlike `STOREFRONT_TOPOLOGY`):
// `NEXT_PUBLIC_*` is inlined at build time either way, and a function keeps the
// gate stubbable from unit tests.
//
// `v3` (4.2.0-beta.3) keeps v2's write surface and adds contract moderation:
// `blog`/`blogPost`/`blogComment` are moderator-deletable, every reference at
// them is a `deletableDocument` reference (a followed blog or a commented post
// may resolve to nothing after a takedown), and `documentsKeepHistory` is
// GONE from blog/blogPost — the edit-history viewer with it. See docs/archive/SOCIAL_V8.md.
//
// `v4` (4.2.0-beta.4, docs/archive/SOCIAL_V9.md) is v3 plus a warning list and
// `blog.labels`/`blogPost.labels` as typed string ARRAYS (v1–v3: a
// comma-separated string; each cut refuses the other's encoding).
//
// `v5` (4.2.0-beta.6, docs/archive/CONTRACTS_BETA6.md) is v4 plus two gates: a comment
// copies its post's `commentsEnabled` into `postCommentsEnabled` (bound by
// the `blogPostId` agreement, and `false` refused by the `commentsOpen` rule),
// and only a blog's owner may post to it. v4 has no `postCommentsEnabled`, so
// a v5 comment would be refused there (and a v4 comment on a v5 contract is
// refused whenever the post stores the flag). v8 drops the copy (below).
//
// `v6` (5.0.0-beta.1, docs/archive/PLATFORM_V5_BETA1_UPGRADE.md) is v5 in the 5.0
// grammar plus one write change: a comment no longer carries
// `blogPostOwnerId`. `postOwnerAndTime` indexes `blogPostId.$ownerId`, a
// derived index property read through the post reference, so "comments on my
// posts" pins that name instead, and a v6 comment carrying the old field is
// refused (and a v5 one without it). Its references at `blog`/`blogPost` are
// `moderatedDocument` references (after a takedown they resolve to the removal
// record), and `publishedAt` is frozen by a conditional `immutable` entry
// instead of `immutableAllowSetting`, which 5.0 refuses.
//
// `v7` (5.0.0-beta.2, the mainnet-ready cut; docs/archive/NON_SOCIAL_CONTRACTS_PRE_RELEASE.md) is
// v6 with ELECTED moderation and these client-visible changes:
//   - no YAPP on comments: `blog`, `blogPost` and `blogComment` creates carry
//     an action fee agreement instead (40132 without it), read off the
//     committed contract JSON (lib/blog/blog-contract.ts);
//   - `blog.timeline` / `blogPost.timeline [$createdAt]` list new blogs and
//     the latest posts everywhere, newest first, with no client-side sort;
//   - the count twins are merged: comment counts read `postAndTime`, follower
//     counts and "most followed" read `followers` (same query shapes);
//   - `followersByDay` (a daily grid) is `followersTrend` (72h, a new window
//     every 24h), and `discussedRecent` ranks posts by comments over the same
//     window; there is no all-time comment ranking;
//   - `blogPost.ownerAndTime`, `blogComment.ownerAndTime` and
//     `blogFollow.following` are gone (a reader's follows ride `ownerAndBlog`);
//   - an author deletes a post by writing a TOMBSTONE (`deleted`, comments
//     off, every content field absent; slug, blogId and publishedAt kept),
//     which a banned or suspended author may still write (`retractedWhen`);
//   - `publishedAt` may not run more than 10 minutes past `$updatedAt`, and
//     image URLs must be https:// or ipfs://.
//
// `v8` (5.0.0-beta.5) is v7 with the comments-off check moved into the
// reference: `blogComment.postCommentsEnabled` and its `commentsOpen` rule are
// gone, and `blogPostId.refersTo.where` carries the condition
// `commentsEnabled: {notEqual: {const: false}}` (a post that leaves the flag out
// takes comments). A comment on a comments-off post, a tombstone included, is
// refused 40127, and the client writes no copy.
//
// `v9` (the testnet production cut, docs/BLOG_V9.md) is
// v8 with a `live` marker: a post must carry `publishedAt` (no drafts on
// chain) and `live: true`, its tombstone leaves `live` out, and the global
// `timeline` and per-blog `blogAndTime` are keyed on it, so every read of them
// pins `live == true` and never sees a tombstone. Free text gets byte caps,
// and the contract takes `report`s its moderators resolve.
//
// `v10` (docs/SOCIAL_V18.md, "hide, don't delete") is v9 whose moderators never
// delete: `blog.timeline [mod, $createdAt]`, `blogPost.timeline` and
// `blogAndTime [live, mod, …]`, and `blogComment.postAndTime [blogPostId, mod,
// $createdAt]` carry the moderator-only `mod` lane, read `mod == null` by
// default; a post's `live` is an integer lane (1 listed, 2 posted while its
// author was restricted by the blog's `restriction` document); a comment's
// `blogPostId` is a `permanentDocument` reference. Warnings only.
// `v11` is v9 with recoverable removal system values (docs/BLOG_V11.md).
export const BLOG_TOPOLOGIES = ['v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7', 'v8', 'v9', 'v10', 'v11'] as const
export type BlogTopology = (typeof BLOG_TOPOLOGIES)[number]
export const blogTopology = (): BlogTopology =>
  BLOG_TOPOLOGIES.find((topology) => topology === process.env.NEXT_PUBLIC_BLOG_TOPOLOGY) ?? 'v1'
/** True on v2 and every later cut (the v2 write surface). */
export const blogIsV2 = () => blogTopology() !== 'v1'
const blogTopologyAtLeast = (topology: BlogTopology) => BLOG_TOPOLOGIES.indexOf(blogTopology()) >= BLOG_TOPOLOGIES.indexOf(topology)
/** True on v4 and later: blog and post labels are written as lists, not comma-separated strings. */
export const blogLabelsAreTyped = () => blogTopologyAtLeast('v4')
/**
 * True on v5-v7: a comment carries its post's `commentsEnabled` as
 * `postCommentsEnabled`. v8 checks the flag through the `blogPostId` reference
 * and has no such property.
 */
export const blogCommentsCopyPostFlag = () => blogTopologyAtLeast('v5') && !blogIsV8()
/** True on v6 and later: a comment's post owner is derived through `blogPostId`, not copied into `blogPostOwnerId`. */
export const blogCommentsDerivePostOwner = () => blogTopologyAtLeast('v6')
/** True on v8 and later: only the `blogPostId` reference's `commentsEnabled` condition stops a comment on a comments-off post (40127). */
export const blogIsV8 = () => blogTopologyAtLeast('v8')
/**
 * True on v7 and later: the action-fee cut. Creates carry an action fee
 * agreement and comments cost no YAPP; posts list on `timeline`, blogs on
 * `blog.timeline`; the trend windows are 72h rolling; an author's delete is a
 * tombstone.
 */
export const blogIsV7 = () => blogTopologyAtLeast('v7')
/** True on v9 and later: posts carry `live`, the post listings are keyed on it, and the contract takes reports. */
export const blogIsV9 = () => blogTopologyAtLeast('v9')
/** True only on v10: blog, post and comment listings carry the moderator-only `mod` lane, read `mod == null` by default, and moderators hide instead of deleting. */
export const blogListingsCarryModLane = () => blogTopology() === HIDE_MODERATION_CUTS.blog
/** True only on v10: a post's `live` is 1 (listed) or 2 (its author was restricted when it was written), forced on create by the blog's `restriction` documents. */
export const blogAuthorsCanBeRestricted = () => blogTopology() === HIDE_MODERATION_CUTS.blog
/**
 * The `live` pin a blog post listing (`timeline`, `blogAndTime`) starts with:
 * `live == true` on v9/v11, the listed lane `live == 1` on v10, nothing before v9.
 * Paired with {@link blogModPin} (`mod == null` follows `live` on v10).
 */
export function blogListedLivePin(): LanePin[] {
  if (!blogIsV9()) return []
  return [['live', '==', blogListingsCarryModLane() ? 1 : true]]
}
/** The `mod == null` pin a v10 blog, post or comment listing carries after its leading property; nothing on other cuts. */
export function blogModPin(): LanePin[] {
  return blogListingsCarryModLane() ? [['mod', '==', null]] : []
}
/** The `mod == null` pin a v11 store, item or review listing (or rating tree) carries; nothing on other cuts. */
export function storefrontModPin(): LanePin[] {
  return storefrontListingsCarryModLane() ? [['mod', '==', null]] : []
}
/** The `orderBy` entries matching a lane prefix: each pinned property, ascending (an orderBy over an index is a contiguous run of its properties). */
export function lanePinOrderBy(pins: readonly LanePin[]): Array<[string, 'asc']> {
  return pins.map(([field]): [string, 'asc'] => [field, 'asc'])
}
/**
 * The `live` a new blog post is written with: v10's lane (2 while its author
 * has a blog restriction in force, 1 otherwise; the contract refuses the
 * other), `true` on v9, and `undefined` before v9.
 */
export function blogLiveValue(restricted: boolean): true | 1 | 2 | undefined {
  if (!blogIsV9()) return undefined
  if (blogAuthorsCanBeRestricted()) return restricted ? 2 : 1
  return true
}
/** True on v2–v6: a comment costs {@link BLOG_YAPP_TOKEN_COSTS} YAPP (v7 charges an action fee instead). */
export const blogCommentsCostYapp = () => blogIsV2() && !blogIsV7()
// ---- profile topology ----
// `v1` is the unified profile contract live on testnet/production:
// `paymentUris` and `socialLinks` are JSON strings. `v2` (4.2.0-beta.4,
// contracts/yappr-profile-contract.json, docs/archive/SOCIAL_V9.md) stores both as
// typed string ARRAYS (`socialLinks` as "platform:handle"); each cut refuses
// the other's encoding. Read at call time so tests can stub it.
export const PROFILE_TOPOLOGIES = ['v1', 'v2'] as const
export type ProfileTopology = (typeof PROFILE_TOPOLOGIES)[number]
export const profileTopology = (): ProfileTopology =>
  PROFILE_TOPOLOGIES.find((topology) => topology === process.env.NEXT_PUBLIC_PROFILE_TOPOLOGY) ?? 'v1'
/** True on v2: profile `paymentUris`/`socialLinks` are written as lists. */
export const profileArraysAreTyped = () => profileTopology() === 'v2'
// Blog comments on v2–v6 are priced in YAPP, charged from the SOCIAL contract's
// token through `tokenCost.create.contractId` (a cross-contract token cost), so
// their payment agreement must name that contract — see resolveTokenPayment.
// v7 drops the token cost for an action fee (blogCommentsCostYapp()).
export const BLOG_YAPP_TOKEN_COSTS = {
  blogComment: 1,
} as const
// ---- end blog v2 block ----
export const BLOG_CHUNK_SIZE = 5120         // 5 KiB — platform max_field_value_size
export const BLOG_MAX_CHUNKS = 4            // Number of data fields in contract (data0–data3)
export const BLOG_POST_SIZE_LIMIT = 16384   // Max total compressed content (leaves headroom within 4 × 5120 = 20KB)

// ---- pollr block — owned by the pollr work, edit here only ----
// Pollr — native polls shared with the standalone Pollr app.
// Testnet pollr v3: count trees plus a per-mode ballot doctype, maker-owned
// (Yappr only reads/writes documents).
export const POLLR_CONTRACT_ID = process.env.NEXT_PUBLIC_POLLR_CONTRACT_ID ?? 'GBCR8JqtXNMZa4B16ZAYm3RkNHrPcU3D36jcAoYWvr8E'
// Pollr contract topology. `v3` is the testnet contract: stored, immutable
// ballots whose single-choice rule is a `unique` index, and no reference
// integrity — a vote may name a poll that does not exist. `v4` (the beta.7 cut)
// made both ballot doctypes indexOnly; it is READ-ONLY here, since its write
// path needed indexOnly confirmation the client no longer carries. `v7`
// (contracts/pollr-contract.json, the 5.0.0-beta.5 cut) stores `options[]` and
// a close time within 31 days, and keeps one mutable `vote` per voter per poll
// whose `choices` array names the picked options (absent = withdrawn). The
// ballot's reference to its poll only accepts writes that land by the poll's
// `endsAt`, so ballots are editable until the close and final after; the
// option-count and single-choice rules read the poll itself. The owner may
// delete a poll until its first ballot (`noBallots`; withdrawn ballots count).
// v5/v6 (slot ballots) were retired with the beta.3/beta.4 sakura chain. The
// ballot shapes are incompatible, so the switch must match the deployed contract.
// `v8` (the testnet production cut) is v7 without the two poll indexes
// (`byCreatedAt`, `ownerAndTime`): a poll is read only by its id, through the
// post that embeds it, which is all Yappr ever did. Writes and ballots are v7's.
const POLLR_TOPOLOGIES: readonly PollrTopology[] = ['v3', 'v4', 'v7', 'v8']
export const POLLR_TOPOLOGY: PollrTopology =
  POLLR_TOPOLOGIES.find((topology) => topology === process.env.NEXT_PUBLIC_POLLR_TOPOLOGY) ?? 'v3'
export const pollrIsV3 = () => POLLR_TOPOLOGY === 'v3'
export const pollrIsV4 = () => POLLR_TOPOLOGY === 'v4'
const pollrIsV7OrLater = () => POLLR_TOPOLOGY === 'v7' || POLLR_TOPOLOGY === 'v8'
/** v7 and v8: one mutable ballot per voter, editable until the poll closes. */
export const pollrHasEditableBallots = pollrIsV7OrLater
/** v7 and v8: a poll's owner may delete it until its first ballot. */
export const pollrPollsDeletable = pollrIsV7OrLater
/** False when the deployment blanks NEXT_PUBLIC_POLLR_CONTRACT_ID: polls are off (no embeds read, no polls created). */
export const pollrIsConfigured = () => POLLR_CONTRACT_ID !== ''
// Two superseded pollr contracts were abandoned in place (v1 stored options as
// JSON in byte arrays; v2 had a single `vote` doctype whose uniqueness rule could
// not enforce single-choice ballots). Their ids are recorded in git history and
// must never be reused; their documents are not readable by the v3 services.
export const POLLR_APP_URL = 'https://pastapastapasta.github.io/pollr'
// The contract the standalone app at POLLR_APP_URL reads (the testnet v3
// deployment above). External poll permalinks only resolve when our polls live
// in that same contract — a devnet clone's polls do not exist there.
export const POLLR_APP_CONTRACT_ID = 'GBCR8JqtXNMZa4B16ZAYm3RkNHrPcU3D36jcAoYWvr8E'
// ---- end pollr block ----

/**
 * Ballot doctypes. On v3/v4 a poll's immutable `multiChoice` flag picks which
 * of `vote` and `multiVote` holds its ballots, and each carries the uniqueness
 * rule that mode needs: `vote` is unique per (poll, voter), `multiVote` per
 * (poll, voter, choice). v7 has only `vote`, unique per (poll, voter).
 */
export const POLLR_DOCUMENT_TYPES = {
  POLL: 'poll',
  VOTE: 'vote',
  MULTI_VOTE: 'multiVote',
} as const

/** The doctype holding a poll's ballots: by its `multiChoice` flag on v3/v4, always `vote` on v7. */
export function pollrVoteDocType(multiChoice: boolean): string {
  return multiChoice && !pollrHasEditableBallots() ? POLLR_DOCUMENT_TYPES.MULTI_VOTE : POLLR_DOCUMENT_TYPES.VOTE
}

// App URL (custom domain on GitHub Pages)
export const APP_URL = 'https://yap.pr'

// Network configuration
//
// `AppNetwork` is what the SDK connects to; `KeyNetwork` is what address and WIF
// encoding follow. They differ on devnet: Dash devnets reuse the testnet address
// and WIF version bytes (moutai's Insight even reports `"network":"testnet"`), so
// every key-derivation and secure-storage call site must stay on 'testnet' there.
// Use `getConfiguredNetwork()` for connections and `keyNetwork()` for key material.
export type AppNetwork = 'testnet' | 'mainnet' | 'devnet'
export type KeyNetwork = 'testnet' | 'mainnet'

export const DEFAULT_NETWORK: AppNetwork = 'testnet'

/** The network the SDK talks to, from `NEXT_PUBLIC_NETWORK`. */
export function getConfiguredNetwork(): AppNetwork {
  const configured = process.env.NEXT_PUBLIC_NETWORK
  if (configured === 'mainnet' || configured === 'devnet' || configured === 'testnet') {
    return configured
  }
  return DEFAULT_NETWORK
}

/** The network whose address/WIF prefixes apply. Devnets use testnet's. */
export function keyNetwork(): KeyNetwork {
  return getConfiguredNetwork() === 'mainnet' ? 'mainnet' : 'testnet'
}

// Contract interaction topology.
//
// Three social contract shapes exist, so three topologies do:
//
// `v2` — testnet (staging, production, /testing),
// `contracts/yappr-social-contract-v2.json`. Replies chain through a single
// polymorphic `parentId`, and like/repost/bookmark/quote all address posts and
// replies through the same `postId`/`quotedPostId` keyspace. Posts and replies
// are ordinary deletable documents.
//
// `v9` — the moutai devnet, `contracts/yappr-social-contract-v9.json`
// (docs/archive/SOCIAL_V9.md, docs/archive/PLATFORM_BETA4_UPGRADE.md). Flat threads
// (`rootPostId` + `replyToReplyId`) with a separate `likeReply` doctype,
// posts-only repost/bookmark and dual quote fields, each reference
// `refersTo`-checked; indexOnly `like`/`likeReply`/`beat` with ranked, count
// and daily-windowed axes; one OPTIONAL inline `post.hashtag` (absent =
// untagged, maxLength 61); permanent post/reply documents whose "delete" is a
// tombstone under consensus-`immutable` property lists; likes bound to the
// target's `$ownerId` by a system-field `propertyAgreement`; contract
// moderation with an elected team, a warning list, optional YAPP costs with
// owner gas sponsorship, a once-per-identity starter grant and credit action
// fees on post/reply; `distinctFrom: $ownerId` on relationship identifiers;
// private-feed writer gates; and `blockFollow.followedBlockers` as a typed
// identifier array.
//
// `v10` — the 4.2.0-beta.7 devnet, `contracts/yappr-social-contract-v10.json`
// (docs/archive/SOCIAL_V10.md). v9's interaction surfaces in the beta.7 grammar
// (`moderatorAbilities`, `refersTo.where`/`findBy`), with real deletes of
// immutable posts and replies instead of tombstones, content up to 1000
// characters / 2000 bytes, no `language` (one global `timeline`), media
// sha256 + dHash beside `mediaUrl`, `keyGeneration` for the private-feed
// epoch, no `beat` (rolling trending on `like.byTrendHashtagPost`/`byTrendPost`), reports the
// moderators resolve with `status`/`resolution`, the `yapprProfile` extension
// of the DashPay profile, and a YAPP that can be neither transferred nor bought.
// The v9 JSON stays in the tree while the client learns v10: moutai (v9) is
// retired, but nothing may read a topology whose contract file is gone.
//
// `v11` — the 5.0.0-beta.1 devnet (sakura), `contracts/yappr-social-contract-v11.json`
// (docs/archive/SOCIAL_V11.md). Every v10 surface, plus three 5.0 keywords: the like
// trend windows `outlivesDelete`, so no like index carries `$createdAt` any
// more (an unlike names no time, and like notifications are timeless); a
// moderator removal of a post or reply keeps its hashtag or thread root and
// its `$createdAt` (`deleteKeepsFields`); and a post or reply older than a
// week is deleted only by the seated team's leader plus two members
// (`deleteWithin` + `deleteSettled`).
//
// `v12` — the 5.0.0-beta.2 devnet (sakura after its 2026-10-06 wipe),
// `contracts/yappr-social-contract-v12.json` (docs/archive/SOCIAL_V12.md). v11 with
// the like and reply-like author indexes (and the hashtag index) kept as one
// counter per post (`summableOffCountIndex`), and `retractedWhen` on post and
// reply so a banned or suspended author can still tombstone its own writing.
//
// `v13` — the mainnet candidate, `contracts/yappr-social-contract-v13.json`
// (docs/archive/SOCIAL_V13.md). v12 with replies bound to their thread (`rootOwnerId`),
// no reply-like author counter, reports of profiles and private content (a
// moderators' `box`) carrying a 50M action fee, media arrays (`mediaUrls`,
// `mediaDigests`, `mediaKinds`), a `live` marker that takes tombstones out of
// `ownerAndTime`, mainnet election windows, and `block`/`blockFilter`/
// `blockFollow` moved to the blocks contract (`NEXT_PUBLIC_YAPPR_BLOCKS_CONTRACT_ID`).
//
// `v14` — the 5.0.0-beta.3 re-cut, `contracts/yappr-social-contract-v14.json`
// (docs/archive/SOCIAL_V14.md). v13 with the rules rewritten in `countPresent`, reports
// withdrawable only while no moderator resolved them (`deleteConstraints`,
// 40147), replies that store no owner (`rootOwnerRecent` and
// `parentOwnerRecent` read `rootPostId.$ownerId` / `replyToReplyId.$ownerId`
// off the referenced documents), and a YAPP that starts unpaused, so the
// optional YAPP token costs can be paid again under beta.3.
//
// `v15` — the 5.0.0-beta.4 re-cut, `contracts/yappr-social-contract-v15.json`
// (docs/archive/SOCIAL_V15.md). v14 with a YAPP that cannot be transferred
// (`transferable: false`), whose costs burn (`effect: 1`) instead of paying the
// contract owner, and that starts with no supply; the byte arrays are written
// as property type shorthands.
//
// `v16` — the 5.0.0-beta.6 cut, `contracts/yappr-social-contract-v16.json`
// (docs/SOCIAL_V16.md). v15 with up to four hashtags per post: `post.hashtag`
// becomes the typed array `post.tags`, and a like repeats the post's list
// (`where { "tags": "tags" }`), so it is counted under every tag of the post.
//
// `v17` — the testnet production cut, `contracts/yappr-social-contract-v17.json`
// (docs/SOCIAL_V17.md). v16 with a `live` marker on the global `timeline`,
// `tagAndTime` and the reply author index (tombstones leave them; every read
// pins `live == true`), no self-likes, https/ipfs-only media, a YAPP no one can
// mint, burn or freeze, and several write-once private feeds per identity
// (`privateFeed` replaces `privateFeedState`).
//
// The intermediate cuts (v3–v8) are gone: none exists on any chain any more,
// and the repo does not keep contracts, generators or batteries that cannot be
// registered. Recover them from git history.
//
// The topologies are wired into the app through `lib/contract-topology.ts`. A
// deployment must set this to match the contract in
// `NEXT_PUBLIC_YAPPR_CONTRACT_ID`; the default keeps testnet/staging/prod on v2.
// `v19` is v17 with the last update height required and kept with both times
// in post/reply/profile removal records (docs/SOCIAL_V19.md); it keeps deletion moderation.
// `v20` is v19 with `replyToReplyId` kept in a reply's removal record, so a
// removed nested reply keeps its place in the thread, and with three ids checked
// for existence on write: a follow request's and a report's target (an identity)
// and an embed's contract (docs/SOCIAL_V20.md).
// `v21` is v20 with no YAPP token and a table of banned tags only the moderators write: a post
// naming a tag banned in it is refused (docs/SOCIAL_V21.md). It needs protocol
// version 15, and no release set selects it yet.
export const CONTRACT_TOPOLOGIES = ['v2', 'v9', 'v10', 'v11', 'v12', 'v13', 'v14', 'v15', 'v16', 'v17', 'v18', 'v19', 'v20', 'v21'] as const

export type ContractTopology = (typeof CONTRACT_TOPOLOGIES)[number]

export const DEFAULT_CONTRACT_TOPOLOGY: ContractTopology = 'v2'

/**
 * The interaction topology of the configured contract, from
 * `NEXT_PUBLIC_CONTRACT_TOPOLOGY`.
 *
 * An ABSENT value defaults to v2, which is what keeps testnet/staging/prod
 * working without the flag. A value that is SET but unrecognized THROWS: it
 * names a cut that no longer exists (a stale `v8`, say), and silently
 * resolving that to v2 would build a client for the wrong contract — a config
 * fault that presents as every write failing schema validation. The throw
 * happens during `next build`, because `app/contract/page.tsx` resolves the
 * topology at module scope, so a mismatched env file cannot ship.
 */
export function getContractTopology(): ContractTopology {
  const configured = process.env.NEXT_PUBLIC_CONTRACT_TOPOLOGY
  if (configured === undefined || configured === '') return DEFAULT_CONTRACT_TOPOLOGY
  const topology = CONTRACT_TOPOLOGIES.find((candidate) => candidate === configured)
  if (!topology) {
    throw new Error(
      `NEXT_PUBLIC_CONTRACT_TOPOLOGY="${configured}" is not a topology this build knows ` +
      `(expected one of ${CONTRACT_TOPOLOGIES.join(', ')}). The contract id and this flag must ` +
      'move as a unit; see lib/constants.ts.'
    )
  }
  return topology
}

// Devnet wiring. A devnet has no public masternode discovery, so the DAPI
// addresses are supplied explicitly and the trusted context (quorum public keys)
// is prefetched from a quorum service. `EvoSDK.devnetTrusted` defaults that to
// `https://quorums.<devnetName>.networks.dash.org`, which does not exist for
// moutai — point NEXT_PUBLIC_QUORUM_URL at a service exposing /quorums,
// /previous and /masternodes instead.
export const DEVNET_NAME = process.env.NEXT_PUBLIC_DEVNET_NAME || 'moutai'
/** Trusted quorum service override for the network selected by this build (all networks). */
export const DEVNET_QUORUM_URL = process.env.NEXT_PUBLIC_QUORUM_URL || ''
export const DAPI_ADDRESSES: readonly string[] = (process.env.NEXT_PUBLIC_DAPI_ADDRESSES || '')
  .split(',')
  .map((address: string) => address.trim())
  .filter(Boolean)

// Insight API configuration for transaction detection
export const INSIGHT_API_URLS = {
  testnet: 'https://insight.testnet.networks.dash.org/insight-api',
  mainnet: 'https://insight.dash.org/insight-api',
  devnet: process.env.NEXT_PUBLIC_INSIGHT_API_URL || 'https://insight.moutai.networks.dash.org/insight-api',
} as const

export const INSIGHT_API_CONFIG = {
  pollIntervalMs: 3000,
  timeoutMs: 120000
} as const

// Document types of the social contract. Avatars live on the profile document,
// direct messages on the DM contract, and notifications are derived client-side.
export const DOCUMENT_TYPES = {
  PROFILE: 'profile',
  POST: 'post',
  REPLY: 'reply',
  LIKE: 'like',
  FOLLOW: 'follow',
  BOOKMARK: 'bookmark',
  BLOCK: 'block',
  BLOCK_FILTER: 'blockFilter',
  BLOCK_FOLLOW: 'blockFollow',
  POST_HASHTAG: 'postHashtag',
  POST_MENTION: 'postMention',
  // Private feed document types (social v17: several write-once feeds per identity)
  FOLLOW_REQUEST: 'followRequest',
  PRIVATE_FEED: 'privateFeed',
  PRIVATE_FEED_GRANT: 'privateFeedGrant',
  PRIVATE_FEED_REKEY: 'privateFeedRekey',
  // Key exchange protocol document types (separate contract)
  LOGIN_KEY_RESPONSE: 'loginKeyResponse',
  BLOG: 'blog',
  BLOG_POST: 'blogPost',
  BLOG_COMMENT: 'blogComment',
  BLOG_FOLLOW: 'blogFollow',
} as const

// Storefront document types (separate contract)
export const STOREFRONT_DOCUMENT_TYPES = {
  STORE: 'store',
  STORE_ITEM: 'storeItem',
  SHIPPING_ZONE: 'shippingZone',
  ITEM_DELIVERABLE: 'itemDeliverable',
  STORE_ORDER: 'storeOrder',
  ORDER_STATUS_UPDATE: 'orderStatusUpdate',
  ORDER_DELIVERY: 'orderDelivery',
  STORE_REVIEW: 'storeReview',
  ITEM_REVIEW: 'itemReview',
  SAVED_ADDRESS: 'savedAddress'
} as const

// DPNS
export const DPNS_DOCUMENT_TYPE = 'domain'
