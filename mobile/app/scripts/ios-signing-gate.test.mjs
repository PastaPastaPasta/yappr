// The export-compliance check of `ios-signing-gate.sh app` (ITMS-90592). Uses plutil on
// macOS, and test-support/plutil-shim elsewhere (another OS's plutil takes other arguments).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const GATE = fileURLToPath(new URL('./ios-signing-gate.sh', import.meta.url));
const SHIM = fileURLToPath(new URL('./test-support/plutil-shim', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'ios-signing-gate-'));
after(() => rmSync(dir, { recursive: true, force: true }));

function gate(extra) {
  const plist = join(dir, `Info-${Math.random().toString(36).slice(2)}.plist`);
  writeFileSync(
    plist,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>pr.yap.app.beta</string>
  <key>CFBundleShortVersionString</key><string>1.0.0</string>
  <key>CFBundleVersion</key><string>42</string>
  <key>DTSDKName</key><string>iphoneos27.2</string>
  <key>DTXcode</key><string>2720</string>
${extra}
</dict>
</plist>
`,
  );
  const PATH = process.platform === 'darwin' ? process.env.PATH : `${SHIM}${delimiter}${process.env.PATH}`;
  return spawnSync('bash', [GATE, 'app', plist, 'pr.yap.app.beta', '1.0.0', '42'], {
    encoding: 'utf8',
    env: { ...process.env, PATH, APPLE_TEAM_ID: 'TEAM123456', APPLE_EXPECTED_ORG_NAME: 'Example Org', SIGNING_NAME_DENYLIST: '' },
  });
}

test('non-exempt encryption without a compliance code fails', () => {
  const run = gate('  <key>ITSAppUsesNonExemptEncryption</key><true/>');
  assert.equal(run.status, 1);
  assert.match(run.stdout, /ITSAppUsesNonExemptEncryption is YES without ITSEncryptionExportComplianceCode/);
});

test('non-exempt encryption with a compliance code passes', () => {
  const run = gate('  <key>ITSAppUsesNonExemptEncryption</key><true/>\n  <key>ITSEncryptionExportComplianceCode</key><string>abc-123</string>');
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /ITSAppUsesNonExemptEncryption: `true`/);
  assert.match(run.stdout, /ITSEncryptionExportComplianceCode: `abc-123`/);
});

test('neither key passes, reported absent', () => {
  const run = gate('');
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /ITSAppUsesNonExemptEncryption: `absent`/);
  assert.match(run.stdout, /ITSEncryptionExportComplianceCode: `absent`/);
});

test('exempt encryption (NO) passes without a code', () => {
  const run = gate('  <key>ITSAppUsesNonExemptEncryption</key><false/>');
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /ITSAppUsesNonExemptEncryption: `false`/);
});
