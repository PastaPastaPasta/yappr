/**
 * @jest-environment node
 */
import fs from 'fs';
import path from 'path';

import { VARIANTS } from '../variants';

/**
 * mobile/e2e/run.sh picks the installed app's id and URL scheme from its own
 * `--variant` table. It must name every variant the app builds (MARCH-6: the
 * staging release variant was missing, so the documented build could not run
 * the smoke suite) and agree with src/variants.ts on each one.
 */
const RUN_SH = path.join(__dirname, '../../../e2e/run.sh');

function runShVariants(): Record<string, { applicationId: string; scheme: string }> {
  const table: Record<string, { applicationId: string; scheme: string }> = {};
  const line = /^\s+([a-z0-9-]+)\) app_id=(\S+); scheme=(\S+) ;;$/gm;
  for (const [, variant, applicationId, scheme] of fs.readFileSync(RUN_SH, 'utf8').matchAll(line)) {
    table[variant] = { applicationId, scheme };
  }
  return table;
}

describe('mobile/e2e/run.sh variants', () => {
  const table = runShVariants();

  it('names every variant the app builds, and no other', () => {
    expect(Object.keys(table).sort()).toEqual(Object.keys(VARIANTS).sort());
  });

  it.each(Object.entries(VARIANTS))('%s uses the variant table application id and scheme', (variant, entry) => {
    expect(table[variant]).toEqual({ applicationId: entry.applicationId, scheme: entry.scheme });
  });

  it('launches an iOS testnet build under YAPPR_IOS_BUNDLE_ID, and nothing else under it', () => {
    const script = fs.readFileSync(RUN_SH, 'utf8');
    expect(script).toContain(
      'if [ "$platform" = ios ] && [ "$variant" = testnet ] && [ -n "${YAPPR_IOS_BUNDLE_ID:-}" ]; then\n  app_id="$YAPPR_IOS_BUNDLE_ID"\nfi',
    );
  });

  it('lists every variant in its usage text and its error message', () => {
    const script = fs.readFileSync(RUN_SH, 'utf8');
    const names = Object.keys(VARIANTS).sort();
    const usage = /^#\s+--variant ([a-z0-9|-]+)\s/m.exec(script)?.[1].split('|') ?? [];
    expect(usage.sort()).toEqual(names);
    const error = /--variant must be ([a-z0-9, -]+)"/.exec(script)?.[1].split(/, | or /) ?? [];
    expect(error.sort()).toEqual(names);
  });
});

/**
 * The engine starts a wallet sign-in only for a scheme on YAPPR_APP_SCHEMES
 * (lib/app-connect/callback-channel.ts, the /connect page's hand-back list), so
 * a variant missing from it cannot show the sign-in QR code at all.
 */
describe('App Connect return schemes', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../../../lib/app-connect/callback-channel.ts'), 'utf8');
  const list = /export const YAPPR_APP_SCHEMES = \[([^\]]*)\] as const/.exec(source)?.[1] ?? '';
  const schemes = [...list.matchAll(/'([a-z0-9-]+)'/g)].map(([, scheme]) => scheme);

  it.each(Object.entries(VARIANTS))('%s may start a wallet sign-in with its scheme', (_variant, entry) => {
    expect(schemes).toContain(entry.scheme);
  });
});
