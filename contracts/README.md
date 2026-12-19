# Yappr data contracts

The JSONs here are authored schemas, not a claim that each file is deployed.
The clean-start testnet release (social v17, blog v9, storefront v10, pollr v8
and DM v5, behind an App Connect anchor and group) was registered on
2026-10-21. The set registered on 2026-11-12 uses social v19, blog v11 and storefront v12
(D46). Fresh release registrations take social v20, which also keeps
`replyToReplyId` in a reply's removal record and checks that a follow request's
target, a report's target and an embed's contract exist ([SOCIAL_V20.md](../docs/SOCIAL_V20.md));
it was appended to the 2026-11-12 testnet group on 2026-11-20 and is what `.env.testnet` names. The "hide,
don't delete" re-cuts (social v18, blog v10 and storefront v11, D42–D44,
[SOCIAL_V18.md](../docs/SOCIAL_V18.md)) were an experiment: a rehearsal copy
runs at `/beta`, and they are not registered on mainnet. `.env.testnet` pins
the registered v17 set; `/staging` builds from it now and root after the
staging→master merge. Until then master's root still uses social v2.
`.env.devnet` selects Sakura social v16, blog v8, storefront v9, pollr v7 and
DM v5.

Registration ids and pinned member versions come from `.env.testnet` and the
[release record](../docs/TESTNET_RELEASE.md#production-registration-record-2026-10-21).
Posting stays closed until the elected moderation teams are seated.

## Planned release set

[`scripts/app-connect-set.mjs`](../scripts/app-connect-set.mjs) owns the
registration order and complete SHA-256 pins. Hashes below are the source-file
hashes at this revision; the publisher also verifies them before rendering
network-specific moderation configuration.

| Role | Source file | SHA-256 |
| --- | --- | --- |
| app | [yappr-app-contract.json](yappr-app-contract.json) | `d3acd888168f6ee074d2eb7f73442917b255aa0be3b6417698d637844ce41f41` |
| social | [yappr-social-contract-v20.json](yappr-social-contract-v20.json) | `40614b818a9acfb75a2323981f3edf5dc1adfa74db28eff2157e18b759662e98` |
| blocks | [yappr-blocks-contract.json](yappr-blocks-contract.json) | `ba0ef67a458cae5c702612a096a6b71fb0098fa370b3861da6da735dd80d3677` |
| dmV5 | [yappr-dm-contract-v5.json](yappr-dm-contract-v5.json) | `4fe2b3f46447d8aff30efcafc0e6235bee97724e34e7c96130951a59b0037c21` |
| blog | [yappr-blog-contract-v11.json](yappr-blog-contract-v11.json) | `d1a53c31803a2f6f057700b358755b4d927318bfdcd5d2cb5b6718e8942dca6c` |
| pollr | [pollr-contract.json](pollr-contract.json) | `a77afe5f27ad97d80e530551bbd5561ab02b1c622698b1a583a4893b03bd2347` |
| storefront | [yappr-storefront-contract-v12.json](yappr-storefront-contract-v12.json) | `873dc5c665c78cbd8390de181d4bb373068d042a405c002620e123b24df0f214` |
| passkeyVault | [yappr-passkey-vault-contract.json](yappr-passkey-vault-contract.json) | `14094cadcaf6c9b575fcb97ea53b769c5b0d88cfa99b3c5c827da0ab176f73c5` |

These eight entries are the default set on every network and the mainnet
release set (D45/D46). Social v19, blog v11 and storefront v12 add required
and kept system values for recoverable removals to the registered deletion
cuts (D46). They were registered on testnet on 2026-11-12 as a fresh eight-member set from a new maker, app and group ([docs/TESTNET_RELEASE.md](../docs/TESTNET_RELEASE.md#registration-record-2026-11-12)); the retired 2026-10-21 testnet set and its v17 file remain unchanged.
Social v20 replaces v19 in this table for the next registration. The registered
v19 file ([yappr-social-contract-v19.json](yappr-social-contract-v19.json),
`bae9bd60f16b917f39309a8ca2dcc495687ec35174fa9caa08a8b0311e318971`) stays
byte-identical; on testnet it stays a pinned, unused member of the 2026-11-12
group, and `.env.testnet` names social v20, appended to that group on 2026-11-20.
The publisher
restores every member's env key and completes the journal at `passkeyVault`.

The following experimental cuts are excluded from the release. Only testnet's
`/beta` rehearsal plan includes them, after its eight historical members;
select it with `--testnet-set rehearsal --append-after passkeyVault` and its
own journal. The selector is refused on mainnet.

| Rehearsal-only role | Source file | SHA-256 |
| --- | --- | --- |
| socialV18 | [yappr-social-contract-v18.json](yappr-social-contract-v18.json) | `71e4d4b3353965cf343448e254150d0a4ff183a17384d53c437b4c6eefb6604d` |
| blogV10 | [yappr-blog-contract-v10.json](yappr-blog-contract-v10.json) | `8a169b979ff6e138035ff7aabc0e226b626d59ae64d5edfffddc44cc617d4159` |
| storefrontV11 | [yappr-storefront-contract-v11.json](yappr-storefront-contract-v11.json) | `645a51a475a33794d713e23d9b27fd9a54531920e61c37e8e34c74b46f70b167` |

The password-era vault is not a release member.

- [Social v18, blog v10 and storefront v11](../docs/SOCIAL_V18.md): no moderator
  delete, the `mod` lane in every listing, the moderation logs, restriction
  instead of bans, and the archive and log queries.
- [Social v22](../docs/SOCIAL_V22.md): v21 with a post never created already retracted and a like needing a live post, which close a way around a banned tag. The release set's social contract since 2026-12-19 (six members, no blog and no storefront; [`scripts/app-connect-entries.cjs`](../scripts/app-connect-entries.cjs) holds the set and its hashes), registered on testnet that day and what `.env.testnet` names. Not registered on mainnet when this was written.
- [Social v21](../docs/SOCIAL_V21.md): v20 with no YAPP token and a table of banned tags only the moderators write; a new post naming a banned tag is refused. Needs protocol version 15. Registered on testnet three times on 2026-12-18; superseded as the release cut by v22.
- [Social v20](../docs/SOCIAL_V20.md): v19 whose reply removal record also keeps `replyToReplyId`, and whose follow requests, reports and embeds name an identity or contract that exists.
- [Social v19](../docs/SOCIAL_V19.md): the release social registered on testnet, derived only from v17.
- [Blog v11](../docs/BLOG_V11.md) and [storefront v12](../docs/STOREFRONT_V12.md): recoverable removal on the deletion cuts.
- [Social v17](../docs/SOCIAL_V17.md): the unchanged registered testnet cut.
- [Blog v9](../docs/BLOG_V9.md), [storefront v10](../docs/STOREFRONT_V10.md),
  [DM v5](../docs/DM_V5.md), and [non-social reference](../docs/NON_SOCIAL_CONTRACTS.md).
- [App Connect](../docs/APP_CONNECT_CONTRACTS.md): anchor, group, registration
  prerequisites, `id:version` pins and validation.

The elected social, blog and storefront contracts render `notYetUsable` for
testnet; the election windows and delay are registration flags (the v17
members took 86400 s each; v18's are the owner's call). Moderated writes open
only after teams are seated. Mainnet has a one-day window floor. Release YAPP
has no manual authorities: its only supply is the 100-YAPP identity claim.

## Files retained until cut-over

- `yappr-social-contract-v2.json` and `yappr-profile-contract.json` support the
  current production defaults. Social v9–v15 still have client/test/tool
  references, while v17 is required by `.env.devnet` builds; age alone is not a deletion
  criterion.
- `yappr-dm-contract.json` is the old v4 authored shape; production still uses
  its existing v3 deployment. The release registers neither a legacy DM
  contract nor a migration reader.
- `key-exchange-v2.json`, `yappr-vault-contract.json`,
  `encrypted-key-backup-contract.json` and `yappr-auth-vault-contract.json`
  remain referenced by the retired-contract manifest or existing deployment
  tooling. None is registered for the release (D9/D10).
- Four unreferenced early standalone/scratch JSONs were removed in WP17.
  The current blocks file is **plural**, `yappr-blocks-contract.json`.

[RELEASE_CLEANUP.md](../docs/RELEASE_CLEANUP.md) records the safe removals and
production-dependent deferrals. Historical grammar experiments and deployment
records are in [docs/archive](../docs/archive/README.md); recover deleted
batteries and scratch schemas from git history.

## Validate before registering

```sh
node scripts/validate-contract-offline.mjs contracts/yappr-social-contract-v18.json --network testnet --strict-size
node scripts/validate-contract-offline.mjs --probes
node scripts/validate-contract-offline.mjs --constraints
node scripts/verify-appconnect.mjs --self-test
node scripts/verify-v10.mjs --self-test
```

These checks are offline. Registration and live batteries require the release
runbook's network, maker, interim and signing controls. Do not publish a
standalone replacement for an App Connect member.
