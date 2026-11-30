import { WALLET_PROBE_URLS, walletHandlesSignIn } from './wallet-uri';

describe('WALLET_PROBE_URLS', () => {
  it('probes the schemes the app declares', () => {
    expect(WALLET_PROBE_URLS).toEqual({ dashpay: 'dashpay://connect', 'dash-key': 'dash-key:yappr' });
  });
});

describe('walletHandlesSignIn', () => {
  it('counts a wallet for a carrier the build emits', () => {
    expect(walletHandlesSignIn({ 'dash-key': true }, ['dash-key'])).toBe(true);
    expect(walletHandlesSignIn({ dashpay: true }, ['dash-key', 'dashpay'])).toBe(true);
    expect(walletHandlesSignIn({ 'dash-key': true }, ['dash-key', 'dashpay'])).toBe(true);
  });

  it('does not count a wallet for a carrier the build does not emit', () => {
    expect(walletHandlesSignIn({ dashpay: true }, ['dash-key'])).toBe(false);
    expect(walletHandlesSignIn({ 'dash-key': true }, ['dashpay'])).toBe(false);
    expect(walletHandlesSignIn({}, ['dash-key', 'dashpay'])).toBe(false);
  });
});
