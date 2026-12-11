// Runs asc-testflight.mjs as a subprocess with fetch stubbed (test-support/asc-fetch-stub.mjs), so
// the App Store Connect steps run without reaching App Store Connect.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./asc-testflight.mjs', import.meta.url));
const STUB = pathToFileURL(fileURLToPath(new URL('./test-support/asc-fetch-stub.mjs', import.meta.url))).href;

let keyDir;
before(() => {
  keyDir = mkdtempSync(join(tmpdir(), 'asc-key-'));
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  writeFileSync(join(keyDir, 'AuthKey.p8'), privateKey.export({ type: 'pkcs8', format: 'pem' }));
});
after(() => rmSync(keyDir, { recursive: true, force: true }));

function run(mode, routes, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'asc-run-'));
  try {
    const scenario = join(dir, 'scenario.json');
    const log = join(dir, 'calls.jsonl');
    writeFileSync(scenario, JSON.stringify({ routes }));
    writeFileSync(log, '');
    const result = spawnSync(process.execPath, ['--import', STUB, SCRIPT, mode], {
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        PATH: process.env.PATH,
        ASC_KEY_PATH: join(keyDir, 'AuthKey.p8'),
        ASC_KEY_ID: 'KEY123',
        ASC_ISSUER_ID: 'issuer-1',
        BUNDLE_ID: 'pr.yap.app.beta',
        ASC_MOCK_SCENARIO: scenario,
        ASC_MOCK_LOG: log,
        ...env,
      },
    });
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const matching = (method, path) => calls.filter((c) => c.method === method && path.test(c.path));
    return { code: result.status, out: result.stdout, err: result.stderr, calls, matching };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ok = (body) => ({ status: 200, body });
const status = (code, detail = 'mock') => ({ status: code, body: { errors: [{ title: 'Error', detail }] } });
const route = (method, path, ...responses) => ({ method, path, responses });

const APP = { id: 'app1', attributes: { name: 'Yappr Beta', bundleId: 'pr.yap.app.beta', sku: 'yappr-beta' } };
const build = (processingState, extra = {}) => ({
  id: 'b1',
  attributes: { version: '7', processingState, usesNonExemptEncryption: null, ...extra },
});
const group = (attributes = {}) => ({
  id: 'g1',
  attributes: { name: 'Yappr Internal', isInternalGroup: true, hasAccessToAllBuilds: false, ...attributes },
});
const declaration = (id, attributes = {}) => ({
  id,
  attributes: {
    containsProprietaryCryptography: false,
    containsThirdPartyCryptography: true,
    appEncryptionDeclarationState: 'APPROVED',
    availableOnFrenchStore: false,
    exempt: false,
    ...attributes,
  },
});

const POST_ENV = { APP_VERSION: '1.0.0', BUILD_NUMBER: '7' };
const BUILD_LOOKUP = '^/v1/builds\\?filter';
const ADD_BUILD = '^/v1/betaGroups/g1/relationships/builds$';

// A valid build, no attached declaration, no declarations on the app and an existing internal group;
// routes passed in come first, so they override these.
function post(overrides = [], env = {}) {
  return run('post', [
    ...overrides,
    route('GET', '^/v1/apps\\?filter', ok({ data: [APP] })),
    route('GET', BUILD_LOOKUP, ok({ data: [build('VALID')] })),
    route('GET', '^/v1/builds/b1/appEncryptionDeclaration$', status(404)),
    route('GET', '^/v1/apps/app1/appEncryptionDeclarations', ok({ data: [] })),
    route('GET', '^/v1/apps/app1/betaGroups', ok({ data: [group()] })),
    route('GET', '^/v1/builds/b1/buildBetaDetail$', ok({ data: { attributes: { internalBuildState: 'READY_FOR_BETA_TESTING' } } })),
    route('POST', ADD_BUILD, { status: 204 }),
  ], { ...POST_ENV, ...env });
}

describe('post: processing poll', () => {
  it('waits while the build is missing, then processing, until it is VALID', () => {
    const r = post([route('GET', BUILD_LOOKUP, ok({ data: [] }), ok({ data: [build('PROCESSING')] }), ok({ data: [build('VALID')] }))]);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.matching('GET', new RegExp(BUILD_LOOKUP)).length, 3);
    assert.match(r.out, /processingState: `VALID`/);
    assert.match(r.err, /not visible yet[\s\S]*PROCESSING[\s\S]*VALID/);
  });

  it('retries rate limits, server errors and timeouts', () => {
    const r = post([route('GET', BUILD_LOOKUP, status(429), status(503), { error: 'TimeoutError' }, ok({ data: [build('VALID')] }))]);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.matching('GET', new RegExp(BUILD_LOOKUP)).length, 4);
    assert.match(r.err, /\(429\); retrying[\s\S]*\(503\); retrying[\s\S]*\(TimeoutError\); retrying/);
  });

  it('fails at once on a permanent error', () => {
    const r = post([route('GET', BUILD_LOOKUP, status(401, 'bad token'))]);
    assert.equal(r.code, 1);
    assert.equal(r.matching('GET', new RegExp(BUILD_LOOKUP)).length, 1);
    assert.match(r.out, /\*\*FAILED:\*\* GET \/v1\/builds → 401 Error: bad token/);
    assert.equal(r.matching('POST', /./).length, 0);
  });

  it('fails when the build is still processing at the deadline', () => {
    const r = post([route('GET', BUILD_LOOKUP, ok({ data: [build('PROCESSING')] }))], { PROCESSING_TIMEOUT_MINUTES: '2' });
    assert.equal(r.code, 1);
    assert.match(r.out, /\*\*FAILED:\*\* Build 1\.0\.0 \(7\) still PROCESSING after the timeout/);
  });

  it('fails a build that finished processing as INVALID, without touching it', () => {
    const r = post([route('GET', BUILD_LOOKUP, ok({ data: [build('INVALID')] }))]);
    assert.equal(r.code, 1);
    assert.match(r.out, /\*\*FAILED:\*\* the build finished processing as INVALID/);
    assert.equal(r.calls.filter((c) => c.method !== 'GET').length, 0);
  });
});

describe('post: export compliance', () => {
  const PATCH_BUILD = /^\/v1\/builds\/b1$/;

  it('attaches nothing when Info.plist already answers NO', () => {
    const r = post([route('GET', BUILD_LOOKUP, ok({ data: [build('VALID', { usesNonExemptEncryption: false })] }))]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /ITSAppUsesNonExemptEncryption = NO/);
    assert.equal(r.matching('GET', /appEncryptionDeclaration/).length, 0);
    assert.equal(r.matching('PATCH', PATCH_BUILD).length, 0);
  });

  it('keeps a declaration the build already has', () => {
    const r = post([route('GET', '^/v1/builds/b1/appEncryptionDeclaration$', ok({ data: declaration('d9') }))]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Declaration: `d9 \(APPROVED, already attached\)`/);
    assert.equal(r.matching('GET', /appEncryptionDeclarations/).length, 0);
    assert.equal(r.matching('PATCH', PATCH_BUILD).length, 0);
  });

  it('lists the manual steps when the attached declaration is not approved yet', () => {
    const r = post([route('GET', '^/v1/builds/b1/appEncryptionDeclaration$', ok({ data: declaration('d9', { appEncryptionDeclarationState: 'IN_REVIEW' }) }))]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /not approved yet[\s\S]*Missing Compliance/);
    assert.equal(r.matching('PATCH', PATCH_BUILD).length, 0);
  });

  it('attaches the one approved standard-algorithm declaration', () => {
    const r = post([
      route('GET', '^/v1/apps/app1/appEncryptionDeclarations', ok({
        data: [
          declaration('exempt', { exempt: true }),
          declaration('proprietary', { containsProprietaryCryptography: true }),
          declaration('no-third-party', { containsThirdPartyCryptography: false }),
          declaration('rejected', { appEncryptionDeclarationState: 'REJECTED', availableOnFrenchStore: true }),
          declaration('d1'),
        ],
      })),
      route('PATCH', PATCH_BUILD.source, ok({})),
    ]);
    assert.equal(r.code, 0, r.out);
    const [patch] = r.matching('PATCH', PATCH_BUILD);
    assert.deepEqual(patch.body.data.relationships.appEncryptionDeclaration.data, { type: 'appEncryptionDeclarations', id: 'd1' });
    assert.equal(patch.body.data.attributes.usesNonExemptEncryption, true);
    assert.match(r.out, /Declaration: `d1 \(APPROVED, attached\)`/);
    assert.match(r.out, /French store: false/);
  });

  it('follows pagination when listing declarations', () => {
    const r = post([
      route('GET', '^/v1/apps/app1/appEncryptionDeclarations\\?cursor=2', ok({ data: [declaration('d2')] })),
      route('GET', '^/v1/apps/app1/appEncryptionDeclarations', ok({
        data: [declaration('exempt', { exempt: true })],
        links: { next: 'https://api.appstoreconnect.apple.com/v1/apps/app1/appEncryptionDeclarations?cursor=2' },
      })),
      route('PATCH', PATCH_BUILD.source, ok({})),
    ]);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.matching('PATCH', PATCH_BUILD)[0].body.data.relationships.appEncryptionDeclaration.data.id, 'd2');
  });

  for (const [name, french] of [['disagree on', [true, false]], ['omit', [undefined]]]) {
    it(`leaves the owner the manual steps when approved declarations ${name} the French-store answer`, () => {
      const r = post([
        route('GET', '^/v1/apps/app1/appEncryptionDeclarations', ok({
          data: french.map((answer, i) => declaration(`d${i}`, { availableOnFrenchStore: answer })),
        })),
      ]);
      assert.equal(r.code, 0, r.out);
      assert.equal(r.matching('PATCH', PATCH_BUILD).length, 0);
      assert.match(r.out, /disagree on, or omit, the French-store answer/);
      assert.match(r.out, /Manage \(Missing Compliance\)/);
    });
  }

  it('leaves the owner the manual steps when no declaration matches', () => {
    const r = post();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /No approved non-exempt declaration/);
    assert.equal(r.matching('PATCH', PATCH_BUILD).length, 0);
  });

  it('lists the manual steps when the key cannot list declarations (403)', () => {
    const r = post([route('GET', '^/v1/apps/app1/appEncryptionDeclarations', status(403))]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /can't list declarations with this key \(403\)/);
    assert.match(r.out, /Manage \(Missing Compliance\)/);
    assert.equal(r.matching('PATCH', PATCH_BUILD).length, 0);
  });
});

describe('post: What to Test', () => {
  it('creates the en-US localization when there is none', () => {
    const r = post([
      route('GET', '^/v1/builds/b1/betaBuildLocalizations$', ok({ data: [] })),
      route('POST', '^/v1/betaBuildLocalizations$', ok({})),
    ], { WHAT_TO_TEST: 'Try the feed.' });
    assert.equal(r.code, 0, r.out);
    const [create] = r.matching('POST', /^\/v1\/betaBuildLocalizations$/);
    assert.deepEqual(create.body.data.attributes, { locale: 'en-US', whatsNew: 'Try the feed.' });
  });

  it('updates the existing en-US localization', () => {
    const r = post([
      route('GET', '^/v1/builds/b1/betaBuildLocalizations$', ok({ data: [{ id: 'l1', attributes: { locale: 'en-US' } }] })),
      route('PATCH', '^/v1/betaBuildLocalizations/l1$', ok({})),
    ], { WHAT_TO_TEST: 'Try the feed.' });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.matching('PATCH', /^\/v1\/betaBuildLocalizations\/l1$/)[0].body.data.attributes.whatsNew, 'Try the feed.');
    assert.equal(r.matching('POST', /^\/v1\/betaBuildLocalizations$/).length, 0);
  });
});

describe('post: internal group', () => {
  const ADD = new RegExp(ADD_BUILD);

  it('adds the build to the existing internal group', () => {
    const r = post();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Group: `Yappr Internal \(g1\)`/);
    assert.deepEqual(r.matching('POST', ADD)[0].body, { data: [{ type: 'builds', id: 'b1' }] });
    assert.equal(r.matching('POST', /^\/v1\/betaGroups$/).length, 0);
    assert.match(r.out, /Build in group: `yes`/);
  });

  it('creates a missing internal group, then adds the build', () => {
    const r = post([
      route('GET', '^/v1/apps/app1/betaGroups', ok({ data: [group({ name: 'Other', isInternalGroup: false })] })),
      route('POST', '^/v1/betaGroups$', ok({ data: { ...group(), id: 'g1' } })),
    ]);
    assert.equal(r.code, 0, r.out);
    const [create] = r.matching('POST', /^\/v1\/betaGroups$/);
    assert.deepEqual(create.body.data.attributes, { name: 'Yappr Internal', isInternalGroup: true, hasAccessToAllBuilds: false });
    assert.deepEqual(create.body.data.relationships.app.data, { type: 'apps', id: 'app1' });
    assert.match(r.out, /Yappr Internal \(created, g1\)/);
    assert.equal(r.matching('POST', ADD).length, 1);
  });

  it('refuses an external group with the internal group\'s name', () => {
    const r = post([route('GET', '^/v1/apps/app1/betaGroups', ok({ data: [group({ isInternalGroup: false })] }))]);
    assert.equal(r.code, 1);
    assert.match(r.out, /Beta group "Yappr Internal" exists but is external/);
    assert.equal(r.matching('POST', /^\/v1\/betaGroups/).length, 0);
  });

  it('does not add the build to a group that gets every build', () => {
    const r = post([route('GET', '^/v1/apps/app1/betaGroups', ok({ data: [group({ hasAccessToAllBuilds: true })] }))]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /the group gets every build/);
    assert.equal(r.matching('POST', ADD).length, 0);
  });

  for (const state of ['MISSING_EXPORT_COMPLIANCE', 'IN_EXPORT_COMPLIANCE_REVIEW']) {
    it(`reports a build in ${state} instead of adding it`, () => {
      const r = post([route('GET', '^/v1/builds/b1/buildBetaDetail$', ok({ data: { attributes: { internalBuildState: state } } }))]);
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, new RegExp(`pending export compliance \\(${state}\\)`));
      assert.equal(r.matching('POST', ADD).length, 0);
    });
  }

  it('fails when adding the build fails', () => {
    const r = post([route('POST', ADD_BUILD, status(500, 'boom'))]);
    assert.equal(r.code, 1);
    assert.match(r.out, /\*\*FAILED:\*\* POST \/v1\/betaGroups\/g1\/relationships\/builds → 500 Error: boom/);
  });
});

describe('post: denylist', () => {
  const env = { SIGNING_NAME_DENYLIST: ' Acme Corp , Initech ' };

  it('withholds fetched values that contain a denylisted name', () => {
    const r = post([route('GET', '^/v1/apps\\?filter', ok({ data: [{ ...APP, attributes: { ...APP.attributes, name: 'Yappr by ACME CORP' } }] }))], env);
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.out, /acme/i);
    assert.match(r.out, /App contains a denylisted name \(value withheld\)/);
    assert.match(r.out, /Denylist: 2 names checked/);
  });

  it('withholds an error message that contains a denylisted name', () => {
    const r = post([route('GET', BUILD_LOOKUP, status(401, 'key belongs to Initech'))], env);
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.out, /initech/i);
    assert.match(r.out, /an App Store Connect error mentioned a denylisted name \(withheld\)/);
  });

  it('prints values that contain no denylisted name', () => {
    const r = post([], env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /App: `Yappr Beta`/);
  });
});
