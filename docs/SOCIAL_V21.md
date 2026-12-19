# Social contract v21

Social v21 is [v20](SOCIAL_V20.md) with no token and a table of banned tags
that only the moderators write. A new post naming a tag banned in it is
refused.

- No YAPP: the `tokens` entry and every `tokenCost` are gone, so nothing is
  priced in a token, there is no starter grant, and the contract owner never
  pays anyone's gas. Every write pays its own credits, and posts, replies and
  reports keep their moderators' action fees.
- A new document type, `bannedTag`: one row per tag, in force (`state` 1) or
  lifted (`state` 2), with the team's public `reason`.
- A new rule on `post`, `noBannedTags`: none of the post's `tags` is the `tag`
  of a row in force.
- `bannedTag` joins `moderatedDocumentTypes` with `changeDocumentFields`.

Nothing else changes: version, action fees, indexes, required fields, kept
fields, references and every other type are exactly v20's.
`scripts/recoverable-contracts.test.mjs` and `lib/contract-topology.test.ts`
compare the two files.

**Status: superseded as the release cut by [v22](SOCIAL_V22.md) on
2026-12-19.** v21 lets a post be created already retracted, which
`noBannedTags` never judges, and lets it be liked; v22 refuses both. v21 was
the release set's social contract for a day, from 2026-12-18, and its testnet
registrations stay: with `keepsHistory` true, as
`BtrwNwQRLVBbyQpYMr4VzxHyhUyx9Ek5A5hzDhZMeUvs` in the six-member set
`.env.testnet` named until v22 (two earlier registrations the same day,
`7JpeR4wEqjstDmmS1WivkvT6gnwWS7EqAQrqEEiyghLu` without history and
`DnTyhDJGeFQ5nJAfpofwUfReeiPyAYfcqxhz8xKZgVh6` in a set whose anchor kept
history too, are retired;
[TESTNET_RELEASE.md](TESTNET_RELEASE.md#registration-record-keepshistory-on-the-six-member-set-2026-12-18)).
Not registered on mainnet. v21 needs protocol version 15 (Platform 5.1): the
rule's filter form does not exist before it. Mainnet has run protocol 15 since
2026-12-15.

## Why

A seated team can remove a post and ban, suspend or warn its author. It has no
way to act on a tag: a tag used for a spam wave or for illegal content keeps
filling its tag page and the trending list as fast as accounts can be made, and
each post is a separate removal. With v21 the team bans the tag once and the
network refuses the next post that names it.

A post tagged `#dash #spam` on v20:

```json
{ "content": "Buy now #dash #spam", "tags": ["dash", "spam"], "live": true }
```

It is stored, whatever the team thinks of `#spam`. The same post on v21, once a
moderator has banned `spam`:

```text
DocumentPropertyConstraintViolatedError (10422):
A document of type "post" breaks its propertyConstraints rule "noBannedTags": it does not hold
```

The same post without `#spam`, or after the ban is lifted, is stored.

## The table

```json
"bannedTag": {
  "type": "object",
  "documentsMutable": false,
  "canBeDeleted": false,
  "indices": [
    { "name": "byTag", "properties": [{ "tag": "asc" }], "unique": true },
    { "name": "byState", "properties": [{ "state": "asc" }, { "tag": "asc" }], "countable": "countable" }
  ],
  "required": ["$createdAt", "tag"],
  "properties": {
    "tag": { "type": "string", "pattern": "^[a-z0-9_]{1,61}$", "maxLength": 61, "position": 0 },
    "state": { "type": "integer", "minimum": 1, "maximum": 2, "position": 1 },
    "reason": { "type": "string", "minLength": 1, "maxLength": 200, "position": 2, "maxBytes": 600 }
  },
  "moderatorAbilities": { "changeFields": ["state", "reason"] },
  "propertyConstraints": { "moderatorsOnly": { "allOf": [{ "present": "state" }, { "present": "reason" }] } },
  "additionalProperties": false
}
```

- **Only moderators add a row.** `state` and `reason` are `changeFields`, so a
  create that sets either is refused unless a moderator signs it (41124), and
  `moderatorsOnly` refuses a row without both (10422). Nobody else can write a
  row of any kind.
- **One row per tag.** `byTag` is unique, so a second ban of the same tag is
  refused (40105) and the tag has one public history. `tag` is spelled exactly
  as a post's tag is: the same pattern and length, storage form (`dash`,
  `dash_cashtag`).
- **Lifting flips the row, it does not delete it.** Rows are permanent
  (`documentsMutable: false`, `canBeDeleted: false`, no moderator delete). A
  moderator sets `state` to 2 with `changeDocumentFields`, and back to 1 to ban
  the tag again. This works across teams: the fields belong to the moderators,
  not to the member who created the row, so a later team lifts or renews an
  earlier team's ban.
- **Every change is stamped.** The row carries `$moderatedBy` and
  `$moderatedAt`: who placed or lifted the ban last, and when.
- **A seated team cites its charter** for a lift or a second ban (41203
  otherwise), as for every `changeDocumentFields`. The first ban of a tag is an
  ordinary create by the member and cites none; `reason` is its public reason.
- **Until a team is seated** the interim decides, as for every moderated type:
  under `notYetUsable` (testnet and mainnet registrations) nobody can write a
  row.

## The rule

```json
"noBannedTags": {
  "anyOf": [
    { "present": "deleted" },
    { "equal": [{ "countOf": ["bannedTag", { "state": 1, "tag": { "in": "tags" } }] }, 0] }
  ]
}
```

`{ "in": "tags" }` matches any element of the post's `tags`: the count is the
number of rows in force whose `tag` is one of them (dashpay/platform#5995,
protocol version 15). `byState [state, tag]` is the countable index over exactly
the filter's keys.

- **Judged when a post is written, not when a tag is banned.** A ban stops the
  next post. Posts already stored keep the tag, stay on its tag page, and their
  likes keep counting toward trending. The team removes those as it removes any
  post.
- **A tombstone is never judged.** `tags` is immutable, so an author's
  tombstone still carries them. Without the `present: deleted` branch a tag
  banned after a post was written would keep its author from retracting it. A
  post's content is frozen while it is not a tombstone, so the tombstone is the
  only replace there is.
- **A moderator's restore is judged.** Restoring a removed post whose tag has
  since been banned is refused while the ban is in force.
- **Likes are not judged, and cannot be.** A like copies its post's `tags` and
  is checked against the post, not the table: liking an existing post with a
  since-banned tag still works, and still counts in `byHashtagPost` and
  `byTrendHashtagPost`. The same rule on `like` does not register: a like is
  `indexOnly`, and Platform refuses a rule reading a `countOf` there ("which a
  delete of an indexOnly document is not given", 10231, 5.1.0 SDK). The client
  leaves banned tags out of the trending list instead (below).
- **Replies have no tags**, so nothing changes for them.
- **It uses the whole budget.** A document type's rules may read four totals,
  and a total matched by the elements of an array counts as the array's
  `maxItems`. `tags` holds four, so `post` can declare no other `countOf` or
  `sumOf`. It had none.
- **Cost.** One more billed count per distinct tag on a post's create: none for
  an untagged post, up to four. The offline estimate
  (`validate-contract-offline.mjs --cost`) does not count rule reads, so it
  shows the same post fees as v20. Measured on testnet on 2026-12-18: tagged
  posts cost 144–156M credits against 103M for an untagged one, on a contract
  with few documents, so the rule's reads are not separable from the tag
  indexes' own cost there.

## The file

| Property | Value |
| --- | --- |
| File | `contracts/yappr-social-contract-v21.json` |
| SHA-256 | `a4090fefe353b5b38641b28423bb7718c19490c60640142c2fb0b07517157315` |
| Document types | 13: `bannedTag` is new |
| Signed create estimate | **18,613 B**, testnet and mainnet, 5.1.0 SDK (v20: 18,361 B); 1,387 B under the 20,000 B budget |
| `bannedTag` create estimate | 49.5M credits for a first ban, offline |
| Registered | Testnet, 2026-12-18: 18,646 B signed, 76,185,717,270 credits (≈4,571¢). Not on mainnet. |

`propertyConstraints` and `moderatedDocumentTypes` are fixed once a contract is
registered, so no update adds the table to a registered v20. Testnet therefore
registered v21 in a fresh six-member group, with a new social team and a
storage epoch bump, rather than appending it to the 2026-11-12 group.

## Client

`NEXT_PUBLIC_CONTRACT_TOPOLOGY=v21`. The descriptor and every predicate are
v20's except `tagsCanBeBanned()` (`lib/contract-topology.ts`), read off the file.

- **No YAPP, on any cut.** The client never pays in YAPP: no `$tokenPaymentInfo`,
  no starter grant, no balance, no buying, no YAPP tips and no "pay with YAPP"
  setting, on web or mobile. Every cut the builds use (v17 to v21) prices
  YAPP optionally or not at all, so their writes pay credits. Tips are credit
  transfers or the recipient's own payment addresses.

- **Reads** (`lib/services/banned-tag-service.ts`): the bans in force among a
  set of tags (`state == 1, tag in […]`, through `byState`), one tag's row
  (`byTag`), and the list of bans in force, a hundred at a time.
- **Posting.** `postService.createPost` asks for the bans among the post's tags
  before anything is signed, and refuses with the tags named ("The moderators
  have banned the tag #spam. Remove it to post."). The contract's refusal is
  paid, so the check comes first. If the read fails the post goes out and the
  contract judges it. A ban that lands in between gets the 10422 copy
  (`lib/error-utils.ts`). The refusal is not retried.
- **Trending.** `hashtagService.getTrendingHashtags` leaves banned tags out of
  the ranking it shows, on web and mobile. The ranking is cached for five
  minutes: the session that places or lifts a ban drops its cache at once, and
  every other session shows the change when its own cache expires. The tag
  page itself is not blocked: it still lists the posts written before the ban.
- **Moderators.** `moderationService.banTag` creates the row, or flips a lifted
  one back, and takes over a row another moderator created first (40105).
  `liftTagBan` flips it to 2. The social moderation settings show a "Banned
  tags" panel (`components/moderation/banned-tags-panel.tsx`) to seated
  members: a tag, a public reason, the charter reason, and the bans in force
  with a Lift button each, a hundred at a time with "Show more banned tags"
  for the rest.

## Tooling

- `validate-contract-offline.mjs contracts/yappr-social-contract-v21.json
  --strict-size --network testnet` and `--network mainnet` pass (full validation
  on the 5.1.0 wasm-sdk, the node rules on wasm-dpp2).
- The vendored meta-schema v3 does not know `{ "in": … }` as a filter value.
  Protocol version 15 checks a registration natively instead and admits it, and
  Platform ships the JSON document unchanged. `metaSchemaProblems`
  (`scripts/contract-probes.mjs`) reads such a value as the plain path it names,
  so the rest of the type is still checked there; the form itself is judged by
  the wasm-dpp2 parse.
- `--constraints` runs the `bannedTag` cases offline (a row with both fields is
  accepted; one missing either is refused on `moderatorsOnly`). `noBannedTags`
  reads a total, which no client holds, so only a node judges it.
- The query conformance spec judges every client read against the v21 file,
  the three banned-tag reads included.
- `verify-v10.mjs` has no v21 cases and nothing here has run on a network.

## What was checked, and where

The contract shape was run through Platform's own execution tests at protocol
version 15, in a local throwaway test (not committed anywhere): a non-moderator
cannot add a row (41124 with the fields, 10422 without), a moderator can, a
second row for the same tag is refused (40105), a post naming a banned tag is
refused on `noBannedTags` alone or beside allowed tags, an untagged post and a
post with four allowed tags are stored, a post written before the ban can be
tombstoned, lifting the ban lets the tag through and banning it again (by
another moderator) refuses it again.

Not done: registration on any network, a live moderator ban from the app, and a
fee measurement.
