> **Activated on staging 2026-10-21 ([#784](https://github.com/PastaPastaPasta/yappr/issues/784)).** The production release set registered that day is in the checked-in `.env.testnet`, and `npm run build` builds from it. `/staging` builds the same file with `BASE_PATH=/staging` (D20), so the D36 rehearsal override is retired: `.env.staging`, its separate snapshot and the epoch `testnet-staging-20261018` are gone, and [TESTNET_STAGING_REHEARSAL.md](TESTNET_STAGING_REHEARSAL.md) keeps the rehearsal's record. Root switches when the owner merges staging into master. See the [activation record](#activation-record-2026-10-21). **Re-registered 2026-11-12 (D46):** `.env.testnet` now names the fresh social v19 / blog v11 / storefront v12 set; see the [cut-over record](#cut-over-record-2026-11-12).

# Testnet configuration and cut-over

## D41 election timing

Testnet registration must pass `--election-delay 86400 --challenge-cool-down 1209600` with the one-day join
and vote windows. The first charter is filed only after the registration
contract's creation block plus that delay; the charter tool reads proved chain
time and waits before broadcasting. Mainnet uses `--election-delay 604800` (seven days; the publisher refuses any other
mainnet delay) and `--challenge-cool-down 2592000`, with one-week join and vote windows.

The release build mechanism landed first (#794); the activation PR filled
`.env.testnet` and switched `build` to it. Native testnet builds use the same
file. `.env.testnet.template` is the blank form for a future registration
(for example mainnet), never an automatically loaded Next env file. `/testing`
keeps its own configuration, and so does the local-only `.env.devnet` (the
`/devnet` site was retired on 2026-11-25).

## Release configuration

`.env.testnet` is checked in. All values are public. Never copy credentials,
private journals, seed phrases or signing keys into it. Its public IDs come from
the registration journal and were confirmed with proved readback, including
actual contract versions. The set registered on 2026-11-12 uses social v19, storefront v12, blog v11, pollr v8,
DM v5 and profile v2. The passkey-vault contract must be registered and its client
landed before cut-over. The unified profile and system contracts are not group
members; grant them separately.

D46 registered that set on 2026-11-12 from a new maker, app and group, replacing
the 2026-10-21 v17 set. The build gate accepts social v19 only for that
registered set (its group, owner, anchor and social contract) and requires
social v20 ([SOCIAL_V20.md](SOCIAL_V20.md)) for any other release build, with
blog v11 and storefront v12 in both, so the retired v17 set no
longer builds (the `/staging-old` QA build keeps its own exception). See
[TESTNET_RELEASE.md](TESTNET_RELEASE.md#registration-record-2026-11-12).

`npm run build` (`npm run build:release`) loads `.env.testnet` explicitly, replaces ambient
`NEXT_PUBLIC_*` values and `STORAGE_EPOCH` with this file's values (including
blanks), forces `NEXT_PUBLIC_RELEASE=1`, validates, then runs `next build`. It requires Node
22 or later: the Dash SDK packages declare `node >=22`, and the script uses
`util.parseEnv`. CI and the IPFS image both use Node 22.
It never delegates to `npm run build`, so switching that command cannot recurse.
A missing file or missing/malformed required value fails with a list of errors.
`next.config.js` also validates release mode during the production build phase,
after Next has loaded its env files. Plain development, Vitest and non-release
builds do not validate application constants at module scope.

The gate requires 32-byte base58 contract/identity/token IDs, the release
topologies and App Connect protocol, and exactly the release group's members,
including the anchor and passkey vault. Every member must spell out `id:version`
(even `:1`); duplicate members, extra members, unsafe versions and duplicate
contract roles fail. Retired DM v3/v4, key exchange, password vault, old vault
and key backup IDs, plus all devnet endpoint overrides, must be explicitly
blank. Release mode also requires a non-empty storage epoch and the D23 product
flags (Store/Blog `beta`, credit tips `off`). Since 2026-12-18 the release set
is six members, with social v22 since 2026-12-19 (v21 for the day before): the
store and blog contract ids must be explicitly blank, and there is no YAPP
token id to pin (neither cut has a token). A six-member set may leave blocks,
DM v5, pollr and the passkey vault explicitly blank until each is registered
([MAINNET_RELEASE.md](MAINNET_RELEASE.md#a-set-still-being-registered)); the
checked-in `.env.testnet` names all six. The
build gate validates syntax and configuration consistency, not on-chain
ownership or schemas; `verify-appconnect` and registration readback remain
mandatory.

There is deliberately no `.env.production`: Next would load it into `/testing`
and the other env-file builds for any key those files omit. Keep their
configurations separate.
Do not configure `.env.local` or `.env.production*` on release builders. The
template covers public application configuration; `BASE_PATH`, Git metadata and
`NEXT_PUBLIC_STORAGE_SCOPE` are generated by `next.config.js`.

## Cut-over PR on staging, after registration

> **Historical (2026-10).** This is the order used while `staging` was a
> separate integration branch. Since 2026-11-30, `master` is the only one:
> open the configuration PR against `master`, build it locally with
> `npm run build` and `npm run build:staging` and run steps 1–6 on that build
> before merging, then follow step 8. Merging deploys root and `/staging`
> together once master CI passes.

1. Complete the registration and election gates in [TESTNET_RELEASE.md](TESTNET_RELEASE.md).
   Export **only public values** from the production registration journal into
   `.env.testnet`. Fill the profile ID, system IDs, anchor/group/owner and all
   six exact member `id:version` pins. Leave retired
   IDs explicitly blank. Set `NEXT_PUBLIC_RELEASE=1` and
   `STORAGE_EPOCH=testnet-release-1`. Prove the elected teams are seated and
   `verify-appconnect` g1–g3/a1 passes before permitting writes.
2. Make this exact one-line change in root `package.json`:

   ```diff
   -    "build": "next build",
   +    "build": "npm run build:release",
   ```

   Every caller of `npm run build` then inherits the same `.env.testnet`:

   | Call site | Cut-over action |
   | --- | --- |
   | `.github/workflows/deploy.yml`, production/master step | Keep `npm run build`; preserve its `BASE_PATH` setting. |
   | `.github/workflows/deploy.yml`, staging step | Keep `BASE_PATH=/staging` and `npm run build`; D20 uses the same production contracts. |
   | `.github/workflows/ci.yml`, Build job | Keep `npm run build`; keep `check-export-sizes.mjs` immediately after it. |
   | Root `package.json`, `build:subpath` | Change to `BASE_PATH=/yappr npm run build` so this convenience script also inherits release config. |
   | `ipfs/entrypoint.sh`, `build_project` | Runs `npm run "$BUILD_SCRIPT"`, `build:mainnet` by default now that root is mainnet ([MAINNET_RELEASE.md](MAINNET_RELEASE.md#deployment)); ensure the publisher checks out the intended release master. |
   | Cloudflare Pages **yappr** | Production branch **master**, build `npm run build` (`npm run build:mainnet` now that root is mainnet, [MAINNET_RELEASE.md](MAINNET_RELEASE.md#deployment)), output `out`; remove stale dashboard public env overrides and rebuild the same master revision as yap.pr. Verify IDs and buildId agree. |
   | Native `APP_VARIANT=testnet` / `staging-testnet` | Both load `.env.testnet` through the shared release loader/validator; rebuild and verify the emitted manifest before beta distribution. |

   D29: do **not** edit or rebuild the archived `yappr-v1`, `yappr-v2`, `yappr-v3`
   or other versioned Pages projects, or their original env/SDK settings.
3. Build native `testnet` with the completed `.env.testnet`:

   ```sh
   node mobile/engine/build.mjs --variant testnet
   cd mobile/app
   APP_VARIANT=testnet npm run release:android -- all
   APP_VARIANT=testnet npm run release:ios -- archive
   ```

   `.env.testnet` and the shared validator are watched by mobile-engine CI,
   which builds `testnet`, `staging-testnet` and `devnet`. Native storage
   derives its epoch from the same release file, with native isolation added.
   `APP_VARIANT=staging-testnet` builds from the same `.env.testnet` (D20) and
   hands off to `https://yap.pr/staging`; its native storage is keyed apart
   from the `testnet` app's. It needs no patch or skipped engine build.
   The `testnet` app uses root `https://yap.pr` for every handoff and
   its HTTPS App Connect callback. Confirm `/connect/` returns 200 at root
   and `/staging/connect/`; inspect the exported callback
   bridge and test the app's actual approved HTTPS return on both OSes.
   Verify each artifact's embedded engine hash and release pins against its
   manifest, run mobile lint/typecheck/tests/bundles, and repeat checkout/order,
   poll vote, approved private-post read and blog read through native handoffs.
   See [mobile/RELEASE.md](../mobile/RELEASE.md) for owner signing/account gates.
   Mobile betas ship with the web release (D26).
4. Delete the compatibility defaults listed below. Make `dev` source an explicit
   development env; keep `/testing` and `.env.devnet` independent and complete before
   removing shared defaults. Do not enable release mode in those existing sets
   merely to satisfy a build. The release gate does not replace their validation.
5. Refresh the bundled snapshots **after** both the release and `/testing` envs
   contain their final IDs:

   ```sh
   NETWORK=testnet npm run contracts:snapshot -- --prune
   ```

   This reads the union of `.env.testing` and `.env.testnet`, plus explicit
   `CONTRACT_IDS`, App Connect anchors and the DashPay system contract where
   applicable. `--prune` discards unrequested old entries; both active testnet
   deployments must remain represented. Missing requested contracts abort
   without writing a partial artifact. Review and commit the snapshot diff.
   Devnet snapshots likewise now include the App Connect anchor and abort on
   any missing declared contract; reconcile `.env.devnet` after a chain wipe
   before refreshing that snapshot.
6. Run lint, tests, dead-code checks, typecheck and every site build. Build
   root with `npm run build` and staging with `BASE_PATH=/staging npm run build`;
   `/testing`, `/staging-old` and `/beta` retain their own scripts. Inspect the emitted JS, not just source
   env files: every new contract and anchor ID must occur, and the old social
   prefix must be absent. For example, after each release build:

   ```sh
   rg -l -F "$SOCIAL_CONTRACT_ID" out/_next/static --glob '*.js'
   rg -l -F "$APP_CONNECT_APP_ID" out/_next/static --glob '*.js'
   if rg -l '9oDC6xdg' out --glob '*.js'; then exit 1; fi
   ```

   Repeat the first check for every configured contract ID, including the
   passkey vault. If the old prefix remains only in the snapshot, verify pruning
   removed all retired entries. Confirm `/about` shows the release ID/topology,
   App Connect is selected, and DM v5 is active on web and mobile. Only then
   close [#784](https://github.com/PastaPastaPasta/yappr/issues/784): the prep
   mechanism alone cannot prove the production legacy poller unreachable.
7. Merge the configuration PR into **staging**. Verify `/staging` and its release
   pins first; this merge redeploys staging while master remains today's site.
   `/testing` must already pass on its own registered release test set. Preserve
   today's production tag `legacy-testnet-f42ce65` and owner-created archive.
   With all release gates signed off, the owner merges staging into master
   using a merge commit. Do not trigger a master deploy from a prep PR.
8. Let master CI and the gated Pages deployment complete; verify yap.pr root,
   `/staging`, IPFS and the **yappr** mirror at the intended revisions and IDs.
   Purge the yap.pr HTML cache, check the buildId, repeat bundle-ID checks and
   smoke/sign-in checks, then ship the rebuilt testnet mobile betas. Public
   announcement waits for the DashPay App Connect sign-in gate (D8).

## Activation record (2026-10-21)

The activation PR on staging followed the steps above against the set registered
that day ([TESTNET_RELEASE.md](TESTNET_RELEASE.md#production-registration-record-2026-10-21)).

1. **Pins.** `.env.testnet` holds the eight members (`id:1`), anchor, group,
   owner, DashPay profile, DPNS, token history, maker and the YAPP id
   `F6vpQqJb…` (`tokens.calculateId(social, 0)`), with retired ids blank and
   `STORAGE_EPOCH=testnet-release-1`. `verify-appconnect g1–g3/a1` passed 32/0
   at registration. Teams are not seated yet, so the contracts accept no posts
   (`notYetUsable`) until the charters are filed and won.
2. **Build switch.** `build` is `npm run build:release`; `build:subpath` and
   `build:staging` (`BASE_PATH=/staging npm run build`) go through it.
   `deploy.yml` and CI keep calling those scripts. D20 is restored: the D36
   `.env.staging`, its separate snapshot, `scripts/build-web.mjs`, the webpack
   snapshot substitution and the `--staging` snapshot mode are removed, and
   monitoring reads `.env.testnet` for `/staging`. Master's older workflow
   builds the staging checkout with `BASE_PATH=/staging npm run build`, which
   now loads the same file.
3. **Mobile.** `testnet` and `staging-testnet` both build from `.env.testnet`
   (`/staging` handoffs and separate native storage for the latter), and
   mobile-engine CI now builds all three variants. No native artifact was built
   or shipped: signed betas ship with the web launch (D26) after the owner's
   account and signing gates.
4. **Defaults: not removed yet.** `/testing` still runs the legacy v2 set and
   resolves its DM, storefront, blog, Pollr and key-exchange ids through the
   `lib/constants.ts` defaults, and `dev` and the unit tests rely on them too.
   The precondition for this step (complete, independent `/testing` and
   devnet envs) is not met. The release builds cannot reach the defaults:
   the fail-closed gate requires every release value explicitly. Removing them
   is a follow-up together with the `/testing` re-registration and WP17.
5. **Snapshot.** `NETWORK=testnet npm run contracts:snapshot -- --prune` with
   `CONTRACT_IDS` naming the `/testing` defaults (`J7MP…`, `2AUB…`, `7Uaq…`,
   `9jfar…`, `GBCR…`) kept both deployments: 18 contracts, the eight release
   members decoding identically to the registration snapshots. The pruned
   entries are the old production social `9oDC6xdg…`, profile `FZSn…`, the
   old vault `7RQo…`, auth vault `64RT…` and key backup `8fm…`.
6. **Checks.** Lint, unit tests, dead code, the release build, `/staging`,
   `/testing` and `/devnet` builds, and mobile engine typecheck, lint, tests
   and all three bundles passed. Both release exports contain every member,
   the group and the maker, and no `9oDC6xdg`; the legacy `/testing` ids occur
   only in the lazily loaded snapshot chunk, apart from the standalone Pollr
   app id `GBCR…` that `lib/poll-embed.ts` compares against (it never matches
   the release Pollr id, so no Pollr-app links are offered). `DM_TOPOLOGY` is `v5` with the v5
   id set and the v3 id blank, so the legacy DM page and poller are
   unreachable.
7. **Deploy.** Merging into staging redeploys `/staging` against the empty
   production set, with posting closed. Root changes only with the owner's
   staging→master merge, followed by step 8.

**Cloudflare Pages yappr: owner action before the master merge.** This PR's
preview from the **yappr** project (commit `79b371f`) still exported the legacy
configuration: its `yappr-contract-config` metadata named `9oDC6xdg…` and DM v3,
and no chunk contained the release social id. The project therefore does not
run this repository's `npm run build`, or its env overrides win. Set its build
command to `npm run build` (Node 22 or later), remove the dashboard
`NEXT_PUBLIC_*` overrides, and check a preview's metadata before merging
staging into master. Since Next.js 16 this is required for the build to
work at all: a plain `next build` defaults to Turbopack and stops on the webpack
config, so only `npm run build` (or `next build --webpack` outside a release)
builds. Tracked in
[#989](https://github.com/PastaPastaPasta/yappr/issues/989).

## Cut-over record (2026-11-12)

D46 replaced the set `.env.testnet` names with the fresh registration in
[TESTNET_RELEASE.md](TESTNET_RELEASE.md#registration-record-2026-11-12):
app `8mjmcXmf…`, group `DrNB3VwK…`, maker `6dV6s3a6…`, social v19 `3M5Dafkr…`,
blog v11 `E813f6SA…`, storefront v12 `EkFqdQFu…`, and YAPP `34xUEtfx…` as the
release audit pin.

1. **Pins.** `.env.testnet` carries the eight new `id:1` members, anchor, group
   and owner, the YAPP id and authority (the new maker), and the topologies
   `v19`, `v11` and `v12`. System ids, retired blanks and product flags are
   unchanged. `STORAGE_EPOCH` is `testnet-release-2`.
2. **Snapshot.** `NETWORK=testnet npm run contracts:snapshot -- --prune`, with
   `CONTRACT_IDS` naming the `/testing` defaults as in the activation, wrote 18
   contracts. The eight new members decode identically to the registration
   readback. The pruned entries are the eight members of the retired v17 set.
3. **Build gate.** `scripts/release-config.cjs` no longer accepts the retired
   v17 set's topologies for its group. Every testnet release build must now be
   v19 / blog v11 / storefront v12.
4. **Old set.** App `D8benQGn…`, group `4MjVAxDY…` and social v17 `4nYYMMs9…`
   stay on chain untouched. No charter was filed on them, and nothing points at
   them. `.env.staging-old` and `.env.beta` are unchanged.
5. **Deploy.** Merging into staging redeploys `/staging` on the new set with the
   seated teams. Root follows at the owner's next staging→master merge.

## Cut-over record (2026-11-20)

Social v20 joined the 2026-11-12 group at nonce 9 as `63JuBhMj…`
([TESTNET_RELEASE.md](TESTNET_RELEASE.md#social-v20-append-2026-11-20)).

1. **Pins.** `.env.testnet` names social v20 with topology `v20` and pins the
   group's nine members (`id:1`), social v19 among them as an unused member
   (`unusedMembersOf` in `scripts/release-config.cjs`). YAPP is `7iZ3b7VD…`.
   Every other id, topology and flag is unchanged. `STORAGE_EPOCH` is
   `testnet-release-3`.
2. **Snapshot.** `NETWORK=testnet npm run contracts:snapshot -- --prune`, with
   `CONTRACT_IDS` naming the previous snapshot's 18 contracts (the `/testing`
   defaults and the unused social v19), wrote 19: those and social v20.
3. **Order.** New App Connect sign-ins on `/staging` were refused
   (`unexpected-members`) from the create until this deploy went live.
4. **Deploy.** Merging into staging redeploys `/staging` on social v20. Root
   follows at the owner's next staging→master merge.

## Defaults deliberately retained until cut-over

Removing these would change today's `/testing`, `dev` and unit tests, which
still resolve through them. The activation PR deferred their removal (activation
record, step 4) to the `/testing` re-registration and WP17. That follow-up must
remove the following exact fallback expressions/branches, rather than
relocating them into another silent default:

- `lib/constants.ts`: `YAPPR_CONTRACT_ID` (`9oDC6xdg…`),
  `YAPP_TOKEN_AUTHORITY_ID` (`hbGEc…`), `YAPPR_PROFILE_CONTRACT_ID` (`FZSn…`),
  `YAPPR_DM_CONTRACT_ID` (`J7MP…`), `YAPPR_STOREFRONT_CONTRACT_ID` (`2AUB…`),
  `KEY_EXCHANGE_CONTRACT_ID` (`7Uaq…`), `YAPPR_BLOG_CONTRACT_ID` (`9jfar…`) and
  `POLLR_CONTRACT_ID` (`GBCR…`). Retired IDs become explicit blanks or their
  code is removed by WP17; required IDs come only from explicit config.
- `lib/constants.ts`: the DM fallback branch to `v3`, storefront fallback `v1`,
  blog fallback `v1`, profile fallback `v1`, pollr fallback `v3`, and
  `DEFAULT_CONTRACT_TOPOLOGY='v2'` plus the absent-value return in
  `getContractTopology()`. Replace them with explicit validated config. Keep
  system IDs (DPNS/token history) distinct from abandoned application IDs.
- `lib/constants.ts`: `DEFAULT_NETWORK='testnet'`, `DEVNET_NAME='moutai'` and
  the default moutai Insight URL. Explicit development configuration must
  replace the devnet defaults before deleting them.
- `lib/app-connect/config.ts` / protocol parser: the absent/unknown login
  protocol path to `legacy`; delete the legacy path under WP17 once current
  deployments have switched. The release gate already requires `app-connect`.
- The old vault, auth-vault and key-backup IDs (`7RQo…`, `64RT…`, `8fm…`)
  are already absent from runtime defaults at preparation base `e92b310e`;
  they remain in `lib/contracts/bundled/testnet.json`. Prune them from that
  snapshot. Keep their env keys blank while monitoring/legacy readers exist.
  Re-grep public env readers at cut-over because the passkey-vault client
  is landing independently.

## Storage clean start (D21)

`next.config.js` computes `NEXT_PUBLIC_STORAGE_SCOPE` from `STORAGE_EPOCH` and
`BASE_PATH`. With no epoch, root remains `''`, staging `staging`, testing
`testing`, and a local devnet build `devnet`, exactly as today. At cut-over,
`STORAGE_EPOCH=testnet-release-1` made root `testnet-release-1` and staging
`testnet-release-1:staging`. The 2026-11-12 re-registration bumped it to
`testnet-release-2`: sessions hold App Connect keys bound to the retired group,
so a new contract set starts clean. Social v20 (2026-11-20) bumped it to
`testnet-release-3`: the social contract and its YAPP token changed. Old browser sessions and caches are ignored; there
is no migration or notice. Do not set `NEXT_PUBLIC_STORAGE_SCOPE` in an env
file: Next's generated `env` block overrides it. Keep the epoch stable through
routine redeploys; bump it only for a deliberate clean start.

E2E fixtures otherwise infer storage scope from the URL path. For tests against
release root set `E2E_STORAGE_SCOPE=testnet-release-3`; for `/staging` set
`E2E_STORAGE_SCOPE=testnet-release-3:staging`. `/testing` keeps its own scope.

## Preparation validation (2026-10-17)

Against staging baseline `e92b310e`, all four site variants built before and
with the preparation mechanism. The comparison loaded the emitted webpack
modules for `lib/constants.ts`, App Connect config and storage, then compared
all exported values and zero-argument config results (87 per variant), excluding
webpack module IDs and Git/deployment metadata. Each comparison was identical:

| Build | Resolved config | Persisted session key before and after |
| --- | --- | --- |
| `npm run build` | 87/87 equal | `yappr_session` |
| `npm run build:testing` | 87/87 equal | `testing:yappr_session` |
| `npm run build:devnet` | 87/87 equal | `devnet:yappr_session` |
| `BASE_PATH=/staging npm run build` | 87/87 equal | `staging:yappr_session` |

Raw chunk filenames/hashes change when Next config regenerates webpack
references; they were not used as proof of configuration equivalence. The
actual application's build with only `NEXT_PUBLIC_RELEASE=1` and
`NEXT_PUBLIC_NETWORK=testnet` failed in `next.config.js` before compilation,
with the missing fields listed together. An auto-loaded incomplete env fixture
failed at the same hook. The loader separately rejected missing and incomplete
`.env.testnet` files, including an omitted epoch when the runner exports one.
Lint, all 3,552 unit tests and dead-code checks passed;
Opus approved the final code review and Sonnet reviewed simplifications.

## Cloudflare response headers (owner action)

`yap.pr` uses GitHub Pages behind Cloudflare. GitHub Pages cannot set these
response headers, and a CSP meta tag cannot enforce `frame-ancestors`. Configure
Cloudflare **Rules → Transform Rules → Modify Response Header** on the proxied
`yap.pr` hostname (and apply equivalent rules to each active mirror):

1. For **all paths**, set static response headers:
   - `Strict-Transport-Security: max-age=31536000`
   - `Referrer-Policy: strict-origin-when-cross-origin`
2. For **all paths except embed routes**, set static response headers:
   - `Content-Security-Policy: frame-ancestors 'none'`
   - `X-Frame-Options: DENY`

The second rule's Cloudflare expression is:

```text
(http.host eq "yap.pr" and not (
  http.request.uri.path eq "/embed" or starts_with(http.request.uri.path, "/embed/") or
  http.request.uri.path eq "/staging/embed" or starts_with(http.request.uri.path, "/staging/embed/") or
  http.request.uri.path eq "/testing/embed" or starts_with(http.request.uri.path, "/testing/embed/")
))
```

Keep both anti-framing headers absent on these embed routes. If another rule or
origin already sets them, remove them for the embed paths in a later rule.
`/embed.js` (including deployment-prefixed copies) remains usable as a script;
these document framing headers do not restrict script inclusion. Preserve the
existing CSP directives if adding `frame-ancestors` to an existing header.
Do not enable HSTS `includeSubDomains` or `preload` without separately confirming
HTTPS coverage for every affected hostname.

Purge cached HTML after applying the rules. Verify response headers on `/`,
`/login/`, `/staging/`, `/testing/` and an unknown/404 path, then verify
that a foreign-origin iframe is rejected by the browser. Check that `/embed/`
and each prefixed embed route still load from a foreign parent, including via
`embed.js`. Repeat for mirrors. The root layout also keeps providers, sign-in
and key inputs unmounted until it verifies that every ancestor is same-origin;
embed routes explicitly skip this fallback guard. The Cloudflare headers remain
the primary defence and must be configured before release.
