# Yappr testnet release record

This is the committed record of Yappr's first true release on Dash testnet. It holds the goal, the owner's decisions, the ordered plan, the go/no-go checklist, the rollback and key-compromise outlines, and the issues that gate the release. It is a living document: later work packages append registration results (contract ids, hashes, fees) and runbook detail here or in the files it links.

- Written: 2026-10-16, against staging `4f8306f9` and Platform `5.0.0-rc.3` (protocol version 14).
- Conventions: **D-numbers** are the owner's release decisions (section 2). **R-numbers** are backlog items from the pre-release audit. Neither is related to the D-numbers in `docs/mobile/` (those are older, mobile-only decisions).
- **[O]** marks a step only the owner can do or approve. **[A]** marks work an agent does.
- **Pre-cut-over cleanup:** [RELEASE_CLEANUP.md](RELEASE_CLEANUP.md) records removals and the legacy paths retained until production configuration changes. [The archive index](archive/README.md) locates historical contract and deployment evidence.
- **Monitoring and incident response:** [MONITORING.md](MONITORING.md) describes who watches the sites, the on-demand site/chain probes and their thresholds, and recurring operator tasks.
- **Configuration and cut-over:** [TESTNET_DEPLOY.md](TESTNET_DEPLOY.md) documents the opt-in release build, public env template, exact build switch, all web/mobile/mirror call sites, storage epoch and post-registration deployment order. Since the 2026-10-21 activation, `npm run build` uses it for root and `/staging`.

## 1. Goal and scope

**Goal.** Release Yappr properly on Dash testnet, with testnet treated as production. Every contract Yappr needs is registered once, as a single frozen set, and the web app (and the mobile betas) are pinned to it.

**Scope.**

- **Branches.** Since 2026-11-30, `master` is the only integration branch: every PR targets it, and `yap.pr/` and `yap.pr/staging/` are both built from the same master commit; both run against the same production (testnet) contracts. `/testing` keeps its own contract set (the `/devnet` site was retired on 2026-11-25).
- **No backwards compatibility.** Today's master and its testnet contracts and data are not migrated. Nothing from them is read, linked, or announced to users. Pre-mainnet, we design the data model properly and carry no legacy shims.
- **Platform.** The release runs on Platform `5.0.0-rc.3` and moves to `5.0.0` final when that is published.
- **Archives.** The versioned Cloudflare Pages mirrors (`yappr-v2.pages.dev`, `yappr-v2.thepasta.org`, and any v1, v3, and so on) stay forever as archives of earlier Yappr. They run on their old contracts and SDKs and are left untouched.
  - Today's production commit `f42ce65` is tagged `legacy-testnet-f42ce65` before the merge, and the owner creates its own archive project from that tag (for example `yappr-v3.pages.dev`), built with its original settings. The tag doubles as the rollback target.
  - The main mirror `yappr` (`yappr.pages.dev`) must always serve exactly what `yap.pr` serves: master, with the release configuration.
- **Hosting (checked 2026-10-16).** `yap.pr` is GitHub Pages content behind Cloudflare DNS and proxy. The versioned mirrors are Cloudflare Pages projects.

## 2. Decisions

All decisions are the owner's, made on 2026-10-16. Where an item says "taken as recommended", it was a must-fix with no real alternative, and the owner can still object.

### 2.1 Contract shape (frozen at registration)

Once a contract is registered, the shape of its existing document types cannot change. Updates are owner-only and additive.

- **D1, moderation interim and election windows.** Social, blog and storefront register with the interim set to `notYetUsable`, the same mechanics as mainnet. Nobody can post or claim the moderation pot until an elected team is seated.
  - Testnet uses its own election windows: join 86400 s and vote 86400 s. The first charter also waits **86400 s after the contract creation block** (`electionDelay`), so posting opens about two days after registration for an uncontested team, or about three days if contested.
  - Mainnet uses `electionDelay: 259200` (three days, owner decision 2026-12-18; seven days from 2026-11-04 until then, three before) with one-week join and vote windows, a 60-day challenge cool-down and `maxAddedModerators` 8 (the files and every testnet set carry 10, except the 2026-12-19 social v22 set, registered with 8). `scripts/registration-policy.mjs` refuses any other mainnet delay or cap.
- **D3, YAPP authorities.** Manual mint, manual burn, freeze, unfreeze and destroy-frozen-funds are all set to `noOne`. YAPP supply comes only from the 100-YAPP once-per-identity claim. YAPP is non-transferable and bans already stop spending, so the owner needs none of these powers. The "Mainnet TODO" line at `lib/constants.ts:24` is removed if it concerns this.
- **D4, sponsorship.** Unchanged: post, reply, like and like-reply cost 10, 3, 1 and 1 YAPP with gas paid by the contract owner, and no size changes are made for this purpose. Storage refunds going to the document owner is by design in rc.3. Exposure is bounded at roughly 74 to 132¢ per identity because the 100-YAPP grant cannot be topped up. The maker balance is monitored.
- **D5, settled deletion.** Post and reply kept `leader: true, approvals: 3`; D41 lowers it to 2. The owner extended the same window and settled rule to blog posts and comments on 2026-10-17; storefront stays unchanged. Yappr's charters always elect the leader plus at least two members, so three approvals is reachable.
- **D39, a day for one moderator (2026-10-19).** `deleteWithin` on post, reply, blog post and blog comment is 86,400 s, down from 604,800 s: one moderator removes content alone for a day after it is written, then the D5 team rule applies. Social v17 and blog v9 carry it, and so does the production set registered on 2026-10-21. The retired D36 staging rehearsal set kept 604,800 s; the client reads each deployment's registered window.
- **D41, moderation parameters (2026-10-19).** In social v17, blog v9 and storefront v10: `deleteSettled` is `{leader: true, approvals: 2}` (was 3; the count includes the leader, so a settled removal needs the leader and one more moderator); `ownerProtected` is false; the moderators' create fees are post 20M, reply 10M, report 20M (all three contracts), blog 500M, blog post 20M, blog comment 10M, store 500M, item 20M, store review 10M, item review 5M credits (pricing `feeMultiplier`; 1¢ ≈ 20M credits at $50/DASH). `maxAddedModerators` stays 10 and the files keep a 30-day `challengeCoolDown`; testnet registration overrides it to 1,209,600 s (14 days) with `--challenge-cool-down`, mainnet keeps 2,592,000 s. The production set registered on 2026-10-21 carries these values; the retired D36 staging rehearsal set and sakura (/devnet) keep the earlier ones; the client reads each deployment's registered fees, rule and protection.
- **D42, the v17 social, v9 blog and v10 storefront are abandoned (2026-10-21).** Shareholders objected that moderator deletion breaks "you own your data", so the owner dropped the three moderated contracts registered that day. Memberships can never be removed: they stay in the group `4MjVAxDY…`, unused, under `replacedBy` with no env variable (`scripts/app-connect-set.mjs`). Never file a charter on them and never point a build at them (superseded for mainnet by D45). The app, blocks, DM v5, pollr v8 and the passkey vault stay. The original proposal was for social v18, blog v10 and storefront v11 to join that group; it was never executed. They were instead appended to rehearsal group `ePtSmVdS…` under maker `At8Xd9…` (nonces 9–11, `.env.beta`) ([SOCIAL_V18.md](SOCIAL_V18.md)), registered with `register-app-connect-contracts --append-after passkeyVault`.
- **D43, hide, don't delete (2026-10-21/22).** Moderators can never delete: no type in social, blog or storefront declares a moderator delete. They hide by setting the moderator-only `mod` (1 hidden, 2 legal hold) with a `modLabel` reason through `changeFields`, with no window or approvals, reversibly and stamped. Every listing is keyed with `mod` after `live` and before its ranked-at property, and yap.pr reads `mod == null`; each moderated type keeps a `moderated [mod, $moderatedAt]` log. References into the now-permanent types are `permanentDocument`. Authors still tombstone, carrying `mod` through. The interim is `notYetUsable` with the D41 fees, `challengeCoolDown` 1,209,600 s, and the election windows and delay chosen at registration. An archival frontend reads every lane behind flags yap.pr never sets.
- **D44, restrict, never ban (2026-10-21/22).** No banlist and no suspension list; the warning list stays. A moderator-only `restriction` document (social and blog) marks an author restricted; `live` is 1 (listed) or 2 (written while restricted), forced on create (`restrictedLane`, guarded by `$revision == 1`). A lift flips the restriction's state, and what was written while restricted stays in lane 2. A lane-2 post or reply carries no mentions (`restrictedQuiet`). Likes are v17's, with no lane (owner, 2026-10-22): a restricted author's posts count in trending as hidden ones do, and the client skips both; trending stays likes-based, with no post-volume index and no tag denylist. Store and item reviews cannot be deleted, so a hidden review cannot be deleted and written again.
- **D45, deletion moderation is the mainnet model (2026-11-10).** The owner reversed D42–D44 for mainnet. Social v18, blog v10 and storefront v11 were an experiment, and the fee trade-offs of hiding (a moderator's re-key is charged as a full re-insert and its bytes are refunded to the author, dashpay/platform #5574 and #5575) were not worth it. Mainnet registers the set `/staging` runs: the app anchor and group, social v17, blocks, DM v5, blog v9, pollr v8, storefront v10 and the passkey vault, with the D5, D39 and D41 moderation (moderators delete, ban, suspend and warn) and the D1 mainnet interim, windows and delay. To answer the "you own your data" concern, a tool that recovers moderator-deleted content and proves it (from chain history or proofs) is part of the release and ships before posting opens. D42's "never point a build at v17" no longer applies. The v18 members stay on testnet only (`/beta`).
- **D46, recoverable removal is the release model (2026-11-12).** Social v19 = v17 + PR #931, extended to `yapprProfile`; blog v11 = blog v9 + the same rule; storefront v12 = storefront v10 + the same rule. Every moderator-deletable type that keeps a removal record requires and keeps `$createdAt`, plus `$updatedAt` and `$updatedAtBlockHeight` for mutable types or `$createdAtBlockHeight` for immutable types, alongside its existing kept fields. Reports still discard records. The kept fields supply the times and heights; the signed transition supplies the content and `$revision`. The tool tries contract versions until the serialized document matches `documentHash`. These cuts replace the three deletion cuts in fresh release registrations, with no hide-moderation behavior from social v18, blog v10 or storefront v11. D45's mainnet target follows what `/staging` runs. **Status (2026-11-12):** `/staging` was re-registered as a fresh eight-member set from a new maker `6dV6s3a6…`, app anchor `8mjmcXmf…` and group `DrNB3VwK…`: social v19, blocks, DM v5, blog v11, pollr v8, storefront v12 and passkey vault ([registration record](#registration-record-2026-11-12)). `.env.testnet` and the bundled testnet snapshot name it, and its elected teams are seated. The existing `4MjVAxDY…` group's eight v17-era members at nonces 57–64 (maker `hbGEc…`) are retired: no build points at them, and they stay on chain unchanged. The separate rehearsal group `ePtSmVdS…`'s v18/blog v10/storefront v11 append at nonces 9–11 (maker `At8Xd9…`, `.env.beta`) and the registered source files also stay unchanged. See [SOCIAL_V19.md](SOCIAL_V19.md), [BLOG_V11.md](BLOG_V11.md) and [STOREFRONT_V12.md](STOREFRONT_V12.md). **Social v20 (2026-11-20):** v19 whose reply removal record also keeps `replyToReplyId`, so a removed nested reply keeps its place in the thread, and whose follow requests, reports and embeds must name an identity or contract that exists ([SOCIAL_V20.md](SOCIAL_V20.md)). It was appended to the same group at nonce 9 ([record](#social-v20-append-2026-11-20)), and `.env.testnet` names it at topology `v20`; social v19 stays a registered, unused member. A fresh registration takes v20 too.
- **D6, self-likes.** Blocked on chain: `like.postAuthor` gets `distinctFrom: $ownerId` (and the equivalent on like-reply if it carries an author). The like button is hidden on your own posts.
- **D7, tags.** The ASCII pattern `^[a-z0-9_]{1,61}$` stays. The client is fixed so a tag with non-ASCII characters stays plain text instead of being indexed as a truncated ASCII prefix.
- **D10, auth vault.** The current password-era vault does not go into the set. It is replaced by a new design, likely passkey-only, registered as a member of the App Connect group in the release set. The work runs in order: a dual design by Fable and Opus, a crypto review, then implementation. Password login is removed, and passkey sign-in returns with the new vault.
- **D11, reviews.** Status quo. Any order lets the buyer review the store and its items. Lying or spam reviews are handled by storefront moderation, since `storeReview` and `itemReview` are moderated types. This depends on the storefront moderation UI (R-M24).
- **D12, report box.** The broad scope stays: a report shares the feed's generation key, so a report lets moderators read that feed's earlier posts. This is disclosed plainly in Privacy and in private-feed setup.
- **D13, bookmarks.** Bookmarks stay public on chain. They are disclosed with one quiet, well-designed line (for example in the bookmark confirmation or on the Bookmarks page), not with warning banners. The owner's brief: do not make the UX look bad.
- **Blog ownership (2026-10-17).** Authors may delete their blog. Posts remain stored, but stop appearing on its page and in blog discovery; deletion is confirmed in settings. The parent-independent **My posts** pane keeps author retraction reachable, and owner indexes keep posts and comments discoverable for cleanup. The unregistered v9 cut is amended in place, including the required `deletableDocument` references and the D5 moderation rule above. [BLOG_V9.md](BLOG_V9.md) records the Sakura proof.
- **D14, media URLs (contract).** Post and reply `mediaUrls`, `bannerUri`, and the storefront and blog image fields allow only `^(https|ipfs)://.+$`. Plain http is dropped. The website link becomes https-only.
- **D14b, media URLs (app).** The app never loads arbitrary https media directly. Https media is shown through the public proxy wsrv.nl (images.weserv.nl). IPFS keeps using the gateway list. The same treatment applies to remote avatars, banners, and storefront and blog images, with a graceful fallback if wsrv is down. wsrv.nl is disclosed in the privacy page's third-party list.
- **D15, poll indexes.** Both `byCreatedAt` and `ownerAndTime` are dropped from pollr. Polls are reachable only through the posts that embed them. The `POLLR_APP_*` settings are retired unless the standalone Pollr app moves to this contract.
- **D16, store notifications.** `orderStatusUpdate.buyerFeed` stays, and issue #575 is built for the release. Sellers are notified of new orders and new reviews, and buyers are notified of status changes.
- **D17, follow indexes.** The current v16 shape stays: a unique pair index, `following [$ownerId, $createdAt]` rangeCountable, and followers. The owner does not want client-side paging. A sakura experiment (a throwaway contract) showed that merging the pair and following indexes works and is 21% cheaper to create, but it gives up the time-ordered "who X follows" list, so it was rejected.
- **D18, storeItem index.** Add `[storeId, status, $createdAt]` (+15 B). There is no cross-store discovery index now; a later document type can add one.
- **D19, storefront JSON fields.** No contract change; `contactMethods`, `postalPatterns`, `tiers` and `paymentUris` all stay JSON text. The app filters `paymentUris` on read against an allowed-scheme list and rebuilds the scheme and label from the URI itself. It also validates `contactMethods`, `postalPatterns` and `tiers`. The read-side payment filter is a must-have (R-M4).
- **D32, private feed grants.** The `recipient` index `[$ownerId, recipientId]` is replaced by a single unique `[recipientId, $ownerId]` index (the owner's idea), and the `leaf` index `[$ownerId, leafIndex]` stays unique. The owner's point lookups still resolve and the owner-side list uses `leaf`. This also enables "feeds I can read" on any device and approval notifications by diffing that list. Comments and queries that name the old index are updated.
- **D33, read-only members.** Not used. Contracts stay updatable; updates are owner-only and additive, and clients pin `id:version`.
- **R-M5, private feeds.** The direction: **multiple write-once private feeds per identity.** A new feed is opened for key rotation, compromise or full caps. Revocation within a feed stays a tree rekey. At launch there is one audience, so feeds are successive generations of "your private feed". The frozen shape must allow parallel audiences later without a re-cut. The detailed design is **pending owner review**: it lives outside the repository and is summarised only here. In short, a feed is identified by the owner and a per-owner counter, grants and rekeys bind to their feed on chain, caps come from stored values rather than client constants (R-M30), and an optional audience number ships now but launch never writes it. The design is brought back to the owner before the cut.
- **Taken as recommended (owner can object):**
  - A `live` marker on `post.timeline` and `post.tagAndTime` (R-M1), on the reply index (R-S1), and on the blog post timeline with a required `publishedAt` (R-S2). Without it, deleted posts keep flooding Recent, For You, tag pages and search.
  - The quote-owner rule is replaced by a count-present rule so a post cannot carry a quoted owner without a quote (R-M2).
  - No plaintext tracking number or message on order status updates; they move to an encrypted payload (R-M3).
  - Size limits on free-text fields (R-S3).
  - Registration is gated on elected moderation being proven on the final grammar (R-M7), and private-feed caps come from stored values (R-M30).

### 2.2 Operations, SDK and hosting

- **D2, production maker.** The production maker is the existing testnet identity `hbGEc…`, which owns the old contracts. Follow-ups: move its key out of `~/Downloads` into a 0600 file, top it up to cover roughly 263e9 credits for registration (about 15,800¢ at the $60/DASH reference; it held about 101e9 at audit time) plus a sponsorship float, and make the registration tooling sign from an explicit key source (R-M9).
- **D20, `/staging`.** `/` and `/staging` are both built from master (since 2026-11-30; `/staging` keeps its own base path and storage scope for the staging mobile builds), both against the production (testnet) contracts on the same `yap.pr` origin, which was accepted on 2026-10-06. The staging build uses the same `.env.testnet`.
- **D29, Cloudflare Pages.** The versioned mirrors stay as permanent archives and must not be deleted or have their environment changed. The main mirror `yappr` always serves exactly what `yap.pr` serves.
- **Archive of today's production.** Before the merge, tag `f42ce65` as `legacy-testnet-f42ce65`; the owner creates a Pages archive project pinned to it. This replaces the older "rollback tag only" plan.
- **D30, SDK.** `evo-sdk`, `wasm-sdk` and `wasm-dpp2` are bumped to `5.0.0-rc.3` together before registration, and to `5.0.0` final when it is published.
- **D31, where rc.3 batteries run.** On the testnet `/testing` contract set (Phase 3), which doubles as the rc.3 rehearsal. Sakura stays on beta.6.
- **Backlog items R-M9 to R-M36** go ahead as written in the audit backlog, adjusted by the decisions in this document.

### 2.3 Launch shape

- **D8, day-one sign-in.** Soft launch on the App Connect build. Newcomers onboard through the bridge plus a raw key, and the wallet QR is relabelled or demoted because no released wallet speaks App Connect v2 yet. The public announcement waits until a DashPay TestFlight or internal build signs in on testnet against the production anchor. *Amended 2026-10-27:* the "no released wallet" statement dates from 2026-10-16. The status box of [APP_CONNECT_PROFILE.md](APP_CONNECT_PROFILE.md) has the current wallet builds.
- **D9, legacy contracts.** None of key exchange, the old vault, key backup or DM v4 is registered. Their ids are blanked in the release environment and the legacy code paths are deleted.
- **D21/D22, migration.** Clean start with no notice. Browser storage starts clean under a new root scope, and old sessions and caches are ignored. There is no in-app notice on the old site, and no legacy link or archive link (`LegacyYapprLink` is dropped). The "Data may be reset" banner becomes a small Testnet pill (an audit recommendation the owner did not separately confirm).
- **D23, product flags.** Social, DM v5 and polls are fully released. Store and Blog carry a Beta pill. Credit tips are hidden until wallets can send them; payment-URI tips stay.
- **D35, legal stance.** Yappr is open-source code for interacting with Dash Platform, a decentralized system. There is no centralized moderation. Its authors cannot change, remove or recover network data. On-chain teams are elected by the community through masternode votes and are independent of Yappr. General contact: `support@dash.org`; email is not a moderation or recovery service. No operator entity, governing-law choice or legal-review item is a release gate.
- **D24, uploads.** Bring-your-own Storacha or Pinata as-is for launch. Follow-up: model a Yappr-run bucket on R2 (paid by users or provided free). That needs costs, an abuse and takedown model, and an upload-authorisation path, and presigned uploads need a Worker, which is in tension with the "no backend" rule. Media from our own domain would not need the wsrv proxy (D14b).
- **D25, telemetry.** The Cloudflare Web Analytics beacon stays and is disclosed in Privacy and Cookies. No error reporting is added.
- **D26, mobile.** TestFlight and Play internal-testing betas of the testnet variant ship together with the web launch. That pulls into the release: the owner's Apple and Play organisation accounts and Team ID, the testnet engine environment (R-B1), mobile QA on testnet, rebuilds with the release contract pins, and `mobile-release` environment protection. The public store listing comes later.
- **D27, trust root.** The DCG quorum service is accepted silently for this release. No disclosure, and a second source is not required now.
- **D28, onboarding ops.** The bridge and faucet stay as they are. The roughly 200 tDASH per day budget is accepted.

### 2.4 Release gate

- **D34, issue gate.** The owner delegated the call to the agent's judgment. See section 5.

## 3. Release plan

Every PR goes to `master` through the normal gates (lint, unit tests, build, dead-code, and a code review for complex changes). Production builds only come from `master`. **Nothing is broadcast for the production maker or the production contract set before Phase 4.** The only testnet writes allowed earlier are the Phase 3 rehearsal, which uses its own dedicated test maker and isolated `/testing` contracts. Write batteries never run against the production set. Read-only testnet queries are fine at any time. WP numbers refer to the audit's work packages.

### Phase 0: Decisions [done, except two items]

- The decisions in section 2 are recorded here (this document is gate G0).
- Still pending: the owner's review of the private-feed design (R-M5) before the cut.
- Still to be named by the owner: the leader and members of each charter. The mobile compliance docs say Yappr staff do not stand for a charter, so candidates must be recruited and funded (R-M13) before Phase 4.
- The auth vault redesign (D10) is not a decision but a work item, and it must finish before registration because the new vault is a frozen group member.

**Gate G0.** The contract-cut PR cites every decision above.

### Phase 1: Code on staging [A, parallel]

- **Registration tooling (WP1).**
  - An explicit publisher key source that fails closed and refuses group- or world-readable key files.
  - `--interim`, `--election-delay` and `--challenge-cool-down` required off devnet and recorded in the journal.
  - A balance check before signing.
  - `NETWORK` required, plus `--production` for maker-signed writes off devnet.
  - A mode-0600 journal.
  - The v2-era scripts are deleted or devnet-gated.
- **SDK bump (WP2).** rc.3 across all three packages, matchers re-checked, mobile licenses regenerated.
- **Contract cut (WP3).** The decided shape: social v17, storefront v10, blog v9, pollr v8 and DM v5, with the new vault in the App Connect set and the old one removed. SHA-256 values re-pinned, topology descriptors added, a query-to-index conformance spec added.
  - Done: [SOCIAL_V17.md](SOCIAL_V17.md), [STOREFRONT_V10.md](STOREFRONT_V10.md), and the blog v9 and pollr v8 sections of [NON_SOCIAL_CONTRACTS.md](NON_SOCIAL_CONTRACTS.md). Signed creates: social 18,054 B (18,019 B before the 2026-10-21 live-keyed `repliesOf`), storefront 18,704 B, blog 9,247 B, pollr 3,568 B. A throwaway copy of each was registered and probed on sakura (153/153 cases as expected). The `authVault` is out of the set; the passkey vault joins in its own PR.
- **Client (WP4).** Live-marker pins everywhere, new fields, private-feed caps from stored state, hidden self-like button, no plaintext tracking in the seller form, read-side payment filter.
- **Auth vault redesign (D10).** Dual design, crypto review, then implementation.
- **In parallel.** Auth hardening (password login removed, #616, #740, #738), safety and privacy fixes (blocks in notifications, EXIF stripping, link-preview proxies removed, wsrv proxy, tip tab hidden, Beta pills), storefront and blog moderation UI, write-path reliability (#644), legal and user-facing copy, CI and deploy hardening, e2e on the release topology, store notifications (#575).
- **Mobile.** Testnet engine environment, mobile QA plan, and release-pin rebuild plan (D26).

**Gate G1.**
- The offline contract validator passes on every set file with the testnet network, strict size, probes and constraints, on rc.3.
- The registration tool's `--plan` and `--dry-run` pass with the chosen maker.
- Unit, build and devnet e2e are green.

### Phase 2: Sakura rehearsal [A]

- Register the cut on sakura from a throwaway maker or nonce and run the full battery set.
- Prove the new query shapes live: a deleted post leaves the timeline and the tag page, a moderator restore re-enters, and the live-marker queries are accepted.
- Wait for the sakura election seating (about 2026-10-20 14:53Z) and run battery r2: settled deletion with approvals, report resolution, pot payout.
- Rehearse scripted charter filing for social, blog and storefront for the block after registration, with a proved readback.

**Gate G2.** Batteries green or every failure explained in writing, r2 green, query shapes proven. If anything misbehaves, re-cut now. Sakura runs beta.6, so this does not validate rc.3 server behaviour; Phase 3 does.

### Phase 3: Testnet `/testing` set, the rc.3 rehearsal [O funds, A registers]

1. [O] Fund a dedicated test maker. It must not be the production maker, and its key must not be derivable from the production seed. About 3 tDASH from the faucet.
2. [A] Register the full release set (no legacy contracts) with `--plan`, `--dry-run`, `--signed-dry-run`, then `--live --journal`, using the test maker, the same pinned files, and the same interim and window values as production.
3. [A] Provision at least nine e2e pool slots (names, messaging keys, starter grants) and raise the minimum balance.
4. [A] Rewrite `.env.testing` with every id, topology and App Connect pin, with no fallbacks.
5. [A] Run the write batteries and the full Playwright smoke and write projects against it on rc.3, including the App Connect login responder. Measure live fees and size the sponsorship float. Mobile QA runs against this set too.

**Gate G3.** Batteries and e2e green on rc.3, fees recorded with ¢ figures, and `verify-appconnect --only g1,g2,g3,a1` reports 32/0.

### Phase 4: Production registration on testnet [O approves and signs, A drives]

1. [O] Prepare the maker `hbGEc…` (D2): move the key to a 0600 file outside `~/Downloads`, top up the balance to cover registration plus the sponsorship float, make two encrypted backups, and name the holders. Make every identity key change **before** the plan, because key changes consume identity nonces.
2. [A] Run read-only checks: the proved protocol version is 14, system contracts are present (App Connect anchor, DPNS, DashPay v2, token history, charters), and the maker's balance and nonce are as expected.
3. [A] Run `--plan` and record the app id and group id. **Start the maker nonce freeze.** [O] Optionally send the app id and `https://yap.pr` to the DashPay iOS and Android teams for their brand maps. A brand map only gives the id a friendlier name; no wallet depends on it ([App identity](APP_CONNECT_PROFILE.md#app-identity)).
4. [A] Run `--dry-run` then `--signed-dry-run`. Check that the interim, windows, app id, group id and member ids match the plan.
5. [O/A] Run `--live --journal --upto app`, read back the group (owner is the maker, no admins, name Yappr), then `--live` for the members.
6. [A/O] **Prepare before registration and file immediately afterward**, independently for social, blog and storefront, following the charter procedure below. Prove the submitted proposal, members' joins, and elected application in that order. Tie-break priority belongs to the **elected application**, not the submitted proposal. The owner's masternode majority decides contested elections. A sole contender seats after the one-day (86400 s) join window; a contested election also takes its one-day (86400 s) vote window. Posting stays closed until a team actually seats.
7. [A] Run read-only `verify-appconnect g1,g2,g3,a1` (expect 32/0) and one proved query per index family. Snapshot the contracts and end the nonce freeze. [O] Write the anchor `appInfo` (name Yappr, url `https://yap.pr`). This is owner-only metadata that wallets and apps do not read; it is not an app manifest, and nothing in this plan depends on it ([APP_CONNECT_CONTRACTS.md](APP_CONNECT_CONTRACTS.md)).

**Gate G4.** All ids and hashes recorded in the runbook, charters seated, the journal at mode 0600 with an off-machine backup.

#### Production registration record (2026-10-21)

> **Retired 2026-11-12 (D46).** `/staging` now runs the set in the [registration record (2026-11-12)](#registration-record-2026-11-12). No build, env file or snapshot names this set any more; its contracts stay on chain as registered, with no charter filed.

Registered from staging `815b4b2b` by the maker `hbGEcFcXKJ2W9Di24ekiozTWfFszrjqkxbjfEep3D8A` (signing key id 2), with `--interim notYetUsable --election-windows 86400,86400 --election-delay 86400 --challenge-cool-down 1209600`, between 17:08:12Z and 17:09:06Z. Network: PV14, epoch 19791, fee multiplier 1000‰. All eight creates landed on their first broadcast at the planned nonces and ids; every member is version 1. Fees are the maker's proved balance delta per create (1M credits ≈ 0.06¢).

| Nonce | Entry | Id | Height | Fee (credits) | ≈¢ |
| ---: | --- | --- | ---: | ---: | ---: |
| 57 | app (anchor, registers the group) | `D8benQGnycUTXbT8GRAaYf3GZMKVcWESiF9NyyW1Bi4e` | 637618 | 13,095,601,790 | 785.74 |
| 58 | social v17 | `4nYYMMs94m4asfQ2PdJ69uqugpfJ7PaQNjhJyHXSeLfb` | 637619 | 91,784,082,710 | 5,507.04 |
| 59 | blocks | `8mUwsZeNrhxxisZyM8XHXKG8xXEdnqYRNJK1pCGvZ2MU` | 637620 | 19,112,246,100 | 1,146.73 |
| 60 | DM v5 | `8CCeK3QZuB1LT1eVMpRoMihh4DVMhmBbtLJvXEzaLMbN` | 637621 | 22,184,978,370 | 1,331.10 |
| 61 | blog v9 | `FEqLoioCnW88QamdCvJgAoLqD1gFv871hqfvGbYZgp8r` | 637622 | 38,427,806,340 | 2,305.67 |
| 62 | pollr v8 | `EgGeh8Q1P9xV2mPnmgsYhsN8cDDb46wHNyzE88Bg11dK` | 637623 | 17,161,865,020 | 1,029.71 |
| 63 | storefront v10 | `HTxaJC5hR9TZTCbY5D9JieEEYqGMmSW83uX7JE6akNre` | 637624 | 60,740,683,730 | 3,644.44 |
| 64 | passkey vault | `7unuMBL9REWq8x8J2Hjbks2M46SxRcNs4sHGuiHWXmLN` | 637626 | 13,085,971,070 | 785.16 |
| | **Total** | | | **275,593,235,130** | **16,535.59** |

- **Group:** `4MjVAxDYjCdQqFBT48gzdvCsbVwFwtZzALEMWjns33pv`, owner the maker, no admins, named Yappr, exactly the eight members above at version 1. Read-only `verify-appconnect --only g1,g2,g3,a1` reported **32/0**.
- **YAPP token:** `F6vpQqJbuqL4CB5mwFG1q5ngTFd9CEdzzuwLLgxuF1RN` = `tokens.calculateId(social, 0)` (activation PR readback; total supply 0).
- **Registered moderation policy** on social, blog and storefront: `notYetUsable`, join 86400 s, vote 86400 s, election delay 86400 s, challenge cool-down 1209600 s. The first charter can be filed from creation + 86400 s: social ≥ 2026-10-22 17:08:42Z, blog ≥ 17:08:53Z, storefront ≥ 17:08:59Z (chain time). Posting stays closed until a team seats.
- **Historical file pins (sha256)** (before D46 changed the fresh release plan): app `d3acd888…41f41`, social `77cf4308…196bf`, blocks `ba0ef67a…d3677`, DM v5 `4fe2b3f4…37c21`, blog `448fb9ea…1504c`, pollr `a77afe5f…d2347`, storefront `69daf979…f05dc`, passkey vault `14094cad…f73c5`. The registration tool proved each registered schema equal to its pinned file as rendered with the policy.
- **Readback:** every one of the 95 indexes across the eight members answered a proved query. The decoded contracts equal the bundled `lib/contracts/bundled/testnet.json` entries the app seeded from until the 2026-11-12 cut-over pruned them.
- **Maker after registration:** 1,025,528,697,060 credits (≈61,531.72¢), nonce 64. Monitoring floor 200e9 credits.
- **Journal:** mode 0600 in a 0700 directory, all eight entries verified. **Still owner items for G4:** its off-machine backup, the anchor `appInfo` write, and the charters. (The `appInfo` write is optional metadata, not a manifest; see step 7.)

#### Registration record (2026-11-12)

D46's fresh eight-member set, registered from staging `e6dd543d` (the merge of #932) by a **new maker**, `6dV6s3a6Qyr6n3fn1wWmjzc3FanqhnBV2V57469MiPog` (signing key id 1, its enabled CRITICAL AUTHENTICATION key). The maker is a rehearsal persona that no registration or charter had used, with identity nonce 0, so the anchor took nonce 1. The tooling refuses the v17 maker `hbGEc…` for a fresh set, and the `/beta` rehearsal maker `At8Xd9…` was not used. Policy: `--interim notYetUsable --election-windows 3600,3600 --election-delay 3600 --challenge-cool-down 1209600` (one-hour windows and delay, and the cool-down of the 2026-10-21 set). The creates ran between 23:54:46Z and 23:55:17Z. Network: PV14, epoch 20326, fee multiplier 1000‰, Drive 5.0.0-rc.8. `--plan`, `--dry-run` and `--signed-dry-run` produced the same ids, nonces and file pins. All eight creates landed on their first broadcast at the planned nonces and ids, and every member is version 1. Fees are the maker's proved balance delta per create (1M credits ≈ 0.06¢).

| Nonce | Entry | Id | Height | Fee (credits) | ≈¢ |
| ---: | --- | --- | ---: | ---: | ---: |
| 1 | app (anchor, registers the group) | `8mjmcXmfLyFAX6BkawQbiuWUaNXyN3T7cSKTdTXhpDVU` | 673312 | 13,095,810,090 | 785.75 |
| 2 | social v19 | `3M5Dafkrnh1CaDbvF1XVvJ67xAhGQvqBiNDtNFoMVASG` | 673314 | 91,789,626,850 | 5,507.38 |
| 3 | blocks | `5DJGM1PXrP9ad5iAGExSZFL6ggqgpkgFYuUKEJfLX1NC` | 673315 | 19,112,294,880 | 1,146.74 |
| 4 | DM v5 | `B99itHbjKjqms59TDU7AV5wJ7vBqLL3vup4n5XyrajEd` | 673317 | 22,185,031,230 | 1,331.10 |
| 5 | blog v11 | `E813f6SAMzvquTM9G6LFgtDJjm1h3B4V8J6qkQ2KYW7e` | 673318 | 38,433,480,230 | 2,306.01 |
| 6 | pollr v8 | `2KweAnRxLkVTD4aMJJJSSh2UWo9kRJn7vrScLfv6gjtK` | 673320 | 17,161,804,160 | 1,029.71 |
| 7 | storefront v12 | `EkFqdQFuiMbxTbrokrarJb2z2U25s11BFyi1wREPCjaJ` | 673322 | 60,750,697,930 | 3,645.04 |
| 8 | passkey vault | `7PPZbbYbvCR3zYhwp3cnQ8pQi3YnNkwBFhYT1YFUEZsN` | 673324 | 13,086,076,650 | 785.16 |
| | **Total** | | | **275,614,822,020** | **16,536.89** |

- **Funding:** the retired v17 maker `hbGEc…` funded the new maker by identity credit transfer (TRANSFER key 3): 400e9 credits (24,000¢). It also funded each charter leader to about 56e9 credits for the 0.5 DASH contest deposit and filing gas: +55.7e9, +50.7e9 and +49.7e9. Each transfer cost the sender about 2.7–2.8M credits. `hbGEc…` holds 468.6e9 credits afterwards, at nonce 68. Its four transfers are its only use since 2026-10-21.
- **Group:** `DrNB3VwKSv2zz1E7beNKFVMzyavhD2Nn1L6Lhz3K9ivR`, owner the maker, no admins, named Yappr, exactly the eight members above at version 1. Read-only `verify-appconnect --only g1,g2,g3,a1` with the eight `id:1` pins reported **32/0**.
- **YAPP token:** `34xUEtfxCUjdUhvJMXnwrieoo21cHnRDYweCq7JHjNGK` = `tokens.calculateId(social, 0)`, total supply 0 at readback. Its authority pin is the new maker.
- **Registered moderation policy** on social, blog and storefront: `notYetUsable`, join 3600 s, vote 3600 s, election delay 3600 s, challenge cool-down 1209600 s. Moderated types: social `post`, `reply`, `report`, `yapprProfile`; blog `blog`, `blogPost`, `blogComment`, `report`; storefront `store`, `storeItem`, `storeReview`, `itemReview`, `report`.
- **File pins (sha256)**, as in `scripts/app-connect-entries.cjs`: app `d3acd888…41f41`, social v19 `bae9bd60…18971`, blocks `ba0ef67a…d3677`, DM v5 `4fe2b3f4…37c21`, blog v11 `d1a53c31…dca6c`, pollr `a77afe5f…d2347`, storefront v12 `873dc5c6…0f214`, passkey vault `14094cad…f73c5`. The registration tool proved each registered schema and config equal to its pinned file as rendered with the policy.
- **Readback:** every one of the **95 indexes** across the eight members answered a proved read: a query, a count for counter-only indexes, or a ranked read for windowed rankings. All returned zero rows. The pruned `lib/contracts/bundled/testnet.json` entries decode identically (8/8) to the proved contracts.
- **Maker after registration:** 129,487,303,020 credits (≈7,769.24¢), nonce 8, proved at height 673330. That is the start balance (405,102,125,040) minus the total fee. The maker pays YAPP-sponsored gas, so it needs a top-up before heavy use.
- **Journal:** mode 0600 in a 0700 operator directory, all eight entries verified, with the signed create bytes. It has no off-machine backup yet (owner item).

- **Charters (seated 2026-11-13).** Each team (a leader plus three members, all rehearsal personas not seated on `/beta`) was prepared before registration. Preparation added the leader's bound DECRYPTION key, the members' bound ENCRYPTION keys and three reasons (SPM, ABU, ILG). Each filer was armed before `--live` and waited out the one-hour delay. The proposals, nine joins and three elected applications landed at about 00:56Z (chain time). Each leader was the sole contender, so each team seated when its join window closed, with no votes needed. Each leader paid the 0.5 DASH contest deposit and kept about 5.7e9 credits. Read-only `watchContract` proved phase `seated`, winner `WonByIdentity` = the leader, and the team's leader, members and charter ids equal to the filing journals:

  | Target | Leader | Members | Elected charter | Seated (height, chain time) |
  | --- | --- | --- | --- | --- |
  | social `3M5Dafkr…` | `B4pxDQoCZpSPeb3HfSGSqcMwJKWbbkj8aMhA1GhYYbiY` | `Fqi1iFBzgC3FTiZZUSXsF6gbuYkb1dyktwvQK2tS5h98`, `9VyMT56g79uTGGH6CL9oJJ8CR8PYQ3fW1bDG99zrFBqU`, `9cvTb9GVdaJF87e4QU96XPLHbDYycpASehQjKBxMnzLZ` | `5hKZQ9diSgKw6aBwoAWYSyhcyazCbisP4Wo6EC8wokGb` | 673450, 01:58:27Z |
  | blog `E813f6SA…` | `CKbZLYBVJ9GxZSCJ9tud4HVHXwoLJ8jZJntciDZ8et8F` | `DDYxksqkJ3eGatgUdzRpTdS7eWJ2yCgmYzVcJiz8pAkm`, `5ntYgPnG6FefFUpqXGXNJrSvQwuphgydZZBSAxPMskWf`, `4vMXD6wHptarHEewzm9yRdU1bnmzcsp9nQiLFtR3bQpv` | `7qaAyzbaq1k4b29Ct5PvkiKVgDDToyugL5WKrkkUv6B7` | 673450, 01:58:27Z |
  | storefront `EkFqdQFu…` | `HXbVKLgxFDot3EVEjXpBRiTY3TvvpPG9BXMeZWFJgdKZ` | `58MMrfTJLvqT7o5iQUbsNkSCe1evZyyr2RZ69NKhLVyn`, `9ZkFJLYuX8gr9cJ2M8btBVgJA4JhXA7VBqLoWjnEABHX`, `BsXZciyXGeJULCJzuP3Je3Awwq7mx99MBpwFPDjGiM4o` | `HpKX9NLoJjCqQ5ofRXjQweBGpAVRk7ndgQYy8CzckoFf` | 673451, 02:01:29Z |

  Posting is open on the set. The teams' sign-in keys are kept privately by the operator, outside the repository.
- **Live recovery proof (2026-11-13).** These were the first removal records written on a network under D46. Two test personas wrote a post (tag `v19proof`), a reply, a blog with a post and a comment, and a store with an item. They also wrote a permanent `storeOrder` of random test bytes, a store review and an item review. All content was the text "v19 recovery proof". Each team's leader then removed the nine documents alone, inside `deleteWithin` for windowed types and directly for the unwindowed ones, citing its charter's SPM reason. **9/9** removal records keep exactly their type's `deleteKeepsFields`, each holding the stored document's own value: `$createdAt`, `$updatedAt` and `$updatedAtBlockHeight` for mutable types, `$createdAt` and `$createdAtBlockHeight` for immutable ones, and `tags`, `rootPostId`, `blogId` and `blogPostId` where declared. Every document was proved gone afterwards. `scripts/recover-deleted.mjs recover` then rebuilt all nine from the default testnet explorer's transitions, at contract version 1, to the record's `documentHash` (9/9 "recovered and hash-verified"). `verify` re-checked every bundle offline with its quorum digest. See [RECOVERING_DELETED_CONTENT.md](RECOVERING_DELETED_CONTENT.md#live-proof-on-the-v19-release-set-2026-11-13).

#### Social v20 append (2026-11-20)

Social v20 ([SOCIAL_V20.md](SOCIAL_V20.md)) joined the 2026-11-12 group as its ninth member, registered from staging `af09a19f` (the merge of #948) by the same maker `6dV6s3a6…` (signing key id 1), resuming that set's journal with `--append-after passkeyVault --start-nonce 1` and the same policy (`notYetUsable`, one-hour windows and delay, cool-down 1,209,600 s). Network: PV14, epoch 20500, fee multiplier 1000‰, Drive 5.0.0-rc.8. `--plan`, `--dry-run` and `--signed-dry-run` produced the same id at nonce 9, with the eight registered members proved in the group at height 717372. The create landed on its first broadcast at 06:35:42Z, proved by height 717373.

| Nonce | Entry | Id | Signed size | Fee (credits) | ≈¢ |
| ---: | --- | --- | ---: | ---: | ---: |
| 9 | social v20 (`40614b81…62e98`) | `63JuBhMjZKyBVJzj7ubCmGEacPsa8VtvgQomMsVrd36D` | 18,359 B | 91,792,434,020 | 5,507.55 |

- **Group:** `DrNB3VwK…` now holds nine members at version 1: the eight above, social v19 kept but unused, and social v20. Read-only `verify-appconnect --only g1,g2,g3,a1` with the nine `id:1` pins reported **34/0**.
- **YAPP token:** `7iZ3b7VDmzZGLgTiciMCVUcEtXv5HUTGGXWJpGFrPbFH` = `tokens.calculateId(social v20, 0)`. Its authority pin is still the maker. v19's YAPP `34xUEtfx…` stays on chain, unused.
- **Maker after registration:** 37,344,867,110 credits (≈2,240.69¢), nonce 9.
- **Journal:** the 2026-11-12 journal, now with the ninth entry verified, in the same 0700 operator directory; copies taken before and after the append sit in a separate 0700 operator directory, outside the repository.
- **`/staging`:** `.env.testnet` names social v20 with topology `v20`, all nine pins and `STORAGE_EPOCH=testnet-release-3` ([cut-over record](TESTNET_DEPLOY.md#cut-over-record-2026-11-20)). The social team was seated afresh on the new contract on 2026-11-27 (below); blog and storefront keep their 2026-11-13 teams.
- **Social charter (seated 2026-11-27, #963).** The only earlier proposal, `AFQpYagMkik4shKAgpqN463S24kSw511aReEvGBLBas3` (leader `B4pxDQoC…`, filed 2026-11-20), never collected joins or an application, and its leader's keys were not at hand. A fresh team was filed instead, on the owner's instruction. The team is the leader and three members from the 2026-11-22 mainnet-path rehearsal, all throwaway test identities. Their bound charter keys (id 5) and the SPM, ABU and ILG reasons (`13t3iszC…`, `4zJbJUY9…`, `gPDXfne7…`) already existed, so preparation wrote nothing. The rehearsal's six charter journals were passed as `--prior-journal`. No funding transfers were needed. Network at filing: protocol 15 (since 2026-11-26), SDK 5.1.0. The proposal, three joins and the elected application landed at about 20:03Z (chain time). The leader was the sole contender and the team seated when the join window closed. Read-only `watchContract` proved phase `seated`, winner `WonByIdentity` = the leader, and the team's leader, members and charter ids equal to the filing journal:

  | Leader | Members | Submitted charter | Elected charter | Seated (height, chain time) |
  | --- | --- | --- | --- | --- |
  | `CcgaYFrJW44g1ANN9CzG37LnS76YxWnWa1iB4Qn98uYB` | `31Q7gwikN11NcaTaeTDfLdeJVALajvKvAJxcnd8cACTM`, `EJ4ngg7CQ4ryovsw5Fwetprx9im1eno7GocBLiHoU8i`, `8DteaK5n267ss12hdkMaEftwyWgoMBzvQRggTNDy4rPq` | `DnC4TbUgxNATMyfVABH2BA7cQxQUesYbsXDdyRBjFMjZ` | `AxVKwL4HAhWYtwdr7qadTtuwUJ14N9iYSczpsH8o7G7C` | 745452, 21:04:25Z |

  The joins are `FE5ssGsbvFAouwn5G3m4QkqqHCMHVzQaPmmgyGSuQMr3`, `2ToqwrcsAyxAn8ik3SEU8rrD4cJCLW9iKuRFzXahtVS3` and `2cyNycZqiG26an4xZkPRUeauDbMxto97d9T8Vwv5mxoF`, in member order. The cost was 50,242,018,060 credits (≈3,014.52¢), measured as the proved balance deltas. The leader paid the 50e9 contest deposit plus 129,206,020 in gas and kept about 18.47e9 credits. The joins cost 35,000,240, 34,948,880 and 42,862,920. Afterwards `/staging/moderation-teams/?contract=social` shows the team as seated, and for a signed-in test identity the feed composer's Post button is enabled, with no posting-closed notice. The page also reports that challenges are not possible yet, so the seat cannot be contested today, despite the declared cool-down of 1,209,600 s. `/staging` builds from this contract; root follows at the owner's next staging→master merge. The journal and manifest are kept in the operator's private secret store.

### Registration record: the six-member social v21 set (2026-12-18)

> Superseded the same day for `.env.testnet` by the set in
> [the next section](#registration-record-keepshistory-on-the-six-member-set-2026-12-18),
> which registers the contracts' `keepsHistory` as mainnet will. This section
> stays as the record of v21's first run on a network.

The release ships social only (owner decision 2026-12-18): no blog and no
storefront, and social v21, which has no YAPP token. A fresh six-member set
was registered from branch `feat/release-set-social-v21` (#1158) by a **new
maker**, `7KzCS5oS4nQgLQYLvZ2QUDWFHL7Zzr2k6QMSCVUSs6Ch`, created by asset lock
from faucet funds with identity nonce 0 (signing key id 1). Policy:
`--interim notYetUsable --election-windows 1800,1800 --election-delay 300 --challenge-cool-down 1209600`.
Network: protocol 15, SDK 5.1.2. `--plan`, `--dry-run` and `--signed-dry-run`
produced the same ids, nonces and file pins. The anchor was created first and
its group read back; the other five were created one `--upto` at a time, and
each landed on its first broadcast at its planned nonce and id, between
20:19Z and 20:23Z. Fees are the maker's proved balance delta per create
(1M credits ≈ 0.06¢).

| Nonce | Entry | File | Contract id | Fee, credits (≈¢) |
| ---: | --- | --- | --- | ---: |
| 1 | app anchor | `yappr-app-contract.json` | `Cobn6wYTy8rHSgxJe5KTXtqXxWYSEDbQZ885oTYbWvW6` | 13,108,794,980 (≈787¢) |
| 2 | social v21 | `yappr-social-contract-v21.json` | `7JpeR4wEqjstDmmS1WivkvT6gnwWS7EqAQrqEEiyghLu` | 76,185,717,270 (≈4,571¢) |
| 3 | blocks | `yappr-blocks-contract.json` | `67hfzU1snak8ybEzAtLYeNLh7iKR4AojkwzLVB98WYbp` | 19,141,832,470 (≈1,149¢) |
| 4 | DM v5 | `yappr-dm-contract-v5.json` | `9SNDkeJf2CwHx8g9zQoMWNnJVZ7PDengvJwn7vJR6MeN` | 22,225,858,500 (≈1,334¢) |
| 5 | pollr v8 | `pollr-contract.json` | `3wsy35691FkNtuRB6yCpHbtwaUiQnzhh4rsX5y49KBAg` | 17,205,589,000 (≈1,032¢) |
| 6 | passkey vault | `yappr-passkey-vault-contract.json` | `EoYFuuMY9AfxxADRXYJVVaGpRFvPmbboxxcjzqfhsxww` | 13,107,851,340 (≈786¢) |
| | **Total** | | | **160,975,643,560 (≈1.61 DASH, ≈9,659¢)** |

- **Group:** `8w7dSJC5J2HQbnKi1oj5ZzUoEDWutcFiJPcz83NXedq3`, owner the maker, no admins, exactly these six members at version 1.
- **Verification:** `verify-appconnect.mjs --only g1,g2,g3,a1` with the journal's values passed **29/0**; `read-contract-indexes.mjs --journal` answered **51/51** indexes (app 1, social 39, blocks 3, DM v5 4, pollr 3, passkey vault 1), all empty on the fresh set.
- **Social v21 against v20:** the signed create is 18,646 B and cost 76.19e9 credits, against 91.79e9 for v20: the token and its distribution rule are gone (−20e9), and `bannedTag` adds a type and two indexes (+4e9).
- **Cut-over:** `.env.testnet` names this set with `STORAGE_EPOCH=testnet-release-4`, and the bundled snapshot was regenerated (`contracts:snapshot --prune`, 11 contracts). The 2026-11-12 set (group `DrNB3VwK…`) is retired from the file; its contracts and its seated teams stay on chain.
- **Charter:** the social team is the leader and three members from the 2026-11-22 rehearsal, all throwaway test identities, with their existing bound charter keys and the SPM, ABU and ILG reasons. The leader was topped up by asset lock to 58.3e9 credits for the 0.5 DASH deposit. The filer was armed before social's create and waited out the 300 s delay; the proposal, three joins and the elected application were proved at about 20:28Z (chain time).
- **Seating:** the leader was the sole contender, so the team seated when the 1,800 s join window closed, at about 20:59Z, with no votes. Read-only `--watch` proved phase `seated`, winner `WonByIdentity` = the leader `CcgaYFrJ…`, members `EJ4ngg7C…`, `31Q7gwik…` and `8DteaK5n…`, submitted charter `AJhjxR5B…` and elected charter `LvuTmgsX…`, equal to the filing journal.
- **Banned tags** (`scripts/prove-v21-banned-tags.mjs`, 13/13 PASS; the first time v21 ran on a network). The author is a non-member (`FRckJALS…`):
  - the contract carries no token;
  - a `bannedTag` row written by the author is refused at broadcast (only moderators), unpaid;
  - a post naming the tag lands while nothing bans it;
  - the leader bans the tag with an ordinary create (53.5M credits, ≈3.2¢), and the row carries `state` 1 and its moderator;
  - a second row for the same tag is refused (duplicate unique `tag`; 1.38M credits);
  - a new post naming the tag is refused on `noBannedTags` at broadcast, unpaid, and a post naming another tag lands;
  - the author retracts the post written before the ban;
  - the leader lifts the ban by flipping the row to `state` 2, citing the charter's SPM reason, and a post naming the tag lands again;
  - the leader bans it again by flipping the same row, and the tag is refused again.
- **Token-free writes.** Every write above was paid in credits by its signer; nothing was sponsored. Posts cost 103–156M credits (≈6–9¢) once the contract had documents, the 20M moderators' fee included; the very first post on the fresh contract cost 226.9M (it pays for new index trees). A follow request cost 53.8M, an account report 32.7M, a direct reply 121.9M and a nested reply 83.1M.
- **References and recoverable removal** (`scripts/prove-v20-references.mjs`, 16/16 PASS): a follow request and an account report naming a missing identity, and a post embedding a missing contract, are refused with 40120 (1.3M credits each); the same writes naming the maker and the pollr contract land. The leader removed a direct and a nested reply, citing SPM; each removal record keeps exactly its type's fields (`replyToReplyId` only on the nested one) with the stored document's values, and both replies are gone. `recover-deleted.mjs recover` rebuilt both to their removal hashes (2/2), and `verify` re-checked each bundle offline against the quorum snapshot digest.
- **Not exercised here:** the app itself against this set (sign-in, composer, the Banned tags panel), likes, DMs, polls and the passkey vault, and a contested election.

### Registration record: keepsHistory on the six-member set (2026-12-18)

> Superseded on 2026-12-19 for `.env.testnet` by the social v22 set in
> [the next section](#registration-record-the-social-v22-set-2026-12-19). This
> section stays as the record of the `keepsHistory` registrations; where it
> says "the set `.env.testnet` names", read "named until 2026-12-19".

`keepsHistory` can never change once a contract is registered. The owners
decided on 2026-12-18 that mainnet registers the five members with it true and
the App Connect anchor with false (the anchor is the contract wallets read at
sign-in). The set above was registered with false everywhere, so the six
contracts were registered twice more that day from branch
`feat/release-keeps-history` (#1161), with the registrar's `--keeps-history`
and the committed files unchanged. Both sets use a **new maker**,
`94SYnjpDys2wGGfE8bZxbfPU3JEb5bs6kPqM5fwTJaNk` (asset lock from faucet funds,
signing key id 1), policy
`--interim notYetUsable --election-windows 600,600 --election-delay 120 --challenge-cool-down 1209600`,
protocol 15 and SDK 5.1.2. In both, `--plan`, `--dry-run` and
`--signed-dry-run` gave the same ids, and every create landed on its first
broadcast at its planned nonce and id.

**1. History on all six** (`--keeps-history all`, nonces 1–6, 21:34Z–21:35Z,
group `3NXXynSqAi8kKg7gFxE1YiEdS8pPiCoMpb3B7Tn1j9r9`). Retired; it exists to
exercise contracts that keep history, the anchor included.

- Ids: anchor `2h2DfYYP9eEsyhmNosxbiawuTCER6Cy23Y9Lk844wQpp`, social `DnTyhDJGeFQ5nJAfpofwUfReeiPyAYfcqxhz8xKZgVh6`, blocks `GG5bKoJ5g8CcMbT4JgiHve1v6EAugD8361HBQRSnscVH`, DM v5 `Fg2ws1XV3CwgYGbHBc7dpmo7Zjy6A8EtryjKNU2D4KoN`, pollr `6ffs7bQmhxT9SF9SLLmFAKKvdPRu7Xy54wQL1EdjnRzJ`, passkey vault `GBjny8cj2XTPKAiLdgkb3MCmpe9p542ALvWsoe9LBff9`.
- **Cost:** 161,021,480,060 credits (≈9,661¢), 45.8M credits (≈2.7¢) more than the same six without history: 7.4M to 7.8M credits (≈0.45¢) per contract.
- **Readback:** each contract read with proofs carries `keepsHistory` true, `readonly` false and version 1, and `contracts.getHistory` answers its one entry. `verify-appconnect --only g1,g2,g3,a1` passed and `read-contract-indexes` answered 51/51.
- **Team:** the leader and members of the set above, filed 120 s after social's create; the sole contender seated when the 600 s join window closed, at about 21:50Z.
- **Writes on a contract that keeps history:** `prove-v21-banned-tags.mjs` 13/13 PASS and `prove-v20-references.mjs` 16/16 PASS against the social contract, with the same checks and fees as in the section above. `recover-deleted.mjs recover` rebuilt both moderator-deleted replies (2/2 hash-verified), and `verify` returned VERIFIED for both from the saved bundles.
- **The site** built from this set loaded `/`, `/feed/`, `/explore/`, `/store/`, `/blog/`, `/moderation-teams/` and `/about/` at 1280 and 390 px with no console error.

**2. Mainnet's shape** (`--keeps-history social,blocks,dmV5,pollr,passkeyVault`,
nonces 7–12, 21:55Z–21:56Z). This is the set `.env.testnet` names.

| Nonce | Entry | keepsHistory | Contract id | Fee, credits (≈¢) |
| ---: | --- | --- | --- | ---: |
| 7 | app anchor | false | `46AZN1C5V3XU2k2FWEXa7ceBSxfarC8wmVAZ2voLshFA` | 13,105,898,960 (≈786¢) |
| 8 | social v21 | true | `BtrwNwQRLVBbyQpYMr4VzxHyhUyx9Ek5A5hzDhZMeUvs` | 76,193,435,810 (≈4,572¢) |
| 9 | blocks | true | `J7bUb3YKJuPb696S8HKsE9CVUQenU6Ee4siHRszCf6rg` | 19,149,565,910 (≈1,149¢) |
| 10 | DM v5 | true | `6hBXQ71NFVG8MRpLmfXpGjncYTsxhD1h2t2FBD38JLiK` | 22,233,656,020 (≈1,334¢) |
| 11 | pollr v8 | true | `5CwxgTUpi1hsR6QrtK4QmcgSMWdqA6hEPLEzqa7kL2Ja` | 17,213,248,320 (≈1,033¢) |
| 12 | passkey vault | true | `HZ6kEpXJyMG6emNK8FXDykHk1WDAPm8iM5ACFo1tUkFy` | 13,115,624,380 (≈787¢) |
| | **Total** | | | **161,011,429,400 (≈1.61 DASH, ≈9,661¢)** |

- **Group:** `3CugQ3hn8MH1dQah7GJiRAR9Q4uhpAJUZK5q6QJyqY7d`, owner the maker, no admins, exactly these six members at version 1. The maker owns the retired group `3NXXynSq…` too; a group is fixed by its anchor's nonce, not by its owner.
- **Verification:** `verify-appconnect.mjs --only g1,g2,g3,a1 --history <the five member ids>` passed 34/0; its new case g3f proves each member's registered `keepsHistory` (the anchor false, the five true). `read-contract-indexes.mjs --journal` answered 51/51.
- **Cut-over:** `.env.testnet` names this set with `STORAGE_EPOCH=testnet-release-5`; the bundled snapshot holds its six contracts in place of the earlier sets'.
- **Team:** the same leader and members, filed 120 s after social's create (application proved at about 22:00Z); the sole contender seated when the 600 s join window closed, at about 22:11Z.
- **Banned tags** (`prove-v21-banned-tags.mjs`): 13/13 PASS on this set's social contract, the same checks as in the section above.
- **References and recoverable removal** (`prove-v20-references.mjs`): 16/16 PASS on this set, and `recover-deleted.mjs` rebuilt both moderator-deleted replies (2/2 hash-verified; `verify` returned VERIFIED for both). Two earlier runs stopped on a write that got no answer within 30 s: Platform testnet produced no block between 22:16:31Z (height 810878) and 22:27:13Z (810879), where the validator quorum changed (`000000483bb8…` to `0000005832d7…`). The writes left waiting were processed normally in block 810879.
- **Multisig:** the exported proposals for both shapes were rebuilt with dash-threshold-identity's own builder to the same signable hashes. The owners' 2-of-3 testnet group (`JpQztcng…`) registered its anchor with `keepsHistory` false through multisig.dashhq.org the same evening, at the id and group the registrar planned.
- **Not exercised here:** a signed-in browser session and wallet sign-in against this set, likes, DMs, polls and the passkey vault, and a contract update on a contract that keeps history.

### Registration record: the social v22 set (2026-12-19)

Social v21 let a post be created already retracted, which its banned-tag rule
never judges, and let that post be liked, so a banned tag could still gain
likes in the hashtag rankings. Social v22 refuses both
([SOCIAL_V22.md](SOCIAL_V22.md)). Neither rule can be added to a registered
contract, so the six were registered once more, from branch
`feat/social-v22-not-born-retracted`, by the same maker as the set above,
`94SYnjpDys2wGGfE8bZxbfPU3JEb5bs6kPqM5fwTJaNk`, with policy
`--interim notYetUsable --election-windows 180,180 --election-delay 60 --challenge-cool-down 1209600 --max-added-moderators 8 --keeps-history social,blocks,dmV5,pollr,passkeyVault`.
Every create landed on its first broadcast at its planned id. This is the set
`.env.testnet` names, and the first testnet set with `maxAddedModerators` 8,
the value mainnet registers. Fees are in credits (1M credits ≈ 0.06¢).

| Nonce | Entry | keepsHistory | Contract id | Fee, credits (≈¢) |
| ---: | --- | --- | --- | ---: |
| 13 | app anchor | false | `2k28A2fi5hTpjknN2UEBw5TSupqcvRWX6o8fzoAGyWhq` | 13,105,953,040 (≈786¢) |
| 14 | social v22 | true | `9Rjf3zu7MiRnxEbGejr8Li82ocptU3Ji2EybV8m9xQru` | 76,197,481,090 (≈4,572¢) |
| 15 | blocks | true | `35EGoQZ5wnM1eoGbFcNJxBWAu2J1Nry7gxM6c3p6nkmR` | 19,149,668,630 (≈1,149¢) |
| 16 | DM v5 | true | `EGayufsWkXxhwXDXR3a5RNFV9kRyDGkxnuoB2APodNTG` | 22,233,807,380 (≈1,334¢) |
| 17 | pollr v8 | true | `6PpJQyeKyGYDyFfv53Yjon4TzZwN5dYgporMooQLdEco` | 17,213,135,960 (≈1,033¢) |
| 18 | passkey vault | true | `6ZrhSVXVaQtyd17hMXL7vTTEF9aHgqTXLTz1F2he1gCD` | 13,115,535,380 (≈787¢) |
| | **Total** | | | **161,015,581,480 (≈1.61 DASH, ≈9,661¢)** |

- **Group:** `4vzZ1CBMoDcrvkUk6LhEv6FMJBLdtY2kAPzqxJ5WZrhZ`, owner the maker, exactly these six members at version 1. The maker now owns three groups; a group is fixed by its anchor's nonce.
- **Verification:** `verify-appconnect.mjs --only g3 … --history <social id>` passed on the anchor and social: the anchor keeps no history, social does. The six ids are the ones the registrar plans for this maker from nonce 13, and the social contract read back from the chain carries both additions and `maxAddedModerators` 8.
- **Cut-over:** `.env.testnet` names this set with `NEXT_PUBLIC_CONTRACT_TOPOLOGY=v22` and `STORAGE_EPOCH=testnet-release-6`; the bundled snapshot holds its six contracts in place of the set above. That set (group `3CugQ3hn…`, social `BtrwNwQR…`) is retired from the file; its contracts and its seated team stay on chain.
- **Team:** the same leader and three members as the earlier sets. The sole contender seated at about 00:28Z, three minutes after its application, when the 180 s join window closed.
- **Banned tags and the two new rules** (`prove-v21-banned-tags.mjs`): **17/17 PASS** on this set's social contract, at 00:28Z and again at 01:30Z with the stricter verdicts the script now carries (each refusal must name its rule). The fees below are the first run's. The thirteen checks of the sections above, and four more:
  - a post created already retracted, naming the banned tag, is refused at broadcast on `notBornRetracted` (10422), with nothing paid;
  - the moderator's like of a live tagged post lands (20,216,560 credits, ≈1.21¢);
  - a like of a live untagged post lands (15,327,880 credits, ≈0.92¢);
  - once the author has retracted the post written before the ban (revision 2), a like of it is refused (1,339,320 credits, ≈0.08¢).

- **References and recoverable removal** (`prove-v20-references.mjs`): running against this set when this was written; no result is recorded here.
- **Not exercised here:** removing a like placed before its post was retracted, a moderator's restore of a removed post that had been retracted, a signed-in browser session and wallet sign-in against this set, DMs, polls and the passkey vault.

### Charter preparation, filing, and masternode votes

Anyone can also stand from the app: **Moderation teams** (`/moderation-teams?contract=social|blog|store`, linked from Settings and the election panel) drafts a charter, files the proposal, collects encrypted join requests through an invite link, files the application with the 0.5 DASH deposit, and lets a seated leader add or take off members. It signs with the same rules and builders as this CLI (`lib/moderation-charters/`). Its charter keys are derived from the MASTER key (HKDF, `lib/moderation-charters/charter-keys.ts`), so a key the CLI generated randomly is entered as is (the key-file JSON is accepted). Masternode voting is linked, not hosted: `NEXT_PUBLIC_MASTERNODE_VOTE_URL` (blank is `https://vote.dashhq.org/`; `{contract}` names the target).

`file-release-charters.mjs` accepts one manifest per target (`social`, `blog`, or `storefront`). Use the **predicted registration id** from the registration plan; never copy a Sakura id into a testnet manifest. Each target needs a leader and at least two distinct elected members; **three members plus the leader are recommended**, so losing nonleaders still leaves a settled removal possible. `leader: true, approvals: 2` (D41) means two signatures **including the leader**. Later-added members cannot approve deletion of documents that predate their membership.

Keep manifests, journals, and generated encryption/decryption keys in a 0700 release directory. Signing key files must be regular files owned by the operator, mode 0600 or tighter, in the same format as registration: `{ "identityId": "…", "identityKeys": [{ "id": 0, "privateKeyWif": "…" }, { "id": 1, "privateKeyWif": "…" }] }`. Never put private keys in command arguments or checked-in manifests. Each actor supplies an enabled, unbound MASTER authentication key for preparation and a CRITICAL authentication key for documents; their ids need not be 0 and 1. The tool proves each key matches the declared identity before signing. Filing reads CRITICAL document keys and the prepared bound keys; MASTER keys are opened only when preparation must add an identity key.

Example manifest (`social-charter.json`; repeat with the other target names and ids):

```json
{
  "contract": "social",
  "targetContractId": "<predicted-social-contract-id>",
  "expected": {
    "ownerId": "<registration-maker-id>",
    "joinWindow": <join s>, "voteWindow": <vote s>, "challengeCoolDown": <cool-down s>, "electionDelay": <delay s>,
    "interim": "notYetUsable",
    "documentTypes": ["post", "reply", "report", "yapprProfile"]
  },
  "leader": {
    "identityId": "<leader-id>",
    "keyFile": "/private/release/leader.json", "keyId": 1,
    "masterKeyFile": "/private/release/leader.json", "masterKeyId": 0
  },
  "members": [
    { "identityId": "<member-1>", "keyFile": "/private/release/member-1.json", "keyId": 1, "masterKeyFile": "/private/release/member-1.json", "masterKeyId": 0 },
    { "identityId": "<member-2>", "keyFile": "/private/release/member-2.json", "keyId": 1, "masterKeyFile": "/private/release/member-2.json", "masterKeyId": 0 },
    { "identityId": "<member-3>", "keyFile": "/private/release/member-3.json", "keyId": 1, "masterKeyFile": "/private/release/member-3.json", "masterKeyId": 0 }
  ],
  "description": "Our proposed moderation team and policy.",
  "reasons": [{ "code": "SPM", "label": "Spam" }, { "code": "ABU", "label": "Abuse" }],
  "moderatorsShare": 60,
  "rewardSplit": { "leader": 40, "equal": 30, "actions": 30 }
}
```

1. **Fund before preparing.** Each elected application spends a **0.5 DASH contest deposit (50B credits, approximately 3,000¢)** plus key/reason/proposal/join/application gas. It is not a refundable leader bond. The CLI requires **at least 0.51 DASH per leader per application**, and at least 0.001 DASH reserve per member. For three contracts, budget **1.5 DASH in deposits plus at least 0.03 DASH in leader reserves**, with extra member and operational funding. If a leader serves multiple contracts, fund the total before starting and use separate journals. Prepare them sequentially; reasons with the same owner/code/text are reused. **When reusing any actor, pass `--prior-journal` for every other journal that has already used a shared actor during both preparation and filing** (repeat the flag for social and blog when preparing/filing storefront). These private journals must match NETWORK/devnet and have no unresolved writes. Their verified charters nonces are imported and persisted in the new journal, so a lagging read cannot reuse a nonce consumed by an earlier target. Re-import all latest journals at filing even if all teams were prepared before registration, including journals for targets prepared later than this target; their reason writes share the same nonce stream. File sequentially too: never run concurrent filers or other charters writes for the same leader or member. Use distinct teams for parallel filing. Registration costs are separate. Use asset locks, preserving the maker's registration nonce.
2. **Review the plan and read-only preflight.** `--plan` is offline and opens no key files. `--dry-run` reads the registered target and identity balances without signing or broadcasting. Placeholder ids may be absent; `ready: false` then documents the missing prerequisites. Mainnet is refused unless `--allow-mainnet` is explicit; production broadcasts also require `--production`. `NETWORK` is mandatory in every mode.

   ```sh
   NETWORK=testnet node scripts/file-release-charters.mjs --plan --config "$PRIVATE_RELEASE_DIR/social-charter.json"
   NETWORK=testnet node scripts/file-release-charters.mjs --dry-run --config "$PRIVATE_RELEASE_DIR/social-charter.json"
   ```

3. **Prepare each team before registering its target.** This live step creates the leader's MEDIUM DECRYPTION key bound to `moderationCharters/submittedCharter`, each member's MEDIUM ENCRYPTION key bound to `moderationCharters/joinRequest`, and the reason documents. It persists generated private keys before identity updates, then checkpoints readiness and rechecks the leader still has 0.51 DASH. The manifest fixes the proposal payload; its transition is signed locally with the current nonce only at filing, avoiding stale pre-signed proposals across the three contracts. Keep these key files: the leader needs the decryption key to read member messages. To reuse an existing bound key, place its private half in the journal directory as `<identity-id>-decryption.json` or `<identity-id>-encryption.json` in the same identity-key JSON format.

   ```sh
   NETWORK=testnet node scripts/file-release-charters.mjs --live --production --prepare \
     --config "$PRIVATE_RELEASE_DIR/social-charter.json" --journal "$PRIVATE_RELEASE_DIR/social-charter-journal.json"
   ```

4. **Arm the prepared filer, then register the target.** Start the command below in a second terminal before the corresponding registration command. It checks the prepared state, waits up to 600 seconds for proved registration, checks the registered owner, join and vote windows, election delay (which a testnet manifest must declare explicitly), interim, cool-down, and moderated types against `expected`, waits for the election to open, signs and submits the proposal, commits members' encrypted joins in parallel, then checks the current join phase and applies with the full elected member list. Repeat for blog and storefront, matching each id against the actual registration journal. Set `expected.documentTypes` from each target's registration plan. The release set registers social only (v21, since 2026-12-18); blog and storefront are filed when those contracts join the group: social uses `post`, `reply`, `report`, `yapprProfile`, `bannedTag`; blog uses `blog`, `blogPost`, `blogComment`, `report`; storefront uses `store`, `storeItem`, `storeReview`, `itemReview`, `report`. A declaration mismatch stops before proposal or deposit. The contest fund must still equal the reviewed 0.5 DASH budget. The registration batch can be stopped after an entry with `--upto`; it does not itself interleave charters.

   ```sh
   NETWORK=testnet node scripts/file-release-charters.mjs --live --production --wait-registration 600 \
     --config "$PRIVATE_RELEASE_DIR/social-charter.json" --journal "$PRIVATE_RELEASE_DIR/social-charter-journal.json"
   ```

   Prepared proposal filing aims for the first eligible block after registration. The tool does **not guarantee H+1** under network delays: prove registration and submission inclusion heights independently in the release evidence. Journal `observedTip` is only the tip seen after a proof, not an inclusion height; do not use it to claim H+1. A full-member elected application requires the committed proposal and joins first; do not claim it landed in H+1. The election clock and tie-break priority begin with the elected application. A rival may have opened the join window already, so file promptly. Resume with the **same semantic manifest and journal** after an interrupted document create (key paths may change after a backup restore). A journaled application is proved before funding gates, so an already-paid deposit needs no second top-up. Readback retries for up to 60 seconds. Only saved signed bytes are rebroadcast; a consumed nonce without the exact document stops for reconciliation. Inspect the saved transition hash/error and prove acceptance or rejection before retrying; never delete uncertain signed bytes. An ambiguous identity update stops for manual reconciliation: if the exact saved bound key appears on the proved identity, rerun to adopt it. If absent, absence or an unchanged revision alone does not prove rejection. Establish the transition's definitive rejection with node/operator evidence before an operator clears only that key's `broadcasting` checkpoint and reruns preparation; preserve the original private journal. Never do this while a transition could still land. A stale `.lock` after a killed process must be inspected and removed only after proving that process exited. Back up the private journal and key files off-machine.

For example, when preparing blog after social with shared actors, append `--prior-journal "$PRIVATE_RELEASE_DIR/social-charter-journal.json"` to blog’s preparation command. When filing any target, append all other journals that have already prepared or filed with its actors: social filing after blog/storefront preparation must import those too. For storefront preparation after social/blog, append both earlier journals. Keep all journals and their imported floors with the backup; do not omit them when restoring or starting a new target.

5. **Watch all three contracts and vote.** The CLI's one-shot `--watch` reads proposals, contenders, vote tallies, join/vote deadlines, phase, and seated team without opening key files. Invoke again to refresh.

   ```sh
   NETWORK=testnet node scripts/file-release-charters.mjs --watch \
     --targets "social=$SOCIAL_CONTRACT_ID,blog=$BLOG_CONTRACT_ID,storefront=$STOREFRONT_CONTRACT_ID"
   ```

   For masternode voting, use the existing election tooling through an adapter explicitly configured for the **current testnet** actor/voter ledger and SDK endpoints. The audit copies under `elections-fast/` are **Sakura-only** and must never be run unmodified against testnet. Map voters before signing: prove each derived voter identity and its enabled VOTING key against the current chain. The voting private key can differ from the owner key. Preserve Core's proTxHash display order when deriving the voter id.

   After join closes, use the adapter's `mn-vote.mjs --target "$CONTRACT_ID" --choice "towards:$LEADER_ID" --nodes all --live` for **each** target. Use the exact poll returned by `votePollsByEndDate`, preserving its Identifier index value (`0x10`); rebuilding a Text-valued poll can address the wrong contest fund. Prove voter nonce advancement and the landed tally. Evonodes carry weight four. Each landed vote costs **2M credits (approximately 0.12¢) from the contest fund**, not an extra charge to the leader. Do not cast lock votes: moderation elections are no-locking polls. **Our masternode majority decides contested elections**; first application only wins a tie, and it is not reserved ownership.

6. **Prove seating before opening the release.** After chain time crosses the deadline, read the canonical winner, `seatedCharter`, and every elected identity for all three contracts; perform a real moderated write and refresh each app gate. A sole applicant seats after join closes without needing a vote window. With `notYetUsable`, registration alone opens nothing: no application means no election clock. Protocol 14 does not implement challenges even when `seatContestable` and a cool-down (1,209,600 s on testnet) are declared. `ownerProtected` protects the owner from lists; it gives no post-seat rescue authority.

### Phase 5: Cut-over configuration PR on staging [A]

The mechanism can land before registration: `.env.testnet.template`,
`build:release`, release-only validation in `next.config.js`, and an opt-in
storage epoch. Activation remains a separate post-registration PR following
[TESTNET_DEPLOY.md](TESTNET_DEPLOY.md). Issue [#784](https://github.com/dashpay/yappr/issues/784)
stays open until the built production configuration proves DM v5 is active.

**Activated on staging 2026-10-21.** `.env.testnet` holds the registered set, `build` loads it for root and `/staging`, and the D36 staging rehearsal set is retired. What was done and what is left before the master merge is in the [TESTNET_DEPLOY.md activation record](TESTNET_DEPLOY.md#activation-record-2026-10-21).

- A checked-in `.env.testnet` (ids are public) sourced by the `build` script itself, so every bare `npm run build` call site inherits it.
- A fail-closed check in `next.config.js`: on testnet or mainnet the build fails if any required id, topology, login protocol, token authority or App Connect pin is unset. The testnet fallbacks are removed from `lib/constants.ts`, and `dev` sources an explicit env file (deferred at activation: `/testing` still depends on them; see the activation record, step 4).
- The mobile engine's testnet variant and the contract snapshot tool read `.env.testnet`; the bundled snapshot is regenerated and pruned.
- A new root storage scope (D21), the `/staging` target (D20), and the docs (this document's results, `CLAUDE.md`, README, contracts README, `TESTING.md`, a new `TESTNET_DEPLOY.md`, stale PV13 comments).
- Alongside it, CI and deploy hardening: devnet e2e only on pull requests, a `production_ref` dispatch input, staging-triggered production builds use the last CI-green master commit, and an `npm audit` step.

**Gate G5.** CI is green on staging. A local `.env.testnet` build served locally shows the release ids and topology on `/about`, and the bundle contains the app id and social id. A `/testing` build is green against the new set. Note that `/staging` and `/devnet` redeploy as soon as this PR lands.

### Phase 6: Repository and hosting settings before the merge [O]

- Tag `f42ce65` as `legacy-testnet-f42ce65`, and create the Pages archive project from it (section 1).
- Master ruleset: required checks (Lint, Type Check, Unit Tests, Build, Dead Code, Browser Component Tests, End-to-End) and merge commits only.
- Create the `mobile-release` environment with a protected-branch policy before adding any signing secrets.
- Check that the `yappr` Pages project builds master and will serve the same build as `yap.pr`. Do not touch the versioned mirrors.
- Cloudflare response headers, scoped by path: `frame-ancestors 'none'` and `X-Frame-Options: DENY` everywhere except `/embed/*`, which stays frameable. HSTS and Referrer-Policy site-wide. The analytics beacon stays (D25).
- Mobile: Apple and Play organisation accounts, Team ID, and signing secrets (D26).

**Gate G6.** The go/no-go checklist in section 4 is signed by the owner.

### Phase 7: Merge and deploy [O merges, A verifies]

1. Open the PR from `staging` at the frozen commit into `master`. Wait for every check, including testnet End-to-End against the new `/testing` set. Merge with **Create a merge commit**.
2. Confirm the deploy workflow actually ran after the merge's CI. If CI ended `cancelled`, dispatch it by hand. Purge the Cloudflare cache, because HTML is cached for 600 s.
3. Verify:
   - the build id equals the merge short sha on `/`, on `/testing`, and on `yappr.pages.dev`;
   - `/about` shows the release ids;
   - the bundle contains no id of the old social contract (`9oDC6xdg…`);
   - the Playwright smoke passes against `https://yap.pr`, and the write e2e passes on `/testing`.
4. Manual pass on Chrome, Firefox, Safari and iOS Safari, with one fresh browser and one holding an old master session (which must start clean):
   - bridge, then identity and username, then raw-key login;
   - messaging setup;
   - post with 0, 1 and 4 tags, media, reply, quote, repost, like and delete;
   - hashtag, Explore, follow, block, and notifications;
   - DM v5 one-to-one and group;
   - private feed approve and revoke;
   - report;
   - starter claim exactly once;
   - store, item, checkout, status, review;
   - blog post and comment;
   - poll vote;
   - fees shown in ¢.
5. Tag `v1.0.0-testnet` and bump `package.json` to 1.0.0.

### Phase 8: Go-live and after [O, with A]

- **Soft launch** immediately (D8): the App Connect build with raw-key onboarding and the wallet QR relabelled. The mobile TestFlight and Play internal betas go out with it (D26).
- **Public announcement** only once a DashPay build (TestFlight or internal at least) completes App Connect v2 sign-in, renewal and revoke on testnet against the production anchor. The wallet must be on a platform build at rc.1 or later, because the Core V24 activation on testnet is pending and beta-era wallets break when it activates.
- [A] (Superseded: [MONITORING.md](MONITORING.md) says who watches what now.) Scheduled monitoring every 30 to 60 minutes: a smoke test against `yap.pr`, a chain probe of contract ids and hashes, DAPI and quorum health, maker and pot balances, rival charter contenders, and post and report rate. Failures open a GitHub incident issue.
- Recurring work: watch the charter seats, pot claims by the seated teams, App Connect grant expiries (each user renews in their own wallet, so an operator can only watch the signal, not renew), and every contract update following the same choreography (update, `id:version` pin, web deploy, mobile rebuild). The testnet update tool must exist before the first update.
- After release: the "after release" issues in section 5, the Yappr-run upload bucket (D24), the public store listing, and account deletion before that listing.

## 4. Go/no-go checklist

The owner signs this before Phase 7. Every line is yes or no.

**Contracts and registration**
- [ ] The full set is registered on testnet from the maker `.env.testnet` names (`6dV6s3a6…` since the 2026-11-12 re-registration), the journal is mode 0600 and backed up off the machine, and all ids and hashes are in the runbook.
- [ ] The registered files match the pinned SHA-256 values, with the registered testnet window values (2026-11-12 set: 3600 s and 3600 s; delay 3600 s; cool-down 1209600 s), and `verify-appconnect g1,g2,g3,a1` reports 32/0.
- [ ] Charters for social, blog and storefront are seated, with no rival contender, and posting works.
- [ ] No legacy contract (key exchange, old vault, key backup, DM v4) is registered or referenced.
- [ ] The private-feed design has been reviewed by the owner (R-M5), and the new auth vault has passed its crypto review (D10).
- [ ] The maker balance covers registration reserve plus sponsorship float, and its alert is live.

**Build and config**
- [ ] `.env.testnet` is committed and sourced by `build`, the fail-closed check passes, and the master bundle carries no old ids.
- [ ] The SDK is on `5.0.0-rc.3` (or final) in all three packages.
- [ ] CI is green on staging, and `/testing` e2e is green against the new set on rc.3.
- [ ] The gate issues in section 5 are closed.

**Hosting and repository**
- [ ] The `legacy-testnet-f42ce65` tag and its Pages archive project exist and load.
- [ ] The master ruleset has its required checks and merge-commit-only.
- [ ] Anti-framing, HSTS and Referrer-Policy headers are live, with `/embed/*` still frameable.
- [ ] `yappr.pages.dev` builds master and will match `yap.pr`. The versioned mirrors are untouched.
- [ ] The `mobile-release` environment is protected.

**Product and legal**
- [ ] Terms, Privacy and Cookies are rewritten and linked from the footer, the mobile menu and sign-in. They disclose the analytics beacon, wsrv.nl, public bookmarks, the report-box scope, moderation and key storage. The DCG quorum service is deliberately not disclosed in this release (D27).
- [ ] Password login is gone, and a fresh user can sign in with a raw key after onboarding through the bridge.
- [ ] Credit tips are hidden, Store and Blog carry Beta pills, and the Testnet pill replaces the data-reset banner.

**Mobile (D26)**
- [ ] TestFlight and Play internal builds of the testnet variant are QA'd on testnet, rebuilt with the release pins, and ready to upload with the web launch.

**Not required for the soft launch**
- A released wallet that speaks App Connect v2 (needed for the public announcement only).

**Client media policy (D35/D37):** No team-maintained client display filter ships on web or mobile. Content removal belongs to independent, community-elected on-chain moderation teams. URL safety checks, IPFS gateway routing and wsrv.nl image proxying remain in place.

## 5. Rollback

Choose by severity. All options assume the `legacy-testnet-f42ce65` tag and archive project exist.

1. **Broken release, no user writes yet.** Redeploy the old build: dispatch the deploy workflow with `production_ref=legacy-testnet-f42ce65`, then purge the Cloudflare cache. Takes minutes. The same applies to `yappr.pages.dev`.
2. **Code regression after users have written.** Fix forward with a hotfix PR to master (about 10 minutes plus 600 s of cache). The pinned-to-last-green deploy logic stops an untested master commit from shipping. Do not roll back to the legacy build once users hold data on the new contracts.
3. **Wrong configuration.** The configuration is checked in, so fix it in a PR to master. If the build is unusable, use option 1 before any user has written, otherwise fix forward.
4. **Contract-shape defect.** It cannot be rolled back. Cut a new version, register it under a new id, switch the environment, rebuild mobile, and announce. Group membership is append-only, so a bad member is never removed; it is only unpinned in clients.
5. **Last resort.** `git revert -m 1` of the merge commit. It also reverts the environment files and goes back through the e2e gate, so prefer 1 to 4.
6. **Mobile.** The betas are internal-only. Pull the build from the track, fix, and rebuild, since clients pin `id:version`.

## 6. Key-compromise outline

The root of trust is the maker identity `hbGEc…`. It owns every contract, owns the App Connect group, pays the sponsored gas, and its balance funds registration and updates.

**What a leaked maker key could do.**
- Grow the App Connect group and publish contract updates. Updates are owner-only and additive, so existing document types cannot be changed, but new types can be added.
- Drain the balance, which stops sponsored posting and likes.
- It cannot mint, freeze, burn or destroy YAPP (D3 sets all of those to `noOne`), cannot claim the moderation pot (only a seated team can), and cannot change a registered contract's existing shape.

**Prevention.** Key file mode 0600 outside `~/Downloads`, signing only from an explicit key source, two encrypted backups with named holders, and a dedicated signing machine for owner-level keys.

**Response.**
1. **Detect.** The [monitoring probes](MONITORING.md#running-the-probes) report a missing maker, an unexpected contract version, or an unexpected new group member. They run only when somebody runs them, so run them at the first suspicion.
2. **Contain.** Freeze deploys that depend on the maker. Where the identity's key hierarchy allows it, disable the leaked key with a higher-authority key and add a replacement. Move any remaining funds.
3. **Assess.** Read the journal and chain history to list every update, member and transfer made with the key.
4. **Recover.** Clients pin `id:version`, so an unexpected update does not reach users automatically. Ship a client release that unpins the affected members if needed. If the identity can no longer be trusted, re-cut under a new maker (new ids, a new environment, a mobile rebuild) and notify users.
5. **Review.** Write up the incident and update this runbook.

## 7. Release gate issues (D34)

**Gate the release on:**
- #644: a lost write answer locks out all writes to that contract for 15 minutes.
- #616: key sign-in accepts a private key for a disabled identity key.
- #740: the starter YAPP claim is offered to an identity that already claimed it, and users are charged on every second device.
- #734: App Connect session establishment must be bound to the adopted grant.
- #738: a renewal racing the start-up check leaves the sign-in modal open.
- #575: storefront order, status and review notifications.

**Fix as part of the release work:**
- #672: an author's self-thread breaks when they later reply to the root post.
- #608: contested-username ordering never applies because of an uninitialised WASM instance.
- #708: a mobile empty DM group shows a fresh timestamp and jumps to the top of the inbox.
- #720: storefront CSV round-trip edge cases (currency, item SKU, combination images).

**Fix if mobile beta QA shows them in normal use:**
- #759: mobile App Connect cancel or accept should wait for the stored request's deletion.
- #761: mobile should resume App Connect requests after a cold start.
- #762: mobile should reconcile an App Connect cancel or accept cut short by an engine restart.

**Close as obsolete when their code is removed:**
- #739: first-time legacy wallet sign-in loses its session on reload.
- #612: legacy dash-st key-registration payload is untagged.
- #741: the legacy DM list with a blank id and an image path without the base path.
- #261: the old SDK v3.1 migration chore.
- Re-check #564 (hand-built document create path) on rc.3.

**After release:**
- #604: release nonce reservations on proof rather than browser time.
- #705: remaining pollr delete-eligibility evidence gaps.
- #709, #710, #711: mobile test handle, hardware-keyboard posting, and lost Android keystrokes after Send.
- #732: keep raw-key sign-in when another tab stores a newer wallet grant.
- #736: serialise renewal adoption against wallet-revoke sign-out.
- #755: mobile Universal Links and App Links for the App Connect return.

## Sakura release rehearsal (2026-10-18)

See [SAKURA_RELEASE_REHEARSAL.md](SAKURA_RELEASE_REHEARSAL.md) for the exact devnet-only ids, nonces, inclusion heights, election times, batteries, costs and deployment evidence. This rehearsal does not register or deploy the production testnet set.

- The eight-contract registration actually cost **275,588,573,800 credits (16,535.31¢)** on Sakura PV14. The estimate was about 279.43B credits with a 335.32B signing reserve. Re-measure the maker balance and epoch multiplier immediately before the testnet run; historical balances are not an adequate funding check.
- A prepared proposal reached H+1 for social, but H+3 for blog and storefront. Full-member applications reached H+6, H+7 and H+8 after their proposals and joins. Treat H+1 as an operational target, record actual inclusion heights by matching saved signed transition hashes to indexer/node results, and never infer them from `observedTip`.
- The election opens with the **earliest** eligible application, including a rival's. Derive deadlines from proved election state rather than the intended team's local submission clock. Three competing release elections each use 86400 s join + 86400 s vote; a single-contender rehearsal would not exercise the full contested path.
- Preserve private charter-bound keys for reused identities. A pre-existing join/decryption key requires its retained private half, checked against the proved public key. When identity-update readback lags, resume the same journal to adopt its exact saved key; do not clear uncertain transitions or generate replacement nonces.
- Keep the CI mnemonic/id pool separate from the deployment battery pool. The key/id preflight must run before broadcasts. Keep the CI fixture with no messaging key intact.
- Run the social battery with the same `--interim notYetUsable --election-windows 86400,86400 --election-delay 86400 --challenge-cool-down 1209600` overrides used for registration. Interim-owner moderation cases skip under that policy and after seating. Run r2 with a seated `--team-member persona:<n>` and a listed `--reason-doc`; blog/storefront batteries also need the listed reason id and must wait for seating (their moderation cases do not skip under `notYetUsable`).
- For snapshot pruning, explicitly include the App Connect anchor and verify the resulting eight release members plus DashPay. Verify every `id:version` pin, including the passkey vault, and source-check the env file to catch malformed comments.
- Pollr v8 preserves v7's ballot fields and indexes while removing both poll listing indexes. The seeder accepts both and fetches polls by id. Use the reusable throwaway-contract pattern for batteries, because ballots cannot be deleted and polls with any ballot cannot be removed.
- The accelerated settled-team proof uses a separate v17-derived contract with a 90-second delete window. It does not change or prove the passage of the actual one-day release window (D39); actual release r2 and elected moderation checks remain separate gates.
- Include the maker in before/after seeding balance snapshots: social sponsorship charges its balance, so participant-only snapshots undercount costs. Keep contest principal, transfers and fees separate, and label balance intervals that may include background activity.
- Gate demo seeding on an independent, fresh cleanup readback for the exact contract set, not a battery exit code alone. Check live post/reply/blog indexes, closed stores, deleted items, and removed reviews/zones. Permanent encrypted orders and a protected owner’s resolved report cannot be erased by those cleanup paths; record those retained artifacts accurately.
- Retain a battery's original transport failure. Reconcile and clean its fixtures before an isolated retry, then prove every probe in the interrupted case passed against the same contract. Record the original and retry separately, with log hashes and cleanup timestamps; never turn a failed full run into an invented zero-failure result. Resume uncertain writes through their saved journals rather than replaying a driver.
- Storefront seed encryption must use the wallet-derived App Connect key from the configured anchor, not a persona ledger's unbound ENCRYPTION key. Before any immutable order, compare every buyer/seller's derived public key with the anchor's exact current enabled advertised key (reject any defined `disabledAt`). The seeder derives rotation 0, so exclude a rotated actor; never replace an advertised key to bypass the check. Validate actual stored orders and status notes through the application decryptors as both parties, not just a seeder-local round trip.
- Populated storefront checkpoints now require matching anchor and actor-map provenance, including pending creates. Start a fresh checkpoint with disjoint actors after a bad immutable seed; do not erase or restamp an old checkpoint. Close retired stores, tombstone their items, remove zones/reviews, independently verify that cleanup, and report the retained encrypted order history and recovery cost honestly.
- Probe deletion of the final review in an average-ranked store group before testnet launch. Sakura beta.6 retained a dangling average-ranking entry after the rejected-demo reviews were removed: global top-rated failed while ordinary reads, active discovery and most-ordered passed. Record the server error separately from seeder write completion, and verify any recovery through the real ranked endpoint; a positive-average HAVING bound did not avoid it.
- After the Sakura deletion defect was observed, seven permanent archived-review pins restored global ranking without reopening retired stores. Prove no duplicate groups and that active discovery remains exact; do not describe these pins as a server fix or delete them until that fix is verified. The seventh active demo store is unrated, so expected average-ranking membership is six active groups, not seven.
- Query-bundle equivalence needs a nonempty replied-to thread. Set `QUERY_BUNDLE_THREAD_ROOT` to an independently verified corpus root when the newest 20 posts have no replies; a fixture-selection failure is not a composite-query defect.
- The main 61-actor seeding interval cost **99,290,415,968 credits (5,957.42¢)** including recovery; broader demo preparation including anchor keys, DMs and private-feed setup was **105,959,652,688 credits (6,357.58¢)**. Keep these intervals separate from registration, charter fees and contest principal.
