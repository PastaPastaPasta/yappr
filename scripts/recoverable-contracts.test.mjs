import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { HISTORICAL_RELEASE_CUTS } from './app-connect-set.mjs';

const CUTS = [
  ['social v19', HISTORICAL_RELEASE_CUTS.social, 'yappr-social-contract-v19.json', ['post', 'reply', 'yapprProfile']],
  ['blog v11', HISTORICAL_RELEASE_CUTS.blog, 'yappr-blog-contract-v11.json', ['blog', 'blogPost', 'blogComment']],
  ['storefront v12', HISTORICAL_RELEASE_CUTS.storefront, 'yappr-storefront-contract-v12.json', ['store', 'storeItem', 'storeReview', 'itemReview']],
];
const read = (file) => readFileSync(new URL(`../contracts/${file}`, import.meta.url));

describe('recoverable removal contract cuts', () => {
  it.each(CUTS)('%s changes only the required and kept system values', (name, historical, current, types) => {
    const bytes = read(historical.file);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(historical.sha256);
    const original = JSON.parse(bytes);
    const expected = structuredClone(original);
    const changed = [];
    for (const [type, schema] of Object.entries(expected.documentSchemas)) {
      if (!schema.moderatorAbilities?.delete || schema.moderatorAbilities.deleteKeepsRecord === false) continue;
      changed.push(type);
      const system = schema.documentsMutable === false
        ? ['$createdAt', '$createdAtBlockHeight']
        : ['$createdAt', '$updatedAt', '$updatedAtBlockHeight'];
      schema.required = [...system, ...schema.required.filter((field) => !system.includes(field))];
      schema.moderatorAbilities.deleteKeepsFields = [...new Set([...(schema.moderatorAbilities.deleteKeepsFields ?? []), ...system])];
    }
    expect(changed).toEqual(types);
    const cut = JSON.parse(read(current));
    expect(cut).toEqual(expected);
    expect(cut.documentSchemas.report).toEqual(original.documentSchemas.report);
  });

  it('social v20 is social v19 with replyToReplyId kept in the reply removal record and three ids checked for existence', () => {
    const v19 = read('yappr-social-contract-v19.json');
    // The file registered on testnet on 2026-11-12 stays byte-identical.
    expect(createHash('sha256').update(v19).digest('hex')).toBe('bae9bd60f16b917f39309a8ca2dcc495687ec35174fa9caa08a8b0311e318971');
    const expected = JSON.parse(v19);
    const kept = expected.documentSchemas.reply.moderatorAbilities.deleteKeepsFields;
    expect(kept).toEqual(['rootPostId', '$createdAt', '$updatedAt', '$updatedAtBlockHeight']);
    kept.splice(1, 0, 'replyToReplyId');
    // v20 also refuses a follow request to, or a report of, an identity that does not exist, and an embed from a contract that does not.
    for (const [type, property, target] of [['followRequest', 'targetId', 'identity'], ['report', 'targetOwnerId', 'identity'], ['post', 'embedContractId', 'contract']]) {
      const declared = expected.documentSchemas[type].properties[property];
      expect(declared.refersTo, `v19 ${type}.${property}`).toBeUndefined();
      declared.refersTo = { type: target };
    }
    const v20 = JSON.parse(read('yappr-social-contract-v20.json'));
    expect(v20).toEqual(expected);
    // An optional, immutable identifier of the reply itself: a direct reply's record leaves it out.
    const reply = v20.documentSchemas.reply;
    expect(reply.properties.replyToReplyId.type).toBe('identifier');
    expect(reply.required).not.toContain('replyToReplyId');
    expect(reply.immutable).toContain('replyToReplyId');
  });

  it('social v21 is social v20 with no token, the moderators\' table of banned tags and the post rule that reads it', () => {
    const v20 = read('yappr-social-contract-v20.json');
    // The file registered on testnet on 2026-11-20 stays byte-identical.
    expect(createHash('sha256').update(v20).digest('hex')).toBe('40614b818a9acfb75a2323981f3edf5dc1adfa74db28eff2157e18b759662e98');
    const expected = JSON.parse(v20);
    expect(expected.documentSchemas.bannedTag).toBeUndefined();
    const tag = expected.documentSchemas.post.properties.tags.items;
    expected.documentSchemas.bannedTag = {
      type: 'object',
      documentsMutable: false,
      canBeDeleted: false,
      indices: [
        { name: 'byTag', properties: [{ tag: 'asc' }], unique: true },
        { name: 'byState', properties: [{ state: 'asc' }, { tag: 'asc' }], countable: 'countable' },
      ],
      required: ['$createdAt', 'tag'],
      properties: {
        // A banned tag is spelled as a post's tag is.
        tag: { ...tag, position: 0 },
        state: { type: 'integer', minimum: 1, maximum: 2, position: 1 },
        reason: { type: 'string', minLength: 1, maxLength: 200, position: 2, maxBytes: 600 },
      },
      moderatorAbilities: { changeFields: ['state', 'reason'] },
      propertyConstraints: { moderatorsOnly: { allOf: [{ present: 'state' }, { present: 'reason' }] } },
      additionalProperties: false,
    };
    // A tombstone keeps its tags (they are immutable), so it is never judged: a tag banned later must not keep its author from retracting.
    expected.documentSchemas.post.propertyConstraints.noBannedTags = {
      anyOf: [{ present: 'deleted' }, { equal: [{ countOf: ['bannedTag', { state: 1, tag: { in: 'tags' } }] }, 0] }],
    };
    expected.config.moderation.moderators.moderatedDocumentTypes.bannedTag = ['changeDocumentFields'];
    // No YAPP: no token, and nothing priced in one.
    delete expected.tokens;
    for (const schema of Object.values(expected.documentSchemas)) delete schema.tokenCost;
    const v21 = JSON.parse(read('yappr-social-contract-v21.json'));
    expect(v21).toEqual(expected);
    // The rule's one total reads as many counts as a post may hold tags: the whole of a type's four.
    expect(v21.documentSchemas.post.properties.tags.maxItems).toBe(4);
    expect(JSON.stringify(v21.documentSchemas.post.propertyConstraints).match(/countOf|sumOf/g)).toHaveLength(1);
    // The count is answered by an index over exactly the filter's keys.
    expect(v21.documentSchemas.bannedTag.indices[1].properties.map((property) => Object.keys(property)[0])).toEqual(['state', 'tag']);
    // Likes still copy a post's tags and are not judged against the table.
    expect(v21.documentSchemas.like).toEqual(expected.documentSchemas.like);
    expect(v21.documentSchemas.like.propertyConstraints).toBeUndefined();
  });

  it('social v22 is social v21 with a post never created retracted and a like naming a live post, and nothing else', () => {
    const v21 = read('yappr-social-contract-v21.json');
    // The file registered on testnet on 2026-12-18 stays byte-identical.
    expect(createHash('sha256').update(v21).digest('hex')).toBe('a4090fefe353b5b38641b28423bb7718c19490c60640142c2fb0b07517157315');
    const expected = JSON.parse(v21);
    expect(expected.documentSchemas.post.propertyConstraints.notBornRetracted).toBeUndefined();
    expect(expected.documentSchemas.like.properties.postId.refersTo.where).toEqual({ tags: 'tags', $ownerId: 'postAuthor' });
    // `deleted` only from the second revision on: retraction stays a replace of an existing post.
    expected.documentSchemas.post.propertyConstraints.notBornRetracted = { anyOf: [{ absent: 'deleted' }, { greaterThan: ['$revision', 1] }] };
    // A like's post must be live, so a retracted post takes no new like.
    expected.documentSchemas.like.properties.postId.refersTo.where.live = { const: true };
    const v22 = read('yappr-social-contract-v22.json');
    expect(createHash('sha256').update(v22).digest('hex')).toBe('ef9ec892bcf4bc1439d606a099c1a0eb27aaf5b2cea37366417ea63e18f8c4ef');
    expect(JSON.parse(v22)).toEqual(expected);
    // A tombstone carries no `live` (the `live` rule: exactly one of the two), which is what the like's condition reads.
    expect(expected.documentSchemas.post.propertyConstraints.live).toBeDefined();
    // Replies are untouched: likeReply names its reply as on v21.
    expect(JSON.parse(v22).documentSchemas.likeReply).toEqual(JSON.parse(v21).documentSchemas.likeReply);
  });
});
