# mobile/e2e: the Maestro regression suite

The UI end-to-end suite of ADR-001 E8 (EXECUTION M9), on the iOS simulator and
the Android emulator. `run.sh` runs it on one device. CI runs it nightly
(`.github/workflows/mobile-e2e.yml`): `smoke` on the testnet variant, the build
TestFlight ships, and `write` on the e2e variant, whose testnet set
(`.env.testnet-e2e`) only this suite uses. Sakura was retired on 2026-11-24.

| Suite | Flows | Needs |
| --- | --- | --- |
| `smoke` | `flows/smoke/`: signed-out browse (Home, a thread, a profile), Explore and search, the signed-out tabs, settings toggles (theme, NSFW mode), the network sheet, About and its licenses list, deep links (cold and warm). Read only. | Nothing secret; any variant but e2e (its set has no public feed) |
| `write` | `flows/full/`: wallet sign-in through the test-wallet responder (App Connect request v2), key sign-in, post (deleted again), like and unlike, reply, follow and unfollow, a DM round trip, block and unblock, report, notifications, sign out. | The e2e variant (or devnet) and two pool personas |
| `full` | `smoke`, then `write`. | The devnet variant (sakura) and two pool personas; smoke needs a busy feed, so not the e2e set |

The write suite writes as pool personas (90–98; never 99; 97 and 98 by default,
since the engine's write suite uses 92–96) to one of two sets only: sakura
(`.env.devnet`), or on testnet the e2e set (`.env.testnet-e2e`: the 2026-11-22
rehearsal rerun, a full v20 App Connect set with seated teams that no website
or store build reads). Never the release set in `.env.testnet`. CI's testnet
pool holds personas 90 and 91 (`qa-staging-5719a`/`b`); the web suite's bots
are other identities.
A flow that passes leaves nothing behind: it deletes what it posted, and a
follow or a block ends undone (the next run also undoes one an interrupted
run left). The peer deletes its posts when it stops, whatever happened. The
text a flow writes carries the run id, so runs don't collide. DM v5 messages
and reports stay on chain (there is no cheap delete), and a flow that fails
half way can leave its own post behind.

## Running it

```bash
# A dev client: Metro running with the same APP_VARIANT on <port>
mobile/e2e/run.sh --platform ios --device <udid> --metro-port 8181 --suite smoke
YAPPR_SAKURA_IDENTITIES=<identities.json> E2E_PERSONA=97 E2E_PEER_PERSONA=98 \
  mobile/e2e/run.sh --platform android --device emulator-5554 --metro-port 8181 --suite full

# A release build (no Metro): leave out --metro-port
mobile/e2e/run.sh --platform ios --device <udid> --suite smoke

# The write suite on the e2e testnet set (APP_VARIANT=e2e release build)
YAPPR_SAKURA_IDENTITIES=<testnet pool.json> E2E_PERSONA=90 E2E_PEER_PERSONA=91 \
  mobile/e2e/run.sh --platform ios --device <udid> --variant e2e --suite write

# The staging release build (APP_VARIANT=staging-testnet, mobile/RELEASE.md): smoke only
mobile/e2e/run.sh --platform ios --device <udid> --variant staging-testnet --suite smoke
```

`--variant` is `devnet` (the default), `staging-testnet`, `testnet`, `e2e` or
`production`; it picks the installed app's id and URL scheme, and
`mobile/app/src/__tests__/e2e-variants.test.ts` keeps that table equal to
`mobile/app/src/variants.ts`. `write` runs on devnet and e2e, `full` on devnet
only (smoke needs a busy feed); the others run `smoke` alone, on public fixtures (a name prefix, a hashtag).

On an App Connect set, messages count only an ENCRYPTION key bound to the
set's anchor. Each persona's is the key the app derives from its
AUTHENTICATION/HIGH key (`host/anchor-key.mjs`), so the app unlocks messages
by itself when Messages is unlocked after a key sign-in, and the peer does the same. A new persona, or a
new set, needs it registered once, signed with the persona's MASTER key:

```bash
NETWORK=testnet node mobile/e2e/host/add-messaging-keys.mjs <pool.json> .env.testnet-e2e 90 91
```

`run.sh --help` lists every option. The write suite also needs `npm ci` in the
repo root, `mobile/engine` and `mobile/tools`. It starts:

- the **test-wallet responder** (`mobile/tools`, `E2E_RESPONDER_ADDR`), which
  answers the sign-in QR's `dashpay://connect` link (App Connect request v2; the legacy `dash-key:` v1 exchange and `dash-st:` only for legacy builds) as the app's persona;
- the **peer** (`mobile/engine/harness/e2e-peer.ts`, `E2E_PEER_ADDR`): the engine
  in Node, signed in as the second persona. Flows reach it through
  `scripts/peer.js`: it publishes the posts that like, reply and report act
  on (and deletes them), and answers the DM round trip;
- the **QR bridge** (`host/qr-bridge.mjs`, `E2E_BRIDGE_ADDR`): release builds
  show the sign-in request only as a QR code (the `dashpay://connect` text is dev
  only), so `scripts/respond.js` asks the bridge, which takes a screenshot of
  the device (`adb screencap`, `simctl io`), decodes the QR code (Core Image,
  so macOS only) and returns the link for the responder.

Each run starts its own three and stops them at the end: a port that is already
taken is refused, never reused. Run devices in parallel with a different persona
pair and different responder, peer and bridge ports for each, so no two writers
share a persona.

Output (`--out`, default `mobile/e2e/out/`, gitignored): `summary.md`,
`junit.xml`, per-flow JUnit and logs, `screenshots/`, and `artifacts/` with
Maestro's command logs and failure screenshots. When the engine never connects,
`engine-ready.yaml` records Troubleshooting first: screenshots, and on iOS its
diagnostics in `logs/<flow>.diagnostics.txt`. `scrubbed` is written last, once
every key is scrubbed from all of it: read or upload nothing from a run without
it (one killed outright), and never a `*.raw.log`.

## Keys

The app's persona signs in with its AUTHENTICATION/HIGH key and unlocks
messages with its ENCRYPTION key. `run.sh` reads them from `E2E_KEY_FILE` and
`E2E_DM_KEY_FILE`, or writes them from the pool into a private temp dir
(deleted on exit). It hands each key to Maestro in four parts, as
`MAESTRO_SIGN_IN_KEY_1..4` and `MAESTRO_DM_KEY_1..4` environment variables,
which Maestro reads by itself, so no key is ever on a command line. The flows
type the parts one by one (iOS can drop characters from one long input into a
secure field). Maestro echoes typed text into its output and debug files,
including `~/.maestro/tests`, so `run.sh` scrubs every key and every part from
all of it, and with them every key the pool holds for both personas (the peer
and the responder hold those; `host/persona-secrets.mjs` lists them, which CI
also masks). On Ctrl-C or a CI cancel (SIGINT, SIGTERM) it stops Maestro at once,
scrubs what Maestro wrote first, then stops the services (`E2E_STOP_TIMEOUT`,
default 300 s, for the peer to delete its posts). Keys reach Maestro and the
scrubbing `perl` only through their environment, and the rest through pipes:
never argv. Never commit a key, and don't run a flow that types one outside
`run.sh`.

## Writing flows

- Every flow starts from `subflows/launch.yaml`, which stops and starts the
  app (and, with `CLEAR: 'true'`, clears its data). A dev client loads its
  bundle from Metro there and has its floating tools button turned off
  (`subflows/dev-client.yaml`); a release build skips that.
- Signed-in flows call `subflows/ensure-signed-in.yaml` next (it signs out
  any account that isn't the run's persona), so each one also runs alone.
  Flows that act on the peer call `subflows/peer-unblocked.yaml` too.
- Flows get `APP_ID`, `SCHEME`, `DEV_CLIENT_URL` and `RUN` from `run.sh`, and
  in the write and full suites `SELF_ID`, `SELF_HANDLE`, `PEER_ID`, `PEER_HANDLE`,
  `PEER_URL`, `BRIDGE_URL` and `PERSONA` (the keys come as `MAESTRO_*`).
- Navigate with taps (`subflows/open-tab.yaml`, `subflows/back.yaml`) and
  links through `subflows/open-link.yaml` (iOS 27 asks before it opens one; never
  `openLink` directly): web-form links (`${SCHEME}://post?id=…`, `user?id=`, `hashtag?tag=`,
  `settings?section=`), which every build accepts. App-route links such as
  `yappr-dev:///settings/diagnostics` work in dev builds only.
- The iOS simulator can lose a tap that follows 20 s or more without one.
  `launch.yaml` and `open-link.yaml` end their waits with
  `subflows/wake-touch.yaml`, which spends that tap on the status bar; run it
  after any other long wait that a tap follows.
- Match by `id` (testID) first. A post card on iOS is one accessibility
  element whose label holds the author and the text, so match text with
  `.*…*`, which works on both platforms.
- Never retry a step to hide a failure: wait for the state you expect with
  `extendedWaitUntil`, and fix flakes at their cause. The one exception is
  `subflows/open-link.yaml`: iOS sometimes loses a link on its way to the
  simulator, so given `EXPECT` (the screen the link opens, never its data) it
  opens the link again.
