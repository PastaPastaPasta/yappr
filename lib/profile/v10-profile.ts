import { YAPPR_CONTRACT_ID, YAPPR_PROFILE_CONTRACT_ID } from '@/lib/constants'
import { dashpayProfileExtension, profileExtensionByteCaps, profileExtensionPattern } from '@/lib/contract-topology'
import { normalizeBytes } from '@/lib/bytes'
import { extractErrorMessage, hasConsensusCode } from '@/lib/error-utils'
import { ListLimitError } from '@/lib/typed-array-codecs'
import { keepStoredOtherNetworkUris } from '@/lib/utils/payment-uri'

/**
 * Where a profile lives, and how the v10 split maps onto the one profile
 * shape the app reads (docs/archive/SOCIAL_V10.md, "The DashPay profile and the
 * extension").
 *
 * On v2 and v9 a profile is one `profile` document in the profile contract.
 * On v10 it is two: the DashPay `profile` (the name, the bio as
 * `publicMessage`, and an image avatar with its hash and fingerprint), shared
 * with every DashPay wallet, and the social contract's `yapprProfile`
 * extension (everything else Yappr adds). The extension requires a DashPay
 * profile owned by its writer (40120), so the DashPay profile is written first.
 */

export interface ProfileSource {
  readonly contractId: string
  readonly documentType: string
}

/** The document every profile has: DashPay's `profile` on v10, else the profile contract's. */
export function profileBaseSource(): ProfileSource {
  const v10 = dashpayProfileExtension()
  return v10
    ? { contractId: v10.base.contractId, documentType: v10.base.documentType }
    : { contractId: YAPPR_PROFILE_CONTRACT_ID, documentType: 'profile' }
}

/** The v10 `yapprProfile` extension in the social contract; null on v2 and v9. */
export function profileExtensionSource(): ProfileSource | null {
  const v10 = dashpayProfileExtension()
  return v10 ? { contractId: YAPPR_CONTRACT_ID, documentType: v10.extensionDocType } : null
}

/**
 * The two documents of a v10 profile: `base` is the DashPay `profile` (and
 * the whole profile on v2 and v9), `extension` the social `yapprProfile`.
 */
export type ProfileRole = 'base' | 'extension'

/**
 * The profile document types of the configured cut, base first. Callers that
 * fetch profiles alongside other documents (a composite page, an identity
 * bundle) query each and seed it back into the profile service by role.
 */
export function profileSources(): Array<{ readonly role: ProfileRole; readonly source: ProfileSource }> {
  const extension = profileExtensionSource()
  return [
    { role: 'base', source: profileBaseSource() },
    ...(extension ? [{ role: 'extension' as const, source: extension }] : []),
  ]
}

/** DashPay profile v2's caps on the name and the bio (`publicMessage`). */
export const DASHPAY_PROFILE_LIMITS = { displayName: 25, bio: 140 } as const
/** The profile contract's caps (v2, v9). */
const PROFILE_CONTRACT_LIMITS = { displayName: 50, bio: 160 } as const
/** `yapprProfile.avatar`: a DiceBear recipe, used when DashPay has no `avatarUrl`. */
const EXTENSION_AVATAR_MAX_LENGTH = 128

/** The display name and bio caps of the configured cut, in characters. */
export function profileTextLimits(): { readonly displayName: number; readonly bio: number } {
  return dashpayProfileExtension() ? DASHPAY_PROFILE_LIMITS : PROFILE_CONTRACT_LIMITS
}

/** A recipe with an empty seed and the longest DiceBear style name. */
const LONGEST_EMPTY_RECIPE = JSON.stringify({ seed: '', style: 'adventurer-neutral' })

/** The longest custom DiceBear seed whose recipe the configured cut stores. */
export function avatarSeedMaxLength(): number {
  return dashpayProfileExtension() ? EXTENSION_AVATAR_MAX_LENGTH - LONGEST_EMPTY_RECIPE.length : 100
}

/** An avatar value that is an image URI rather than a DiceBear recipe. */
export function isImageAvatar(avatar: string): boolean {
  return avatar.startsWith('http://') || avatar.startsWith('https://') || avatar.startsWith('ipfs://')
}

/** The fields `yapprProfile` carries, in the profile contract's names. */
const EXTENSION_FIELDS = ['location', 'website', 'bannerUri', 'pronouns', 'nsfw', 'paymentUris', 'socialLinks', 'avatar'] as const
/** How a refused `yapprProfile` text field is named to people. */
const EXTENSION_FIELD_NAMES: Readonly<Record<string, string>> = { location: 'Location', website: 'Website', bannerUri: 'Banner image address', pronouns: 'Pronouns', avatar: 'Avatar' }
/**
 * DashPay profile v2's byte arrays, normalized when read back. Yappr edits
 * only the avatar triple; the payment addresses (and any field a later
 * DashPay adds) ride through a replace untouched.
 */
const DASHPAY_BYTE_FIELDS = new Set(['avatarHash', 'avatarFingerprint', 'corePaymentAddress', 'platformPaymentAddress', 'shieldedAddress'])
const SYSTEM_FIELDS = ['$id', '$ownerId', '$createdAt', '$updatedAt', '$revision'] as const
/** Document metadata an SDK record may carry without the `$` prefix; never content. */
const UNPREFIXED_METADATA_FIELDS = new Set([
  'id', 'ownerId', 'dataContractId', 'type', 'documentType', 'documentTypeName', 'revision', 'entropy',
  'createdAt', 'updatedAt', 'transferredAt',
  'createdAtBlockHeight', 'updatedAtBlockHeight', 'transferredAtBlockHeight',
  'createdAtCoreBlockHeight', 'updatedAtCoreBlockHeight', 'transferredAtCoreBlockHeight',
])
/**
 * `yapprProfile`'s URL patterns, which the profile contract did not have, as
 * the configured cut declares them (v17: https only, and the avatar too).
 */
function extensionUrlRules(): { field: 'website' | 'bannerUri' | 'avatar'; pattern: RegExp; message: string }[] {
  const takesHttp = (pattern: RegExp) => pattern.test('http://example.com')
  const website = profileExtensionPattern('website') ?? /^https?:\/\/.+$/
  const banner = profileExtensionPattern('bannerUri') ?? /^(https?|ipfs):\/\/.+$/
  const avatar = profileExtensionPattern('avatar')
  return [
    { field: 'website', pattern: website, message: takesHttp(website) ? 'Website must start with http:// or https://' : 'Website must start with https://' },
    { field: 'bannerUri', pattern: banner, message: takesHttp(banner) ? 'Banner image must be an http://, https:// or ipfs:// address' : 'Banner image must be an https:// or ipfs:// address' },
    ...(avatar ? [{ field: 'avatar' as const, pattern: avatar, message: 'Avatar image must be an https:// or ipfs:// address' }] : []),
  ]
}

type PlainDocument = Record<string, unknown>

/** A query record's content fields (the SDK may nest them under `data`). */
function contentOf(doc: PlainDocument): PlainDocument {
  const nested = doc.data && typeof doc.data === 'object' && !Array.isArray(doc.data)
  return (nested ? doc.data : doc) as PlainDocument
}

function systemField(doc: PlainDocument, field: typeof SYSTEM_FIELDS[number]): unknown {
  return doc[field] ?? doc[field.slice(1)]
}

/** The style of the generated avatar someone has who chose none. */
export const DEFAULT_RECIPE_STYLE = 'thumbs' as const

/**
 * The recipe an extension is given when it would otherwise be empty
 * (`minProperties: 1`): the owner as the seed, the default style. It draws
 * what the owner has with no avatar at all, and is nobody's choice.
 */
export function placeholderAvatar(ownerId: string): string {
  return JSON.stringify({ seed: ownerId, style: DEFAULT_RECIPE_STYLE })
}

/**
 * A recipe the owner chose for Yappr alone is written style first; one
 * written seed first (the placeholder, and every recipe from before a
 * picture could be kept apart from DashPay's) gives way to DashPay's picture.
 */
const CHOSEN_RECIPE_PREFIX = '{"style"'

/** `recipe` style first: the same avatar, marked as chosen for Yappr alone. Anything that is not a recipe comes back as it is. */
function chosenRecipe(recipe: string): string {
  try {
    const { seed, style } = JSON.parse(recipe) as { seed?: unknown; style?: unknown }
    return typeof seed === 'string' && typeof style === 'string' ? JSON.stringify({ style, seed }) : recipe
  } catch {
    return recipe
  }
}

/**
 * The avatar the owner chose for Yappr alone, which Yappr shows in place of
 * DashPay's picture: an image in the extension, or a recipe written style
 * first. Null when the extension holds none, or a seed-first recipe.
 */
export function ownAvatarOf(extension: PlainDocument | null): string | null {
  const avatar = extension ? contentOf(extension).avatar : undefined
  if (typeof avatar !== 'string' || !avatar) return null
  return isImageAvatar(avatar) || avatar.startsWith(CHOSEN_RECIPE_PREFIX) ? avatar : null
}

/** DashPay's picture, and the avatar chosen for Yappr alone (which Yappr shows in its place). */
export function avatarSourcesOf(base: PlainDocument | null, extension: PlainDocument | null): { dash: string | null; yappr: string | null } {
  const picture = base ? contentOf(base).avatarUrl : undefined
  return { dash: typeof picture === 'string' && picture ? picture : null, yappr: ownAvatarOf(extension) }
}

/**
 * One profile record in the profile contract's shape, from a v10 DashPay
 * profile and extension (either may be missing; null when both are). The
 * name and bio come from DashPay. The avatar is the one the owner chose for
 * Yappr alone when there is one ({@link ownAvatarOf}), else DashPay's image,
 * else the extension's placeholder; everything else is the extension's.
 * System fields are the extension's (when the user joined Yappr), falling
 * back to DashPay's.
 */
export function mergeV10ProfileRecords(base: PlainDocument | null, extension: PlainDocument | null): PlainDocument | null {
  const primary = extension ?? base
  if (!primary) return null
  const baseContent = base ? contentOf(base) : {}
  const extensionContent = extension ? contentOf(extension) : {}

  const merged: PlainDocument = {}
  for (const field of SYSTEM_FIELDS) {
    const value = systemField(primary, field) ?? (base ? systemField(base, field) : undefined)
    if (value !== undefined) merged[field] = value
  }
  for (const field of EXTENSION_FIELDS) {
    if (extensionContent[field] !== undefined) merged[field] = extensionContent[field]
  }
  merged.displayName = typeof baseContent.displayName === 'string' ? baseContent.displayName : ''
  if (typeof baseContent.publicMessage === 'string') merged.bio = baseContent.publicMessage
  if (typeof baseContent.avatarUrl === 'string' && baseContent.avatarUrl && !ownAvatarOf(extension)) merged.avatar = baseContent.avatarUrl
  return merged
}

/**
 * Where an avatar edit goes. `dash`: an image, to the DashPay profile, which
 * Dash wallets and other apps show too. `yappr`: to the extension, which only
 * Yappr reads; DashPay's picture stays as it is.
 */
export type AvatarTarget = 'dash' | 'yappr'

/** The image could not be read here, so it has no hash and fingerprint for the DashPay profile. */
export class AvatarUnreadableError extends ListLimitError {
  constructor() {
    super('Yappr couldn\'t read this image from its host, so it can\'t be added to your Dash profile. Try an image from another host, or upload it.')
    this.name = 'AvatarUnreadableError'
  }
}

/** The edit changes the extension, which is closed until the first moderation team is seated. */
export class YapprProfileClosedError extends ListLimitError {
  constructor() {
    super('That part of your profile opens with posting.')
    this.name = 'YapprProfileClosedError'
  }
}

/** The edit changes both profiles, and whether the extension is open could not be read, so neither is written. */
export class YapprProfileUncheckedError extends ListLimitError {
  constructor() {
    super('Yappr couldn\'t check whether that part of your profile is open. Try again in a moment.')
    this.name = 'YapprProfileUncheckedError'
  }
}

/** The sha256 of the bytes at an image URL and the dHash of the decoded image. */
export interface ImageDigest {
  readonly hash: Uint8Array
  readonly fingerprint: Uint8Array
}

/**
 * A profile edit in the profile contract's field names. `undefined` keeps the
 * stored value; an empty string (or list) removes an optional field. Lists
 * arrive already encoded for the extension.
 */
export interface V10ProfilePatch {
  displayName?: string
  bio?: string
  avatar?: string
  /**
   * Where `avatar` goes. Without it (the mobile engine) an image goes to
   * DashPay when it can be fingerprinted and to the extension when not, and a
   * recipe replaces DashPay's image.
   */
  avatarTarget?: AvatarTarget
  location?: string
  website?: string
  bannerUri?: string
  pronouns?: string
  nsfw?: boolean
  paymentUris?: string[]
  socialLinks?: string[]
}

export interface V10ProfileWrite {
  /** Stored content of each document, or null when it does not exist yet. */
  readonly base: PlainDocument | null
  readonly extension: PlainDocument | null
  readonly patch: V10ProfilePatch
  /**
   * The digest of an image avatar DashPay does not already store. Absent when
   * the image could not be fetched or decoded (a host without CORS, an SVG):
   * the URI then goes in the extension, and DashPay keeps no image.
   */
  readonly avatarDigest?: ImageDigest
  /** The recipe written when the extension would otherwise be empty (`minProperties: 1`): {@link placeholderAvatar}. */
  readonly fallbackAvatar: string
  /**
   * False while the extension's type is closed (a `notYetUsable` interim with
   * no team seated): it is then neither created nor changed, and an edit that
   * needs it is refused with {@link YapprProfileClosedError}.
   */
  readonly extensionWritable?: boolean
}

/** The documents to write, DashPay first; null leaves that document as it is. */
export interface V10ProfileWritePlan {
  readonly base: PlainDocument | null
  readonly extension: PlainDocument | null
}

/** The image avatar URI the patch sets for DashPay and DashPay does not already store, if any. */
export function avatarNeedingDigest(base: PlainDocument | null, patch: V10ProfilePatch): string | null {
  if (patch.avatar === undefined || patch.avatarTarget === 'yappr' || !isImageAvatar(patch.avatar)) return null
  const stored = base ? contentOf(base).avatarUrl : undefined
  return stored === patch.avatar ? null : patch.avatar
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    const left = normalizeBytes(a)
    const right = normalizeBytes(b)
    return !!left && !!right && left.length === right.length && left.every((byte, i) => byte === right[i])
  }
  return JSON.stringify(a) === JSON.stringify(b)
}

function sameContent(a: PlainDocument, b: PlainDocument): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  return Array.from(keys).every((key) => sameValue(a[key], b[key]))
}

/** Set `field` to the trimmed `value`, or remove it when that is empty. */
function applyText(target: PlainDocument, field: string, value: string | undefined): void {
  if (value === undefined) return
  const trimmed = value.trim()
  if (trimmed) target[field] = trimmed
  else delete target[field]
}

function assertMaxLength(value: unknown, max: number, message: string): void {
  if (typeof value === 'string' && Array.from(value).length > max) throw new ListLimitError(message)
}

/**
 * DashPay's content as Yappr writes it back: every content field it stores,
 * byte arrays normalized. A replace overwrites the whole document, so a field
 * dropped here (a wallet's shielded tip address) would be erased.
 */
function baseContentFrom(base: PlainDocument | null): PlainDocument {
  if (!base) return {}
  const out: PlainDocument = {}
  for (const [field, value] of Object.entries(contentOf(base))) {
    if (value === undefined || value === null || field.startsWith('$') || UNPREFIXED_METADATA_FIELDS.has(field)) continue
    if (!DASHPAY_BYTE_FIELDS.has(field)) {
      out[field] = value
      continue
    }
    const bytes = normalizeBytes(value)
    if (bytes) out[field] = bytes
  }
  return out
}

function extensionContentFrom(extension: PlainDocument | null): PlainDocument {
  if (!extension) return {}
  const content = contentOf(extension)
  const out: PlainDocument = {}
  for (const field of EXTENSION_FIELDS) {
    if (content[field] !== undefined) out[field] = content[field]
  }
  return out
}

/**
 * The moderators' fields on social v18's `yapprProfile` (`mod`, `modLabel`):
 * only the team writes them, and a replace that drops or changes one is
 * refused (41124). An unhide clears `mod` alone, so `modLabel` can stand by
 * itself. They ride through every edit exactly as stored and are never
 * edited here.
 */
const EXTENSION_MODERATOR_FIELDS = ['mod', 'modLabel'] as const

function extensionModeratorFieldsFrom(extension: PlainDocument | null): PlainDocument {
  if (!extension) return {}
  const content = contentOf(extension)
  const out: PlainDocument = {}
  for (const field of EXTENSION_MODERATOR_FIELDS) {
    if (content[field] !== undefined && content[field] !== null) out[field] = content[field]
  }
  return out
}

/**
 * The DashPay profile and extension a profile edit produces. A document is
 * written only when it is missing or its content changes, so a user who
 * already has a DashPay profile and keeps its name, bio and avatar adds only
 * the extension. Refuses, with a message for the user, what either contract
 * would refuse after signing.
 */
export function planV10ProfileWrite({ base, extension, patch, avatarDigest, fallbackAvatar, extensionWritable = true }: V10ProfileWrite): V10ProfileWritePlan {
  const storedBase = baseContentFrom(base)
  const storedExtension = extensionContentFrom(extension)
  const nextBase: PlainDocument = { ...storedBase }
  const nextExtension: PlainDocument = { ...storedExtension }

  // A blank name keeps the stored one, as the profile contract's edit does.
  if (patch.displayName?.trim()) nextBase.displayName = patch.displayName.trim()
  applyText(nextBase, 'publicMessage', patch.bio)
  for (const field of ['location', 'website', 'bannerUri', 'pronouns'] as const) {
    applyText(nextExtension, field, patch[field])
  }
  if (patch.nsfw !== undefined) nextExtension.nsfw = patch.nsfw
  for (const field of ['paymentUris', 'socialLinks'] as const) {
    const patched = patch[field]
    if (patched === undefined) continue
    // Tips this build hides for being another network's were never shown, so they stay.
    const list = field === 'paymentUris' ? keepStoredOtherNetworkUris(patched, storedExtension.paymentUris) : patched
    if (list.length > 0) nextExtension[field] = list
    else delete nextExtension[field]
  }

  if (patch.avatar !== undefined) {
    const avatar = patch.avatar.trim()
    const target = patch.avatarTarget
    // An avatar chosen for Yappr alone would cover DashPay's picture, so it goes when DashPay takes one.
    const dropOwnAvatar = () => {
      if (ownAvatarOf(nextExtension)) delete nextExtension.avatar
    }
    const dropDashImage = () => {
      // All three fields travel together.
      delete nextBase.avatarUrl
      delete nextBase.avatarHash
      delete nextBase.avatarFingerprint
    }
    if (target === 'yappr') {
      // DashPay's picture stays as it is.
      if (avatar) nextExtension.avatar = isImageAvatar(avatar) ? avatar : chosenRecipe(avatar)
      else delete nextExtension.avatar
    } else if (avatar && isImageAvatar(avatar)) {
      if (!avatarNeedingDigest(base, { avatar })) {
        dropOwnAvatar()
      } else if (avatarDigest) {
        nextBase.avatarUrl = avatar
        nextBase.avatarHash = avatarDigest.hash
        nextBase.avatarFingerprint = avatarDigest.fingerprint
        dropOwnAvatar()
      } else if (target === 'dash') {
        throw new AvatarUnreadableError()
      } else {
        // No target and an image that could not be fingerprinted: the extension holds it.
        dropDashImage()
        nextExtension.avatar = avatar
      }
    } else if (target === 'dash' && avatar) {
      throw new ListLimitError('A generated avatar can only be kept on Yappr.')
    } else {
      // A recipe with no target, or no avatar: DashPay's image goes.
      dropDashImage()
      if (avatar) nextExtension.avatar = avatar
      else delete nextExtension.avatar
    }
  }
  if (!extensionWritable && !sameContent(meaningOf(storedExtension), meaningOf(nextExtension))) throw new YapprProfileClosedError()
  if (extensionWritable && Object.keys(nextExtension).length === 0) nextExtension.avatar = fallbackAvatar

  const writeBase = !base || !sameContent(storedBase, nextBase)
  if (writeBase) {
    // A DashPay profile created here always carries a name, though DashPay
    // itself only asks for one property (a wallet's may have none).
    if (!base && !nextBase.displayName) throw new ListLimitError('Display name is required')
    if (Object.keys(nextBase).length === 0) throw new ListLimitError('Your Dash profile needs a name, a bio or an avatar')
    assertMaxLength(nextBase.displayName, DASHPAY_PROFILE_LIMITS.displayName,
      `Display name must be at most ${DASHPAY_PROFILE_LIMITS.displayName} characters`)
    assertMaxLength(nextBase.publicMessage, DASHPAY_PROFILE_LIMITS.bio,
      `Bio must be at most ${DASHPAY_PROFILE_LIMITS.bio} characters`)
  }
  for (const { field, pattern, message } of extensionUrlRules()) {
    const value = nextExtension[field]
    if (typeof value === 'string' && !pattern.test(value)) throw new ListLimitError(message)
  }
  // v17's byte caps, checked before either write so a DashPay change never lands ahead of a refused extension.
  for (const [field, maxBytes] of Object.entries(profileExtensionByteCaps())) {
    const value = nextExtension[field]
    if (typeof value === 'string' && new TextEncoder().encode(value).length > maxBytes) {
      throw new ListLimitError(`${EXTENSION_FIELD_NAMES[field] ?? 'This field'} is too long. Shorten it and try again.`)
    }
  }
  assertMaxLength(nextExtension.avatar, EXTENSION_AVATAR_MAX_LENGTH, typeof nextExtension.avatar === 'string' && isImageAvatar(nextExtension.avatar)
    ? patch.avatarTarget === 'yappr'
      ? `This image's address is over ${EXTENSION_AVATAR_MAX_LENGTH} characters, too long to keep only on Yappr. Upload the image instead.`
      : `The avatar image could not be read to fingerprint it, and its address is over ${EXTENSION_AVATAR_MAX_LENGTH} characters; try uploading it instead`
    : `The avatar settings must be at most ${EXTENSION_AVATAR_MAX_LENGTH} characters; try a shorter seed`)

  // The moderators' fields go back as stored, after every check and outside
  // the comparison: they decide nothing about whether the author changed it.
  return {
    base: writeBase ? nextBase : null,
    extension: !extensionWritable || (extension && sameContent(storedExtension, nextExtension)) ? null : { ...nextExtension, ...extensionModeratorFieldsFrom(extension) },
  }
}

/** Extension content with what says nothing left out: "not adult content" is the same as no setting. */
function meaningOf(content: PlainDocument): PlainDocument {
  const { nsfw, ...rest } = content
  return nsfw === true ? content : rest
}

/** `ContractBoundedKeyOutOfBoundsError`: the signing key is bound to another contract. */
const CONTRACT_BOUNDED_KEY_OUT_OF_BOUNDS = 20014

/**
 * The refusal of a DashPay profile write signed with a key bound to another
 * contract (an app key scoped to the social contract), as a message for the
 * user; null for any other error. The login does not yet ask the wallet for a
 * `DashPay/profile` binding (docs/archive/SOCIAL_V10.md), so such a key cannot create
 * or edit the DashPay half of a profile.
 */
export function dashpayKeyBoundsRefusal(error: unknown): ListLimitError | null {
  if (!hasConsensusCode(error, [CONTRACT_BOUNDED_KEY_OUT_OF_BOUNDS]) &&
      !/ContractBoundedKeyOutOfBounds/i.test(extractErrorMessage(error))) return null
  return new ListLimitError('The key you signed in with is limited to Yappr and cannot write your Dash profile. Sign in with your identity\'s authentication key to create or edit it.')
}
