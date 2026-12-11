import type { SessionDTO } from '@engine/api';
import { act, render } from '@testing-library/react-native';
import { router } from 'expo-router';

import { useSessionStore } from '~/data/session';
import { engineModule, fakeEngine } from '~/data/testing/fake-engine';
import { syncStorage } from '~/state/storage';

import { useAccounts } from './accounts';
import { useAppLockSettings, useLockState } from './app-lock';
import { AuthGates } from './AuthGates';
import { useKeyExchange } from './key-exchange';
import { setWelcomed, useOnboarding } from './onboarding';
import { acceptTerms, useTermsStore } from './terms';

jest.mock('~/engine', () => jest.requireActual('~/data/testing/fake-engine').engineModule);
jest.mock('./AccountSwitcher', () => ({ AccountSwitcherSheet: () => null }));
jest.mock('./AppLockOverlay', () => ({ AppLockOverlay: () => null }));
const mockPath = { current: '/' };
jest.mock('expo-router', () => ({
  router: { push: jest.fn() },
  usePathname: () => mockPath.current,
  useRootNavigationState: () => ({ key: 'root' }),
}));

const alice: SessionDTO = {
  identityId: 'alice',
  network: 'devnet',
  username: 'alice',
  credits: 1n,
  hasEncryptionKey: false,
  method: 'key',
};
/** `src/data/session.ts`'s record of who was signed in at the last launch. */
const LAST_IDENTITY_KEY = 'yappr.session.identity';
const flush = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

/** Renders the gates at `path`; `go(next)` moves the app to another route. */
function mount(path: string) {
  mockPath.current = path;
  const view = render(<AuthGates />);
  return (next: string) => {
    mockPath.current = next;
    view.rerender(<AuthGates />);
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  fakeEngine.reset();
  useOnboarding.setState({ welcomed: true, welcomeDue: false });
  syncStorage.removeItem(LAST_IDENTITY_KEY);
  useTermsStore.setState({ accepted: {} });
  useAccounts.setState({ transition: null, returnTo: null });
  useSessionStore.setState({ status: 'signed-in', session: alice, accounts: [] });
  useAppLockSettings.setState({ enabled: false });
  useLockState.setState({ locked: false, covered: false, authenticating: false, backgroundAt: null });
  fakeEngine.method('session.cancelKeyExchange').mockResolvedValue(undefined);
});

describe('terms gate (AUTH-09)', () => {
  it('opens for a signed-in account that has not accepted, once the sign-in flow has closed', () => {
    const go = mount('/sign-in/key');
    expect(router.push).not.toHaveBeenCalled();
    go('/');
    expect(router.push).toHaveBeenCalledWith('/terms-gate');
  });

  it('waits for an account switch to finish, and stays shut once accepted', () => {
    useAccounts.setState({ transition: { kind: 'switch', label: 'Switching…' } });
    mount('/');
    expect(router.push).not.toHaveBeenCalled();

    act(() => acceptTerms('devnet-test', 'alice'));
    act(() => useAccounts.setState({ transition: null }));
    expect(router.push).not.toHaveBeenCalled();
  });
  it('never opens over the app lock, where iOS would draw it above the lock screen (SR-01)', () => {
    useAppLockSettings.setState({ enabled: true });
    useLockState.setState({ locked: true });
    mount('/');
    expect(router.push).not.toHaveBeenCalled();

    // The lock screen covering an inactive app holds it too.
    act(() => useLockState.setState({ locked: false, covered: true }));
    expect(router.push).not.toHaveBeenCalled();

    act(() => useLockState.setState({ covered: false }));
    expect(router.push).toHaveBeenCalledWith('/terms-gate');
  });
});

describe('leaving the sign-in flow', () => {
  it('forgets a failed wallet sign-in, so the next visit starts fresh', () => {
    useSessionStore.setState({ status: 'signed-out', session: null });
    useKeyExchange.setState({
      phase: { name: 'error', title: 'Sign-in failed', message: 'x', retry: 'start' },
      request: { requestId: 'r1', uri: 'dash-key:r1', expiresAt: new Date(Date.now() + 60_000) },
    });
    const go = mount('/sign-in/wallet');
    go('/');

    expect(useKeyExchange.getState().phase.name).toBe('idle');
    expect(fakeEngine.method('session.cancelKeyExchange')).toHaveBeenCalledWith('r1');
  });

  it('goes back to the parked account after an abandoned "Add account"', () => {
    useSessionStore.setState({ status: 'signed-out', session: null, accounts: [] });
    useAccounts.setState({ returnTo: 'alice' });
    fakeEngine.method('session.switchAccount').mockReturnValue(new Promise(() => undefined));
    const go = mount('/sign-in');
    go('/');

    expect(useAccounts.getState().returnTo).toBeNull();
    expect(useAccounts.getState().transition?.kind).toBe('switch');
  });
});

describe('launch', () => {
  it('shows Welcome on a first launch (AUTH-01)', () => {
    useOnboarding.setState({ welcomed: false });
    useSessionStore.setState({ status: 'unknown', session: null });
    mount('/');
    expect(router.push).toHaveBeenCalledWith('/welcome');
  });

  it('keeps Welcome away from someone signed in at the last launch, before the engine says so', () => {
    useOnboarding.setState({ welcomed: false, welcomeDue: false });
    useSessionStore.setState({ status: 'unknown', session: null });
    syncStorage.setItem(LAST_IDENTITY_KEY, 'alice');
    mount('/');
    expect(router.push).not.toHaveBeenCalledWith('/welcome');
  });

  it('shows Welcome on the first launch after the last account signed out (D-L1i-006)', () => {
    setWelcomed(false);
    useSessionStore.setState({ status: 'unknown', session: null });
    // What the launch still believes until the engine's restore answers.
    syncStorage.setItem(LAST_IDENTITY_KEY, 'alice');
    mount('/');
    expect(router.push).toHaveBeenCalledWith('/welcome');
  });

  it('counts a sign-in as past Welcome, so a later launch does not show it', () => {
    setWelcomed(false);
    useSessionStore.setState({ status: 'signed-out', session: null });
    mount('/profile');
    expect(useOnboarding.getState()).toMatchObject({ welcomed: false, welcomeDue: true });

    // A restore (here, a stale one right after the sign-out's engine restart) is not a sign-in.
    act(() => fakeEngine.emit('session.changed', { session: alice, reason: 'restored' }));
    expect(useOnboarding.getState()).toMatchObject({ welcomed: false, welcomeDue: true });

    act(() => fakeEngine.emit('session.changed', { session: alice, reason: 'signed-in' }));
    expect(useOnboarding.getState()).toMatchObject({ welcomed: true, welcomeDue: false });
  });

  it('reopens a wallet request the engine still holds on the screen it was made on', async () => {
    useSessionStore.setState({ status: 'signed-out', session: null });
    fakeEngine.setStatus({ state: 'ready' });
    fakeEngine
      .method('session.pendingKeyExchange')
      .mockResolvedValue({ requestId: 'r1', uri: 'dash-key:r1', expiresAt: new Date(Date.now() + 60_000) });
    // A QR request was started before the app was killed; the new launch starts idle.
    useKeyExchange.setState({ mode: 'wallet', phase: { name: 'idle' } });
    useKeyExchange.setState({ mode: 'qr', phase: { name: 'starting' } });
    useKeyExchange.setState({ mode: 'wallet', phase: { name: 'idle' }, request: null });

    mount('/');
    await flush();
    expect(router.push).toHaveBeenCalledWith('/sign-in/qr?resume=1');
  });

  it('leaves a request alone when the sign-in flow already owns it (a slow boot)', async () => {
    useSessionStore.setState({ status: 'signed-out', session: null });
    fakeEngine.setStatus({ state: 'ready' });
    fakeEngine
      .method('session.pendingKeyExchange')
      .mockResolvedValue({ requestId: 'r1', uri: 'dash-key:r1', expiresAt: new Date(Date.now() + 60_000) });
    useKeyExchange.setState({ mode: 'wallet', phase: { name: 'starting' }, request: null });

    mount('/sign-in/wallet');
    await flush();
    expect(router.push).not.toHaveBeenCalled();
    expect(fakeEngine.method('session.pendingKeyExchange')).not.toHaveBeenCalled();
  });

  it('drops a resume whose answer arrives after the user started signing in', async () => {
    useSessionStore.setState({ status: 'signed-out', session: null });
    fakeEngine.setStatus({ state: 'ready' });
    let answer: (value: unknown) => void = () => undefined;
    fakeEngine.method('session.pendingKeyExchange').mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    useKeyExchange.setState({ mode: 'wallet', phase: { name: 'idle' }, request: null });

    const go = mount('/');
    go('/sign-in/qr');
    const request = { requestId: 'r2', uri: 'dash-key:r2', expiresAt: new Date(Date.now() + 60_000) };
    useKeyExchange.setState({ mode: 'qr', phase: { name: 'waiting', request }, request });
    answer(request);
    await flush();
    expect(router.push).not.toHaveBeenCalled();
    useKeyExchange.setState({ mode: 'wallet', phase: { name: 'idle' }, request: null });
  });

  it('holds a resume whose answer arrives after the lock came up, and reopens it after unlock (SR-01)', async () => {
    useSessionStore.setState({ status: 'signed-out', session: null });
    useAppLockSettings.setState({ enabled: true });
    fakeEngine.setStatus({ state: 'ready' });
    const request = { requestId: 'r3', uri: 'dash-key:r3', expiresAt: new Date(Date.now() + 60_000) };
    let answer: (value: unknown) => void = () => undefined;
    fakeEngine.method('session.pendingKeyExchange').mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    useKeyExchange.setState({ mode: 'wallet', phase: { name: 'idle' }, request: null });

    mount('/');
    // The user leaves the app while the engine answers: the cover is up when the answer lands.
    act(() => useLockState.setState({ covered: true }));
    answer(request);
    await flush();
    expect(router.push).not.toHaveBeenCalled();

    fakeEngine.method('session.pendingKeyExchange').mockResolvedValue(request);
    act(() => useLockState.setState({ covered: false }));
    await flush();
    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith(expect.stringMatching(/^\/sign-in\/(wallet|qr)\?resume=1$/));
  });
});

describe('an "Add account" the last launch was killed in (NEW-R-vi-001)', () => {
  /** Where `accounts.ts` keeps an "Add account" in progress across an app kill. */
  const ADDING_KEY = 'yappr.accounts.adding.devnet-test';
  const restart = engineModule.engineSupervisor.restart as jest.Mock;

  beforeEach(() => {
    // Killed with the sign-in flow open: the engine parked alice and restores nobody.
    syncStorage.setItem(ADDING_KEY, JSON.stringify({ returnTo: 'alice', reauth: null }));
    useSessionStore.setState({ status: 'signed-out', session: null, accounts: [] });
    useKeyExchange.setState({ mode: 'wallet', phase: { name: 'idle' }, request: null });
    fakeEngine.setStatus({ state: 'ready' });
    fakeEngine
      .method('session.accounts')
      .mockResolvedValue([{ identityId: 'alice', username: 'alice.dash', method: 'key', lastUsedAt: new Date(0), active: false }]);
    fakeEngine.method('session.switchAccount').mockResolvedValue(undefined);
    fakeEngine.method('session.current').mockResolvedValue(alice);
    restart.mockImplementation(() => {
      fakeEngine.setStatus({ state: 'ready', epoch: engineModule.engineSupervisor.getStatus().epoch + 1 });
      useSessionStore.setState({ status: 'signed-in', session: alice });
    });
  });

  afterEach(() => {
    syncStorage.removeItem(ADDING_KEY);
    restart.mockReset();
  });

  it('goes back to the parked account, rather than leaving everyone signed out', async () => {
    fakeEngine.method('session.pendingKeyExchange').mockResolvedValue(null);
    mount('/');
    await flush();
    await flush();
    expect(fakeEngine.method('session.switchAccount')).toHaveBeenCalledWith('alice');
    expect(useSessionStore.getState().session?.identityId).toBe('alice');
    expect(syncStorage.getItem(ADDING_KEY)).toBeNull();
  });

  it('reopens a wallet request that was waiting (iOS ended the app while the wallet was open), still able to go back', async () => {
    fakeEngine
      .method('session.pendingKeyExchange')
      .mockResolvedValue({ requestId: 'r4', uri: 'dash-key:r4', expiresAt: new Date(Date.now() + 60_000) });
    mount('/');
    await flush();
    expect(router.push).toHaveBeenCalledWith(expect.stringMatching(/^\/sign-in\/(wallet|qr)\?resume=1$/));
    expect(fakeEngine.method('session.switchAccount')).not.toHaveBeenCalled();
    expect(useAccounts.getState().returnTo).toBe('alice');
  });

  it('forgets it when the launch finds an account signed in', async () => {
    useSessionStore.setState({ status: 'signed-in', session: alice });
    mount('/');
    await flush();
    expect(fakeEngine.method('session.switchAccount')).not.toHaveBeenCalled();
    expect(syncStorage.getItem(ADDING_KEY)).toBeNull();
  });
});

describe('a renewal the last launch was killed in (the wallet was open)', () => {
  const wallet = { ...alice, method: 'app-connect' as const };
  beforeEach(() => {
    act(() => acceptTerms('devnet-test', 'alice'));
    fakeEngine.setStatus({ state: 'ready', epoch: 1, info: { capabilities: { walletSignIn: 'app-connect' } as never } });
  });

  it('reopens it for an account signed in with a wallet', async () => {
    useSessionStore.setState({ status: 'signed-in', session: wallet, accounts: [] });
    fakeEngine.method('session.appConnectPending').mockResolvedValue(true);
    mount('/');
    await flush();
    expect(fakeEngine.method('session.appConnectPending')).toHaveBeenCalledWith({ renew: true });
    expect(router.push).toHaveBeenCalledWith(expect.stringMatching(/^\/sign-in\/connect\?renew=1&mode=(wallet|qr)&resume=1$/));
  });

  it('asks nothing for an account signed in with a key, and opens nothing without a waiting renewal', async () => {
    fakeEngine.method('session.appConnectPending').mockResolvedValue(false);
    mount('/');
    await flush();
    expect(fakeEngine.method('session.appConnectPending')).not.toHaveBeenCalled();
    useSessionStore.setState({ status: 'signed-in', session: wallet, accounts: [] });
    mount('/');
    await flush();
    expect(router.push).not.toHaveBeenCalledWith(expect.stringContaining('/sign-in/connect'));
  });

  it('holds a renewal whose lookup answers after the lock came up, and reopens it after unlock (SR-01)', async () => {
    useSessionStore.setState({ status: 'signed-in', session: wallet, accounts: [] });
    let answer: (pending: boolean) => void = () => undefined;
    fakeEngine.method('session.appConnectPending').mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    mount('/');
    await flush();
    act(() => useLockState.setState({ locked: true }));
    await act(async () => answer(true));
    expect(router.push).not.toHaveBeenCalledWith(expect.stringContaining('/sign-in/connect'));
    fakeEngine.method('session.appConnectPending').mockResolvedValue(true);
    act(() => useLockState.setState({ locked: false }));
    await flush();
    expect(router.push).toHaveBeenCalledWith(expect.stringContaining('/sign-in/connect?renew=1'));
  });

  it('drops a renewal whose lookup answers after an account switch started, and offers it once the switch fails', async () => {
    useSessionStore.setState({ status: 'signed-in', session: wallet, accounts: [] });
    let answer: (pending: boolean) => void = () => undefined;
    fakeEngine.method('session.appConnectPending').mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    mount('/');
    await flush();
    act(() => useAccounts.setState({ transition: { kind: 'switch', label: 'Switching to @bob' } }));
    await act(async () => answer(true));
    expect(router.push).not.toHaveBeenCalledWith(expect.stringContaining('/sign-in/connect'));
    fakeEngine.method('session.appConnectPending').mockResolvedValue(true);
    act(() => useAccounts.setState({ transition: null }));
    await flush();
    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith(expect.stringContaining('/sign-in/connect?renew=1'));
  });

  it('looks again once the engine is back when a restart cut the lookup short', async () => {
    useSessionStore.setState({ status: 'signed-in', session: wallet, accounts: [] });
    fakeEngine.method('session.appConnectPending').mockRejectedValueOnce(Object.assign(new Error('The engine restarted'), { code: 'ENGINE_RESTARTED' }));
    mount('/');
    await flush();
    expect(router.push).not.toHaveBeenCalledWith(expect.stringContaining('/sign-in/connect'));
    fakeEngine.method('session.appConnectPending').mockResolvedValue(true);
    act(() => fakeEngine.setStatus({ state: 'starting', epoch: 1 }));
    act(() => fakeEngine.setStatus({ state: 'ready', epoch: 2, info: { capabilities: { walletSignIn: 'app-connect' } as never } }));
    await flush();
    expect(router.push).toHaveBeenCalledWith(expect.stringContaining('/sign-in/connect?renew=1'));
  });

  it('drops an answer about an account that signed out or changed while the engine answered', async () => {
    useSessionStore.setState({ status: 'signed-in', session: wallet, accounts: [] });
    let answer: (pending: boolean) => void = () => undefined;
    fakeEngine.method('session.appConnectPending').mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    mount('/');
    await flush();
    act(() => useSessionStore.setState({ status: 'signed-in', session: { ...wallet, identityId: 'bob' }, accounts: [] }));
    await act(async () => answer(true));
    expect(router.push).not.toHaveBeenCalledWith(expect.stringContaining('/sign-in/connect'));
  });
});

describe('a wallet sign-in the last launch was killed in, on App Connect builds', () => {
  /** Where `accounts.ts` keeps an "Add account" in progress across an app kill. */
  const ADDING_KEY = 'yappr.accounts.adding.devnet-test';

  beforeEach(() => {
    useSessionStore.setState({ status: 'signed-out', session: null, accounts: [] });
    useAccounts.setState({ transition: null, returnTo: null, reauth: null });
    fakeEngine.setStatus({ state: 'ready', epoch: 1, info: { capabilities: { walletSignIn: 'app-connect' } as never } });
    fakeEngine.method('session.switchAccount').mockResolvedValue(undefined);
  });

  afterEach(() => syncStorage.removeItem(ADDING_KEY));

  it('reopens "Sign in again" for its account, still able to go back to the parked one', async () => {
    syncStorage.setItem(ADDING_KEY, JSON.stringify({ returnTo: 'alice', reauth: 'bob' }));
    fakeEngine.method('session.appConnectPendingSignIn').mockResolvedValue({ reauth: 'bob' });
    mount('/');
    await flush();
    expect(router.push).toHaveBeenCalledWith(expect.stringMatching(/^\/sign-in\/connect\?mode=(wallet|qr)&resume=1$/));
    expect(useAccounts.getState()).toMatchObject({ returnTo: 'alice', reauth: 'bob' });
    expect(fakeEngine.method('session.switchAccount')).not.toHaveBeenCalled();
  });

  it('reopens "Sign in again" with nobody parked', async () => {
    fakeEngine.method('session.appConnectPendingSignIn').mockResolvedValue({ reauth: 'alice' });
    mount('/');
    await flush();
    expect(router.push).toHaveBeenCalledWith(expect.stringMatching(/^\/sign-in\/connect\?mode=(wallet|qr)&resume=1$/));
    expect(useAccounts.getState().reauth).toBe('alice');
  });

  it('reopens a plain sign-in as itself, even when the interrupted flow was "Sign in again"', async () => {
    syncStorage.setItem(ADDING_KEY, JSON.stringify({ returnTo: 'alice', reauth: 'bob' }));
    fakeEngine.method('session.appConnectPendingSignIn').mockResolvedValue({ reauth: null });
    mount('/');
    await flush();
    expect(router.push).toHaveBeenCalledWith(expect.stringMatching(/^\/sign-in\/connect\?/));
    expect(useAccounts.getState()).toMatchObject({ returnTo: 'alice', reauth: null });
  });

  it('looks again after a restart cut the lookup short, rather than going back to the parked account', async () => {
    syncStorage.setItem(ADDING_KEY, JSON.stringify({ returnTo: 'alice', reauth: 'bob' }));
    fakeEngine
      .method('session.appConnectPendingSignIn')
      .mockRejectedValueOnce(Object.assign(new Error('The engine restarted'), { code: 'ENGINE_RESTARTED' }));
    mount('/');
    await flush();
    expect(fakeEngine.method('session.switchAccount')).not.toHaveBeenCalled();

    fakeEngine.method('session.appConnectPendingSignIn').mockResolvedValue({ reauth: 'bob' });
    await act(async () => fakeEngine.setStatus({ state: 'starting', epoch: 2, info: { capabilities: { walletSignIn: 'app-connect' } as never } }));
    await act(async () => fakeEngine.setStatus({ state: 'ready', epoch: 2, info: { capabilities: { walletSignIn: 'app-connect' } as never } }));
    await flush();
    expect(router.push).toHaveBeenCalledWith(expect.stringMatching(/^\/sign-in\/connect\?/));
    expect(fakeEngine.method('session.switchAccount')).not.toHaveBeenCalled();
  });

  it('drops a lookup that answers after an account switch started', async () => {
    let answer: (value: unknown) => void = () => undefined;
    fakeEngine.method('session.appConnectPendingSignIn').mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    mount('/');
    await flush();
    act(() => useAccounts.setState({ transition: { kind: 'switch', label: 'Switching to @bob' } }));
    answer({ reauth: 'alice' });
    await flush();
    expect(router.push).not.toHaveBeenCalled();
    expect(useAccounts.getState().reauth).toBeNull();

    fakeEngine.method('session.appConnectPendingSignIn').mockResolvedValue({ reauth: 'alice' });
    act(() => useAccounts.setState({ transition: null }));
    await flush();
    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith(expect.stringMatching(/^\/sign-in\/connect\?/));
  });

  it('looks again after a lookup that timed out, rather than going back to the parked account', async () => {
    jest.useFakeTimers();
    try {
      syncStorage.setItem(ADDING_KEY, JSON.stringify({ returnTo: 'alice', reauth: 'bob' }));
      fakeEngine
        .method('session.appConnectPendingSignIn')
        .mockRejectedValueOnce(Object.assign(new Error('timed out'), { code: 'RPC_TIMEOUT' }))
        .mockResolvedValueOnce({ reauth: 'bob' });
      mount('/');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(fakeEngine.method('session.appConnectPendingSignIn')).toHaveBeenCalledTimes(1);
      expect(router.push).not.toHaveBeenCalled();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(2_000);
      });
      expect(fakeEngine.method('session.appConnectPendingSignIn')).toHaveBeenCalledTimes(2);
      expect(router.push).toHaveBeenCalledWith(expect.stringMatching(/^\/sign-in\/connect\?/));
      expect(useAccounts.getState().reauth).toBe('bob');
      expect(fakeEngine.method('session.switchAccount')).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('gives an engine that comes up during the backoff its own lookup, and lets the old one make no call', async () => {
    jest.useFakeTimers();
    try {
      syncStorage.setItem(ADDING_KEY, JSON.stringify({ returnTo: 'alice', reauth: 'bob' }));
      fakeEngine
        .method('session.appConnectPendingSignIn')
        .mockRejectedValueOnce(Object.assign(new Error('timed out'), { code: 'RPC_TIMEOUT' }))
        .mockResolvedValue({ reauth: 'bob' });
      mount('/');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(fakeEngine.method('session.appConnectPendingSignIn')).toHaveBeenCalledTimes(1);

      act(() => fakeEngine.setStatus({ state: 'starting', epoch: 1 }));
      act(() => fakeEngine.setStatus({ state: 'ready', epoch: 2, info: { capabilities: { walletSignIn: 'app-connect' } as never } }));
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(fakeEngine.method('session.appConnectPendingSignIn')).toHaveBeenCalledTimes(2);
      expect(router.push).toHaveBeenCalledTimes(1);
      expect(router.push).toHaveBeenCalledWith(expect.stringMatching(/^\/sign-in\/connect\?/));
      expect(useAccounts.getState()).toMatchObject({ returnTo: 'alice', reauth: 'bob' });

      await act(async () => {
        await jest.advanceTimersByTimeAsync(10_000);
      });
      expect(fakeEngine.method('session.appConnectPendingSignIn')).toHaveBeenCalledTimes(2);
      expect(router.push).toHaveBeenCalledTimes(1);
      expect(fakeEngine.method('session.switchAccount')).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['still booting', () => fakeEngine.setStatus({ state: 'starting', epoch: 2 }), () => undefined],
    ['crashed, before its restart', () => fakeEngine.setStatus({ state: 'restarting', epoch: 1 }), () => fakeEngine.setStatus({ state: 'starting', epoch: 2 })],
    [
      'already up while a switch holds the gate',
      () => {
        useAccounts.setState({ transition: { kind: 'switch', label: 'Switching…' } });
        fakeEngine.setStatus({ state: 'starting', epoch: 2 });
        fakeEngine.setStatus({ state: 'ready', epoch: 2, info: { capabilities: { walletSignIn: 'app-connect' } as never } });
      },
      () => useAccounts.setState({ transition: null }),
    ],
  ])('makes no retry on an engine %s: the next one asks with tries of its own', async (_case, interrupt, release) => {
    jest.useFakeTimers();
    try {
      syncStorage.setItem(ADDING_KEY, JSON.stringify({ returnTo: 'alice', reauth: 'bob' }));
      fakeEngine
        .method('session.appConnectPendingSignIn')
        .mockRejectedValueOnce(Object.assign(new Error('timed out'), { code: 'RPC_TIMEOUT' }))
        .mockResolvedValue({ reauth: 'bob' });
      mount('/');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(fakeEngine.method('session.appConnectPendingSignIn')).toHaveBeenCalledTimes(1);

      act(() => interrupt());
      await act(async () => {
        await jest.advanceTimersByTimeAsync(10_000);
      });
      expect(fakeEngine.method('session.appConnectPendingSignIn')).toHaveBeenCalledTimes(1);

      act(() => release());
      act(() => fakeEngine.setStatus({ state: 'ready', epoch: 2, info: { capabilities: { walletSignIn: 'app-connect' } as never } }));
      await act(async () => {
        await jest.advanceTimersByTimeAsync(10_000);
      });
      expect(fakeEngine.method('session.appConnectPendingSignIn')).toHaveBeenCalledTimes(2);
      expect(router.push).toHaveBeenCalledTimes(1);
      expect(useAccounts.getState()).toMatchObject({ returnTo: 'alice', reauth: 'bob' });
      expect(fakeEngine.method('session.switchAccount')).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('stays put, keeping the Add account marker, when every lookup fails, and asks the next engine', async () => {
    jest.useFakeTimers();
    try {
      syncStorage.setItem(ADDING_KEY, JSON.stringify({ returnTo: 'alice', reauth: 'bob' }));
      fakeEngine.method('session.appConnectPendingSignIn').mockRejectedValue(Object.assign(new Error('timed out'), { code: 'RPC_TIMEOUT' }));
      mount('/');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(10_000);
      });
      expect(fakeEngine.method('session.appConnectPendingSignIn')).toHaveBeenCalledTimes(3);
      expect(router.push).not.toHaveBeenCalled();
      expect(fakeEngine.method('session.switchAccount')).not.toHaveBeenCalled();
      expect(syncStorage.getItem(ADDING_KEY)).not.toBeNull();

      // The next engine is asked again, and the request reopens with the parked account to go back to.
      fakeEngine.method('session.appConnectPendingSignIn').mockResolvedValue({ reauth: 'bob' });
      act(() => fakeEngine.setStatus({ state: 'starting', epoch: 1 }));
      act(() => fakeEngine.setStatus({ state: 'ready', epoch: 2, info: { capabilities: { walletSignIn: 'app-connect' } as never } }));
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(router.push).toHaveBeenCalledWith(expect.stringMatching(/^\/sign-in\/connect\?/));
      expect(useAccounts.getState()).toMatchObject({ returnTo: 'alice', reauth: 'bob' });
      expect(fakeEngine.method('session.switchAccount')).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('goes back to the parked account when no sign-in is stored', async () => {
    syncStorage.setItem(ADDING_KEY, JSON.stringify({ returnTo: 'alice', reauth: 'bob' }));
    fakeEngine
      .method('session.accounts')
      .mockResolvedValue([{ identityId: 'alice', username: 'alice.dash', method: 'app-connect', lastUsedAt: new Date(0), active: false }]);
    fakeEngine.method('session.appConnectPendingSignIn').mockResolvedValue(null);
    mount('/');
    await flush();
    await flush();
    expect(router.push).not.toHaveBeenCalled();
    expect(fakeEngine.method('session.switchAccount')).toHaveBeenCalledWith('alice');
  });
});
