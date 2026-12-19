# Mainnet release

`npm run build:mainnet` is a local static build. It does not register contracts
or deploy the site. `npm run build` still loads `.env.testnet`.

## Public configuration

Copy `.env.mainnet.template` to `.env.mainnet`. Fill the Yappr contract and the
App Connect app, group and owner ids from the completed mainnet registration
and its verified readback. Use social **v22** ([SOCIAL_V22.md](SOCIAL_V22.md):
[v21](SOCIAL_V21.md)'s no token and banned tags, plus two rules that close a
way around a ban; registered on testnet and on mainnet on 2026-12-19, see
[MAINNET_V20_CHECKLIST.md](MAINNET_V20_CHECKLIST.md#14-the-six-member-v21-set-2026-12-18)),
Pollr **v8**, DM **v5** and DashPay profile **v2**. Credit tips stay `off`.

The release ships social only (owner decision 2026-12-18). Blog and the
storefront are not registered: `NEXT_PUBLIC_YAPPR_BLOG_CONTRACT_ID` and
`NEXT_PUBLIC_YAPPR_STOREFRONT_CONTRACT_ID` stay explicitly blank, the build
refuses a value there, and the app offers neither product. Their topologies
(`v11`, `v12`) and Beta labels stay in the file for when the contracts join
the group as new members.

Pin exactly the release members the group holds, in registration order, as
`id:version`: the App Connect anchor, social, blocks, DM v5, Pollr and passkey
vault. Profile and system contracts are separate grants. Use the registered
versions, including an explicit `:1`. Do not copy ids from another network or
publish a journal (it contains signed transitions). Confirm the group
membership through read-only SDK queries. Social v22 has no token, so there is
no YAPP id to pin.

### A set still being registered

The anchor and social are required. Blocks, DM v5, Pollr and the passkey vault
may each be left **explicitly blank** (`NEXT_PUBLIC_YAPPR_BLOCKS_CONTRACT_ID=`,
`NEXT_PUBLIC_YAPPR_DM_V5_CONTRACT_ID=`, `NEXT_PUBLIC_POLLR_CONTRACT_ID=`,
`NEXT_PUBLIC_YAPPR_PASSKEY_VAULT_CONTRACT_ID=`) while that contract is not
registered. `NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS` then lists exactly the
members that are named, in the same order with the blank ones skipped. The
build refuses a pin for a blank member, a named member without a pin, an unset
variable and any other order. Topologies stay as above whichever members are
missing.

The app switches a feature off with its contract: no blocking or block lists
without blocks, no Messages without DM v5, no polls without Pollr, no passkeys
without the vault. Nothing reads or writes a missing contract.

Registering a member adds it to the group at once, and the app refuses new
wallet sign-ins while the group holds a member its build does not pin
(sessions already signed in keep working). The snapshot can only be taken
once the member is on chain, so there is always a gap: fill the id, extend
the pins, re-snapshot and deploy right after registering.

The same rule holds for a fresh testnet set. The checked-in `.env.testnet`
names all six, and the groups registered from the eight-member set and the QA
builds keep every member required.

Set `NEXT_PUBLIC_MASTERNODE_VOTE_URL` to the reviewed HTTPS mainnet voting
site; it supports `{contract}`, `{charters}`, `{documentType}` and `{index}`.
The blank slot and links containing `testnet` or `devnet` are refused. Keep
`NEXT_PUBLIC_APP_CONNECT_CARRIER=dashpay`: mainnet uses `dashpay://connect`
and never offers `dash-key:` or `dash-st:`. Keep a separate `mainnet-` storage
epoch and all retired ids and devnet endpoint overrides explicitly blank.

The build requires all ids to encode 32 bytes in base58 and rejects application
ids found anywhere in `.env.testnet`, `.env.beta`, `.env.staging-old`,
`.env.testing` or `.env.devnet`, plus the legacy testnet defaults in
`lib/constants.ts`. Mainnet builds refuse the existing testnet/devnet subpaths.
Only the three system ids below may be shared,
and only in their own slots. Shell `NEXT_PUBLIC_*` values cannot override the
chosen file. An alternative public file can be supplied explicitly:

```sh
flock /work/tmp/yappr-build.lock npm run build:mainnet -- /absolute/path/mainnet.env
```

## System contracts

On 2026-11-11, read-only `EvoSDK.mainnetTrusted()` queries with
`await sdk.connect()` followed by `await sdk.contracts.fetch(id)` returned:

| Contract | Id | Version | Checked document types |
| --- | --- | --- | --- |
| DPNS | `GWRSAVFMjXx8HpQFaNJMqBV7MBgMK4br5UESsB4S31Ec` | 2 | `domain`, `preorder` |
| DashPay / profile | `Bwr4WHCPz5rFVAD87RqTs3izo4zpzwsEdKPWUT1NS1C7` | 2 | `profile`, `contactInfo`, `contactRequest` |
| Token history | `43gujrzZgXqcKBiScLa4T8XTDnRhenR9BLx8GWVHjPxF` | 2 | `transfer`, `mint`, `burn` and other token events |

These are the template's only filled ids. No keys, signatures or broadcasts
are needed to repeat the reads. The runtime DashPay constant uses the same id.

Re-read on 2026-11-21 with SDK 5.0.0-rc.4 (DPNS warm-up, then
`contracts.getMany`, as `contracts:snapshot` does): all three present, and the
moderation-charters contract `EG7RGfV8fDTayC2FyVr8HwdpJh3fXDbVztcfE94UmN88` v1
as well. Run these reads from a checkout installed at the pinned SDK: an older
evo-sdk reports them absent. Repeat them right before registration
([MAINNET_V20_CHECKLIST.md](MAINNET_V20_CHECKLIST.md#4-pre-registration-gates)).

## Contract snapshot

After copying the journal's verified public pins into `.env.mainnet`, run
`NETWORK=mainnet npm run contracts:snapshot` (or set `MAINNET_ENV_FILE` to the
alternative public env path). This reads contracts from mainnet with the SDK
and writes `lib/contracts/bundled/mainnet.json`; it never signs or broadcasts.
The script always prunes on mainnet, rejects `CONTRACT_IDS` overrides, and
checks the exact release membership and versions before writing. It then
reads the group with proofs and writes nothing unless the group has the pinned
owner, no admins and exactly the pinned members: the app refuses new sign-ins
while the group holds a member its build does not pin, so a contract registered
since the pins were written stops the snapshot instead of reaching the site. A
missing contract leaves the previous file intact. Review and commit the public env
and snapshot together. A mainnet release build refuses to start without the
snapshot, checks it against its env pins and loads it as the SDK cache. The
config checks only reject ids the repo knows from other networks, so the
snapshot is what proves every pin exists on mainnet: a 2026-11-22 rehearsal
built a mainnet-shaped env holding a fresh testnet set's ids, and only the
snapshot refused it. Never use placeholder ids as release pins or copy
serialized contracts from testnet.

## Activation

Run lint, unit/script tests, dead-code checks and both builds before proposing
activation. The mainnet build runs only after registration and the snapshot;
before then, `scripts/mainnet-release.test.mjs` covers the configuration. A
successful build proves the static export and that the committed snapshot
matches the pins. Only `contracts:snapshot` reads mainnet, so rerun it right
before an activation build. Neither proves wallet interoperability.

There is no mainnet deployment job. A separate activation change needs reviewed
registered pins and snapshot, a chosen deployment path and storage epoch,
CI checks for the mainnet build, an explicit gated artifact/deployment step,
mainnet voting and wallet sign-in verification, and a rollback plan. Preserve
the existing testnet and QA deployments when adding that job.
