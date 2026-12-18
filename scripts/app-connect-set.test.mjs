import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { APP_CONNECT_ENTRIES, appConnectEnvLines, entriesToCreate, fileSha256, planAppConnectSet } from './app-connect-set.mjs';
import { REGISTERED_TESTNET_MAKER, testnetAppendProblem } from './app-connect-journal.mjs';

const MAKER = '11111111111111111111111111111112';
const PINS = [
  ['app', 'yappr-app-contract.json', 'd3acd888168f6ee074d2eb7f73442917b255aa0be3b6417698d637844ce41f41'],
  ['social', 'yappr-social-contract-v21.json', 'a4090fefe353b5b38641b28423bb7718c19490c60640142c2fb0b07517157315'],
  ['blocks', 'yappr-blocks-contract.json', 'ba0ef67a458cae5c702612a096a6b71fb0098fa370b3861da6da735dd80d3677'],
  ['dmV5', 'yappr-dm-contract-v5.json', '4fe2b3f46447d8aff30efcafc0e6235bee97724e34e7c96130951a59b0037c21'],
  ['pollr', 'pollr-contract.json', 'a77afe5f27ad97d80e530551bbd5561ab02b1c622698b1a583a4893b03bd2347'],
  ['passkeyVault', 'yappr-passkey-vault-contract.json', '14094cadcaf6c9b575fcb97ea53b769c5b0d88cfa99b3c5c827da0ab176f73c5'],
];
const FLAGS = ['--maker', MAKER, '--start-nonce', '1', '--interim', 'notYetUsable', '--election-windows', '604800,604800', '--election-delay', '259200', '--challenge-cool-down', '5184000', '--keeps-history', 'social,blocks,dmV5,pollr,passkeyVault', '--max-added-moderators', '8'];
const run = (network, extra = []) => spawnSync(process.execPath, ['scripts/register-app-connect-contracts.mjs', '--plan', ...FLAGS, ...extra], {
  encoding: 'utf8', env: { ...process.env, NETWORK: network }, timeout: 30_000,
});

describe('the default release set', () => {
  it('pins exactly the six release files (social v21, no blog and no storefront), matching their bytes', () => {
    expect(APP_CONNECT_ENTRIES.map(({ name, file, sha256 }) => [name, file, sha256])).toEqual(PINS);
    for (const entry of APP_CONNECT_ENTRIES) expect(fileSha256(entry.file)).toBe(entry.sha256);
  });

  it('emits the release social id, no blog or storefront id, and exactly six pinned members', () => {
    const plan = planAppConnectSet({ makerId: MAKER, startNonce: 1n, generateId: (owner, nonce) => `${owner}-${nonce}` });
    const env = appConnectEnvLines(plan);
    expect(env).toContain(`NEXT_PUBLIC_YAPPR_CONTRACT_ID=${MAKER}-2`);
    expect(env).toContain(`NEXT_PUBLIC_POLLR_CONTRACT_ID=${MAKER}-5`);
    expect(env.join('\n')).not.toMatch(/NEXT_PUBLIC_YAPPR_(BLOG|STOREFRONT)_CONTRACT_ID/);
    expect(env.find((line) => line.startsWith('NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS=')).split('=')[1].split(',')).toHaveLength(6);
    expect(new Set(plan.contracts.map((c) => c.envKey)).size).toBe(6);
    expect(() => entriesToCreate(plan.contracts, 'passkeyVault')).toThrow(/nothing to append/);
    for (const name of ['blog', 'storefront', 'socialV18', 'blogV10', 'storefrontV11']) expect(() => entriesToCreate(plan.contracts, name)).toThrow(/not an entry/);
  });

  it.each(['mainnet', 'testnet'])('builds and audits exactly six unsigned creates on %s', (network) => {
    const result = run(network);
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const rows = [...result.stdout.matchAll(/^\s+\d+\s+(\w+)\s+\S+\s+(yappr-\S+|pollr-\S+)/gm)];
    expect(rows.map((row) => [row[1], row[2]])).toEqual(PINS.map(([name, file]) => [name, file]));
    expect(result.stdout.match(/decoded by the wasm-sdk and wasm-dpp2/g)).toHaveLength(6);
    expect(result.stdout).toContain('estimated cost of app, social, blocks, dmV5, pollr, passkeyVault:');
    expect(result.stdout).toContain('keepsHistory blocks, dmV5, passkeyVault, pollr, social only');
    expect(result.stdout).toMatch(/moderation: \{.*"joinWindow":604800,"voteWindow":604800,.*"challengeCoolDown":5184000,"electionDelay":259200,"maxAddedModerators":8,/);
    // What each built create carries: the anchor keeps no history, the five members do.
    expect([...result.stdout.matchAll(/; keepsHistory (true|false);/g)].map((m) => m[1])).toEqual(['false', 'true', 'true', 'true', 'true', 'true']);
    expect(result.stdout).not.toMatch(/socialV18|blogV10|storefrontV11|yappr-blog|yappr-storefront/);
    expect(result.stdout).toMatch(/^NEXT_PUBLIC_YAPPR_CONTRACT_ID=\S+$/m);
    expect(result.stdout).not.toMatch(/NEXT_PUBLIC_YAPPR_(BLOG|STOREFRONT)_CONTRACT_ID/);
  }, 30_000);

  it('rejects the rehearsal selector on mainnet before preparing creates', () => {
    const result = run('mainnet', ['--testnet-set', 'rehearsal']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--testnet-set is for testnet');
    expect(result.stdout).toBe('');
  });

  it('refuses a --keeps-history name that is not an entry of the set', () => {
    const result = run('mainnet', ['--keeps-history', 'social,blog']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--keeps-history blog: not an entry of this set (app, social, blocks, dmV5, pollr, passkeyVault)');
  });

  it('allows a fresh maker to register and later append to its own group', () => {
    expect(testnetAppendProblem('testnet', null, { maker: MAKER })).toBeNull();
    expect(testnetAppendProblem('testnet', 'social', { maker: MAKER })).toBeNull();
    expect(testnetAppendProblem('mainnet', null, { testnetSet: 'rehearsal', maker: MAKER })).toMatch(/for testnet/);
    for (const appendAfter of [null, 'passkeyVault']) {
      expect(testnetAppendProblem('testnet', appendAfter, { maker: REGISTERED_TESTNET_MAKER })).toMatch(/requires a new maker/);
    }
  });
});
