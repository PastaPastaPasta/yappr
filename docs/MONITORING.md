# Production monitoring

Yappr has no application backend. Two things watch the deployed release, and neither runs on GitHub Actions:

- **Site availability** belongs to [dashpay/status](https://github.com/dashpay/status/tree/master/monitoring/websites), which checks the Yappr pages from its own host on a timer and files a fault when one is down or is not the page it should be. Which URLs and checks it covers is documented there.
- **Deployment parity and chain state** are the read-only probes in `scripts/monitoring/`, described below. They need this repository's SDK, env files and contract snapshots, so they stay here as a command-line tool. **Nothing runs them on a schedule and nothing alerts from them**: [run them](#running-the-probes) at the moments listed there.

The probes never load a seed, private key, credential file, signer, or state transition, and there is no chain write mode. They write one local JSON report and nothing on GitHub. No client error reporting is added.

## Running the probes

With Node 22, `npm ci` and an authenticated `gh`:

```sh
scripts/monitoring/download-expectations.sh   # what the live Pages deploy built
node scripts/monitoring/run.mjs --manifest monitoring-expectations.json
```

The first command finds the latest successful `github-pages` deployment and saves its `monitoring-expectations` artifact. The second checks every site and all three contract sets, prints one line per check, writes `monitoring-results.json` (`--output` changes the path) and exits 1 if any check fails. It takes a few minutes. Narrower runs:

```sh
node scripts/monitoring/run.mjs --sites-only --manifest monitoring-expectations.json
node scripts/monitoring/run.mjs --chain-only --network production --manifest monitoring-expectations.json
# Without a deployment manifest: this checkout's env files and snapshots, keys under diagnostic/chain/.
node scripts/monitoring/run.mjs --chain-only --network testing
```

Run them:

| When | What |
| --- | --- |
| After a deploy that changes an env file, a contract pin or a snapshot, and after any rollback | everything |
| Before registering or updating a contract, or filing a charter | `--chain-only --network <set> --manifest …` |
| Right after a registration or update, from the checkout with its new pins and snapshot | `--chain-only --network <set>` **without** `--manifest`: the live deploy's manifest does not know the change yet, so with it the group and contract checks fail |
| Daily while a moderation election for a mainnet contract is open or can be entered | `--chain-only --network production`; read the `charter/` line |
| When dashpay/status reports a Yappr page, or a user reports that the app cannot read or write | everything |

## Checks

- **Sites:** `https://yap.pr/`, `/testing/`, `/staging/`, and `https://yappr.pages.dev/` must return HTTP 200. Their embedded Next.js `buildId` must match the expected source commit, and their exported JavaScript bundles (including lazy route chunks) must contain every configured contract id, including the App Connect anchor and members. The page also exposes role-preserving effective contract constants in a `yappr-contract-config` meta tag. The same metadata records the browser SDK network from the effective SDK constants. The monitor compares it with the intended deployment network, compares the effective social, DM, storefront, blog, profile and Pollr query topologies (using their owning browser configuration), then compares each configured role (including disabled contracts and App Connect version pins); finding an ID in a snapshot is not sufficient. Existing deployments need a rebuild to expose this metadata. Versioned archive mirrors are outside this monitor.
- **Deployment expectations:** the Pages build records the exact commits it built the sites from (root, `/testing` and the mirror from the production ref, `/staging` from green master; the same commit except during a rollback), build IDs, environment-derived contract IDs, version pins, and exported chunk paths in the `monitoring-expectations` artifact (90-day retention). `download-expectations.sh` takes the artifact of the latest successful `github-pages` **deployment**, even if its workflow subsequently failed or was cancelled; the smoke check never learns an expected build from the site it is checking or assumes that the branch tip has deployed. An expired/missing artifact is a monitoring failure: deploy again through the normal reviewed deployment path. The Cloudflare main mirror must match the production commit and contract IDs too. Its independently built asset filenames come from its own page and webpack lazy-chunk table, rather than assuming that Cloudflare and GitHub builds produce identical filenames. Cloudflare builds the mirror on every master push while Pages deploys only after CI, so around a merge the mirror briefly runs ahead of (or, while Cloudflare builds, behind) the deployed commit. When the mirror's `buildId` is a master commit directly ahead of the deployed one, or a commit the deployed one directly follows, and the newer side first moved past the older one (its first commit after it on the first-parent line) under an hour ago, the check reports `SKIP` (deploy in flight). Later merges don't extend that hour. A mirror on a diverged commit or a commit off master, one that stays off the deployed commit for an hour, or one that fails to follow a rollback (after the same hour) fails until the two sites agree (D29). GitHub's compare API answers this without a token; set `GH_TOKEN` if you hit its anonymous rate limit.
- **Contract sets:** production (root and the mirror) reads `.env.mainnet` and checks against `lib/contracts/bundled/mainnet.json`, on mainnet's nodes; `/staging` reads `.env.testnet` (D20) and `/testing` reads `.env.testing`, both against `lib/contracts/bundled/testnet.json`, all from the exact source checkout recorded in the deployment artifact. A release member left blank in `.env.mainnet` (not registered yet) is no pin, and the site must report that role blank too. During a `production_ref` rollback, root, `/testing` and the mirror are checked against the rollback ref, and `/staging` against the newest green master commit, which still builds it. A rollback ref from before mainnet (no `.env.mainnet`) reports production as `SKIP`: its root is that ref's testnet build, which the monitor does not check against any set. Mainnet has no recorded charter leaders, so its social contract allows only its owner until `MONITOR_CHARTER_LEADERS` names `production` leaders: a team that applies there fails the check until then. Schema hashes and version expectations are captured at deployment too. A missing manifest fails but still permits diagnostic chain probes using this checkout's files; those fallback probes do not establish coverage of the deployed set, so their keys use the `diagnostic/chain/` namespace. Runs without `--manifest` use that namespace too. There are no production/test ID fallbacks. A missing file or a file with no IDs produces a visible `SKIP` notice, so an unregistered release does not fail. A populated set with a missing contract or missing snapshot fails. A skip does not demonstrate health.
- **Contracts:** fetch every configured contract with SDK proof verification, compare its version with its App Connect `id:version` pin (bare App Connect members pin version 1), and compare the SHA-256 of its canonical contract JSON with the committed binary snapshot in `lib/contracts/bundled/`. Non-member contracts take their expected version from that snapshot. The hash covers schema, configuration, tokens and membership as well as identifiers/version, with object keys sorted and array order preserved. No baseline is fetched from the live chain during a check. Refresh and review snapshots whenever registration or an additive update changes the deployment. Include the anchor in the snapshot.
- **App Connect group:** prove group ownership and absence of admins, then page whole-contract, document-type and token memberships and compare the complete set with the pinned whole-contract members. Added members fail the check even when every pinned contract hash is unchanged. The browser and monitor share the same pin parser, rejecting duplicate members and a missing anchor. Missing group settings skip visibly; partial pins, missing groups, stale proofs or incomplete pagination fail. Trust rules are shared with the login library.
- **DAPI/quorums:** use the environment's node list or discover enabled nodes from the set's own network's quorum service (mainnet for production, testnet for `/staging` and `/testing`). Connect separately to three distinct nodes, prefetch trusted BLS keys, ratchet the SDK with a proved system-contract read, then verify the current epoch, protocol upgrade state and fresh response metadata. The stable `chain/<network>/nodes` check includes each sampled address and its result; any sampled failure fails it, even if the availability check still passes. The status website's summary protocol field is never used. The DCG quorum service is the accepted trust root (D27).
- **Makers:** read balances of every fetched contract owner plus the explicitly pinned group owner/maker. System contracts (DPNS, DashPay, token history) belong to the all-zero identifier and are left out. A missing identity fails. Since the app dropped YAPP (2026-12-18) no maker pays anyone's gas, so the default minimum is **0 credits**; set `MAKER_MIN_CREDITS` to fail on a balance below what you want kept (1e9 credits ≈ 0.6¢ at the release record's $60/DASH reference).
- **Moderation:** read elected contracts' moderator fee pots and compare to configurable bounds. Read the charters contract's `electedCharter.byTargetContract` contest, including its winner, and the seated team. Any leader outside the approved allowlist fails the check. An unseated team is reported as pending; registration/election readiness remains a release gate in [TESTNET_RELEASE.md](TESTNET_RELEASE.md).
- **Activity:** count retained social `post` and `report` documents created in the last 30 minutes, paging proved queries until complete or over threshold. Documents are deduplicated by ID across pages and partitions, so moderation during a scan cannot double-count a report. Report queries include every bounded status value and the absent-status partition used by newly filed unresolved reports. An index that skips documents missing one of its optional fields is used only when no complete index exists, and only when that field is a `const` marker it enumerates: social v17+ posts are counted through their `live` timeline, so removed posts drop out. Counts above 1,000 posts or 100 reports fail. This is a spam signal, not an accounting ledger: deleted documents disappear, and a live-marker index counts only retained live posts. On `/testing`, a type with no bounded time index (its social v2 `post`) reports `SKIP`; elsewhere that fails. It does not record post bodies, reports, private content or identities of posting users in the report.

Read checks include a stable key, detail, and elapsed milliseconds. Chain workers have a four-minute deadline each; a timeout/crash is a failed check of its own and does not discard earlier results. Each site has a one-minute deadline; individual HTTP requests and DAPI operations have shorter timeouts.

## Configuration

Set the environment variable `MONITOR_THRESHOLDS` to a JSON object containing any overrides:

```json
{"MAKER_MIN_CREDITS":0,"POT_MIN_CREDITS":0,"POT_MAX_CREDITS":1000000000000,"WINDOW_MINUTES":30,"POST_MAX":1000,"REPORT_MAX":100,"NODE_SAMPLE":3,"NODE_MIN":2,"MIN_PROTOCOL":14,"MAX_PROOF_AGE_SECONDS":600}
```

All values must be nonnegative safe integers. The window and maximum proof age must be positive. Sample two to ten nodes, with at least two required healthy nodes. Individual sampled node failures still fail their check. Individual `MONITOR_<THRESHOLD>` variables override the JSON. The default pot minimum is zero because a fresh or recently claimed pot is legitimately empty; the default maximum is 10 tDASH (about 60,000¢ at $60/DASH), prompting a payout review. Tune pot bounds and traffic limits after measuring normal use. These are absolute window limits, not a learned statistical baseline.

Approved team leaders for the testnet release set (`/staging`) live in `scripts/monitoring/charter-leaders.json`, keyed by target contract and copied from the seated teams in [TESTNET_RELEASE.md](TESTNET_RELEASE.md). Add a leader there, with its release record, **before filing a charter**. The environment variable `MONITOR_CHARTER_LEADERS` overrides the file for any contract it names. Keys are network set (`production`, `staging`, `testing`), then target contract ID:

```json
{"production":{"TARGET_CONTRACT_ID":["APPROVED_LEADER_ID"]},"staging":{"TARGET_CONTRACT_ID":["APPROVED_LEADER_ID"]}}
```

Without an entry, only that contract's owner is allowed. This conservative default deliberately fails on a team led by somebody else; do not simply allowlist a newly observed contender. An unexpected seated leader fails too, so a completed hostile contest is not treated as a new baseline. Multiple legitimate candidates may be listed during a planned election. The first 100 contenders are inspected; a saturated result fails rather than claiming complete coverage.

## Incident response

The probes open no issue. File one for a failure that needs follow-up, quoting the check key and its detail.

1. Inspect the complete report. Separate a single node, site, balance, schema, or election failure from a network outage. Run it again after checking for a deploy in progress or a brief quorum-key propagation window. A failure of `chain/<network>/nodes` alone, with `availability` passing, is a problem with one sampled node, not with Yappr. A success only establishes health at that moment.
2. For a **site/build mismatch**, compare the recorded source SHAs with the successful Pages deploy, check its environment and asset/cache state, and check the Cloudflare main mirror separately. Do not change expected IDs to match an unexplained bundle. Use the [rollback procedure](MAINNET_RELEASE.md#rollback) when necessary. A deliberate rollback deploys its own expectation artifact; download it again before checking.
3. For **missing contracts, hash/version drift, stale proofs, or a protocol mismatch**, stop release activity. Check more nodes and the proved epoch data. A testnet rollback can erase documents even when contracts survive. Compare public deployment IDs and the private registration journal; recovery or re-registration requires the operator's normal review and signing procedure. The probes never attempt repair.
4. For a **low maker balance** (only when a minimum is configured), verify the public identity and recent drain, and ask the funded operator to top up using the normal custody process. Never give the probes keys. For a **pot alert**, verify the elected team and claim status; team pot claims require CRITICAL authority and can occur at most once per epoch. Zero immediately after a claim is normal.
5. For a **rival contender or unexpected seated team**, verify the approved candidates against the release record, inspect the contest and vote timing, and notify the operator responsible for masternode voting. Never automatically copy the observed leader into the allowlist. Follow the release key-compromise procedure if authority is suspect.
6. For a **traffic/report spike**, inspect public metrics with the normal app tools. Traffic alone is not proof of abuse. The probes do not triage content reports, direct moderators, delete user data or ban users. Moderation belongs to independent on-chain teams elected by the community through masternode votes. Yappr’s authors cannot change, remove or recover network data. General questions can go to `support@dash.org`; email does not file an on-chain report or promise action. Web and mobile ship no team-maintained client media filter (D37).

## Recurring operator work

- Review maker balance, pot accrual and open issues regularly. Claim pots only through the normal moderator workflow, respecting the once-per-epoch rule.
- Watch App Connect grant expiries (the app shows each user a renewal banner). Grants are per user and renewed in the user's own wallet, so an operator cannot renew them; the probes hold no credentials.
- For every additive contract update: review the new contract, update version pins and snapshots, rebuild web and mobile, and confirm fresh smoke/chain results before announcing it.
- Review leader allowlists during planned charter/team changes, and traffic thresholds after representative use. Keep the private registration journal backed up with mode 0600 and preserve asset-lock outpoints outside git.
