#!/usr/bin/env node
/**
 * Snapshot the deployed data contracts of one network into
 * `lib/contracts/bundled/<key>.json`, so the app seeds the SDK from the bundle
 * on load instead of fetching the contracts (see lib/contracts/bundled-contracts.ts).
 *
 *   NETWORK=devnet node scripts/snapshot-contracts.mjs [--prune]
 *   NETWORK=testnet CONTRACT_IDS=<id>,<id> node scripts/snapshot-contracts.mjs
 *
 * Ids come from every `NEXT_PUBLIC_*CONTRACT_ID` in the network's env file
 * (`.env.devnet` for devnet, BOTH `.env.testing` and `.env.testnet` for testnet,
 * when present) plus `CONTRACT_IDS` and the App Connect anchor,
 * plus the DashPay system contract when the env file sets a topology that reads it (v10 onwards)
 * (their base profile, which the app preloads).
 * Entries already in the bundle are kept and refreshed, so one file per network
 * serves every deployment on it; `--prune` drops every entry this run did not
 * request, for a chain that was wiped and re-cut. Re-run after registering or
 * updating a contract; the app revalidates the bundle at runtime anyway, so a
 * stale snapshot costs one extra fetch, not correctness.
 *
 *   NETWORK=testnet node scripts/snapshot-contracts.mjs --qa <staging-old|beta>
 *
 * writes a QA build's own snapshot instead (QA_BUILDS in release-config.cjs):
 * exactly the contracts its env file names, always pruned, which is what
 * `assertSnapshotPins` requires of it at build time.
 *
 * A mainnet snapshot holds exactly the members `.env.mainnet` names (an
 * optional member left blank there is not registered yet) and is written only
 * if the group on chain has exactly those members, its pinned owner and no
 * admins, by proved reads.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PlatformVersion } from '@dashevo/evo-sdk';
import { connectSdk, devnetName, network } from './sdk-env.mjs';
import { readEnvFile, REPO_ROOT } from './derive-identities.mjs';
import { DASHPAY_CONTRACT_ID, SEEDED_TOPOLOGIES } from './seed/seed-lib.mjs';
import { snapshotContractIds, snapshotEnvFiles } from './snapshot-contract-config.mjs';
import releaseConfig from './release-config.cjs';
import { networkPlatformVersion } from '../lib/platform-version.mjs';
import { checkAppConnectGroup } from './monitoring/chain.mjs';
import { thresholds } from './monitoring/config.mjs';

const qaAt = process.argv.indexOf('--qa');
const qa = qaAt === -1 ? null : releaseConfig.QA_BUILDS[process.argv[qaAt + 1]];
if (qaAt !== -1 && (!qa || network() !== 'testnet')) {
  console.error(`--qa takes ${Object.keys(releaseConfig.QA_BUILDS).join(' or ')}, on NETWORK=testnet`);
  process.exit(1);
}
const net = network();
const prune = net === 'mainnet' || qa !== null || process.argv.includes('--prune');
const key = net === 'devnet' ? `devnet-${devnetName()}` : net;
const envs = net === 'mainnet'
  ? [releaseConfig.loadReleaseEnv(process.env.MAINNET_ENV_FILE ?? join(REPO_ROOT, '.env.mainnet'), {}, null, 'mainnet')]
  : qa ? [readEnvFile(join(REPO_ROOT, qa.envFile))] : snapshotEnvFiles(net).map(file => readEnvFile(join(REPO_ROOT, file)));
if (net === 'mainnet' && process.env.CONTRACT_IDS) throw new Error('Mainnet snapshots use only the release env pins, not CONTRACT_IDS');
const ids = snapshotContractIds(
  envs,
  qa ? '' : process.env.CONTRACT_IDS ?? '', DASHPAY_CONTRACT_ID, SEEDED_TOPOLOGIES,
);
if (ids.length === 0) {
  console.error('No contract ids: set CONTRACT_IDS or NEXT_PUBLIC_*CONTRACT_ID in the env file.');
  process.exit(1);
}

const sdk = await connectSdk();
// rs-sdk seeds devnet connections at protocol version 12 until evo-sdk ships
// the 14 floor; the first proved read of a v6 contract fails there instead of
// ratcheting. One proved read of DPNS (on every chain) ratchets the connection.
await sdk.contracts.fetch('GWRSAVFMjXx8HpQFaNJMqBV7MBgMK4br5UESsB4S31Ec');
const fetched = await sdk.contracts.getMany(ids);
// Do not write a partial (or partially pruned) artifact on a missing contract.
const missing = ids.filter(id => !fetched.get(id));
if (missing.length) throw new Error(`Missing contracts on ${key}; snapshot unchanged: ${missing.join(', ')}`);

const outDir = join(REPO_ROOT, 'lib', 'contracts', 'bundled');
if (!qa) mkdirSync(outDir, { recursive: true });
const outPath = qa ? join(REPO_ROOT, qa.snapshot) : join(outDir, `${key}.json`);
const bundle = existsSync(outPath) && !prune
  ? JSON.parse(readFileSync(outPath, 'utf8'))
  : { network: key, generatedAt: '', contracts: {} };

const platformVersion = networkPlatformVersion(PlatformVersion, sdk);
let refreshed = 0;
for (const id of ids) {
  const contract = fetched.get(id);
  bundle.contracts[id] = { version: contract.version, bytes: contract.toBase64(platformVersion) };
  refreshed += 1;
}
bundle.contracts = Object.fromEntries(Object.entries(bundle.contracts).sort(([a], [b]) => a.localeCompare(b)));
bundle.generatedAt = new Date().toISOString();
if (net === 'mainnet') {
  releaseConfig.assertSnapshotPins(bundle, envs[0]);
  // The app refuses new sign-ins while the group holds a member its build does
  // not pin (lib/app-connect/group-trust.ts). A member registered since the
  // pins were written must stop the snapshot, not reach the site.
  try {
    console.log(`Group ${envs[0].NEXT_PUBLIC_APP_CONNECT_GROUP_ID}: ${await checkAppConnectGroup(sdk, envs[0], thresholds({}))}`);
  } catch (error) {
    throw new Error(`The mainnet group does not match NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS; snapshot unchanged: ${error.message}`);
  }
}
writeFileSync(outPath, `${JSON.stringify(bundle, null, 2)}\n`);
console.log(`${refreshed}/${ids.length} contracts written to ${outPath} (${Object.keys(bundle.contracts).length} in bundle)`);
process.exit(0);
