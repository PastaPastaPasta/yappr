import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SITES, contractPins, contractRoles, readNetwork, schemaHash, siteTopologies, thresholds } from './config.mjs';
import { incidentPlan } from './incident-plan.mjs';
import { activityFilters, checkFresh, checkAppConnectGroup, countActivity } from './chain.mjs';
import { lazyChunks, mirrorInFlight, siteChecks, smokeSite } from './sites.mjs';

const metadata = roles => `<meta name="yappr-contract-config" content="${JSON.stringify({ $network: { network: 'testnet' }, $topologies: siteTopologies(), ...roles }).replaceAll('"', '&quot;')}"/>`;
const id = '9hZwi4W3qqNtHFygjkgDvgud4EmE3dUxQUk5NjTYsdqN';
const groupEnv = { NEXT_PUBLIC_APP_CONNECT_APP_ID: id, NEXT_PUBLIC_APP_CONNECT_GROUP_ID: id, NEXT_PUBLIC_APP_CONNECT_GROUP_OWNER: id };
afterEach(() => vi.unstubAllGlobals());

describe('release configuration', () => {
  it('uses App Connect versions over defaults and includes the anchor', () => {
    const pins = contractPins({ ...groupEnv, NEXT_PUBLIC_YAPPR_STOREFRONT_CONTRACT_ID: id, NEXT_PUBLIC_APP_CONNECT_APP_ID: id, NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS: `${id}:2` });
    expect([...pins]).toEqual([[id, 2]]);
    expect(() => contractPins({ ...groupEnv, NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS: `${id}:0` })).toThrow();
  });
  it('skips unregistered sets without consulting other env files or process env', () => {
    const root = mkdtempSync(join(tmpdir(), 'yappr-monitor-'));
    try {
      writeFileSync(join(root, '.env.testing'), `NEXT_PUBLIC_YAPPR_CONTRACT_ID=${id}\n`);
      expect(readNetwork(root, 'production').skip).toContain('does not exist');
      // Root is the mainnet release: a testnet file never stands in for it (a rollback ref from before mainnet has none).
      writeFileSync(join(root, '.env.testnet'), `NEXT_PUBLIC_YAPPR_CONTRACT_ID=${id}\n`);
      expect(readNetwork(root, 'production').skip).toContain('.env.mainnet does not exist');
      expect(readNetwork(root, 'staging')).toMatchObject({ network: 'testnet', pins: [{ id }] });
      writeFileSync(join(root, '.env.mainnet'), 'NEXT_PUBLIC_NETWORK=mainnet\nNEXT_PUBLIC_YAPPR_CONTRACT_ID=\n');
      expect(readNetwork(root, 'production').skip).toContain('no contract ids');
      // A member left blank until it is registered is no pin; the network comes from the file.
      writeFileSync(join(root, '.env.mainnet'), `NEXT_PUBLIC_NETWORK=mainnet\nNEXT_PUBLIC_YAPPR_CONTRACT_ID=${id}\nNEXT_PUBLIC_YAPPR_BLOCKS_CONTRACT_ID=\n`);
      expect(readNetwork(root, 'production')).toMatchObject({ network: 'mainnet', pins: [{ id }] });
      expect(readNetwork(root, 'testing').pins).toEqual([{ id }]);
    } finally { rmSync(root, { recursive: true }); }
  });
  it.each([
    { name: 'production', network: 'mainnet', anchor: '8wdd7V5bnmh87KJb4Uhk1Vb1K5HbaHjj6ETLVAXUfxf7' },
    { name: 'staging', network: 'testnet', anchor: '2k28A2fi5hTpjknN2UEBw5TSupqcvRWX6o8fzoAGyWhq' },
  ])('pins the $name release set to its committed $network snapshot', async ({ name, network, anchor }) => {
    const { expectations } = await import('./manifest.mjs');
    const config = await expectations(process.cwd(), name);
    expect(config.network).toBe(network);
    // Every group member plus the DashPay profile, DPNS and token-history system contracts.
    expect(config.pins).toHaveLength(config.env.NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS.split(',').length + 3);
    const snapshot = JSON.parse(readFileSync(new URL(`../../lib/contracts/bundled/${network}.json`, import.meta.url), 'utf8'));
    expect(snapshot.network).toBe(network);
    expect(config.pins.every(pin => snapshot.contracts[pin.id] && !pin.error && pin.schemaHash)).toBe(true);
    expect(config.env.NEXT_PUBLIC_APP_CONNECT_APP_ID).toBe(anchor);
  });
  it('hashes schema values independently of object key order', () => {
    expect(schemaHash({ b: { z: 1, a: 2 }, a: [1, 2] })).toBe(schemaHash({ a: [1, 2], b: { a: 2, z: 1 } }));
    expect(schemaHash({ required: ['a', 'b'] })).not.toBe(schemaHash({ required: ['b', 'a'] }));
  });
  it('validates configurable thresholds and minimum node coverage', () => {
    expect(thresholds({}).MAKER_MIN_CREDITS).toBe(0);
    expect(thresholds({ MONITOR_THRESHOLDS: '{"MAKER_MIN_CREDITS":42}' }).MAKER_MIN_CREDITS).toBe(42);
    expect(() => thresholds({ MONITOR_NODE_MIN: '1' })).toThrow();
    expect(() => thresholds({ MONITOR_POST_MAX: '-1' })).toThrow();
  });
});

it('updates incidents by stable title, closes duplicates on recovery, and never closes skips', () => {
  const existing = [{ number: 1, title: '[monitoring] site/production' }, { number: 2, title: '[monitoring] site/production' }];
  expect(incidentPlan([{ key: 'site/production', status: 'fail' }], existing)[0]).toMatchObject({ action: 'update', issues: existing });
  expect(incidentPlan([{ key: 'site/production', status: 'pass' }], existing)[0].action).toBe('close');
  expect(incidentPlan([{ key: 'site/production', status: 'skip' }], existing)).toEqual([]);
  expect(incidentPlan([{ key: 'chain/staging', status: 'fail' }], existing)[0].action).toBe('open');
});

it('rejects stale proofs and old protocol data', () => {
  const limits = thresholds({});
  expect(() => checkFresh({ timeMs: 999000, protocolVersion: 14 }, limits, 1000000)).not.toThrow();
  expect(() => checkFresh({ timeMs: 1, protocolVersion: 14 }, limits, 1000000)).toThrow('stale');
  expect(() => checkFresh({ timeMs: 999000, protocolVersion: 13 }, limits, 1000000)).toThrow('protocol');
});

const reportSchema = { indices: [{ properties: [{ status: 'asc' }, { $createdAt: 'asc' }] }], properties: { status: { type: 'integer', minimum: 1, maximum: 3 } } };
it('covers every report status and follows activity pages until the threshold is exceeded', async () => {
  expect(activityFilters({ ...reportSchema, indices: [{ properties: [{ $ownerId: 'asc' }, { $createdAt: 'asc' }] }, ...reportSchema.indices] })).toEqual(activityFilters(reportSchema));
  expect(activityFilters(reportSchema).filters).toEqual([[[ 'status', '==', null ]], [[ 'status', '==', 1 ]], [[ 'status', '==', 2 ]], [[ 'status', '==', 3 ]]]);
  const document = n => ({ id: { toBase58: () => String(n) }, free: vi.fn() });
  const page = new Map(Array.from({ length: 100 }, (_, i) => [String(i), document(i)]));
  const query = vi.fn().mockResolvedValueOnce(page).mockResolvedValueOnce(new Map([['100', document(100)]]));
  await expect(countActivity({ documents: { query } }, id, 'post', { indices: [{ properties: [{ $createdAt: 'asc' }] }] }, 1000, 100)).rejects.toThrow('at least 101');
  expect(query.mock.calls[1][0]).toMatchObject({ startAfter: '99', where: [['$createdAt', '>=', 1000]] });
});

it('counts v17+ posts through the live timeline, never a time-first index that drops documents', () => {
  const post = {
    required: ['$createdAt'],
    properties: { live: { type: 'boolean', const: true }, quotedPostOwnerId: { type: 'array' }, language: { type: 'string' } },
    indices: [
      { properties: [{ $createdAt: 'asc' }, { quotedPostOwnerId: 'asc' }], skipIfAbsent: true },
      { properties: [{ live: 'asc' }, { $createdAt: 'asc' }], skipIfAbsent: true },
    ],
  };
  expect(activityFilters(post)).toEqual({ partial: true, field: 'live', filters: [[['live', '==', true]]] });
  expect(activityFilters({ ...post, indices: [...post.indices, { properties: [{ $createdAt: 'asc' }] }] })).toEqual({ partial: false, filters: [[]] });
  expect(activityFilters({ ...post, indices: [{ properties: [{ $createdAt: 'asc' }], timeRange: { bucket: 3600 } }, ...post.indices] }).field).toBe('live');
  expect(activityFilters({ ...post, indices: [post.indices[0]] })).toBeNull();
  expect(activityFilters({ required: ['$createdAt', 'language'], properties: post.properties, indices: [{ properties: [{ language: 'asc' }, { $createdAt: 'asc' }] }] })).toBeNull();
});

it('takes approved charter leaders from the release record unless configured', async () => {
  const { charterLeaders } = await import('./config.mjs');
  const social = '63JuBhMjZKyBVJzj7ubCmGEacPsa8VtvgQomMsVrd36D';
  expect(charterLeaders('staging', social, {})).toEqual(['CcgaYFrJW44g1ANN9CzG37LnS76YxWnWa1iB4Qn98uYB']);
  // Mainnet has no recorded team: a contract there allows its owner alone until the variable names leaders.
  expect(charterLeaders('production', social, {})).toBeUndefined();
  expect(charterLeaders('production', social, { MONITOR_CHARTER_LEADERS: JSON.stringify({ production: { [social]: [id] } }) })).toEqual([id]);
  expect(charterLeaders('testing', social, {})).toBeUndefined();
});

it('validates loaded subpath bundles and buildId against trusted expectations', async () => {
  const html = metadata({ NEXT_PUBLIC_YAPPR_CONTRACT_ID: id }) + '<script src="/testing/_next/static/chunks/app.js"></script><script>self.__next_f.push([1,"{\\"buildId\\":\\"abc1234\\"}"])</script>';
  const fetchMock = vi.fn(async url => new Response(String(url).endsWith('app.js') ? `contract="${id}"` : html));
  vi.stubGlobal('fetch', fetchMock);
  const site = { url: 'https://yap.pr/testing/', buildId: 'abc1234', commit: 'abc1234', config: { env: { NEXT_PUBLIC_YAPPR_CONTRACT_ID: id }, pins: [{ id }] } };
  await expect(smokeSite(site)).resolves.toContain('1 contract ids');
  await expect(smokeSite({ ...site, buildId: 'wrong' })).rejects.toThrow('expected wrong');
  await expect(smokeSite({ ...site, config: { pins: [{ id: 'missing-contract' }] } })).rejects.toThrow('missing configured contract');
  vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 503 })));
  await expect(smokeSite(site)).rejects.toThrow('HTTP 503');
});

it('discovers independently hashed mirror lazy chunks without executing JavaScript', async () => {
  const source = 'w.u=function(e){return 42===e?"static/chunks/42-abc.js":"static/chunks/"+e+"."+({1795:"48762af95e1437d0"})[e]+".js"},w.miniCssF=function(e){}';
  expect(lazyChunks(source)).toEqual(['static/chunks/42-abc.js', 'static/chunks/1795.48762af95e1437d0.js']);
  const arrow = 'u.u=e=>42===e?"static/chunks/42-abc.js":"static/chunks/"+(({277:"54a60aa6"})[e]||e)+"."+({277:"fd597ce659f2c58d",1795:"48762af95e1437d0"})[e]+".js",u.miniCssF=e=>{}';
  expect(lazyChunks(arrow)).toEqual(['static/chunks/42-abc.js', 'static/chunks/54a60aa6.fd597ce659f2c58d.js', 'static/chunks/1795.48762af95e1437d0.js']);
  const html = metadata({ NEXT_PUBLIC_YAPPR_CONTRACT_ID: id }) + '<script src="/_next/static/chunks/webpack-own.js"></script><script>"buildId":"abc1234"</script>';
  vi.stubGlobal('fetch', vi.fn(async url => new Response(String(url).endsWith('webpack-own.js') ? source : String(url).endsWith('.js') ? id : html)));
  await expect(smokeSite({ name: 'mirror', url: 'https://yappr.pages.dev/', buildId: 'abc1234', config: { env: { NEXT_PUBLIC_YAPPR_CONTRACT_ID: id }, pins: [{ id }] }, bundlePaths: ['/_next/static/chunks/other-provider-404.js'] })).resolves.toContain('1 contract ids');
});

it('reads the deployed network set instead of the monitoring checkout', () => {
  const root = mkdtempSync(join(tmpdir(), 'yappr-deployed-monitor-'));
  try {
    const manifest = join(root, 'deployed.json');
    writeFileSync(manifest, JSON.stringify({ networks: { testing: { name: 'testing', skip: 'deployed testing set is not registered' } } }));
    const stdout = execFileSync(process.execPath, [fileURLToPath(new URL('./chain.mjs', import.meta.url)), 'testing', manifest], { cwd: root, encoding: 'utf8', timeout: 15000 });
    expect(JSON.parse(stdout.trim())).toMatchObject({ status: 'skip', detail: 'deployed testing set is not registered' });
    // Artifact loss still runs diagnostic workers rather than hiding the chain.
    let failed;
    try { execFileSync(process.execPath, [fileURLToPath(new URL('./run.mjs', import.meta.url)), '--chain-only', '--network', 'production', '--manifest', join(root, 'absent.json')], { cwd: root, encoding: 'utf8', timeout: 15000 }); }
    catch (error) { failed = error; }
    expect(failed?.stdout).toContain('FAIL monitor/expectations');
    expect(failed?.stdout).toContain('SKIP diagnostic/chain/production: .env.mainnet does not exist');
    const recovered = incidentPlan([{ key: 'diagnostic/chain/testing/availability', status: 'pass' }], [{ title: '[monitoring] chain/testing/availability', number: 123 }]);
    expect(recovered[0].issues).toEqual([]);
  } finally { rmSync(root, { recursive: true }); }
}, 30000);

it('rejects a wrong active role even when a snapshot bundle contains the expected id', async () => {
  const html = metadata({ NEXT_PUBLIC_YAPPR_CONTRACT_ID: 'wrong-active-id' }) + '<script src="/_next/static/chunks/snapshot.js"></script><script>"buildId":"abc1234"</script>';
  const fetchMock = vi.fn(async url => new Response(String(url).endsWith('.js') ? id : html));
  vi.stubGlobal('fetch', fetchMock);
  await expect(smokeSite({ url: 'https://yap.pr/', buildId: 'abc1234', config: { env: { NEXT_PUBLIC_YAPPR_CONTRACT_ID: id }, pins: [{ id }] } })).rejects.toThrow('Active NEXT_PUBLIC_YAPPR_CONTRACT_ID: wrong-active-id');
});

it.each(['testing', 'staging'])('exposes every configured role for the %s build, including disabled and auxiliary registrations', async name => {
  const config = readNetwork(process.cwd(), name);
  try {
    vi.resetModules();
    for (const [key, value] of Object.entries(config.env)) vi.stubEnv(key, value);
    const { monitoringContractConfig } = await import('../../lib/monitoring-contract-config');
    expect(monitoringContractConfig.$topologies).toEqual(siteTopologies(config.env));
    expect(monitoringContractConfig.$network).toEqual({ network: config.network });
    expect(contractRoles(monitoringContractConfig)).toMatchObject(contractRoles(config.env));
  } finally { vi.unstubAllEnvs(); }
});

it('accepts canonical 32-byte identifiers with shorter Base58 encodings', () => {
  const short = '1'.repeat(31) + '2';
  expect([...contractPins({ ...groupEnv, NEXT_PUBLIC_APP_CONNECT_APP_ID: short, NEXT_PUBLIC_YAPPR_CONTRACT_ID: short, NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS: `${short}:2` })]).toEqual([[short, 2]]);
  expect(() => contractPins({ NEXT_PUBLIC_YAPPR_CONTRACT_ID: '1'.repeat(31) })).toThrow('Invalid contract id');
});

it('rejects a wrong browser network with matching roles and bundles', async () => {
  const html = metadata({ NEXT_PUBLIC_YAPPR_CONTRACT_ID: id, $network: { network: 'mainnet' } }) + '<script src="/_next/static/chunks/app.js"></script><script>"buildId":"abc1234"</script>';
  vi.stubGlobal('fetch', vi.fn(async url => new Response(String(url).endsWith('.js') ? id : html)));
  await expect(smokeSite({ url: 'https://yap.pr/', buildId: 'abc1234', config: { network: 'testnet', env: { NEXT_PUBLIC_YAPPR_CONTRACT_ID: id }, pins: [{ id }] } })).rejects.toThrow('Active network settings');
});

it('rejects different valid query topologies with matching IDs and browser network', async () => {
  const html = metadata({ NEXT_PUBLIC_YAPPR_CONTRACT_ID: id }) + '<script src="/_next/static/chunks/app.js"></script><script>"buildId":"abc1234"</script>';
  vi.stubGlobal('fetch', vi.fn(async url => new Response(String(url).endsWith('.js') ? id : html)));
  await expect(smokeSite({ url: 'https://yap.pr/', buildId: 'abc1234', config: { network: 'testnet', env: { NEXT_PUBLIC_YAPPR_CONTRACT_ID: id, NEXT_PUBLIC_CONTRACT_TOPOLOGY: 'v16' }, pins: [{ id }] } })).rejects.toThrow('Active query topologies');
});

it('checks default effective query topologies against their owning browser configuration', async () => {
  try {
    vi.resetModules();
    for (const key of Object.keys(siteTopologies())) vi.stubEnv(key, '');
    const { monitoringContractConfig } = await import('../../lib/monitoring-contract-config');
    expect(monitoringContractConfig.$topologies).toEqual(siteTopologies());
  } finally { vi.unstubAllEnvs(); }
});

it('proves and pages every group member kind; rejects expansions with unchanged contract pins', async () => {
  const metadata = { timeMs: Date.now(), protocolVersion: 14 };
  const env = { ...groupEnv, NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS: `${id}:2` };
  const info = { ownerId: id, adminIds: [], free: vi.fn() };
  const membersWithProof = vi.fn(async ({ kind, startAfter }) => ({ metadata, data: { kind, [kind]: kind === 'contracts' ? (startAfter ? [] : [id]) : [], ...(kind === 'contracts' && !startAfter ? { nextStartAfter: { contractId: id } } : {}) } }));
  const sdk = { contractGroups: { infoWithProof: vi.fn(async () => ({ metadata, data: info })), membersWithProof } };
  await expect(checkAppConnectGroup(sdk, env, thresholds({}))).resolves.toContain('1 exact pinned members');
  expect(membersWithProof.mock.calls.map(([query]) => query.kind)).toEqual(['contracts', 'contracts', 'documentTypes', 'tokens']);
  expect(membersWithProof.mock.calls[1][0].startAfter).toEqual({ contractId: id });
  for (const [kind, extra] of [['contracts', 'extra-contract'], ['documentTypes', { contractId: id, documentTypeName: 'post' }], ['tokens', { contractId: id, tokenPosition: 0 }]]) {
    membersWithProof.mockImplementation(async query => ({ metadata, data: { kind: query.kind, [query.kind]: query.kind === 'contracts' ? [id, ...(kind === 'contracts' ? [extra] : [])] : query.kind === kind ? [extra] : [] } }));
    await expect(checkAppConnectGroup(sdk, env, thresholds({}))).rejects.toThrow('unexpected-members');
  }
  info.ownerId = 'other';
  await expect(checkAppConnectGroup(sdk, env, thresholds({}))).rejects.toThrow('owner-mismatch');
  info.ownerId = id; info.adminIds = ['admin'];
  await expect(checkAppConnectGroup(sdk, env, thresholds({}))).rejects.toThrow('admins-mismatch');
  info.adminIds = [];
  membersWithProof.mockImplementation(async ({ kind }) => ({ metadata, data: { kind, [kind]: [] } }));
  await expect(checkAppConnectGroup(sdk, env, thresholds({}))).rejects.toThrow('missing-members');
  expect(info.free).toHaveBeenCalledTimes(7);
});

it('uses the actual v16 report schema to count unresolved and resolved reports', async () => {
  const schema = JSON.parse(readFileSync(new URL('../../contracts/yappr-social-contract-v16.json', import.meta.url), 'utf8')).documentSchemas.report;
  expect(activityFilters(schema).filters).toEqual([null, 1, 2, 3].map(status => [['status', '==', status]]));
  const document = n => ({ id: { toBase58: () => String(n) }, free: vi.fn() });
  const documents = Array.from({ length: 102 }, (_, n) => ({ status: n === 101 ? 1 : null, document: document(n) }));
  const query = vi.fn(async ({ where, startAfter }) => {
    const status = where[0][2];
    const selected = documents.filter(entry => entry.status === status && (!startAfter || Number(entry.document.id.toBase58()) > Number(startAfter))).slice(0, 100);
    return new Map(selected.map(entry => [entry.document.id.toBase58(), entry.document]));
  });
  await expect(countActivity({ documents: { query } }, id, 'report', schema, 1000, 100)).rejects.toThrow('at least 101');
  await expect(countActivity({ documents: { query } }, id, 'report', schema, 1000, 200)).resolves.toContain('102 retained');
  const index = schema.indices.find(index => index.name === 'byStatus');
  index.skipIfAbsent = true;
  expect(activityFilters(schema)).toBeNull();
});

it('rejects App Connect pins rejected by browser login before probing any group', async () => {
  const env = { ...groupEnv, NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS: `${id},${id}:2` };
  expect(() => contractPins(env)).toThrow('Invalid App Connect pins');
  await expect(checkAppConnectGroup({}, env, thresholds({}))).rejects.toThrow('Invalid App Connect pins');
  env.NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS = '1'.repeat(31) + '2';
  expect(() => contractPins(env)).toThrow('anchor among members');
  await expect(checkAppConnectGroup({}, env, thresholds({}))).rejects.toThrow('anchor among members');
});

it('counts each report once when moderation moves it between status partitions', async () => {
  const schema = JSON.parse(readFileSync(new URL('../../contracts/yappr-social-contract-v16.json', import.meta.url), 'utf8')).documentSchemas.report;
  const document = n => ({ id: { toBase58: () => String(n) }, free: vi.fn() });
  const query = vi.fn(async ({ where, startAfter }) => {
    const status = where[0][2];
    const ids = status === null && !startAfter ? Array.from({ length: 100 }, (_, n) => n) : status === 1 ? [0] : [];
    return new Map(ids.map(n => [String(n), document(n)]));
  });
  await expect(countActivity({ documents: { query } }, id, 'report', schema, 1000, 100)).resolves.toContain('100 retained');
  expect(query.mock.calls.map(([q]) => q.where[0][2])).toEqual([null, null, 1, 2, 3]);
});

describe('mirror deploy in flight', () => {
  const now = Date.parse('2026-12-08T10:00:00Z');
  const sha = c => c.repeat(40);
  const [D, M1, M2, B1, P1] = [sha('d'), sha('1'), sha('2'), sha('b'), sha('3')];
  const expected = { name: 'mirror', url: 'https://yappr.pages.dev/', buildId: 'ddddddd', commit: D };
  const commit = (id, parents, minutes) => ({ sha: id, parents: parents.map(parent => ({ sha: parent })), commit: { committer: { date: new Date(now - minutes * 60000).toISOString() } } });
  /** GitHub's compare API over a fixed set of answers, keyed `base...head`. */
  const github = answers => vi.fn(async url => {
    const key = String(url).split('/compare/')[1];
    return key in answers ? new Response(JSON.stringify(answers[key])) : new Response('Not Found', { status: 404 });
  });
  const ahead = commits => ({ status: 'ahead', ahead_by: commits.length, commits });
  const identical = { status: 'identical', ahead_by: 0, commits: [] };
  const options = { repo: 'owner/repo', token: undefined, now };
  // Master: D, then M1 (merged 20 min ago), then M2 (5 min ago), which merged branch commit P1.
  const master = ahead([commit(M1, [D], 20), commit(P1, [D], 30), commit(M2, [M1, P1], 5)]);

  it('tolerates a commit on master past the deployed one, timed from when master first moved past it', async () => {
    const fetchMock = github({ [`${D}...master`]: master });
    vi.stubGlobal('fetch', fetchMock);
    await expect(mirrorInFlight(expected, '2222222', options)).resolves.toBe('deploy in flight: mirror buildId 2222222 is 2 commit(s) ahead of deployed ddddddd on master, which moved 20 min ago');
    await expect(mirrorInFlight(expected, '1111111', options)).resolves.toContain('1 commit(s) ahead');
    expect(fetchMock.mock.calls[0][1].headers.authorization).toBeUndefined();
    await mirrorInFlight(expected, '2222222', { ...options, token: 't' });
    expect(fetchMock.mock.calls.at(-1)[1].headers.authorization).toBe('Bearer t');

    vi.stubGlobal('fetch', github({ [`${D}...master`]: ahead([commit(M1, [D], 61), commit(M2, [M1], 5)]) }));
    await expect(mirrorInFlight(expected, '2222222', options)).resolves.toBeUndefined();
  });

  it('tolerates a mirror the deployed commit follows on its first-parent line, for an hour', async () => {
    const behind = minutes => github({ [`${D}...master`]: identical, [`bbbbbbb...${D}`]: ahead([commit(D, [B1], minutes)]) });
    vi.stubGlobal('fetch', behind(20));
    await expect(mirrorInFlight(expected, 'bbbbbbb', options)).resolves.toContain('1 commit(s) behind deployed ddddddd, which moved past it 20 min ago');
    vi.stubGlobal('fetch', behind(60));
    await expect(mirrorInFlight(expected, 'bbbbbbb', options)).resolves.toBeUndefined();
  });

  it('keeps alerting on a commit off master or off its first-parent line, diverged, truncated or unresolvable', async () => {
    for (const [build, answers] of [
      // A branch commit merged in (a second parent), a fork's or an unmerged branch's commit: not on master's line.
      ['3333333', { [`${D}...master`]: master, [`3333333...${D}`]: { status: 'behind', commits: [] } }],
      ['eeeeeee', { [`${D}...master`]: master, [`eeeeeee...${D}`]: { status: 'diverged', commits: [] } }],
      // The mirror's line reaches the deployed commit only through a second parent.
      ['bbbbbbb', { [`${D}...master`]: identical, [`bbbbbbb...${D}`]: ahead([commit(sha('e'), [B1], 5), commit(D, [sha('f'), sha('e')], 1)]) }],
      // A manual deploy of a ref off master, whose own line passes the mirror's.
      ['bbbbbbb', { [`${D}...master`]: { status: 'diverged', commits: [] }, [`bbbbbbb...${D}`]: ahead([commit(D, [B1], 5)]) }],
      // Truncated: more commits than the answer lists.
      ['2222222', { [`${D}...master`]: { status: 'ahead', ahead_by: 300, commits: master.commits }, [`2222222...${D}`]: { status: 'behind', commits: [] } }],
      // A future date.
      ['1111111', { [`${D}...master`]: ahead([commit(M1, [D], -5)]) }],
    ]) {
      vi.stubGlobal('fetch', github(answers));
      await expect(mirrorInFlight(expected, build, options)).resolves.toBeUndefined();
    }
    vi.stubGlobal('fetch', github({}));
    await expect(mirrorInFlight(expected, '1111111', options)).rejects.toThrow('HTTP 404');

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    for (const [build, opts] of [[undefined, options], ['unknown', options], ['../master', options], ['1111111', { ...options, repo: undefined }], ['1111111', { ...options, repo: 'owner/..' }]]) {
      await expect(mirrorInFlight(expected, build, opts)).resolves.toBeUndefined();
    }
    await expect(mirrorInFlight({ ...expected, commit: undefined }, '1111111', options)).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skips only the mirror check during a deploy in flight', async () => {
    vi.stubEnv('GITHUB_REPOSITORY', 'owner/repo');
    try {
      const page = '<script>"buildId":"1111111"</script>';
      const api = github({ [`${D}...master`]: ahead([commit(M1, [D], (now - Date.now()) / 60000 + 5)]) });
      vi.stubGlobal('fetch', vi.fn(async (url, init) => String(url).startsWith('https://api.github.com/') ? api(url, init) : new Response(page)));
      const manifest = { sites: SITES.map(site => ({ ...expected, name: site.name, url: site.url })) };
      const results = [];
      await siteChecks(manifest, async (key, fn) => {
        try { results.push([key, await fn()]); } catch (error) { results.push([key, error.message]); }
      });
      expect(results.filter(([, detail]) => typeof detail === 'object').map(([key]) => key)).toEqual(['site/mirror']);
      expect(results.find(([key]) => key === 'site/mirror')[1].skip).toMatch(/^deploy in flight: .*; buildId 1111111; expected ddddddd/);
      expect(results.find(([key]) => key === 'site/production')[1]).toContain('buildId 1111111; expected ddddddd');
    } finally { vi.unstubAllEnvs(); }
  });
});
