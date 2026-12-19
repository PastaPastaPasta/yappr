/**
 * Shared plumbing for the devnet content-seeding scripts (scripts/seed/*).
 *
 * Everything here is either pure (corpus parsing, persona validation, document
 * building, checkpoint folding) or read-only against the repo (env files,
 * contract JSONs). Network I/O lives in the two entry points and in
 * asset-lock-lib.mjs, so the `--self-test` harnesses can exercise this module
 * without touching the devnet.
 *
 * Hard-won gotchas honored here (see scripts/verify-lib.mjs and
 * scripts/provision-test-identity.mjs):
 *  - `Document.fromObject` with raw-byte identifiers is the only document
 *    construction that survives wasm-sdk 4.1+ (the `Document` constructor
 *    corrupts Uint8Array properties).
 *  - A fresh devnet SDK must run one proved epoch query BEFORE touching a v14
 *    contract (protocol-version ratchet), and must cache the contract for
 *    token-cost proof verification.
 *  - Quorum rotations kill the trusted context mid-run ("Quorum not found in
 *    cache" / "no available addresses"); the only cure is a full reconnect, so
 *    all callers hold a proxy handle that can be re-pointed.
 *  - Never print private keys or WIFs; ledgers are written with mode 600.
 */
import { existsSync, readFileSync, renameSync, writeFileSync, appendFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { getPublicKey, utils as secpUtils } from '@noble/secp256k1';
import { ripemd160 } from '@noble/hashes/legacy.js';
import { sha256 } from '@noble/hashes/sha2.js';
import bs58 from 'bs58';
import bs58check from 'bs58check';
import {
  BatchTransition,
  BatchedTransition,
  Document,
  DocumentActionFeeAgreement,
  DocumentCreateTransition,
  Identifier,
  PlatformVersion,
  PrivateKey,
  TokenPaymentInfo,
} from '@dashevo/evo-sdk';
import { REPO_ROOT, readEnvFile, privateKeyToWif } from '../derive-identities.mjs';
import { describeErr } from '../owner-keys.mjs';
import { actionFeeOf, indexedTags, socialShapes } from '../social-shapes.mjs';
import { buildSdk, insightUrl, keyNetwork, network } from '../sdk-env.mjs';

export { describeErr, REPO_ROOT, readEnvFile, insightUrl, keyNetwork, network };

// ---- File locations (all gitignored: .seed-*.local*) -------------------------

export const TREASURY_KEY_FILE = join(REPO_ROOT, '.seed-treasury.local.key');
export const LEDGER_FILE = join(REPO_ROOT, '.seed-identities.local.json');
export const PROGRESS_FILE = join(REPO_ROOT, '.seed-progress.local.json');
export const REPORT_FILE = join(REPO_ROOT, '.seed-report.local.json');

// ---- Network / contract constants --------------------------------------------

export const YAPP_TOKEN_POSITION = 0;

/**
 * The social topologies the seeder writes: v10, v11, v12 and v13. v11 (docs/archive/SOCIAL_V11.md) keeps every
 * create shape the seeder writes; it differs in deletes (tombstones), unlikes and moderation,
 * which the seeder never does. v12 (docs/archive/SOCIAL_V12.md) changes only how the like author and
 * hashtag indexes store (counters) and who may tombstone, not what a create carries. v13
 * (docs/archive/SOCIAL_V13.md) does change creates: posts carry `live`, replies `rootOwnerId`, a reply like
 * no `replyAuthor`, media are arrays; `SOCIAL_SHAPES` builds them off the configured file. v14
 * (docs/archive/SOCIAL_V14.md) is v13 whose replies store no owner (`{ rootPostId, replyToReplyId? }`: the
 * notification windows derive the root and parent owners). v15 (docs/archive/SOCIAL_V15.md) writes what v14
 * writes; only its YAPP differs (not transferable, costs burn). v16 (docs/SOCIAL_V16.md) is v15 whose
 * post carries up to four tags in the typed array `tags` (one `hashtag` before) and whose like repeats
 * the post's list exactly (`SOCIAL_SHAPES.tags`). v17 (docs/SOCIAL_V17.md) writes what v16 writes
 * (`SOCIAL_SHAPES.reply` adds the reply's `live`); its YAPP can no longer be minted, so the
 * owner-mint top-ups of provision-seed-identities.mjs and feature-seed-lib.mjs are refused there.
 * All take their profiles from DashPay plus `yapprProfile`.
 */
export const SEEDED_TOPOLOGIES = ['v10', 'v11', 'v12', 'v13', 'v14', 'v15', 'v16', 'v17', 'v19', 'v20', 'v21', 'v22'];
/** The social contract the seeder writes (the configured topology's file), read once: every limit and cost below comes from it. */
const SOCIAL_CONTRACT = JSON.parse(readFileSync(join(REPO_ROOT,
  `contracts/yappr-social-contract-${SEEDED_TOPOLOGIES.includes(envValue('NEXT_PUBLIC_CONTRACT_TOPOLOGY')) ? envValue('NEXT_PUBLIC_CONTRACT_TOPOLOGY') : 'v10'}.json`), 'utf8'));
const SOCIAL_DOCUMENT_SCHEMAS = SOCIAL_CONTRACT.documentSchemas;
/** The post, reply, reply-like and media builders for the configured cut (scripts/social-shapes.mjs). */
export const SOCIAL_SHAPES = socialShapes(SOCIAL_CONTRACT);

/**
 * YAPP create costs per doctype (the v10 JSON's tokenCost; v9's are the same).
 * v10 has no `repost` doctype: a repost is a post quoting its target with no
 * content, so it costs a post.
 */
export const TOKEN_COST = Object.fromEntries(['post', 'reply', 'like', 'likeReply']
  .map((docType) => [docType, SOCIAL_DOCUMENT_SCHEMAS[docType].tokenCost?.create.amount ?? 0]));
/** v21 and v22 have no YAPP: every write pays credits, and nothing is granted or minted. */
const YAPP_TOKEN = SOCIAL_CONTRACT.tokens?.['0'];
/** The once-per-identity YAPP starter grant a persona may claim. */
export const STARTER_GRANT = BigInt(YAPP_TOKEN?.distributionRules.oncePerIdentityDistribution.amount ?? 0);
/**
 * True when the configured cut's YAPP is paused for good (v10–v13: starts
 * paused, no one may unpause it; the app's `yappIsPausedForGood`, not its
 * `yappIsLocked`). v14's starts unpaused and pays YAPP again. From Platform 5.0.0-beta.3
 * (dashpay/platform#5325) a document `tokenCost` paid with a paused token is
 * refused 40711 as a PAID error, so the seeder pays credits there (the web
 * client does the same, lib/payment-preference.ts). Credits land on beta.2 too.
 */
/** v17 funds YAPP only through each actor's starter claim. */
export const YAPP_MINT_DISABLED = !YAPP_TOKEN || YAPP_TOKEN.manualMintingRules?.authorizedToMakeChange?.$type === 'noOne';
export const YAPP_LOCKED = !YAPP_TOKEN || (YAPP_TOKEN.startAsPaused === true && YAPP_TOKEN.emergencyActionRules?.authorizedToMakeChange?.$type === 'noOne');
/** TokenOncePerIdentityDistributionAlreadyClaimedError: a second claim. */
export const ALREADY_CLAIMED = /\bcode"?\s*[=:]\s*40722\b|already claimed/i;

/** One identity's balance off a `tokens.balances` answer (0 when absent). */
export async function tokenBalance(read, sdk, tokenId, identityId) {
  const balances = await read(() => sdk.tokens.balances([identityId], tokenId));
  return (balances instanceof Map ? balances.get(identityId) : undefined) ?? 0n;
}
/** Base URL posts are linked as in seeded content ({{link:REF}} substitution). */
export const POST_LINK_BASE = 'https://yap.pr/devnet/post/?id=';
/** base58 of a 32-byte id is at most 44 chars — the worst case a link expands to. */
export const POST_LINK_MAX = POST_LINK_BASE.length + 44;

function envValue(name) {
  if (process.env[name]) return process.env[name];
  return readEnvFile(join(REPO_ROOT, '.env.devnet'))[name] || undefined;
}

/** The social contract under seed (post/reply/like/… doctypes). */
export function socialContractId() {
  const id = envValue('NEXT_PUBLIC_YAPPR_CONTRACT_ID');
  if (!id) throw new Error('NEXT_PUBLIC_YAPPR_CONTRACT_ID missing from the environment and .env.devnet');
  return id;
}

/**
 * The DashPay contract: v10's base profile (a system contract, the same id on
 * every network). The social `yapprProfile` extension requires a DashPay
 * `profile` owned by its writer (ownerRefersTo, 40120 otherwise).
 */
export const DASHPAY_CONTRACT_ID = 'Bwr4WHCPz5rFVAD87RqTs3izo4zpzwsEdKPWUT1NS1C7';

/**
 * The contract profiles are read from: DashPay on v10, the unified profile
 * contract (NEXT_PUBLIC_YAPPR_PROFILE_CONTRACT_ID) before it.
 */
export function profileContractId() {
  if (SEEDED_TOPOLOGIES.includes(envValue('NEXT_PUBLIC_CONTRACT_TOPOLOGY'))) return DASHPAY_CONTRACT_ID;
  const id = envValue('NEXT_PUBLIC_YAPPR_PROFILE_CONTRACT_ID');
  if (!id) throw new Error('NEXT_PUBLIC_YAPPR_PROFILE_CONTRACT_ID missing from the environment and .env.devnet');
  return id;
}

// ---- Document shapes (social v10/v11/v12/v13/v14/v15/v16) ---------------------
//
// The seeder writes to the devnet social contract, v10
// (contracts/yappr-social-contract-v10.json), v11 or v12 (-v11.json, -v12.json,
// the same create shapes) or v13 (-v13.json: `live`, `rootOwnerId`, no
// `likeReply.replyAuthor`, media arrays, all through `SOCIAL_SHAPES`) or v14
// (-v14.json: v13 with no stored reply owner, `parentOwnerId` and `rootOwnerId`
// dropped by `SOCIAL_SHAPES.reply`) or v15 (-v15.json: v14's shapes, a
// non-transferable YAPP) or v16 (-v16.json: v15 whose post names its tags in
// the typed array `tags`); nothing else exists to seed. The corpus format keeps `"hashtag": ""` for "untagged", and on chain
// that is an ABSENT property: an untagged post OMITS `hashtag`, and a like of
// it OMITS `like.hashtag` too — a `where` entry treats both-absent as
// agreement, while sending `''` is consensus mismatch 40127. The like's
// delete-by-values tuple must reproduce the same absence (it is the same value
// tuple). There is no `beat` companion any more: the like itself carries
// the rolling hashtag window (`like.byTrendHashtagPost`, skipped when untagged).
// On v16 a post is indexed under 1 to 4 tags, the typed array `tags` (its
// `minItems` is 1, so an untagged post still OMITS it and `[]` is refused), and
// a like repeats its post's list exactly, the same elements in the same order
// (`where { "tags": "tags" }`); the like is entered once under each tag. A
// corpus post may name that list in `tags`; without one the post is indexed
// under `[hashtag]` (`postTags`). v10 to v15 index one tag and ignore `tags`.
// There is no `language` either. A post or reply naming `mediaUrl` must carry
// `mediaHash` (sha256 of the bytes) and `mediaFingerprint` (8-byte dHash)
// beside it (`mediaFieldsFor`); on v13 the same item is a one-entry
// `mediaUrls` / `mediaDigests` / `mediaKinds`. post and reply creates agree to an action fee,
// and their token costs are `optional` with the contract owner offering the
// gas — see `actionFeeFor` / `paymentInfo` below.

/**
 * The longest tag (the ranked key-size ceiling): `post.hashtag` / `like.hashtag`
 * maxLength up to v15, each `post.tags` / `like.tags` element's on v16.
 */
export const HASHTAG_MAX = (SOCIAL_DOCUMENT_SCHEMAS.post.properties.tags?.items ?? SOCIAL_DOCUMENT_SCHEMAS.post.properties.hashtag).maxLength;

/**
 * The tag list a corpus op may carry, held to v16's `post.tags` whatever cut is
 * configured: a corpus is cut-independent, so its bounds come off the one cut
 * that indexes several tags per post, not off the configured one.
 */
const CORPUS_TAG_SCHEMA = JSON.parse(readFileSync(join(REPO_ROOT, 'contracts/yappr-social-contract-v16.json'), 'utf8')).documentSchemas.post.properties.tags;
/** How many tags a corpus post or quote may name (v16's `post.tags.maxItems`, 4); the web client refuses a post naming more. */
export const CORPUS_TAGS_MAX = CORPUS_TAG_SCHEMA.maxItems;
const CORPUS_TAG_PATTERN = new RegExp(CORPUS_TAG_SCHEMA.items.pattern);
const CORPUS_TAG_MAX_LENGTH = CORPUS_TAG_SCHEMA.items.maxLength;

/**
 * Every tag a corpus `content` names, in the order the web client indexes them
 * (`indexedTags`: the hashtags in content order, then the cashtags, lowercase,
 * distinct), with no cap. Each `{{link:REF}}` reads as the link it expands to;
 * the post id it ends in names no tag.
 */
export const corpusContentTags = (content) => indexedTags(substituteLinks(content, () => ''), Infinity, CORPUS_TAG_MAX_LENGTH);

/**
 * The tags a post is indexed under on the configured cut, in order, for a
 * corpus post/quote op or a post's ref record: its `tags` list on a cut that
 * indexes several (v16) when it carries a non-empty one, else `[hashtag]` when
 * `hashtag` is a non-empty string, else `[]`. A one-tag cut (v10 to v15) only
 * ever writes `[hashtag]` and ignores `tags`. `''` and an absent `hashtag` are
 * equivalent ("untagged"), and so are `[]` and an absent `tags`.
 */
export function postTags({ hashtag, tags } = {}) {
  if (SOCIAL_SHAPES.cut.tagArray && Array.isArray(tags) && tags.length > 0) return [...tags];
  return typeof hashtag === 'string' && hashtag !== '' ? [hashtag] : [];
}

/**
 * The tag fields a post ref record carries: `hashtag` as the corpus gave it
 * (`''` = untagged) and, on a cut that indexes several tags, the `tags` list
 * the post was written with. A like copies that list, so the record keeps what
 * was WRITTEN rather than re-deriving it. A one-tag cut records no `tags`, so
 * its journal reads as it did before v16.
 */
export function refTagFields(op) {
  const written = postTags(op);
  return { hashtag: op.hashtag ?? '', ...(SOCIAL_SHAPES.cut.tagArray && written.length > 0 ? { tags: written } : {}) };
}

/**
 * A ref record as the checkpoint folds it: `{ kind, id, ownerId, hashtag,
 * tags? }`. A record journaled before v16 carries no `tags` key and replays
 * exactly as before (`postTags` falls back to its `hashtag`).
 */
export function refRecordOf(record) {
  return {
    kind: record.kind,
    id: record.id,
    ownerId: record.ownerId,
    hashtag: record.hashtag ?? '',
    ...(Array.isArray(record.tags) && record.tags.length > 0 ? { tags: [...record.tags] } : {}),
  };
}

/**
 * Refuses to seed a contract of another shape: every write below is a v10
 * document, and a stale `NEXT_PUBLIC_CONTRACT_TOPOLOGY` would otherwise spend
 * credits on writes consensus rejects.
 */
export function requireSeededTopology() {
  const configured = envValue('NEXT_PUBLIC_CONTRACT_TOPOLOGY');
  if (!SEEDED_TOPOLOGIES.includes(configured)) {
    throw new Error(`NEXT_PUBLIC_CONTRACT_TOPOLOGY is ${configured ?? 'unset'}; the seeder only writes ${SEEDED_TOPOLOGIES.join('/')} documents`);
  }
}

/**
 * The configured cut's tag property (or its absence) for a post/quote/like
 * document (`SOCIAL_SHAPES.tags` of {@link postTags}): `hashtag` up to v15, the
 * whole list as `tags` on v16. `''` and absent inputs are equivalent
 * ("untagged") so a checkpoint ref recorded either way replays to an identical
 * document.
 */
export function hashtagProps(hashtag, tags) {
  return SOCIAL_SHAPES.tags(postTags({ hashtag, tags }));
}

/**
 * The like doc's data value tuple for a target post ref record. Used for the
 * create AND for delete-by-values (indexOnly deletes carry the whole value
 * tuple) — both must mirror the post's `where` values exactly, including
 * hashtag ABSENCE and, on v16, the post's whole tag list in its order.
 * `postAuthor` binds to the post's `$ownerId`.
 */
export function likeValueTuple(target) {
  return {
    postId: bs58.decode(target.id),
    ...hashtagProps(target.hashtag, target.tags),
    postAuthor: bs58.decode(target.ownerId),
  };
}

/**
 * The likeReply value tuple for a target reply ref record, for the create and
 * the delete-by-values alike: `replyAuthor` binds to the reply's `$ownerId` up
 * to v12; v13 likes a reply by its id alone.
 */
export function likeReplyValueTuple(target) {
  return SOCIAL_SHAPES.likeReply({ replyId: bs58.decode(target.id), replyAuthor: bs58.decode(target.ownerId) });
}

// ---- Key material -------------------------------------------------------------

/** Dash testnet P2PKH version byte; devnets reuse testnet prefixes. */
const P2PKH_VERSION = { testnet: 0x8c, mainnet: 0x4c };

/** Random secp256k1 keypair, hex-encoded (the only form the ledgers persist). */
export function generateKeypairHex() {
  const privateKeyBytes = secpUtils.randomSecretKey();
  return {
    privateKeyHex: Buffer.from(privateKeyBytes).toString('hex'),
    publicKeyHex: Buffer.from(getPublicKey(privateKeyBytes, true)).toString('hex'),
  };
}

/** P2PKH address for a compressed public key on the active key network. */
export function addressFor(publicKeyHex) {
  const hash160 = ripemd160(sha256(Buffer.from(publicKeyHex, 'hex')));
  const payload = new Uint8Array(21);
  payload[0] = P2PKH_VERSION[keyNetwork()];
  payload.set(hash160, 1);
  return bs58check.encode(payload);
}

/** Compressed testnet WIF for a 64-hex private key (fed to IdentitySigner, never printed). */
export function wifFromHex(privateKeyHex) {
  if (!/^[0-9a-fA-F]{64}$/.test(privateKeyHex ?? '')) throw new Error('expected a 64-hex private key');
  return privateKeyToWif(Uint8Array.from(Buffer.from(privateKeyHex, 'hex')));
}

/**
 * The identity key layout every seed identity registers — same purposes and
 * security levels provision-test-identity.mjs registers for the e2e bots.
 * Key 1 (AUTHENTICATION/CRITICAL) signs all state transitions.
 */
export const IDENTITY_KEY_ROLES = [
  { keyId: 0, purpose: 'authentication', securityLevel: 'master' },
  { keyId: 1, purpose: 'authentication', securityLevel: 'critical' },
  { keyId: 2, purpose: 'authentication', securityLevel: 'high' },
  { keyId: 3, purpose: 'transfer', securityLevel: 'critical' },
  { keyId: 4, purpose: 'encryption', securityLevel: 'medium' },
];
export const CRITICAL_AUTH_KEY_ID = 1;

/** Fresh random key set for one seed identity, hex only. */
export function generateIdentityKeySet() {
  return IDENTITY_KEY_ROLES.map((role) => ({ ...role, ...generateKeypairHex() }));
}

// ---- Ledger (.seed-identities.local.json) -------------------------------------
//
// Per-identity state machine, always persisted BEFORE the broadcast the state
// change depends on, so no funds are ever stranded behind key material that
// existed only in memory:
//
//   planned    one-shot asset-lock key + identity key set generated & saved
//   funded     the SPLIT tx paying the one-shot address is broadcast
//   locked     the asset-lock special tx is broadcast (outpoint = txid:0)
//   registered identity created on Platform (identityId recorded)
//   profiled   profile document created on the unified profile contract
//   named      DPNS label registered
//   ready      YAPP purchased (or purchase skipped with --yapp 0)

export const IDENTITY_STATES = ['planned', 'funded', 'locked', 'registered', 'profiled', 'named', 'ready'];

export function stateRank(state) {
  const rank = IDENTITY_STATES.indexOf(state);
  if (rank === -1) throw new Error(`unknown ledger state "${state}"`);
  return rank;
}

/** Atomic, owner-only write: temp file + rename, chmod 600. */
export function writePrivateFile(path, contents) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, contents, { mode: 0o600 });
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

const bigintReplacer = (_, value) => (typeof value === 'bigint' ? `${value}n` : value);

export function loadLedger(file = LEDGER_FILE) {
  if (!existsSync(file)) return { network: network(), createdAt: new Date().toISOString(), identities: [] };
  const ledger = JSON.parse(readFileSync(file, 'utf8'));
  if (ledger.network !== network()) {
    throw new Error(`${file} was written for network "${ledger.network}", current NETWORK is "${network()}"`);
  }
  return ledger;
}

export function saveLedger(ledger, file = LEDGER_FILE) {
  writePrivateFile(file, JSON.stringify(ledger, bigintReplacer, 2) + '\n');
}

export function ledgerEntry(ledger, personaIdx) {
  return ledger.identities.find((entry) => entry.personaIdx === personaIdx) ?? null;
}

// ---- Personas -----------------------------------------------------------------

/**
 * DPNS label constraints for seed handles: [a-z0-9-], 3–19 chars, no leading or
 * trailing hyphen, and at least one digit 2–9 — a label containing a 2–9 digit
 * can never match DPNS's contested-name pattern, so registration never enters
 * a masternode vote.
 */
export function validateHandle(handle, { allowContested = false } = {}) {
  if (typeof handle !== 'string') return 'handle must be a string';
  if (!/^[a-z0-9-]{3,19}$/.test(handle)) return `handle "${handle}" must be [a-z0-9-], 3-19 chars`;
  if (handle.startsWith('-') || handle.endsWith('-')) return `handle "${handle}" must not start or end with a hyphen`;
  // A label with no digit 2-9 matches DPNS's contested pattern ^[a-zA-Z01-]{3,19}$
  // and its registration enters a masternode vote instead of landing at once.
  // Hero personas (alice / bob / carol) opt in with `contested: true` and the
  // provisioner handles the vote flow; everyone else must carry a digit.
  if (!allowContested && !/[2-9]/.test(handle)) return `handle "${handle}" needs at least one digit 2-9 (avoids DPNS contested names)`;
  return null;
}

/**
 * The field limits a persona must fit: v10's DashPay profile (displayName 25,
 * publicMessage 140 — the persona `bio`) beside the social `yapprProfile`
 * extension (location, website, avatar recipe). DashPay's are its v2 schema,
 * which every network carries; the extension's are read from the checked-in
 * v10 JSON. Tighter than the retired profile contract's 50/160 everywhere, so
 * a persona valid here is valid on either.
 */
export function profileLimits() {
  const extension = SOCIAL_DOCUMENT_SCHEMAS.yapprProfile.properties;
  return { ...extension, displayName: { maxLength: DASHPAY_PROFILE_LIMITS.displayName }, bio: { maxLength: DASHPAY_PROFILE_LIMITS.publicMessage } };
}

/** DashPay profile v2 (system contract): the field lengths a persona's name and bio must fit. */
export const DASHPAY_PROFILE_LIMITS = { displayName: 25, publicMessage: 140 };

/**
 * A persona's v10 profile as two documents: the DashPay `profile` (name and
 * bio; no avatarUrl, since a DiceBear recipe has no bytes to hash) and the
 * social `yapprProfile` extension, written after it.
 */
export function profileDocumentsFor(persona) {
  return {
    dashpay: {
      displayName: persona.displayName,
      ...(persona.bio ? { publicMessage: persona.bio } : {}),
    },
    extension: {
      ...(persona.location ? { location: persona.location } : {}),
      ...(persona.website ? { website: persona.website } : {}),
      avatar: avatarFieldFor(persona),
    },
  };
}

/** DiceBear styles the app's avatar renderer accepts (unified-profile-service.ts). */
export const DICEBEAR_STYLES = [
  'adventurer', 'avataaars', 'big-ears', 'big-smile', 'bottts', 'croodles',
  'fun-emoji', 'lorelei', 'micah', 'miniavs', 'notionists', 'open-peeps',
  'personas', 'pixel-art', 'thumbs',
];

/** Deterministic DiceBear style for an avatar seed (stable across runs). */
export function dicebearStyleFor(avatarSeed) {
  const digest = sha256(Buffer.from(String(avatarSeed), 'utf8'));
  return DICEBEAR_STYLES[digest[0] % DICEBEAR_STYLES.length];
}

/** The `avatar` field value the app parses: JSON {seed, style}. */
export function avatarFieldFor(persona) {
  return JSON.stringify({ seed: persona.avatarSeed, style: dicebearStyleFor(persona.avatarSeed) });
}

export function validatePersona(persona, limits) {
  const errors = [];
  if (!Number.isInteger(persona.idx) || persona.idx < 0) errors.push('idx must be a non-negative integer');
  const handleError = validateHandle(persona.handle, { allowContested: persona.contested === true });
  if (handleError) errors.push(handleError);
  if (typeof persona.displayName !== 'string' || persona.displayName.trim().length < 1) {
    errors.push('displayName is required');
  } else if (codePointLength(persona.displayName) > (limits.displayName?.maxLength ?? 50)) {
    errors.push(`displayName exceeds ${limits.displayName?.maxLength ?? 50} chars`);
  }
  if (persona.bio !== undefined && (typeof persona.bio !== 'string' || codePointLength(persona.bio) > (limits.bio?.maxLength ?? 160))) {
    errors.push(`bio exceeds ${limits.bio?.maxLength ?? 160} chars`);
  }
  if (persona.location !== undefined && (typeof persona.location !== 'string' || persona.location.length > (limits.location?.maxLength ?? 50))) {
    errors.push(`location exceeds ${limits.location?.maxLength ?? 50} chars`);
  }
  if (persona.website !== undefined) {
    const max = limits.website?.maxLength ?? 200;
    if (typeof persona.website !== 'string' || persona.website.length > max) errors.push(`website exceeds ${max} chars`);
    else if (!new RegExp(limits.website?.pattern ?? '^https?://.+$').test(persona.website)) errors.push(`website must match ${limits.website?.pattern ?? '^https?://.+$'}`);
  }
  if (persona.avatarSeed === undefined || String(persona.avatarSeed).length === 0) errors.push('avatarSeed is required');
  const avatarMax = limits.avatar?.maxLength ?? 512;
  const avatarJson = avatarFieldFor({ avatarSeed: persona.avatarSeed ?? '' });
  if (avatarJson.length > avatarMax) {
    errors.push(`avatar JSON exceeds ${avatarMax} chars (avatarSeed too long)`);
  } else if (limits.avatar?.maxBytes !== undefined && Buffer.byteLength(avatarJson, 'utf8') > limits.avatar.maxBytes) {
    // v17 caps the avatar at 384 bytes as well.
    errors.push(`avatar JSON exceeds ${limits.avatar.maxBytes} bytes (avatarSeed too long)`);
  }
  return errors;
}

/** Loads and validates a personas file. Throws with every problem listed. */
export function loadPersonas(file) {
  const personas = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(personas) || personas.length === 0) throw new Error(`${file} must be a non-empty array`);
  const limits = profileLimits();
  const problems = [];
  const seenIdx = new Set();
  const seenHandles = new Set();
  personas.forEach((persona, i) => {
    for (const error of validatePersona(persona, limits)) problems.push(`persona[${i}]: ${error}`);
    if (seenIdx.has(persona.idx)) problems.push(`persona[${i}]: duplicate idx ${persona.idx}`);
    seenIdx.add(persona.idx);
    if (seenHandles.has(persona.handle)) problems.push(`persona[${i}]: duplicate handle "${persona.handle}"`);
    seenHandles.add(persona.handle);
  });
  if (problems.length > 0) throw new Error(`invalid personas file ${file}:\n  ${problems.join('\n  ')}`);
  return personas;
}

// ---- Corpus (JSONL) -----------------------------------------------------------

export const OP_TYPES = ['post', 'quote', 'reply', 'like', 'likeReply', 'repost', 'follow', 'bookmark'];
/** One dedupe kind for both: a v10 repost is a bare quote, and an author quotes or reposts a target once (40105). */
const QUOTE_OR_REPOST = 'quote or repost';
const MEDIA_URL_PATTERN = /^(https?|ipfs):\/\/.+$/;
const LINK_PLACEHOLDER = /\{\{link:([A-Za-z0-9_-]+)\}\}/g;
/** `post.content` / `reply.content` maxLength, in code points (v10). */
export const CONTENT_MAX = SOCIAL_DOCUMENT_SCHEMAS.post.properties.content.maxLength;
/** `post.content` / `reply.content` maxBytes, in UTF-8 bytes (v10: 10421 over it). */
export const CONTENT_MAX_BYTES = SOCIAL_DOCUMENT_SCHEMAS.post.properties.content.maxBytes;
/** One media URL's maxLength: `mediaUrl` up to v12, each `mediaUrls` item on v13. */
export const MEDIA_URL_MAX = (SOCIAL_DOCUMENT_SCHEMAS.post.properties.mediaUrl ?? SOCIAL_DOCUMENT_SCHEMAS.post.properties.mediaUrls.items).maxLength;

/** Code points, as `maxLength` counts them (an emoji is one, not two UTF-16 units). */
export const codePointLength = (text) => Array.from(text).length;
export const utf8Length = (text) => Buffer.byteLength(text, 'utf8');

/** How much every {{link:REF}} can grow `content` by. The link text is ASCII, so as many bytes as characters. */
function linkGrowth(content) {
  let growth = 0;
  for (const match of content.matchAll(LINK_PLACEHOLDER)) growth += POST_LINK_MAX - match[0].length;
  return growth;
}

/** Worst-case rendered length of `content` once every {{link:REF}} expands, in code points. */
export const expandedContentLength = (content) => codePointLength(content) + linkGrowth(content);
/** Worst-case UTF-8 byte length of `content` once every {{link:REF}} expands. */
export const expandedContentBytes = (content) => utf8Length(content) + linkGrowth(content);

/** Replaces {{link:REF}} with the deployed post URL. `resolve(ref)` → base58 post id. */
export function substituteLinks(content, resolve) {
  return content.replace(LINK_PLACEHOLDER, (_, ref) => `${POST_LINK_BASE}${resolve(ref)}`);
}

/**
 * Parses and validates a corpus JSONL string against the format in
 * CORPUS_FORMAT.md. Every structural rule is enforced here so the executor can
 * assume a well-formed op stream:
 *  - refs are unique and defined before use, with the right kind
 *    (post/quote refs for likes/bookmarks/quotes, reply refs for likeReply,
 *    either for reposts and reply parents);
 *  - authors and follow targets are known persona idx values;
 *  - content fits 500 chars even after {{link}} expansion;
 *  - duplicate interactions that would die as 40105 on chain (same author
 *    liking/bookmarking/following the same target twice, or quoting or
 *    reposting it more than once in all: a v10 repost IS a quote, and
 *    ownerAndQuotedPost / ownerAndQuotedReply allow one per author and target)
 *    are rejected up front as generator bugs.
 *
 * Hashtags are held to the contract's maxLength ({@link HASHTAG_MAX}) — an
 * over-long tag is a generator bug and is rejected, never rewritten.
 *
 * Tags: a post's or quote's content names at most {@link CORPUS_TAGS_MAX}
 * distinct tags (hashtags then cashtags, the web client's rule; the client
 * refuses a post naming more), and its optional `tags` list is exactly those,
 * in that order. Both hold on every cut, against v16's `post.tags`, since a
 * corpus is cut-independent; a malformed list is rejected, never rewritten.
 *
 * Returns `{ ops, stats }`; each op carries its 1-based `line`.
 */
export function parseCorpus(text, personas) {
  const hashtagMax = HASHTAG_MAX;
  const hashtagPattern = new RegExp(`^$|^[a-z0-9_]{1,${hashtagMax}}$`);
  const personaIdxSet = new Set(personas.map((p) => p.idx));
  const refs = new Map(); // ref -> 'post' | 'reply'
  const authors = new Map(); // target ref -> persona idx, for distinctFrom on release cuts
  const dedupe = new Set();
  const ops = [];
  const stats = Object.fromEntries(OP_TYPES.map((t) => [t, 0]));
  const problems = [];
  const lines = text.split('\n');

  const fail = (line, message) => problems.push(`line ${line}: ${message}`);

  lines.forEach((raw, i) => {
    const line = i + 1;
    const trimmed = raw.trim();
    if (!trimmed) return;
    let op;
    try {
      op = JSON.parse(trimmed);
    } catch (e) {
      fail(line, `not valid JSON: ${e.message}`);
      return;
    }
    if (!OP_TYPES.includes(op.type)) {
      fail(line, `unknown type "${op.type}"`);
      return;
    }
    if (!personaIdxSet.has(op.author)) fail(line, `author ${op.author} is not a persona idx`);

    const requireEarlierRef = (ref, kinds, label) => {
      if (typeof ref !== 'string' || !ref) return fail(line, `${label} is required`);
      const kind = refs.get(ref);
      if (!kind) return fail(line, `${label} "${ref}" is not defined earlier in the corpus`);
      if (!kinds.includes(kind)) return fail(line, `${label} "${ref}" is a ${kind}, expected ${kinds.join('/')}`);
      return undefined;
    };

    const checkContent = (content) => {
      if (typeof content !== 'string') return fail(line, 'content must be a string');
      for (const match of content.matchAll(LINK_PLACEHOLDER)) {
        const target = refs.get(match[1]);
        if (!target) fail(line, `{{link:${match[1]}}} references a ref not defined earlier`);
        else if (target !== 'post') fail(line, `{{link:${match[1]}}} must reference a post ref, got ${target}`);
      }
      const expanded = expandedContentLength(content);
      if (expanded > CONTENT_MAX) fail(line, `content can expand to ${expanded} characters (max ${CONTENT_MAX})`);
      const bytes = expandedContentBytes(content);
      if (bytes > CONTENT_MAX_BYTES) fail(line, `content can expand to ${bytes} UTF-8 bytes (max ${CONTENT_MAX_BYTES})`);
      return undefined;
    };

    const checkMediaUrl = (mediaUrl) => {
      if (mediaUrl === undefined) return;
      if (typeof mediaUrl !== 'string' || mediaUrl.length > MEDIA_URL_MAX || !MEDIA_URL_PATTERN.test(mediaUrl)) {
        fail(line, `mediaUrl must match ${MEDIA_URL_PATTERN} and fit ${MEDIA_URL_MAX} chars`);
      }
    };

    // The content names at most CORPUS_TAGS_MAX distinct tags, and `tags` (optional)
    // is exactly the ones it names, in order: a v16 like must repeat the list.
    const checkTags = (content, tags) => {
      if (typeof content !== 'string') return undefined; // checkContent reports it
      const named = corpusContentTags(content);
      if (named.length > CORPUS_TAGS_MAX) {
        fail(line, `content names ${named.length} distinct tags (${named.join(', ')}); a post is indexed under at most ${CORPUS_TAGS_MAX}`);
      }
      if (tags === undefined) return undefined;
      if (!Array.isArray(tags) || tags.length === 0 || tags.length > CORPUS_TAGS_MAX) return fail(line, `tags must be a list of 1 to ${CORPUS_TAGS_MAX} tags`);
      const malformed = tags.filter((tag) => typeof tag !== 'string' || tag.length > CORPUS_TAG_MAX_LENGTH || !CORPUS_TAG_PATTERN.test(tag));
      if (malformed.length > 0) return fail(line, `tags ${JSON.stringify(malformed)} must match ${CORPUS_TAG_SCHEMA.items.pattern} (maxLength ${CORPUS_TAG_MAX_LENGTH})`);
      if (new Set(tags).size !== tags.length) return fail(line, `tags ${JSON.stringify(tags)} name a tag twice`);
      if (JSON.stringify(tags) !== JSON.stringify(named)) fail(line, `tags ${JSON.stringify(tags)} must be the tags the content names, in order: ${JSON.stringify(named)}`);
      return undefined;
    };

    const defineRef = (ref, kind) => {
      if (typeof ref !== 'string' || !ref) return fail(line, 'ref is required');
      if (refs.has(ref)) return fail(line, `duplicate ref "${ref}"`);
      refs.set(ref, kind);
      authors.set(ref, op.author);
      return undefined;
    };

    const dedupeKey = (kind, target) => {
      const key = `${kind}:${op.author}:${target}`;
      if (dedupe.has(key)) fail(line, `duplicate ${kind} by author ${op.author} on ${target} (would be a 40105 on chain)`);
      dedupe.add(key);
    };

    switch (op.type) {
      case 'post':
        defineRef(op.ref, 'post');
        checkContent(op.content);
        checkMediaUrl(op.mediaUrl);
        if (typeof op.hashtag !== 'string' || !hashtagPattern.test(op.hashtag)) {
          fail(line, `hashtag "${op.hashtag}" must match ^$|^[a-z0-9_]{1,${hashtagMax}}$ ('' = untagged; maxLength ${hashtagMax})`);
        }
        checkTags(op.content, op.tags);
        if (op.sensitive !== undefined && typeof op.sensitive !== 'boolean') fail(line, 'sensitive must be a boolean');
        break;
      case 'quote':
        requireEarlierRef(op.quotedRef, ['post'], 'quotedRef');
        dedupeKey(QUOTE_OR_REPOST, op.quotedRef);
        defineRef(op.ref, 'post');
        checkContent(op.content);
        checkMediaUrl(op.mediaUrl);
        if (typeof op.hashtag !== 'string' || !hashtagPattern.test(op.hashtag)) {
          fail(line, `hashtag "${op.hashtag}" must match ^$|^[a-z0-9_]{1,${hashtagMax}}$`);
        }
        checkTags(op.content, op.tags);
        break;
      case 'reply':
        requireEarlierRef(op.rootRef, ['post'], 'rootRef');
        requireEarlierRef(op.parentRef, ['post', 'reply'], 'parentRef');
        defineRef(op.ref, 'reply');
        checkContent(op.content);
        checkMediaUrl(op.mediaUrl);
        break;
      case 'like':
        requireEarlierRef(op.targetRef, ['post'], 'targetRef');
        if (SOCIAL_DOCUMENT_SCHEMAS.like.properties.postAuthor?.distinctFrom === '$ownerId' && authors.get(op.targetRef) === op.author) fail(line, 'an identity cannot like its own post on this cut (10419)');
        dedupeKey('like', op.targetRef);
        break;
      case 'likeReply':
        requireEarlierRef(op.targetRef, ['reply'], 'targetRef');
        // v17's refersTo rejects a reply owned by the liker (40127).
        if (SOCIAL_DOCUMENT_SCHEMAS.likeReply.properties.replyId.refersTo?.where?.['$ownerId']?.notEqual === '$ownerId' && authors.get(op.targetRef) === op.author) fail(line, 'an identity cannot like its own reply on this cut (40127)');
        dedupeKey('likeReply', op.targetRef);
        break;
      case 'repost':
        requireEarlierRef(op.targetRef, ['post', 'reply'], 'targetRef');
        dedupeKey(QUOTE_OR_REPOST, op.targetRef);
        break;
      case 'bookmark':
        requireEarlierRef(op.targetRef, ['post'], 'targetRef');
        dedupeKey('bookmark', op.targetRef);
        break;
      case 'follow':
        if (!personaIdxSet.has(op.target)) fail(line, `follow target ${op.target} is not a persona idx`);
        if (op.target === op.author) fail(line, 'an identity cannot follow itself');
        dedupeKey('follow', op.target);
        break;
      default:
        break;
    }

    stats[op.type] += 1;
    ops.push({ ...op, line });
  });

  if (problems.length > 0) {
    throw new Error(`invalid corpus (${problems.length} problem(s)):\n  ${problems.slice(0, 40).join('\n  ')}${problems.length > 40 ? '\n  …' : ''}`);
  }
  return { ops, stats };
}

/**
 * YAPP a corpus costs in total and per persona idx (create tokenCosts).
 *
 * `paysCredits(authorIdx)` excludes the authors a run has paying in credits
 * instead: their writes cost no YAPP at all, so counting them would over-fund
 * the run and hide an actually underfunded author.
 */
export function corpusYappCost(ops, { paysCredits = () => false } = {}) {
  const perAuthor = new Map();
  let total = 0;
  const costOf = { post: TOKEN_COST.post, quote: TOKEN_COST.post, reply: TOKEN_COST.reply, like: TOKEN_COST.like, likeReply: TOKEN_COST.likeReply, repost: TOKEN_COST.post };
  for (const op of ops) {
    const cost = costOf[op.type] ?? 0;
    if (cost === 0 || paysCredits(op.author)) continue;
    total += cost;
    perAuthor.set(op.author, (perAuthor.get(op.author) ?? 0) + cost);
  }
  return { total, perAuthor };
}

/**
 * Whether persona `idx` pays its token-priced writes in CREDITS rather than
 * YAPP, for a run asking for `fraction` of its actors to do so (the contract's optional
 * token costs — the "free usage" path where the write carries no
 * `$tokenPaymentInfo` and the signer pays credits as for an unpriced action).
 *
 * Deterministic in the persona index alone, so a resumed run keeps every actor
 * on the currency it started with: switching mid-run would leave an author
 * funded for neither path. The multiplier is coprime with 1000, so consecutive
 * indexes land on a full-period permutation rather than in author-block
 * buckets the way a bare `idx % n` would; the self-test pins the resulting
 * share.
 */
export function paysInCredits(idx, fraction) {
  if (!(fraction > 0)) return false;
  if (fraction >= 1) return true;
  return ((Number(idx) * 2654435761) % 1000) / 1000 < fraction;
}

// ---- Checkpoint journal (.seed-progress.local.json) ---------------------------
//
// Append-only JSON-lines journal: one object per executed corpus line, so a
// crash never loses more than the op in flight and a resume replays nothing.
// Later lines win (a retried failure appends a fresh record).
//   {"line":12,"status":"done","type":"post","ref":"p001","id":"…","ownerId":"…","hashtag":"","at":"…"}
//   {"line":31,"status":"failed","type":"like","error":"…","at":"…"}
//
// A ref's `hashtag` may be recorded as '' OR be absent from the record — both
// mean "untagged" and MUST replay identically: the fold normalizes to '' here,
// and the doc builders (`hashtagProps`) map '' to property absence. Never
// treat the journal's hashtag as always-a-meaningful-string.
//
// On v16 a post's record also carries `tags`, the list the post was written
// with (`…,"hashtag":"dash","tags":["dash","gm"],…`), which its likes repeat.
// A record without the key (journaled on a one-tag cut, or before v16) means
// `[hashtag]` (or nothing when untagged), exactly what such a post wrote.

export function loadProgress(file = PROGRESS_FILE) {
  const completed = new Map(); // line -> record
  const failed = new Map();
  const refs = new Map(); // ref -> {kind, id, ownerId, hashtag, tags?}
  if (!existsSync(file)) return { completed, failed, refs };
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let record;
    try {
      record = JSON.parse(trimmed);
    } catch {
      continue; // a torn final line from a crash mid-append
    }
    if (record.status === 'done') {
      completed.set(record.line, record);
      failed.delete(record.line);
      if (record.ref) refs.set(record.ref, refRecordOf(record));
    } else if (record.status === 'failed') {
      if (!completed.has(record.line)) failed.set(record.line, record);
    }
  }
  return { completed, failed, refs };
}

export function appendProgress(record, file = PROGRESS_FILE) {
  if (!existsSync(file)) {
    writePrivateFile(file, '');
  }
  appendFileSync(file, JSON.stringify({ ...record, at: new Date().toISOString() }, bigintReplacer) + '\n', { mode: 0o600 });
}

// ---- Documents ----------------------------------------------------------------

export const randomEntropy = () => crypto.getRandomValues(new Uint8Array(32));

/** DIP-30: the low 40 bits of an identity contract nonce are the sequence; the rest is a revision bitset. */
export const NONCE_SEQUENCE_MASK = (1n << 40n) - 1n;

/**
 * Protocol 14 document id (platform#4859): it commits to the identity contract
 * nonce of the create transition, so it exists only once that nonce is
 * assigned. From 4.2.0-beta.4 wasm-dpp2 derives it (platform#4868); this is a
 * thin wrapper over `Document.generateId` at the latest platform version, the
 * same derivation `lib/document-id.ts` uses in the browser and the one
 * `new DocumentCreateTransition` re-derives. Needs the wasm module initialized.
 */
export function deriveDocumentIdBytes({ contractId, ownerId, docType, entropy, nonce }) {
  return Document.generateId(docType, ownerId, contractId, entropy, BigInt(nonce));
}

/**
 * `Document.fromObject` with raw-byte identifiers — the only construction that
 * survives wasm-sdk 4.1+ (the `Document` constructor corrupts Uint8Array
 * properties). Mirrors scripts/verify-lib.mjs `buildDocument`.
 *
 * The id a create carries depends on its identity contract nonce (protocol 14):
 *  - pass `nonce` when the transition is built by hand with a known nonce
 *    (pipeline.mjs) — the id is derived here and is the one Platform stores;
 *  - pass `id` for a replace or a delete of an existing document;
 *  - pass neither for a create that goes through `sdk.documents.create()`: the
 *    SDK assigns the nonce, derives the id, sets it back on `document` and
 *    returns the confirmed Document. The `$id` built here is then a PLACEHOLDER
 *    and the returned `id` is `null` — read the real one with `createdId()`.
 */
export function buildDocument({ contractId, docType, ownerId, data, entropy, revision = 1n, createdAt, id, nonce }) {
  const idBytes = id
    ?? (nonce !== undefined ? deriveDocumentIdBytes({ contractId, ownerId, docType, entropy, nonce }) : randomEntropy());
  const document = Document.fromObject(
    {
      $formatVersion: '0',
      $id: idBytes,
      $ownerId: bs58.decode(ownerId),
      $dataContractId: bs58.decode(contractId),
      $type: docType,
      $revision: revision,
      ...(entropy ? { $entropy: entropy } : {}),
      ...(createdAt !== undefined ? { $createdAt: createdAt } : {}),
      ...data,
    },
    PlatformVersion.current()
  );
  return { document, id: (id || nonce !== undefined) ? bs58.encode(idBytes) : null };
}

/**
 * The id of a document `sdk.documents.create()` just stored, from the confirmed
 * Document it RETURNED. Deliberately not read off the caller's document: the SDK
 * only writes the final id back onto it after the wait succeeds, so on a throw
 * (the DAPI 504 quirk) the caller's `$id` is still the placeholder and trusting
 * it would "confirm" a document that does not exist. A create that threw landed
 * (if it landed) under an id nobody client-side knows — read it back by value
 * (`findRecentByValues`) or not at all.
 */
export function createdId(created) {
  return asBase58(created?.id);
}

/** Base58 of an identifier however a query surface hands it back (string, Identifier, bytes). */
export function asBase58(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  if (typeof value.toBase58 === 'function') return value.toBase58();
  return bs58.encode(Uint8Array.from(value));
}

/** Value equality between a field as written and as Platform returns it (BigInt integers, byte arrays). */
function sameValue(written, stored) {
  if (stored === undefined || stored === null) return false;
  try {
    if (written instanceof Uint8Array) return asBase58(stored) === bs58.encode(written);
    if (typeof written === 'bigint' || typeof stored === 'bigint') return BigInt(written) === BigInt(stored);
    if (typeof written === 'object' && written !== null) return JSON.stringify(written) === JSON.stringify(stored);
    return written === stored;
  } catch {
    return false; // a value that cannot even be coerced is not the one we wrote
  }
}

/** Tolerance between this machine's clock and the block time Platform stamps into `$createdAt`. */
const CLOCK_SKEW_MS = 120_000;

/**
 * The stored id of a document known only by its values — the readback for a
 * create that threw after broadcasting. From protocol 14 the id of a document
 * is derived from the nonce `documents.create()` picked internally, so a create
 * that landed but reported an error left no id behind; this scans the owner's
 * most recent documents of the type (`$ownerId` is indexed on every stored
 * social doctype, `$createdAt` on most) for one whose every written field
 * matches, and returns its base58 id or `null`.
 *
 * `since` (ms) bounds the scan to documents created at or after that instant
 * (minus a clock-skew allowance): a battery MUST pass the time it started its
 * write, or a byte-identical document from an earlier run would score a
 * refused write as accepted. Seeders deliberately omit it on the pre-write
 * probe so a resumed run with a lost checkpoint adopts its own earlier
 * document, which also means two logical keys with identical payloads would
 * resolve to one document, and a retried post may adopt an OLDER identical
 * post by the same author and hand that id to the ops that reference it.
 *
 * The residual risks, accepted and stated rather than hidden: a stored doctype
 * without a distinctive value set (two identical posts by one author) cannot
 * be told apart, so a retry after such a throw may write the document twice;
 * a payload with non-deterministic bytes (a DM's fresh AES-GCM IV) is only
 * recognisable within the call that built it, so after a lost checkpoint it
 * is written again; and an owner with more than `limit` documents of the type
 * newer than the one sought is not recognised at all.
 *
 * `scope` (`{ where, orderBy }`) replaces the owner scan for a doctype with no
 * `$ownerId` index (storefront's `orderStatusUpdate` is listed only by
 * `orderId`); candidates are still required to be `ownerId`'s.
 */
export async function findRecentByValues(sdk, { contractId, docType, ownerId, data, since, limit = 100, scope }) {
  const fields = Object.entries(data ?? {});
  if (fields.length === 0) return null; // nothing to match on — every candidate would "match"
  // A v13 post is listed by its author on [live, $ownerId, $createdAt], which holds only posts
  // carrying `live`: without the pin no index serves `$ownerId ==` and the scan finds nothing.
  const owner = (docType === 'post' || docType === 'reply') && data.live === true ? [['live', '==', true], ['$ownerId', '==', ownerId]] : [['$ownerId', '==', ownerId]];
  const base = { dataContractId: contractId, documentTypeName: docType, where: scope?.where ?? owner, limit };
  // Checked before the transient patterns: an index refusal never succeeds on retry,
  // whatever else its (truncated) text happens to contain.
  const transient = (text) => !NOT_QUERYABLE_BY_OWNER.test(text) && (TRANSPORT_COLLAPSE.test(text) || RETRYABLE.test(text));
  let result;
  try {
    result = await sdk.documents.query({ ...base, orderBy: scope?.orderBy ?? [['$createdAt', 'desc']] });
  } catch (e) {
    // Only an index-shape refusal falls back to an unordered page (a doctype
    // whose owner index carries no $createdAt); transport faults propagate so
    // the caller's `readback` retries them instead of scanning a random page.
    if (transient(describeErr(e))) throw e;
    try {
      result = await sdk.documents.query(base);
    } catch (inner) {
      const innerText = describeErr(inner);
      if (transient(innerText)) throw inner;
      // Some doctypes cannot be reached by `$ownerId` at all — storefront's
      // `shippingZone` indexes only (storeId, name) and (storeId, priority), so
      // the query is refused "where clause on non indexed property". That is a
      // permanent fact about the schema, not a fault to retry: answer "no
      // match found" and let the caller decide the write did not land, rather
      // than aborting every rejection probe on such a type.
      if (NOT_QUERYABLE_BY_OWNER.test(innerText)) return null;
      throw inner;
    }
  }
  const floor = since === undefined ? null : BigInt(Math.floor(since - CLOCK_SKEW_MS));
  const docs = result instanceof Map ? [...result.values()] : Object.values(result ?? {});
  for (const doc of docs) {
    if (!doc) continue;
    const stored = doc.toObject ? doc.toObject() : doc;
    if (!stored) continue;
    if (scope && asBase58(stored.$ownerId) !== ownerId) continue;
    if (floor !== null && stored.$createdAt !== undefined && BigInt(stored.$createdAt) < floor) continue;
    if (fields.every(([name, value]) => sameValue(value, stored[name]))) return asBase58(stored.$id ?? doc.id);
  }
  return null;
}

/**
 * Token payment for a token-priced doctype (post/reply/like/likeReply; a repost is a post).
 *
 * `gasFeesPaidBy: 2` (PreferContractOwner) is the offer the social types make: the
 * contract owner pays the gas of a token-paid create when it can, else the
 * signer does. Never ask for `1` (ContractOwner, insisting) — the type does not
 * offer it and insisting is 40129. Omitting the bag ENTIRELY is the credits
 * path on the `optional: true` costs; there is no fallback the other way
 * (payment info with too little YAPP is a 40700 refusal), so callers choose
 * before signing.
 */
export function paymentInfo(tokenCost, { gasFeesPaidBy = 0 } = {}) {
  return tokenCost
    ? {
        tokenPaymentInfo: new TokenPaymentInfo({
          tokenContractPosition: YAPP_TOKEN_POSITION,
          maximumTokenCost: BigInt(tokenCost),
          ...(gasFeesPaidBy ? { gasFeesPaidBy } : {}),
        }),
      }
    : {};
}

/** The gas offer the social contract's token-paid creates may ask for. */
export const PREFER_CONTRACT_OWNER = 2;
/** How far above the multiplier the signer knew the executing epoch's may be (percent). */
export const FEE_MULTIPLIER_TOLERANCE_PERCENT = 20;
/** Agreed when the epoch read fails: 40132 is certain without an agreement, 40134 unlikely at 1.0x. */
export const DEFAULT_FEE_MULTIPLIER_PERMILLE = 1000n;

/**
 * What `docType`'s create costs in YAPP, and how that payment may be made:
 * `{ amount, optional, gasFeesPaidBy }`, read off the committed contract. The
 * gas offer is a property of the doctype, independent of whether it charges
 * an action fee — inferring one from the other would send a payer the type
 * never offered (40129).
 */
export function tokenCostFor(docType) {
  const create = SOCIAL_DOCUMENT_SCHEMAS[docType]?.tokenCost?.create;
  if (!create) return null;
  return { amount: create.amount, optional: create.optional === true, gasFeesPaidBy: create.gasFeesPaidBy ?? 0 };
}

/**
 * The action fee `docType`'s create charges, or null when it charges none
 * (everything but `post` and `reply` on the social contract, and `report`
 * from v13). Read off the committed contract JSON so no amount is ever
 * transcribed: a mismatch is a paid 40133. `schemas` names another contract's
 * document schemas (blog v7). One reading for every contract:
 * `actionFeeOf` in scripts/social-shapes.mjs.
 */
export function actionFeeFor(docType, schemas = SOCIAL_DOCUMENT_SCHEMAS) {
  return actionFeeOf(schemas, docType);
}

/**
 * The `$actionFeeAgreement` options for a declared fee: the exact amounts, each
 * pot on its own, plus the multiplier the signer knew for `feeMultiplier`
 * pricing (naming one for a `fixed` fee is the same 40133 mismatch). Pure, so
 * `--self-test` pins it without a network.
 */
export function actionFeeAgreementOptions(fee, knownPermille) {
  return {
    owner: fee.owner,
    moderators: fee.moderators,
    ...(fee.pricing === 'feeMultiplier'
      ? { feeMultiplier: { knownPermille: BigInt(knownPermille), increaseTolerancePercent: FEE_MULTIPLIER_TOLERANCE_PERCENT } }
      : {}),
  };
}

/** The current epoch's fee multiplier, read once per process (callers refresh on a 40134). */
let cachedFeeMultiplierPermille = null;
export async function feeMultiplierPermille(sdk) {
  if (cachedFeeMultiplierPermille !== null) return cachedFeeMultiplierPermille;
  try {
    cachedFeeMultiplierPermille = BigInt((await sdk.epoch.current()).feeMultiplierPermille);
  } catch (error) {
    console.log(`     (epoch read failed, agreeing at ${DEFAULT_FEE_MULTIPLIER_PERMILLE} permille: ${describeErr(error).slice(0, 120)})`);
    return DEFAULT_FEE_MULTIPLIER_PERMILLE;
  }
  return cachedFeeMultiplierPermille;
}

/**
 * A rejection saying the epoch's fee multiplier outran what the agreement
 * tolerated (40134). The amounts were right; only the multiplier this process
 * cached went stale — which happens when a long run crosses an epoch boundary.
 */
export const FEE_MULTIPLIER_NOT_TOLERATED = /\bcode"?\s*[=:]\s*40134\b|documentactionfeemultipliernottolerated|fee multiplier is/i;

/**
 * Forgets the cached multiplier so the next agreement re-reads the epoch.
 * Called from the retry loops on a 40134: without it every later create in the
 * run re-agrees at the same stale value and is refused for the same reason.
 */
export function forgetFeeMultiplier() {
  cachedFeeMultiplierPermille = null;
}

/** The document schemas each REGISTERED contract declares, read once per process. */
const registeredSchemas = new Map();

/**
 * The schemas `contractId` was registered with, as the chain holds them: a
 * deployment registered from an earlier cut of a file (sakura's and the retired
 * staging rehearsal's v17 sets predate D41's fees) declares other fees than the committed JSON,
 * and agreeing to the file's amount there is a paid 40133.
 */
export async function registeredSchemasOf(sdk, contractId) {
  if (!registeredSchemas.has(contractId)) {
    const contract = await sdk.contracts.fetch(contractId);
    if (!contract?.schemas) throw new Error(`contract ${contractId} could not be read to agree to its fees`);
    registeredSchemas.set(contractId, contract.schemas);
  }
  return registeredSchemas.get(contractId);
}

/**
 * The agreement a create of `docType` must carry, or undefined when the action
 * is unpriced. Reads the epoch multiplier on first use. `schemas` as for
 * {@link actionFeeFor}; with `contractId`, the fee is the one that contract
 * was REGISTERED with (a live write), whatever the committed file says.
 */
export async function feeAgreementFor(sdk, docType, schemas = SOCIAL_DOCUMENT_SCHEMAS, { contractId } = {}) {
  const fee = actionFeeFor(docType, contractId ? await registeredSchemasOf(sdk, contractId) : schemas);
  if (!fee) return undefined;
  return new DocumentActionFeeAgreement(actionFeeAgreementOptions(fee, await feeMultiplierPermille(sdk)));
}

/**
 * A create built and signed BY HAND, the only shape that can carry an
 * `$actionFeeAgreement`: `sdk.documents.create` (`DocumentCreateOptions`)
 * offers `document`, `identityKey`, `signer`, `tokenPaymentInfo` and
 * `settings` — and nothing for the agreement — so every post/reply create on a
 * social contract goes through here or it is a paid 40132.
 *
 * Protocol 14 derives the id from the transition's identity contract nonce, so
 * the nonce is taken first and the id derived up front by wasm-dpp2
 * (`deriveDocumentIdBytes`); the id is therefore known BEFORE the broadcast,
 * unlike the facade path. Returns `{ id }` — the same shape `createdId` reads
 * off a facade-created Document — so callers' acceptance logic is unchanged.
 *
 * `onDerivedId(id)` receives that id after signing and before anything is sent: a
 * broadcast that lands while its wait throws (the DAPI 504 quirk) returns
 * nothing, and a caller reconciling by id needs it then. Looking the document
 * up by value instead needs an owner index, which not every doctype keeps
 * (blog v7 drops them from `blogPost` and `blogComment`).
 */
export async function createWithAgreement(sdk, { contractId, docType, ownerId, wif, identityKey, data, entropy, agreement, payment = {}, onDerivedId }) {
  const rawNonce = (await sdk.wasm.getIdentityContractNonce(ownerId, contractId)) ?? 0n;
  const nonce = (BigInt(rawNonce) & NONCE_SEQUENCE_MASK) + 1n;
  const { document, id } = buildDocument({ contractId, docType, ownerId, data, entropy, nonce });
  const transition = new DocumentCreateTransition({
    document,
    identityContractNonce: nonce,
    ...payment,
    ...(agreement ? { actionFeeAgreement: agreement } : {}),
  });
  const batch = BatchTransition.fromBatchedTransitions([new BatchedTransition(transition.toDocumentTransition())], ownerId, 0);
  const stateTransition = batch.toStateTransition();
  stateTransition.setIdentityContractNonce(nonce);
  stateTransition.sign(PrivateKey.fromWIF(wif), identityKey);
  onDerivedId?.(id);
  try {
    await sdk.stateTransitions.broadcastAndWait(stateTransition);
  } finally {
    // A lost confirmation can hide a landed manual write too. Invalidate the
    // facade cache after every attempted broadcast, preserving its original error.
    // The binding consumes an Identifier and may throw synchronously.
    try {
      await sdk.wasm.refreshIdentityNonce(new Identifier(ownerId));
    } catch (error) {
      console.log(`     (nonce cache refresh failed after ${docType} create: ${describeErr(error).slice(0, 120)})`);
    }
  }
  return { id };
}

/**
 * One create: the hand-built batch when an `$actionFeeAgreement` has to ride
 * along or the caller needs its id before broadcast and provides a WIF;
 * otherwise the facade (signer-only actors keep their existing path).
 * Both resolve to something
 * `createdId` can read an id off, so a caller's acceptance logic does not care
 * which path ran. `actor` is a seeder actor: `{ ownerId, identityKey, signer,
 * wif }`.
 */
export function createDocument(sdk, { contractId, actor, docType, document, data, entropy, agreement, payment = {}, onDerivedId }) {
  if (!agreement && (!onDerivedId || !actor.wif)) {
    return sdk.documents.create({ document, identityKey: actor.identityKey, signer: actor.signer, ...payment });
  }
  return createWithAgreement(sdk, {
    contractId, docType, ownerId: actor.ownerId, wif: actor.wif, identityKey: actor.identityKey,
    data, entropy, agreement, payment, onDerivedId,
  });
}

// ---- Resilient SDK handle ------------------------------------------------------
//
// A quorum the quorum service does not list leaves the trusted context without
// its key (beta.4 fetches a missing key itself, so only then) — the cure is a FULL
// reconnect (fresh EvoSDK + protocol-version ratchet + contract re-cache). The
// returned `sdk` is a proxy that always forwards to the live instance, so a
// swap is transparent to in-flight helpers.

/** Errors that mean "this SDK instance is dead", not "this request was refused". */
export const TRANSPORT_COLLAPSE = /no available addresses|invalid quorum|quorum not found/i;
/** Confirmation-wait shapes that do NOT mean the write was refused (readback decides). */
export const WAIT_MAYBE_LANDED = /\b504\b(?! bytes)|gateway|deadline|timed? ?out|timeout|wait.*state.*transition|AffectedState/i;
/**
 * A proof the SDK had no quorum key for (beta.6 `QuorumKeyUnavailable`, ~15-20 s
 * around every quorum rotation while the quorum source lags the chain). On a
 * write's result it says nothing about the write, which may have landed, and
 * readbacks fail the same way until the gap closes (lib/quorum-gap.ts).
 */
export const QUORUM_GAP = /quorum key unavailable|quorum not found|invalid quorum|quorum source unavailable/i;
/** How long readback keeps trying through a quorum gap before it gives up. */
export const QUORUM_GAP_SETTLE_MS = 30_000;

/**
 * After a write threw: false when the error is a refusal; otherwise (a gateway
 * timeout on the wait, or a dead SDK, which is reconnected first) waits a beat
 * and answers `probe()`, the chain's word on whether the write landed. Through
 * a quorum gap a probe that fails on the gap is asked again until it closes.
 */
export async function landedAfter(handle, error, probe) {
  const text = describeErr(error);
  if (!WAIT_MAYBE_LANDED.test(text) && !TRANSPORT_COLLAPSE.test(text)) return false;
  if (TRANSPORT_COLLAPSE.test(text)) await handle.reconnect(text);
  const deadline = Date.now() + (QUORUM_GAP.test(text) ? QUORUM_GAP_SETTLE_MS : 0);
  for (;;) {
    await sleep(3000);
    try {
      return await probe();
    } catch (probeError) {
      if (Date.now() >= deadline || !QUORUM_GAP.test(describeErr(probeError))) throw probeError;
    }
  }
}
/**
 * A query refused because the doctype has no index for the where clause. Unlike
 * a transport fault this never succeeds on retry, so `findRecentByValues`
 * answers null instead of propagating it.
 */
export const NOT_QUERYABLE_BY_OWNER = /non indexed property|must be for valid indexes|invalid indexes/i;

/**
 * Retry-worthy transient transport noise. The HTTP status codes only count as
 * whole words (not inside a base58/hex id) that are not a byte count: Drive truncates a long refusal with
 * "… (429 bytes truncated)", and a bare /429/ read that as a rate limit, so a
 * permanent index refusal was retried until the readback gave up.
 */
export const RETRYABLE = /ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|socket|network error|\b(?:503|502|429)\b(?! bytes)|unavailable|rate limited|resource has been exhausted/i;
/** Identity (contract) nonce desync — cured by a reconnect (fresh nonce cache). */
export const NONCE_DESYNC = /nonce/i;
/** Structural duplicate (unique index) — the end state already holds. */
// The code is anchored: several callers treat a duplicate as SUCCESS
// (`duplicateIsSuccess`), so an unbounded `40105` matching a credit amount or a
// document id would silently skip a write that never landed.
export const DUPLICATE_UNIQUE = /\b40105\b|duplicate unique properties/i;

/** Op kinds whose unique entry IS the end state, so their 40105 means done. */
const DUPLICATE_MEANS_DONE = new Set(['like', 'likeReply', 'follow', 'bookmark']);

/**
 * Whether a 40105 on `op` means the write already holds. A repost's 40105 is
 * ownerAndQuotedPost / ownerAndQuotedReply, which a quote WITH content by the
 * same author holds just as well: it counts as done only when `ownerId`'s post
 * holding the entry is a bare repost (an earlier attempt of this op that
 * landed). `plan.repostTarget` is `{ field, value }` from `planOp`.
 */
export async function duplicateIsSuccess(handle, contractId, { op, plan, ownerId }) {
  if (DUPLICATE_MEANS_DONE.has(op.type)) return true;
  if (!plan.repostTarget) return false;
  const { field, value } = plan.repostTarget;
  const found = await readback(handle, () => handle.sdk.documents.query({
    dataContractId: contractId, documentTypeName: 'post', where: [['$ownerId', '==', ownerId], [field, '==', value]], limit: 1,
  }));
  for (const doc of found.values()) {
    const stored = doc?.toObject ? doc.toObject() : doc;
    if (stored && asBase58(stored.$ownerId) === ownerId && !stored.content) return true;
  }
  return false;
}

export function createSdkHandle({ contractIds, timeoutMs = 30000, log = console.log }) {
  let activeSdk = null;
  let reconnectPromise = null;

  async function buildConnected() {
    const sdk = buildSdk({ timeoutMs });
    await sdk.connect();
    // PROTOCOL-VERSION RATCHET (load-bearing): the first proved read of a v14
    // contract on a fresh devnet SDK fails inside proof verification AND gets
    // addresses banned — one proved epoch query teaches the SDK the chain's
    // real protocol version first.
    const epochInfo = await sdk.epoch.current();
    // Cache the contracts so token-cost result proofs verify.
    for (const contractId of contractIds) await sdk.contracts.fetch(contractId);
    return { sdk, protocolVersion: epochInfo?.toJSON?.()?.protocolVersion };
  }

  const handle = new Proxy(
    {},
    {
      get(_, prop) {
        if (activeSdk === null) throw new Error('SDK handle used before connect()');
        const value = activeSdk[prop];
        return typeof value === 'function' ? value.bind(activeSdk) : value;
      },
    }
  );

  return {
    sdk: handle,
    async connect() {
      const { sdk, protocolVersion } = await buildConnected();
      activeSdk = sdk;
      return { protocolVersion };
    },
    /** Full rebuild; concurrent callers share one attempt. */
    async reconnect(reason) {
      if (!reconnectPromise) {
        log(`(transport collapsed — reconnecting: ${String(reason).slice(0, 140)})`);
        reconnectPromise = (async () => {
          const { sdk, protocolVersion } = await buildConnected();
          activeSdk = sdk;
          log(`(reconnected, PV${protocolVersion ?? '?'})`);
        })().finally(() => {
          reconnectPromise = null;
        });
      }
      return reconnectPromise;
    },
  };
}

// ---- Small utilities -----------------------------------------------------------

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Retries transient read faults; reconnects through `handle` on transport collapse. */
export async function readback(handle, fn, { attempts = 4 } = {}) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fn();
    } catch (e) {
      lastError = e;
      if (TRANSPORT_COLLAPSE.test(describeErr(e))) {
        try {
          await handle.reconnect(describeErr(e));
          continue;
        } catch (reconnectError) {
          lastError = reconnectError;
        }
      }
      await sleep(1500 * (attempt + 1));
    }
  }
  throw new Error(`read failed after ${attempts} attempts: ${describeErr(lastError)}`);
}
