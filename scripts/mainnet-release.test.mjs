import { describe, expect, it } from 'vitest'
import bs58 from 'bs58'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import releaseConfig from './release-config.cjs'
import { snapshotContractIds, snapshotEnvFiles } from './snapshot-contract-config.mjs'
import { APP_CONNECT_ENTRIES, appConnectEnvLines, planAppConnectSet } from './app-connect-set.mjs'
import { checkAppConnectGroup } from './monitoring/chain.mjs'
import { thresholds } from './monitoring/config.mjs'

const read = file => parseEnv(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'))
const template = read('.env.mainnet.template')
const otherFiles = ['.env.testnet', '.env.testnet-e2e', '.env.beta', '.env.staging-old', '.env.testing', '.env.devnet']
const systemKeys = ['NEXT_PUBLIC_YAPPR_PROFILE_CONTRACT_ID', 'NEXT_PUBLIC_DPNS_CONTRACT_ID', 'NEXT_PUBLIC_TOKEN_HISTORY_CONTRACT_ID']
const memberKeys = APP_CONNECT_ENTRIES.map(entry => entry.envKey)
const idKeys = [...memberKeys, ...['APP_CONNECT_GROUP_ID', 'APP_CONNECT_GROUP_OWNER'].map(name => `NEXT_PUBLIC_${name}`)]
const storeAndBlogKeys = ['NEXT_PUBLIC_YAPPR_STOREFRONT_CONTRACT_ID', 'NEXT_PUBLIC_YAPPR_BLOG_CONTRACT_ID']
const plan = planAppConnectSet({
  makerId: bs58.encode(new Uint8Array(32).fill(100)), startNonce: 1n,
  generateId: (_owner, nonce) => bs58.encode(new Uint8Array(32).fill(100 + Number(nonce))),
})
const plannedEnv = parseEnv(appConnectEnvLines(plan).join('\n'))

function completeMainnet() {
  const env = { ...template, ...plannedEnv, NEXT_PUBLIC_MASTERNODE_VOTE_URL: 'https://vote.example.org/#/m/{contract}' }
  env.NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS = plannedEnv.NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS.split(',').map(id => `${id}:1`).join(',')
  return env
}

const optionalMemberKeys = memberKeys.slice(2)

/** {@link completeMainnet} before `keys` are registered: each explicitly blank, the rest pinned in registrar order. */
function partialMainnet(keys) {
  const env = completeMainnet()
  const blank = new Set(keys.map(key => env[key]))
  env.NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS = env.NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS.split(',').filter(pin => !blank.has(pin.split(':')[0])).join(',')
  for (const key of keys) env[key] = ''
  return env
}

function writeEnv(file, env) {
  writeFileSync(file, Object.entries(env).map(([key, value]) => `${key}=${value}`).join('\n'))
}

describe('mainnet release', () => {
  it('accepts the registrar mainnet release plan with explicit versions, refusing missing or reordered members', () => {
    const env = completeMainnet()
    expect(env.NEXT_PUBLIC_NETWORK).toBe('mainnet')
    expect(env.NEXT_PUBLIC_CONTRACT_TOPOLOGY).toBe('v22')
    expect(memberKeys).toHaveLength(6)
    for (const key of storeAndBlogKeys) expect(env[key], key).toBe('')
    expect(() => releaseConfig.assertReleaseConfig(env)).not.toThrow()
    // The release set registers no store and no blog: naming one is refused, on mainnet and on a fresh testnet set.
    for (const key of storeAndBlogKeys) {
      expect(() => releaseConfig.assertReleaseConfig({ ...env, [key]: bs58.encode(new Uint8Array(32).fill(121)) })).toThrow(`${key} must be explicitly empty`)
    }
    // Registrar output needs the explicit versions read back after registration.
    expect(() => releaseConfig.assertReleaseConfig({ ...env,
      NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS: plannedEnv.NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS })).toThrow('id:version pins')
    const members = env.NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS.split(',')
    expect(members.map(pin => pin.split(':')[0])).toEqual(plan.contracts.map(contract => contract.id))
    const v18 = read('.env.beta').NEXT_PUBLIC_YAPPR_CONTRACT_ID
    expect(() => releaseConfig.assertReleaseConfig({ ...env,
      NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS: [...members, `${v18}:1`].join(',') })).toThrow(`unexpected member ${v18}`)
    for (const [index, key] of memberKeys.entries()) {
      expect(() => releaseConfig.assertReleaseConfig({ ...env,
        NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS: members.filter((_, i) => i !== index).join(',') })).toThrow(`must pin ${key}`)
    }
    expect(() => releaseConfig.assertReleaseConfig({ ...env,
      NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS: members.toReversed().join(',') })).toThrow('registrar release order')
  })

  it('keeps every application id blank in the template and pins only verified system ids', () => {
    expect(Object.keys(template).sort()).toEqual(Object.keys(read('.env.testnet.template')).sort())
    for (const key of idKeys) expect(template[key], key).toBe('')
    expect(template.NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS).toBe('')
    expect(template.NEXT_PUBLIC_MASTERNODE_VOTE_URL).toBe('')
    for (const key of systemKeys) expect(template[key]).toBe(read('.env.testnet')[key])
    expect(() => releaseConfig.assertReleaseConfig(template)).toThrow('incomplete')
    expect(() => releaseConfig.assertReleaseConfig(completeMainnet())).not.toThrow()
  })

  it.each([...idKeys, ...systemKeys])('refuses missing or malformed %s', key => {
    for (const value of [undefined, '', 'placeholder', bs58.encode(new Uint8Array(31))]) {
      // An optional member left blank is "not registered yet": what is refused then is its pin.
      const expected = value === '' && optionalMemberKeys.includes(key) ? `unexpected member ${completeMainnet()[key]}` : key
      expect(() => releaseConfig.assertReleaseConfig({ ...completeMainnet(), [key]: value })).toThrow(expected)
    }
  })

  it('accepts a set still being registered: the anchor and social, then any of the other four, pinned in registrar order', () => {
    expect(optionalMemberKeys).toEqual(['YAPPR_BLOCKS', 'YAPPR_DM_V5', 'POLLR', 'YAPPR_PASSKEY_VAULT'].map(name => `NEXT_PUBLIC_${name}_CONTRACT_ID`))
    const full = completeMainnet()
    const subsets = [optionalMemberKeys, ...optionalMemberKeys.map(key => [key]), [optionalMemberKeys[0], optionalMemberKeys[2]], optionalMemberKeys.slice(1)]
    for (const blank of subsets) {
      const env = partialMainnet(blank)
      const pins = env.NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS.split(',')
      expect(pins.map(pin => pin.split(':')[0])).toEqual(memberKeys.filter(key => !blank.includes(key)).map(key => full[key]))
      expect(() => releaseConfig.assertReleaseConfig(env), blank.join()).not.toThrow()
      // Registrar order holds for the members that are there.
      expect(() => releaseConfig.assertReleaseConfig({ ...env, NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS: pins.toReversed().join(',') })).toThrow('registrar release order')
      // No pin for a member the build leaves blank, and none missing for one it names.
      expect(() => releaseConfig.assertReleaseConfig({ ...env, NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS: `${pins.join(',')},${full[blank[0]]}:1` }))
        .toThrow(`unexpected member ${full[blank[0]]}`)
      expect(() => releaseConfig.assertReleaseConfig({ ...env, NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS: full.NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS }))
        .toThrow(`unexpected member ${full[blank[0]]}`)
      expect(() => releaseConfig.assertReleaseConfig({ ...env, NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS: pins.slice(0, -1).join(',') })).toThrow('must pin')
      // Unset is not blank, and a blank member never excuses the store and blog rule or an id from another network.
      expect(() => releaseConfig.assertReleaseConfig({ ...env, [blank[0]]: undefined })).toThrow(`${blank[0]} must be a base58 identifier`)
      expect(() => releaseConfig.assertReleaseConfig({ ...env, NEXT_PUBLIC_YAPPR_BLOG_CONTRACT_ID: bs58.encode(new Uint8Array(32).fill(121)) })).toThrow('must be explicitly empty')
      expect(() => releaseConfig.assertReleaseConfig({ ...env, NEXT_PUBLIC_YAPPR_CONTRACT_ID: read('.env.testnet').NEXT_PUBLIC_YAPPR_CONTRACT_ID })).toThrow('NEXT_PUBLIC_YAPPR_CONTRACT_ID names a testnet/devnet')
    }
    // The anchor and social are the release: neither may be blank.
    for (const key of memberKeys.slice(0, 2)) {
      const env = partialMainnet([key])
      expect(() => releaseConfig.assertReleaseConfig(env)).toThrow(`${key} must be a base58 identifier`)
    }
  })

  it('snapshots a set still being registered from exactly the members it names', () => {
    const env = partialMainnet(optionalMemberKeys)
    const ids = snapshotContractIds([env], '', env.NEXT_PUBLIC_YAPPR_PROFILE_CONTRACT_ID, ['v20'])
    expect(ids).toEqual([env.NEXT_PUBLIC_APP_CONNECT_APP_ID, env.NEXT_PUBLIC_YAPPR_CONTRACT_ID, ...systemKeys.map(key => template[key])].sort())
    const snapshot = { network: 'mainnet', contracts: Object.fromEntries(ids.map(id => [id, { version: 1, bytes: 'fixture' }])) }
    expect(() => releaseConfig.assertSnapshotPins(snapshot, env)).not.toThrow()
    // A snapshot taken for more members, or fewer, than the build pins is not this build's.
    const blocks = completeMainnet().NEXT_PUBLIC_YAPPR_BLOCKS_CONTRACT_ID
    expect(() => releaseConfig.assertSnapshotPins({ ...snapshot, contracts: { ...snapshot.contracts, [blocks]: { version: 1, bytes: 'fixture' } } }, env)).toThrow('exact contract pins')
    expect(() => releaseConfig.assertSnapshotPins(snapshot, partialMainnet(optionalMemberKeys.slice(1)))).toThrow('exact contract pins')
  })

  it.each(otherFiles)('rejects every non-system id from %s in every mainnet registration slot', file => {
    const ids = Object.values(read(file)).flatMap(value => value.split(',').map(part => part.split(':')[0]))
      .filter(value => { try { return bs58.decode(value).length === 32 } catch { return false } })
    expect(ids.length).toBeGreaterThan(0)
    for (const id of new Set(ids)) {
      for (const key of idKeys) {
        expect(() => releaseConfig.assertReleaseConfig({ ...completeMainnet(), [key]: id })).toThrow(key)
      }
    }
  })

  it('rejects legacy testnet ids still used as runtime defaults', () => {
    const source = readFileSync(new URL('../lib/constants.ts', import.meta.url), 'utf8')
    for (const [, id] of source.matchAll(/['"]([1-9A-HJ-NP-Za-km-z]{32,44})['"]/g)) {
      expect(() => releaseConfig.assertReleaseConfig({ ...completeMainnet(), NEXT_PUBLIC_YAPPR_CONTRACT_ID: id })).toThrow('NEXT_PUBLIC_YAPPR_CONTRACT_ID')
    }
  })

  it.each(['/staging', '/testing', '/devnet'])('refuses the existing deployment path %s', path => {
    expect(() => releaseConfig.assertReleaseConfig({ ...completeMainnet(), BASE_PATH: path })).toThrow('BASE_PATH')
  })

  it('allows shared system ids only in their verified roles', () => {
    for (const key of systemKeys) {
      expect(() => releaseConfig.assertReleaseConfig({ ...completeMainnet(), [key]: completeMainnet().NEXT_PUBLIC_YAPPR_CONTRACT_ID })).toThrow('verified mainnet system id')
      expect(() => releaseConfig.assertReleaseConfig({ ...completeMainnet(), NEXT_PUBLIC_APP_CONNECT_GROUP_OWNER: template[key] })).toThrow('system id')
    }
  })

  it.each(['testnet', 'devnet', ''])('requires the mainnet target to load NETWORK=mainnet, rejecting %s', network => {
    const dir = mkdtempSync(join(tmpdir(), 'yappr-mainnet-network-'))
    try {
      const file = join(dir, 'pins.env')
      writeEnv(file, { ...completeMainnet(), NEXT_PUBLIC_NETWORK: network })
      expect(() => releaseConfig.loadReleaseEnv(file, {}, null, 'mainnet')).toThrow('NEXT_PUBLIC_NETWORK=mainnet')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it.each(['NEXT_PUBLIC_CONTRACT_TOPOLOGY', 'NEXT_PUBLIC_BLOG_TOPOLOGY', 'NEXT_PUBLIC_STOREFRONT_TOPOLOGY',
    'NEXT_PUBLIC_POLLR_TOPOLOGY', 'NEXT_PUBLIC_DM_TOPOLOGY', 'NEXT_PUBLIC_PROFILE_TOPOLOGY',
    'NEXT_PUBLIC_LOGIN_PROTOCOL', 'NEXT_PUBLIC_FEATURE_STORE', 'NEXT_PUBLIC_FEATURE_BLOG', 'NEXT_PUBLIC_FEATURE_CREDIT_TIPS',
    'NEXT_PUBLIC_APP_CONNECT_CARRIER', 'STORAGE_EPOCH'])(
    'requires the release policy for %s', key => {
      expect(() => releaseConfig.assertReleaseConfig({ ...completeMainnet(), [key]: 'wrong' })).toThrow(key)
    })

  it('pins exactly the eight release members with explicit versions', () => {
    const env = completeMainnet()
    const entries = env.NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS.split(',')
    for (const pins of ['', entries.slice(1).join(','), [...entries, entries[0]].join(','),
      [...entries, `${env.NEXT_PUBLIC_YAPPR_PROFILE_CONTRACT_ID}:1`].join(','),
      env.NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS.replace(':1', ':0')]) {
      expect(() => releaseConfig.assertReleaseConfig({ ...env, NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS: pins })).toThrow('GROUP_MEMBERS')
    }
    env[memberKeys[1]] = env[memberKeys[0]]
    expect(() => releaseConfig.assertReleaseConfig(env)).toThrow('distinct')
  })

  it.each(['', undefined, 'http://vote.example.org', 'https://example.org/evovote-testnet/#/m/{contract}',
    'https://example.org/evovote-%74estnet/', 'https://devnet.example.org/', 'https://user:pass@example.org/', 'not a URL'])(
    'refuses an absent, unsafe or non-mainnet vote URL (%s)', url => {
      expect(() => releaseConfig.assertReleaseConfig({ ...completeMainnet(), NEXT_PUBLIC_MASTERNODE_VOTE_URL: url })).toThrow('NEXT_PUBLIC_MASTERNODE_VOTE_URL')
    })

  it('snapshots mainnet from its own pins and checks the exact network, membership and versions', () => {
    const env = completeMainnet()
    expect(snapshotEnvFiles('mainnet')).toEqual(['.env.mainnet'])
    const ids = snapshotContractIds([{ ...env, NEXT_PUBLIC_SOCIAL_V18_CONTRACT_ID: read('.env.beta').NEXT_PUBLIC_YAPPR_CONTRACT_ID }],
      '', env.NEXT_PUBLIC_YAPPR_PROFILE_CONTRACT_ID, ['v20'])
    expect(ids).toEqual([...plan.contracts.map(contract => contract.id), ...systemKeys.map(key => template[key])].sort())
    const snapshot = { network: 'mainnet', contracts: Object.fromEntries(ids.map(id => [id, { version: 1, bytes: 'fixture' }])) }
    expect(() => releaseConfig.assertSnapshotPins(snapshot, env)).not.toThrow()
    expect(() => releaseConfig.assertSnapshotPins({ ...snapshot, network: 'testnet' }, env)).toThrow('exact contract pins')
    const social = env.NEXT_PUBLIC_YAPPR_CONTRACT_ID
    snapshot.contracts[social].version = 2
    expect(() => releaseConfig.assertSnapshotPins(snapshot, env)).toThrow('exact contract pins')
    delete snapshot.contracts[social]
    expect(() => releaseConfig.assertSnapshotPins(snapshot, env)).toThrow('exact contract pins')
  })

  it('the snapshot\'s group check passes only while the group on chain holds exactly the pinned members', async () => {
    const env = partialMainnet(optionalMemberKeys)
    const full = completeMainnet()
    const metadata = { timeMs: Date.now(), protocolVersion: 15 }
    const group = onChain => ({ contractGroups: {
      infoWithProof: async () => ({ metadata, data: { ownerId: env.NEXT_PUBLIC_APP_CONNECT_GROUP_OWNER, adminIds: [], free() {} } }),
      membersWithProof: async ({ kind }) => ({ metadata, data: { kind, [kind]: kind === 'contracts' ? onChain : [] } }),
    } })
    const registered = [env.NEXT_PUBLIC_APP_CONNECT_APP_ID, env.NEXT_PUBLIC_YAPPR_CONTRACT_ID]
    await expect(checkAppConnectGroup(group(registered), env, thresholds({}))).resolves.toContain('2 exact pinned members')
    // A member registered after the pins were written: the app would refuse new sign-ins, so the snapshot refuses first.
    await expect(checkAppConnectGroup(group([...registered, full.NEXT_PUBLIC_YAPPR_BLOCKS_CONTRACT_ID]), env, thresholds({})))
      .rejects.toThrow(`unexpected-members: [{"kind":"contract","contractId":"${full.NEXT_PUBLIC_YAPPR_BLOCKS_CONTRACT_ID}"}]`)
    // A pin for a member the group does not hold yet.
    await expect(checkAppConnectGroup(group(registered), partialMainnet(optionalMemberKeys.slice(1)), thresholds({}))).rejects.toThrow('missing-members')
    const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    expect(scripts['contracts:snapshot']).toBe('node scripts/snapshot-contracts.mjs')
    const script = readFileSync(new URL('./snapshot-contracts.mjs', import.meta.url), 'utf8')
    expect(script.indexOf('checkAppConnectGroup(sdk, envs[0]')).toBeGreaterThan(-1)
    expect(script.indexOf('checkAppConnectGroup(sdk, envs[0]')).toBeLessThan(script.indexOf('writeFileSync(outPath'))
  })

  it('next.config.js refuses a mainnet release build without a snapshot matching its pins', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yappr-mainnet-config-'))
    try {
      mkdirSync(join(dir, 'scripts'))
      for (const file of ['release-config.cjs', 'app-connect-entries.cjs', 'sdk-wasm-asset.cjs']) {
        copyFileSync(new URL(file, import.meta.url), join(dir, 'scripts', file))
      }
      copyFileSync(new URL('../next.config.js', import.meta.url), join(dir, 'next.config.js'))
      mkdirSync(join(dir, 'lib/contracts/bundled'), { recursive: true })
      copyFileSync(new URL('../lib/constants.ts', import.meta.url), join(dir, 'lib/constants.ts'))
      for (const file of otherFiles) copyFileSync(new URL(`../${file}`, import.meta.url), join(dir, file))
      mkdirSync(join(dir, 'node_modules/next'), { recursive: true })
      symlinkSync(fileURLToPath(new URL('../node_modules/bs58', import.meta.url)), join(dir, 'node_modules/bs58'), 'dir')
      writeFileSync(join(dir, 'node_modules/next/constants.js'), "exports.PHASE_PRODUCTION_BUILD = 'phase-production-build'")
      mkdirSync(join(dir, 'node_modules/@dashevo/wasm-sdk/dist/raw'), { recursive: true })
      writeFileSync(join(dir, 'node_modules/@dashevo/wasm-sdk/dist/raw/wasm_sdk_bg.wasm'), 'wasm')
      const env = completeMainnet()
      const load = () => spawnSync(process.execPath, ['-e', "require('./next.config.js')('phase-production-build')"], {
        cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, ...env },
      })
      const snapshotFile = join(dir, 'lib/contracts/bundled/mainnet.json')
      const ids = snapshotContractIds([env], '', env.NEXT_PUBLIC_YAPPR_PROFILE_CONTRACT_ID, ['v20'])
      const snapshot = { network: 'mainnet', contracts: Object.fromEntries(ids.map(id => [id, { version: 1, bytes: 'fixture' }])) }

      const missing = load()
      expect(missing.status).not.toBe(0)
      expect(missing.stderr).toContain('needs lib/contracts/bundled/mainnet.json')

      writeFileSync(snapshotFile, JSON.stringify({ ...snapshot, contracts: { ...snapshot.contracts,
        [env.NEXT_PUBLIC_YAPPR_CONTRACT_ID]: { version: 2, bytes: 'fixture' } } }))
      const mismatched = load()
      expect(mismatched.status).not.toBe(0)
      expect(mismatched.stderr).toContain('exact contract pins')

      writeFileSync(snapshotFile, JSON.stringify(snapshot))
      const matching = load()
      expect(matching.status, matching.stderr).toBe(0)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('builds from an explicit mainnet env path, ignores ambient pins, and refuses bad input before Next', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yappr-mainnet-cli-'))
    try {
      mkdirSync(join(dir, 'scripts'))
      for (const file of ['build-release.mjs', 'release-config.cjs', 'app-connect-entries.cjs', 'write-static-404.mjs']) {
        copyFileSync(new URL(file, import.meta.url), join(dir, 'scripts', file))
      }
      mkdirSync(join(dir, 'lib'))
      copyFileSync(new URL('../lib/constants.ts', import.meta.url), join(dir, 'lib/constants.ts'))
      for (const file of otherFiles) copyFileSync(new URL(`../${file}`, import.meta.url), join(dir, file))
      mkdirSync(join(dir, 'node_modules/next/dist/bin'), { recursive: true })
      symlinkSync(fileURLToPath(new URL('../node_modules/bs58', import.meta.url)), join(dir, 'node_modules/bs58'), 'dir')
      writeFileSync(join(dir, 'node_modules/next/dist/bin/next'), `
        const fs = require('node:fs');
        fs.mkdirSync('out', { recursive: true });
        fs.writeFileSync('out/effective-env.json', JSON.stringify(process.env));
      `)
      const file = join(dir, 'mainnet-pins.env')
      const run = args => spawnSync(process.execPath, [join(dir, 'scripts/build-release.mjs'), ...args], {
        cwd: dir, encoding: 'utf8', env: { ...process.env, NEXT_PUBLIC_NETWORK: 'testnet',
          NEXT_PUBLIC_APP_CONNECT_CARRIER: 'both', NETWORK: 'devnet', YAPPR_QA_BUILD: 'beta' },
      })
      writeEnv(file, completeMainnet())
      const good = run(['--mainnet', file])
      expect(good.status, good.stderr).toBe(0)
      const emitted = JSON.parse(readFileSync(join(dir, 'out/effective-env.json'), 'utf8'))
      expect(emitted.NEXT_PUBLIC_NETWORK).toBe('mainnet')
      expect(emitted.NETWORK).toBe('mainnet')
      expect(emitted.NEXT_PUBLIC_APP_CONNECT_CARRIER).toBe('dashpay')
      expect(emitted.YAPPR_QA_BUILD).toBeUndefined()
      rmSync(join(dir, 'out'), { recursive: true })
      for (const bad of [template, { ...completeMainnet(), NEXT_PUBLIC_YAPPR_CONTRACT_ID: read('.env.testnet').NEXT_PUBLIC_YAPPR_CONTRACT_ID },
        { ...completeMainnet(), NEXT_PUBLIC_MASTERNODE_VOTE_URL: read('.env.testnet').NEXT_PUBLIC_MASTERNODE_VOTE_URL }]) {
        writeEnv(file, bad)
        expect(run(['--mainnet', file]).status).toBe(1)
        expect(existsSync(join(dir, 'out'))).toBe(false)
      }
      writeEnv(join(dir, '.env.mainnet'), completeMainnet())
      expect(run(['--mainnet']).status).toBe(0)
      writeEnv(join(dir, '.env.testnet'), completeMainnet())
      expect(run([]).stderr).toContain('NEXT_PUBLIC_NETWORK=testnet')
      expect(run(['--mainnet', file, 'extra']).stderr).toContain('Usage:')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('the IPFS publisher builds the mainnet release by default and never republishes a stale build, and rebuilds when its build script changes', () => {
    const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    const entrypoint = readFileSync(new URL('../ipfs/entrypoint.sh', import.meta.url), 'utf8')
    const compose = readFileSync(new URL('../ipfs/docker-compose.yml', import.meta.url), 'utf8')
    expect(entrypoint).toContain('BUILD_SCRIPT="${BUILD_SCRIPT:-build:mainnet}"')
    expect(compose).toMatch(/^ {6}BUILD_SCRIPT: "\$\{BUILD_SCRIPT:-build:mainnet\}"$/m)
    expect(scripts['build:mainnet']).toBeDefined()
    const steps = ['rm -rf "${REPO_DIR:?}/$BUILD_DIR_REL" || return 1', 'npm ci --loglevel=warn || return 1',
      'npm run "$BUILD_SCRIPT" --loglevel=warn || return 1', 'if build_project; then', 'publish_to_ipfs\n', 'save_build "$CURRENT_BUILD"']
    const positions = steps.map(step => entrypoint.lastIndexOf(step))
    expect(positions.every(position => position > -1), JSON.stringify(positions)).toBe(true)
    expect(positions).toEqual([...positions].sort((a, b) => a - b))
    expect(entrypoint).not.toMatch(/npm run build\b/)
    expect(entrypoint).toContain('CURRENT_BUILD="$CURRENT_COMMIT $BUILD_SCRIPT"')
  })
})
