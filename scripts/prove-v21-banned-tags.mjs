/**
 * Network proof of social v21's banned tags (docs/SOCIAL_V21.md) on a testnet
 * or devnet registration, with identity key files. One run, in order:
 *
 *   stranger   a `bannedTag` row written by the author, who is no moderator, is refused
 *   before     a post naming the tag lands while nothing bans it (a token-free v21 post)
 *   ban        the --moderator (CRITICAL key 1) bans the tag with an ordinary create
 *   twice      a second row for the same tag is refused (40105, `byTag` is unique)
 *   refused    a new post naming the tag is refused on `noBannedTags` (10422)
 *   born       on v22, a post created already retracted, naming the tag, is refused
 *              on `notBornRetracted` (v21 stored it, and it could then be liked)
 *   other      a post naming another tag lands, and the moderator likes it
 *   tombstone  the author retracts the post written before the ban; on v22 a
 *              like of that retracted post is refused (a like names a live post)
 *   lift       the moderator flips the row to state 2, citing --reason-doc
 *   after      a post naming the tag lands again
 *   again      the moderator flips the row back to state 1, and the tag is refused again
 *
 * The author (HIGH key 2) must be outside the seated team. Every write records
 * the signer's proved balance around it, so --out holds what each shape cost.
 *
 *   NETWORK=testnet node scripts/prove-v21-banned-tags.mjs --contract ID --author KEYFILE \
 *     --moderator KEYFILE --reason-doc ID --out FILE
 *
 * Nothing is resumed: --out is evidence only and must not exist yet. A rerun
 * bans a fresh tag. Refuses NETWORK=mainnet and any contract without `bannedTag`.
 */
import { randomBytes } from 'node:crypto';
import bs58 from 'bs58';
import { renameSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { network } from './sdk-env.mjs';
import { describeErr, resolveKeyFileOwner, signerFor } from './owner-keys.mjs';
import { describeValue, feeAgreement, manualCreate, settle } from './social-battery-lib.mjs';
import { actionFeeOf, socialShapes } from './social-shapes.mjs';
import { attemptReplace, buildDocument, connectNetworkSdk, randomIdBytes, readback } from './verify-lib.mjs';
import { CHARTERS_CONTRACT_ID } from '../lib/moderation-charters/rules.mjs';

const AUTHOR_KEY_ID = 2;
const MODERATOR_KEY_ID = 1;
const REQUIRED = ['contract', 'author', 'moderator', 'reason-doc', 'out'];
const BANNED = /\bcode"?\s*[=:]\s*10422\b|noBannedTags/i;
const DUPLICATE = /\bcode"?\s*[=:]\s*40105\b|duplicate unique/i;
const NOT_A_MODERATOR = /\bcode"?\s*[=:]\s*41124\b|moderatorsOnly/i;
const BORN_RETRACTED = /\bcode"?\s*[=:]\s*10422\b|notBornRetracted/i;

const { values } = parseArgs({ options: Object.fromEntries(REQUIRED.map((name) => [name, { type: 'string' }])) });
if (network() === 'mainnet') throw new Error('prove-v21-banned-tags writes; it never runs on mainnet');
const missing = REQUIRED.filter((name) => !values[name]);
if (missing.length) throw new Error(`missing ${missing.map((name) => `--${name}`).join(', ')}`);

const tag = `v21proof${randomBytes(4).toString('hex')}`;
const evidence = { network: network(), contract: values.contract, tag, startedAt: new Date().toISOString(), writes: [], verdicts: [] };
try {
  writeFileSync(values.out, '', { flag: 'wx', mode: 0o600 });
} catch {
  throw new Error(`${values.out} exists or can't be created; evidence files are never overwritten`);
}
let checkpoint = 0;
const save = () => {
  const temporary = `${values.out}.${process.pid}.${checkpoint++}.tmp`;
  writeFileSync(temporary, describeValue(evidence), { flag: 'wx', mode: 0o600 });
  renameSync(temporary, values.out);
};
const verdict = (label, ok, detail = '') => {
  evidence.verdicts.push({ label, ok, detail });
  save();
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
};

const { sdk } = await connectNetworkSdk(values.contract);
const contract = await readback(() => sdk.contracts.fetch(values.contract));
if (!contract) throw new Error(`contract ${values.contract} not found`);
const json = contract.toJSON();
const schemas = json.documentSchemas;
if (!schemas.bannedTag || !schemas.post?.propertyConstraints?.noBannedTags) throw new Error(`${values.contract} is not social v21: it has no bannedTag table`);
verdict('the contract carries no token', Object.keys(json.tokens ?? {}).length === 0, describeValue(Object.keys(json.tokens ?? {})));
const SOCIAL = socialShapes(json);
const ctx = { sdk, contractId: values.contract };

async function actor(file, keyId) {
  const owner = resolveKeyFileOwner({ file, keyId });
  return { ...owner, ...(await signerFor(sdk, owner)) };
}
const author = await actor(values.author, AUTHOR_KEY_ID);
const moderator = await actor(values.moderator, MODERATOR_KEY_ID);
const moderatorIdentity = await readback(() => sdk.identities.fetch(moderator.ownerId));
if (!moderatorIdentity) throw new Error(`--moderator ${moderator.ownerId} is not an identity`);
Object.assign(evidence, { author: author.ownerId, moderator: moderator.ownerId });

const team = await readback(() => sdk.moderationCharters.team(values.contract));
if (!team) throw new Error(`${values.contract} has no seated moderation team; a ban must come from a seated moderator`);
try {
  if (!team.contains(moderator.ownerId)) throw new Error(`--moderator ${moderator.ownerId} is not on ${values.contract}'s seated team`);
  if (team.contains(author.ownerId)) throw new Error(`--author ${author.ownerId} is on the seated team; pick a non-member`);
  evidence.seatedCharter = { elected: team.electedCharterId.toBase58(), submitted: team.submittedCharterId.toBase58() };
} finally {
  team.free();
}
// Before any write: a ban row can never be deleted, so a reason the lift could not cite must stop the run here.
await readback(() => sdk.contracts.fetch(CHARTERS_CONTRACT_ID));
const charter = await readback(() => sdk.documents.get(CHARTERS_CONTRACT_ID, 'submittedCharter', evidence.seatedCharter.submitted));
if (!(charter?.toJSON().reasons ?? []).map(String).includes(values['reason-doc'])) {
  throw new Error(`--reason-doc ${values['reason-doc']} is not a reason of the seated charter ${evidence.seatedCharter.submitted}`);
}
save();

const balanceOf = async (ownerId) => BigInt(await readback(() => sdk.identities.balance(ownerId)));

/** One create by `who`, with their balance read before it and after it settled. */
async function create(key, who, docType, data) {
  const fee = actionFeeOf(schemas, docType);
  const agreement = fee ? (await feeAgreement(ctx, fee)).agreement : undefined;
  const before = await balanceOf(who.ownerId);
  const outcome = await manualCreate(ctx, who, { docType, data, agreement });
  await settle();
  await settle();
  const after = await balanceOf(who.ownerId);
  const entry = { key, docType, signer: who.ownerId, ok: outcome.ok, id: outcome.ok ? outcome.id : null, error: outcome.ok ? null : String(outcome.error),
    actionFeeModerators: fee ? String(fee.moderators) : '0', paid: String(before - after) };
  evidence.writes.push(entry);
  save();
  console.log(`${key}: ${entry.ok ? `landed ${entry.id}` : 'refused'}; paid ${entry.paid} credits`);
  return entry;
}
const landed = (label, entry) => verdict(label, entry.ok, entry.ok ? `${entry.id}, paid ${entry.paid}` : (entry.error ?? '').slice(0, 400));
const refused = (label, entry, pattern) => verdict(label, !entry.ok && pattern.test(entry.error ?? ''), entry.ok ? `landed ${entry.id}` : (entry.error ?? '').slice(0, 400));
const postNaming = (tags, text) => SOCIAL.post({ content: `${text} ${tags.map((name) => `#${name}`).join(' ')}`, tags });
// What v22 adds to v21: a post can't be created already retracted, and a like names a live post.
const refusesBornRetracted = Boolean(schemas.post.propertyConstraints.notBornRetracted);
const likesNeedLivePost = schemas.like?.properties?.postId?.refersTo?.where?.live !== undefined;

/** The moderator's like of the author's post (an author can't like their own). Decided by the broadcast: a like is index entries only. */
async function like(key, postId, tags) {
  const { document } = buildDocument({ contractId: values.contract, docType: 'like', ownerId: moderator.ownerId,
    data: { postId: bs58.decode(postId), ...(tags.length > 0 ? { tags } : {}), postAuthor: bs58.decode(author.ownerId) }, entropy: randomIdBytes() });
  const before = await balanceOf(moderator.ownerId);
  let error = null;
  try {
    await sdk.documents.create({ document, identityKey: moderator.identityKey, signer: moderator.signer });
  } catch (e) {
    error = describeErr(e);
  }
  await settle();
  await settle();
  const entry = { key, docType: 'like', signer: moderator.ownerId, ok: error === null, id: null, error, paid: String(before - await balanceOf(moderator.ownerId)) };
  evidence.writes.push(entry);
  save();
  console.log(`${key}: ${entry.ok ? 'landed' : 'refused'}; paid ${entry.paid} credits`);
  return entry;
}

/** The tag's row as stored (null when there is none). */
async function row() {
  const found = await readback(() => sdk.documents.query({ dataContractId: values.contract, documentTypeName: 'bannedTag', where: [['tag', '==', tag]], limit: 1 }));
  const [document] = [...found.values()];
  return document ? { id: document.id.toBase58(), ...document.toJSON() } : null;
}
/** Flips the row's `state`, citing the seated charter's reason, and reads it back. */
async function flip(state) {
  const stored = await row();
  let error = null;
  try {
    await sdk.contracts.moderatorChangeDocumentFields({ identity: moderatorIdentity, signer: moderator.signer, contractId: values.contract,
      documentTypeName: 'bannedTag', documentId: stored.id, fields: { state }, reason: { text: 'v21 banned-tag proof', reasonDocumentId: values['reason-doc'] } });
  } catch (e) {
    error = describeErr(e);
  }
  let after = null;
  for (let attempt = 0; attempt < 6 && after?.state !== state; attempt++) {
    await settle();
    after = await row();
  }
  evidence.writes.push({ key: `flip-${state}`, docType: 'bannedTag', signer: moderator.ownerId, ok: after?.state === state, error });
  save();
  return { after, error };
}

refused('a bannedTag row written by someone who is no moderator is refused',
  await create('stranger', author, 'bannedTag', { tag: `${tag}x`, state: 1, reason: 'v21 proof: not a moderator' }), NOT_A_MODERATOR);

const before = await create('before', author, 'post', postNaming([tag], 'v21 proof: before the ban'));
landed(`a post naming #${tag} lands while nothing bans it`, before);

landed(`the moderator bans #${tag}`, await create('ban', moderator, 'bannedTag', { tag, state: 1, reason: 'v21 banned-tag proof' }));
const banned = await row();
verdict('the row is in force and stamped with its moderator', banned?.state === 1 && String(banned?.$moderatedBy ?? banned?.$ownerId) === moderator.ownerId, describeValue(banned));
refused('a second row for the same tag is refused', await create('twice', moderator, 'bannedTag', { tag, state: 1, reason: 'v21 proof: a second row' }), DUPLICATE);

refused(`a new post naming #${tag} is refused on noBannedTags`, await create('refused', author, 'post', postNaming(['dash', tag], 'v21 proof: banned')), BANNED);
if (refusesBornRetracted) {
  refused(`a post created already retracted, naming #${tag}, is refused on notBornRetracted`, await create('born', author, 'post', { deleted: true, tags: [tag] }), BORN_RETRACTED);
}
const other = await create('other', author, 'post', postNaming(['dash'], 'v21 proof: another tag'));
landed('a post naming another tag lands', other);
if (other.ok) {
  const liked = await like('like-live', other.id, ['dash']);
  verdict('the moderator likes that live post', liked.ok, liked.ok ? `paid ${liked.paid}` : (liked.error ?? '').slice(0, 400));
}
const untagged = await create('untagged', author, 'post', SOCIAL.post({ content: 'v21 proof: no tag' }));
if (untagged.ok) {
  const liked = await like('like-untagged', untagged.id, []);
  verdict('the moderator likes a live post that has no tag', liked.ok, liked.ok ? `paid ${liked.paid}` : (liked.error ?? '').slice(0, 400));
} else {
  verdict('the moderator likes a live post that has no tag', false, 'the untagged post did not land');
}

if (before.ok) {
  const stored = await readback(() => sdk.documents.get(values.contract, 'post', before.id));
  const tombstone = await attemptReplace(sdk, author, { contractId: values.contract, docType: 'post', id: before.id,
    data: { deleted: true, tags: [tag] }, revision: BigInt(stored.revision) }).catch((e) => ({ ok: false, error: describeErr(e) }));
  const retracted = (await readback(() => sdk.documents.get(values.contract, 'post', before.id)))?.toJSON();
  verdict('the author retracts the post written before the ban', retracted?.deleted === true, describeValue({ tombstone, retracted }).slice(0, 400));
  if (likesNeedLivePost && retracted?.deleted === true) {
    const liked = await like('like-retracted', before.id, [tag]);
    verdict(`a like of the retracted post, naming #${tag}, is refused`, !liked.ok, liked.ok ? `landed, paid ${liked.paid}` : (liked.error ?? '').slice(0, 400));
  }
} else {
  verdict('the author retracts the post written before the ban', false, 'the post before the ban did not land');
}

if (!banned) throw new Error(`#${tag} has no ban row to lift; the ban did not land`);
const lifted = await flip(2);
verdict('the moderator lifts the ban (state 2), citing the charter reason', lifted.after?.state === 2, lifted.error ?? describeValue(lifted.after));
landed(`a post naming #${tag} lands again once the ban is lifted`, await create('after', author, 'post', postNaming([tag], 'v21 proof: after the lift')));

const again = await flip(1);
verdict('the moderator bans the tag again by flipping the same row', again.after?.state === 1 && again.after?.id === banned?.id, again.error ?? describeValue(again.after));
refused(`a new post naming #${tag} is refused again`, await create('refused-again', author, 'post', postNaming([tag], 'v21 proof: banned again')), BANNED);

const failures = evidence.verdicts.filter((item) => !item.ok).length;
evidence.finishedAt = new Date().toISOString();
save();
console.log(failures === 0 ? 'all checks passed' : `${failures} check(s) FAILED`);
process.exitCode = failures === 0 ? 0 : 1;
