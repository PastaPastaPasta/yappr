# Social contract v22

Social v22 is [v21](SOCIAL_V21.md) with two additions that close a way around a
banned tag:

- A new rule on `post`, `notBornRetracted`: a post carries `deleted` only from
  its second revision on, so no post is created already retracted.
- One more condition on `like.postId`'s reference: the post must be live, so a
  retracted post takes no new like.

Nothing else changes: version, types, indexes, action fees, required fields,
kept fields, every other rule and every other reference are exactly v21's.
`scripts/recoverable-contracts.test.mjs` and `lib/contract-topology.test.ts`
compare the two files.

**Status: the release set's social contract since 2026-12-19**
(`scripts/app-connect-entries.cjs`, `scripts/release-config.cjs`), and
registered on testnet that day, with `keepsHistory` true, as
`9Rjf3zu7MiRnxEbGejr8Li82ocptU3Ji2EybV8m9xQru` in the six-member set
`.env.testnet` names
([TESTNET_RELEASE.md](TESTNET_RELEASE.md#registration-record-the-social-v22-set-2026-12-19)).
Registered on mainnet on 2026-12-19 (00:49:36Z) as
`2rPUcHxGxY9mN3BmcWywUEBtjv6jHzet33dif2cXfhqG`, read back with proofs and equal
to this file with mainnet's policy rendered: the second member of the group
`9sfdNJzHy2dFRfax2JhmRaq5i9jVyf2xhK7M9gSq7wm8` its anchor
`8wdd7V5bnmh87KJb4Uhk1Vb1K5HbaHjj6ETLVAXUfxf7` registered, both from the
multisig identity `PA37TfAeTWv2yKrPNPVZiGt3yhMEF1ijLZdCRULS7wn`. Blocks, DM v5,
pollr and the passkey vault were not registered on mainnet when this was
written. Like v21 it needs protocol version 15 (Platform 5.1).

## Why

v21's `noBannedTags` never judges a post that carries `deleted`: `tags` is
immutable, so without that exception a tag banned later would keep an author
from retracting a post. But nothing said `deleted` had to arrive by an edit. A
post could be created already retracted, naming a banned tag:

```json
{ "deleted": true, "tags": ["spam"] }
```

v21 stored it. A like only asked that its post exist with the same tags and
author, so likes of that post then counted under `#spam` in `byHashtagPost` and
`byTrendHashtagPost`: a banned tag could keep gaining rank through posts nobody
could read. Found on 2026-12-18, before the mainnet registration.

## The two additions

`post.propertyConstraints`:

```json
"notBornRetracted": {
  "anyOf": [
    { "absent": "deleted" },
    { "greaterThan": ["$revision", 1] }
  ]
}
```

`like.properties.postId.refersTo.where`:

```json
"live": { "const": true }
```

so the whole reference reads:

```json
"refersTo": {
  "type": "moderatedDocument",
  "documentType": "post",
  "where": { "tags": "tags", "$ownerId": "postAuthor", "live": { "const": true } }
}
```

## What each refuses

- **`notBornRetracted` refuses a create that carries `deleted`** (10422, naming
  the rule). A create is revision 1, so the second branch never holds for it.
  The rule reads nothing but the document, so the refusal comes at broadcast and
  nothing is paid.
- **Retraction is unchanged.** It always was a replace of an existing post
  (`lib/services/tombstone-helpers.ts`), which is revision 2 or later. The
  author of a post written before a ban still retracts it, with its tags.
- **The like's condition refuses a like of a retracted post** (40127, a
  disagreement with the referenced post's `live`). A post is live or retracted,
  never both (`live`: exactly one of `deleted` and `live`), and a tombstone
  carries no `live`. The refusal is paid: 1,339,320 credits (≈0.08¢) on testnet.
- **A like of a live post is as on v21**, tagged or not, a post written before
  a ban included: likes are still not judged against the table of banned tags
  ([v21, "The rule"](SOCIAL_V21.md#the-rule)).
- **Likes placed before a retraction stay**, and their counts with them: the
  condition is read when a like is written.
- **Replies are untouched.** A reply has no tags and `likeReply` names its reply
  as before.
- **Cost.** Measured on the registered contract: a like of an untagged post
  cost 15,327,880 credits (≈0.92¢), and of a tagged one 20,216,560 (≈1.21¢).

## The file

| Property | Value |
| --- | --- |
| File | `contracts/yappr-social-contract-v22.json` |
| SHA-256 | `ef9ec892bcf4bc1439d606a099c1a0eb27aaf5b2cea37366417ea63e18f8c4ef` |
| Document types | 13, as v21 |
| Signed create estimate | **18,708 B**, testnet and mainnet, 5.1.2 SDK (v21: 18,613 B); 1,292 B under the 20,000 B budget |
| Registered | Testnet, 2026-12-19: 76,197,481,090 credits (≈4,572¢). Mainnet, 2026-12-19: 76,197,121,470 credits (≈4,572¢). |

`propertyConstraints` and a reference's `where` are fixed once a contract is
registered, so no update adds either to a registered v21. Testnet therefore
registered v22 in a fresh six-member group with a storage epoch bump. The v21
file and its three testnet registrations stay as they are.

## Client

`NEXT_PUBLIC_CONTRACT_TOPOLOGY=v22`. The descriptor and every predicate are
v21's (`lib/contract-topology.ts`): both additions are rules only the contract
applies, and the client met neither before.

- **It never creates a retracted post.** Deleting one's post is the tombstone
  replace; the composer has no `deleted`.
- **It offers no like of a retracted post.** A tombstone renders as a stub with
  no actions.
- **The race that remains:** the author retracts while the card is on screen,
  and the viewer likes it. The like is refused, the heart goes back and the
  toast says the like failed, as for any other refused like.

## Tooling

- `validate-contract-offline.mjs contracts/yappr-social-contract-v22.json
  --strict-size --network testnet` and `--network mainnet` pass.
- `--constraints` judges v22's cases offline: every v21 post case that carries
  `deleted` is a replace of a stored live post there, and a create with
  `deleted`, with or without tags, is refused on `notBornRetracted`.
- `scripts/prove-v21-banned-tags.mjs` proves both additions on a network: the
  retracted create and the like of a retracted post run when the contract
  declares them, the two likes of live posts on every cut.
- The query conformance spec judges every client read against the v22 file.

## What was checked, and where

On the testnet registration of 2026-12-19, `prove-v21-banned-tags.mjs` passed
**17/17**. The four checks that are new with v22:

- a post created already retracted, naming the banned tag, is refused at
  broadcast on `notBornRetracted` (10422), with nothing paid;
- the moderator's like of a live tagged post lands (20,216,560 credits);
- a like of a live untagged post lands (15,327,880 credits);
- once the author has retracted the post written before the ban (revision 2),
  a like of it is refused (1,339,320 credits).

That run (00:28Z) judged a refusal by the write failing. The script was then
tightened so each refusal must name its rule, and it was run again on the same
contract at 01:30Z: **17/17** again, the created-retracted post refused on
`notBornRetracted` (10422) and the like of the retracted post on its post's
`live` condition. The fees were within 8% of the first run's (the likes
21,535,180 and 16,458,400 credits, the refused like 1,346,400).

Not done: removing a like placed before its post was retracted, a moderator's
restore of a removed post that had been retracted, and the app itself against
this set.
