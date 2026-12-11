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

const USER = {
  id: 'u1',
  attributes: { username: 'dev@example.com', firstName: 'Dev', lastName: 'One', roles: ['DEVELOPER'], allAppsVisible: false },
};
const HOLDER = {
  id: 'u2',
  attributes: { username: 'owner@example.com', firstName: 'Own', lastName: 'Er', roles: ['ACCOUNT_HOLDER'], allAppsVisible: false },
};
const tester = (id, email) => ({ id, attributes: { email, inviteType: 'EMAIL', state: 'INVITED' } });
const user = (base, attributes) => ({ ...base, attributes: { ...base.attributes, ...attributes } });
const GROUP_TESTERS = '^/v1/betaGroups/g1/betaTesters';
const CREATE_TESTER = /^\/v1\/betaTesters$/;
const LINK_TESTER = /^\/v1\/betaGroups\/g1\/relationships\/betaTesters$/;
const INVITE = /^\/v1\/betaTesterInvitations$/;
const VISIBLE_APPS = /^\/v1\/users\/u\d\/visibleApps/;

// An installable build already in the internal group; the users, group testers, visible apps and
// tester records come from the routes passed in.
function distribute(overrides = [], env = {}) {
  return run('distribute', [
    ...overrides,
    route('GET', '^/v1/apps\\?filter', ok({ data: [APP] })),
    route('GET', BUILD_LOOKUP, ok({ data: [build('VALID', { expired: false })] })),
    route('GET', '^/v1/builds/b1/preReleaseVersion$', ok({ data: { attributes: { version: '1.0.0' } } })),
    route('GET', '^/v1/builds/b1/buildBetaDetail$', ok({ data: { attributes: { internalBuildState: 'IN_BETA_TESTING' } } })),
    route('GET', '^/v1/apps/app1/betaGroups', ok({ data: [group()] })),
    route('GET', '^/v1/betaGroups/g1/builds', ok({ data: [{ id: 'b1' }] })),
    route('GET', '^/v1/users/u\\d/visibleApps', ok({ data: [{ id: 'other-app' }, { id: 'app1' }] })),
    route('GET', '^/v1/betaTesters\\?filter', ok({ data: [] })),
    route('POST', LINK_TESTER.source, { status: 204 }),
    route('POST', CREATE_TESTER.source, ok({ data: tester('t1', 'x') })),
    route('POST', INVITE.source, ok({})),
  ], { BUILD_NUMBER: '7', ...env });
}

const writes = (r) => r.calls.filter((c) => c.method === 'POST');

describe('distribute: a named tester', () => {
  const env = { TESTER_EMAIL: ' Dev@Example.com ' };
  const lookup = (...users) => route('GET', '^/v1/users\\?filter\\[username\\]=dev@example\\.com', ok({ data: users }));
  const inGroup = tester('t1', 'Dev@example.com');

  it('invites a tester who is already in the group without checking app access', () => {
    const r = distribute([lookup(USER), route('GET', GROUP_TESTERS, ok({ data: [inGroup] }))], env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Tester de\*\*\*@example\.com: `already in the group`/);
    assert.equal(r.matching('GET', VISIBLE_APPS).length, 0);
    assert.deepEqual(writes(r).map((c) => c.path), ['/v1/betaTesterInvitations']);
    assert.equal(r.matching('POST', INVITE)[0].body.data.relationships.betaTester.data.id, 't1');
  });

  it('links the tester record this app already has', () => {
    const r = distribute([
      lookup(USER),
      route('GET', GROUP_TESTERS, ok({ data: [] }), ok({ data: [inGroup] })),
      route('GET', '^/v1/betaTesters\\?filter\\[email\\]=dev@example\\.com&filter\\[apps\\]=app1', ok({ data: [tester('t1', 'dev@example.com')] })),
    ], env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /2 specific apps, including Yappr Beta/);
    assert.deepEqual(r.matching('POST', LINK_TESTER)[0].body, { data: [{ type: 'betaTesters', id: 't1' }] });
    assert.equal(r.matching('POST', CREATE_TESTER).length, 0);
    assert.match(r.out, /added to the group \(existing tester record\)/);
    assert.equal(r.matching('POST', INVITE).length, 1);
  });

  it('creates a tester record in the group when the app has none', () => {
    const r = distribute([lookup(user(USER, { allAppsVisible: true })), route('GET', GROUP_TESTERS, ok({ data: [] }), ok({ data: [inGroup] }))], env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /app access: `all apps`/);
    assert.equal(r.matching('GET', VISIBLE_APPS).length, 0);
    const [create] = r.matching('POST', CREATE_TESTER);
    assert.deepEqual(create.body.data.attributes, { email: 'dev@example.com', firstName: 'Dev', lastName: 'One' });
    assert.deepEqual(create.body.data.relationships.betaGroups.data, [{ type: 'betaGroups', id: 'g1' }]);
    assert.match(r.out, /Tester de\*\*\*@example\.com: `added to the group`/);
  });

  it('refuses a user who cannot see the app', () => {
    const r = distribute([
      lookup(USER),
      route('GET', GROUP_TESTERS, ok({ data: [] })),
      route('GET', '^/v1/users/u1/visibleApps', ok({ data: [{ id: 'other-app' }] })),
    ], env);
    assert.equal(r.code, 1);
    assert.match(r.out, /1 specific apps, not including Yappr Beta/);
    assert.match(r.out, /can't see Yappr Beta, so Apple refuses it/);
    assert.equal(writes(r).length, 0);
  });

  it('asks for a manual check when the key cannot read the user\'s apps (403)', () => {
    const r = distribute([lookup(USER), route('GET', GROUP_TESTERS, ok({ data: [] })), route('GET', '^/v1/users/u1/visibleApps', status(403))], env);
    assert.equal(r.code, 1);
    assert.match(r.out, /has access to specific apps only, and this key can't read which \(403\)/);
    assert.equal(writes(r).length, 0);
  });

  it('accepts a 409 when the group lists the tester afterwards', () => {
    const r = distribute([
      lookup(USER),
      route('GET', GROUP_TESTERS, ok({ data: [] }), ok({ data: [inGroup] })),
      route('POST', CREATE_TESTER.source, status(409, 'Tester(s) cannot be assigned')),
    ], env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /`added to the group`/);
    assert.equal(r.matching('POST', INVITE).length, 1);
  });

  it('fails a 422 when the group still lacks the tester, with the email redacted', () => {
    const r = distribute([
      lookup(USER),
      route('GET', GROUP_TESTERS, ok({ data: [] })),
      route('POST', CREATE_TESTER.source, status(422, 'dev@example.com is not eligible')),
    ], env);
    assert.equal(r.code, 1);
    assert.match(r.out, /→ 422 Error: de\*\*\*@example\.com is not eligible \(creating a tester record;/);
    assert.doesNotMatch(r.out, /dev@example\.com/);
    assert.equal(r.matching('POST', INVITE).length, 0);
  });

  it('refuses an email that is not a team user', () => {
    const r = distribute([lookup()], env);
    assert.equal(r.code, 1);
    assert.match(r.out, /not a user on this App Store Connect team/);
    assert.equal(writes(r).length, 0);
  });

  it('refuses a team user without an internal-testing role', () => {
    const r = distribute([lookup(user(USER, { roles: ['SALES'] }))], env);
    assert.equal(r.code, 1);
    assert.match(r.out, /no role that internal testing accepts/);
    assert.equal(writes(r).length, 0);
  });
});

describe('distribute: an empty group gets the account holders', () => {
  const holders = (...users) => route('GET', '^/v1/users\\?filter\\[roles\\]=ACCOUNT_HOLDER', ok({ data: users }));
  const added = tester('t2', 'owner@example.com');
  // The run's first listing, the membership check, then the re-read after adding.
  const emptyThenAdded = route('GET', GROUP_TESTERS, ok({ data: [] }), ok({ data: [] }), ok({ data: [added] }));

  it('creates a tester record for an account holder who can see the app, then invites it', () => {
    const r = distribute([holders(HOLDER), emptyThenAdded]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /2 specific apps, including Yappr Beta/);
    assert.deepEqual(r.matching('POST', CREATE_TESTER)[0].body.data.attributes, { email: 'owner@example.com', firstName: 'Own', lastName: 'Er' });
    assert.match(r.out, /Testers in group: `1`/);
    assert.equal(r.matching('POST', INVITE)[0].body.data.relationships.betaTester.data.id, 't2');
  });

  it('links the account holder\'s existing tester record for this app', () => {
    const r = distribute([
      holders(HOLDER),
      emptyThenAdded,
      route('GET', '^/v1/betaTesters\\?filter\\[email\\]=owner@example\\.com&filter\\[apps\\]=app1', ok({ data: [added] })),
    ]);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(r.matching('POST', LINK_TESTER)[0].body, { data: [{ type: 'betaTesters', id: 't2' }] });
    assert.equal(r.matching('POST', CREATE_TESTER).length, 0);
  });

  it('accepts a 409 when the group lists the account holder afterwards', () => {
    const r = distribute([holders(HOLDER), emptyThenAdded, route('POST', CREATE_TESTER.source, status(409, 'Tester(s) cannot be assigned'))]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Testers in group: `1`/);
    assert.equal(r.matching('POST', INVITE).length, 1);
  });

  it('fails a 409 when the group still lacks the account holder', () => {
    const r = distribute([
      holders(HOLDER),
      route('GET', GROUP_TESTERS, ok({ data: [] })),
      route('POST', CREATE_TESTER.source, status(409, 'Tester(s) cannot be assigned')),
    ]);
    assert.equal(r.code, 1);
    assert.match(r.out, /→ 409 Error: Tester\(s\) cannot be assigned \(creating a tester record;/);
    assert.match(r.out, /Yappr Internal has no testers/);
    assert.equal(r.matching('POST', INVITE).length, 0);
  });

  it('does not add an account holder who cannot see the app', () => {
    const r = distribute([holders(HOLDER), route('GET', GROUP_TESTERS, ok({ data: [] })), route('GET', '^/v1/users/u2/visibleApps', ok({ data: [] }))]);
    assert.equal(r.code, 1);
    assert.match(r.out, /can't see Yappr Beta/);
    assert.equal(writes(r).length, 0);
  });

  it('does not add an account holder whose apps the key cannot read (403)', () => {
    const r = distribute([holders(HOLDER), route('GET', GROUP_TESTERS, ok({ data: [] })), route('GET', '^/v1/users/u2/visibleApps', status(403))]);
    assert.equal(r.code, 1);
    assert.match(r.out, /can't read which \(403\)/);
    assert.equal(writes(r).length, 0);
  });

  it('still adds the account holders who qualify when another one does not', () => {
    const blocked = { ...user(HOLDER, { username: 'other@example.com' }), id: 'u3' };
    const r = distribute([
      holders(blocked, HOLDER),
      route('GET', GROUP_TESTERS, ok({ data: [] }), ok({ data: [] }), ok({ data: [] }), ok({ data: [added] })),
      route('GET', '^/v1/users/u3/visibleApps', ok({ data: [] })),
    ]);
    assert.equal(r.code, 1);
    assert.match(r.out, /Tester ot\*\*\*@example\.com can't see Yappr Beta/);
    assert.equal(r.matching('POST', CREATE_TESTER).length, 1);
    assert.equal(r.matching('POST', INVITE).length, 1);
  });

  it('adds every qualifying account holder, without reading app access when they see all apps', () => {
    const second = { ...user(HOLDER, { username: 'boss@example.com', allAppsVisible: true }), id: 'u3' };
    const both = [added, tester('t3', 'boss@example.com')];
    const r = distribute([
      holders(user(HOLDER, { allAppsVisible: true }), second),
      route('GET', GROUP_TESTERS, ok({ data: [] }), ok({ data: [] }), ok({ data: [added] }), ok({ data: [added] }), ok({ data: both })),
    ]);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.matching('GET', VISIBLE_APPS).length, 0);
    assert.deepEqual(r.matching('POST', CREATE_TESTER).map((c) => c.body.data.attributes.email), ['owner@example.com', 'boss@example.com']);
    assert.match(r.out, /Testers in group: `2`/);
    assert.deepEqual(r.matching('POST', INVITE).map((c) => c.body.data.relationships.betaTester.data.id), ['t2', 't3']);
  });

  it('only invites when the group already has testers', () => {
    const r = distribute([route('GET', GROUP_TESTERS, ok({ data: [added] }))]);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.matching('GET', /ACCOUNT_HOLDER/).length, 0);
    assert.deepEqual(writes(r).map((c) => c.path), ['/v1/betaTesterInvitations']);
  });
});
