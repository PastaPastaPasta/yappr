# Mainnet release

`npm run build:mainnet` builds the mainnet release from `.env.mainnet` and its
committed contract snapshot. Since 2026-12-19 the Pages deploy runs it for the
root site, `https://yap.pr`. It registers nothing and reads no network.
`npm run build` still loads `.env.testnet`; the deploy serves that at
`/staging`.

## Registered on mainnet

Read with proofs on 2026-12-19 (`NETWORK=mainnet npm run contracts:snapshot`
and `node scripts/monitoring/chain.mjs production`):

| Member | Id | Version |
| --- | --- | --- |
| App Connect anchor | `8wdd7V5bnmh87KJb4Uhk1Vb1K5HbaHjj6ETLVAXUfxf7` | 1 |
| Social v22 | `2rPUcHxGxY9mN3BmcWywUEBtjv6jHzet33dif2cXfhqG` | 1 |

Group `9sfdNJzHy2dFRfax2JhmRaq5i9jVyf2xhK7M9gSq7wm8`, owner
`PA37TfAeTWv2yKrPNPVZiGt3yhMEF1ijLZdCRULS7wn`, no admins, exactly those two
members. Blocks, DM v5, Pollr and the passkey vault are **not registered**:
`.env.mainnet` leaves their ids blank, and the site offers no blocking,
Messages, polls or passkeys ([below](#a-set-still-being-registered)).

Social was created on 2026-12-19T00:49:36Z with interim `notYetUsable`: no
post, reply, report or `yapprProfile` is accepted until a moderation team is
seated. Teams can apply from 2026-12-22T00:49:36Z. The site shows this as its
election notice and on Moderation teams, and links the masternode vote at
`https://gov.dashhq.org/moderators/{contract}`.

## Public configuration

`.env.mainnet` is checked in. It was made from `.env.mainnet.template`, which
stays the blank form: the Yappr contract and the App Connect app, group and
owner ids come from the completed mainnet registration and its verified
readback. Use social **v22** ([SOCIAL_V22.md](SOCIAL_V22.md):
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
The 2026-12-19 snapshot read DPNS and DashPay at version 3 and token history
at version 2; none is a group member, so no pin names their version.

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

## Deployment

`.github/workflows/deploy.yml` builds root with `npm run build:mainnet` on
every green master commit, and `/testing`, `/staging`, `/staging-old` and
`/beta` as before. CI's Build job runs `npm run build:mainnet` on every pull
request, so a broken `.env.mainnet` or a snapshot that no longer matches its
pins fails there. Neither reads mainnet: only `contracts:snapshot` does.
Production monitoring checks root against `.env.mainnet` on mainnet's nodes
([MONITORING.md](MONITORING.md)).

Wallet sign-in on mainnet is not covered by any automated check.

### What the switch does not change by itself

- **The Cloudflare Pages mirror** (`https://yappr.pages.dev`, project
  **yappr**) builds with the command set in its dashboard, `npm run build`:
  the testnet release. The monitor compares the mirror with root, so
  `site/mirror` fails on every run until the command builds mainnet. Set it
  at or before the merge to
  `if [ -f .env.mainnet ]; then npm run build:mainnet; else npm run build; fi`,
  which is right on both sides of the merge and never falls back to testnet
  when a mainnet build fails.
- **The IPFS publisher** (`ipfs/entrypoint.sh`) runs `npm run build:mainnet`
  (its `BUILD_SCRIPT`), but the script is baked into its image: a running
  publisher keeps publishing the testnet release until it is rebuilt with
  `docker compose up -d --build`. It then republishes once, even if master
  has not moved.
- **Yappr Beta**, the testnet mobile variant, opens and shares web links under
  `https://yap.pr` (`mobile/app/src/variants.ts`). Those now land on the
  mainnet site, which has none of testnet's posts or profiles. Installed
  builds cannot be changed; a later Beta build can point at
  `https://yap.pr/staging`.
- **Monitoring variables.** Mainnet's social contract allows only its owner
  as charter leader until `MONITOR_CHARTER_LEADERS` names `production`
  leaders, so a team that applies (possible from 2026-12-22T00:49:36Z) raises
  `chain/production/charter/…` until it is listed. `MONITOR_THRESHOLDS` now
  applies to a mainnet set at root. Incidents still open for the testnet ids
  root used to serve do not close on their own. Between the merge and its
  deploy the monitor checks the previous (testnet) deploy with the new rules
  and may raise a charter alert that the deploy clears.

### Adding the remaining contracts

For each of blocks, DM v5, Pollr and the passkey vault, once it is registered
from the owner identity as a member of the same group:

1. Put its id in `.env.mainnet`: `NEXT_PUBLIC_YAPPR_BLOCKS_CONTRACT_ID`,
   `NEXT_PUBLIC_YAPPR_DM_V5_CONTRACT_ID`, `NEXT_PUBLIC_POLLR_CONTRACT_ID` or
   `NEXT_PUBLIC_YAPPR_PASSKEY_VAULT_CONTRACT_ID`.
2. Append `id:1` to `NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS`, keeping the order
   anchor, social, blocks, DM v5, Pollr, passkey vault.
3. `NETWORK=mainnet npm run contracts:snapshot`. It refuses unless the group
   on chain holds exactly the pinned members.
4. `npm run build:mainnet`, then commit `.env.mainnet` and
   `lib/contracts/bundled/mainnet.json` together and merge.

Do steps 1 to 4 for every contract a registration run added, in one change:
the group gains a member the moment its contract is registered, and from then
until the site pins it the deployed site refuses **new wallet sign-ins**
(sessions already signed in keep working). Register and merge close together.
`STORAGE_EPOCH` stays as it is; the feature appears on the next deploy.

### Rollback

`gh workflow run deploy.yml -f production_ref=<ref>` rebuilds root and
`/testing` from that ref; the other sites stay on green master.

- A ref that has `.env.mainnet` builds its mainnet release.
- A ref from before mainnet has none, so root is built with that ref's
  `npm run build`: its **testnet** release, as it was served then. The run
  prints a warning. Browser storage is scoped by `STORAGE_EPOCH`, so that
  build reads nothing a visitor stored on mainnet, and they are signed out
  there until root is mainnet again.

Once another member is registered, an older mainnet ref pins fewer members
than the group holds: the site it builds refuses new wallet sign-ins, as
[above](#adding-the-remaining-contracts).

A rollback holds until the next master CI run deploys master. To keep mainnet
off root for longer, revert the activation commit on master.
