import type { CapabilitiesDTO, SessionDTO } from '@engine/api';
import { act, fireEvent, render as rtlRender, screen } from '@testing-library/react-native';
import type { ReactElement } from 'react';
import { router } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { Linking } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import SignInScreen from '~/app/sign-in/index';
import KeySignInScreen from '~/app/sign-in/key';
import RegisterKeysScreen from '~/app/sign-in/register';
import WalletSignInScreen from '~/app/sign-in/wallet';
import TermsGateScreen from '~/app/terms-gate';
import { useSessionStore } from '~/data/session';
import { markSessionExpired, useExpiredSessions } from '~/data/session-expiry';
import { fakeEngine } from '~/data/testing/fake-engine';
import { engineSupervisor } from '~/engine';

import { loadSignedInAgain, useAccounts } from './accounts';
import { useKeyExchange } from './key-exchange';
import { useTermsStore } from './terms';

jest.mock('~/engine', () => jest.requireActual('~/data/testing/fake-engine').engineModule);
jest.mock('expo-web-browser', () => ({ openBrowserAsync: jest.fn(async () => ({ type: 'opened' })) }));
// The restart after signing an account in again is covered in accounts.test.ts.
jest.mock('./accounts', () => ({
  ...jest.requireActual<typeof import('./accounts')>('./accounts'),
  loadSignedInAgain: jest.fn(async (session: unknown) => session),
}));
const mockGoBack = jest.fn();
jest.mock('expo-router', () => ({
  router: { push: jest.fn(), replace: jest.fn(), back: jest.fn(), canGoBack: () => true },
  Stack: { Screen: () => null },
  useNavigation: () => ({
    getParent: () => ({ canGoBack: () => true, goBack: mockGoBack }),
    addListener: () => () => undefined,
  }),
  useLocalSearchParams: () => ({}),
  useIsFocused: () => true,
}));

const KEY = 'cR4tFakeTestKeyThatIsNotRealAtAll1234567890abcdefghijk';
const alice: SessionDTO = {
  identityId: 'AliceIdentity1111111111111111111111111111111',
  network: 'devnet',
  username: 'alice',
  credits: 1n,
  hasEncryptionKey: false,
  method: 'key',
};
const METRICS = { frame: { x: 0, y: 0, width: 390, height: 844 }, insets: { top: 47, left: 0, right: 0, bottom: 34 } };
const render = (element: ReactElement) => rtlRender(<SafeAreaProvider initialMetrics={METRICS}>{element}</SafeAreaProvider>);
const coded = (code: string, message = code) => Object.assign(new Error(message), { code });

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  fakeEngine.reset();
  useSessionStore.setState({ status: 'signed-out', session: null, accounts: [] });
  useTermsStore.setState({ accepted: {} });
  useAccounts.setState({ reauth: null });
  useExpiredSessions.setState({ ids: [] });
});
afterEach(() => jest.useRealTimers());

describe('private key sign-in (AUTH-08)', () => {
  it('looks the key up after typing stops, shows "Identity found", then signs in and closes', async () => {
    fakeEngine.method('session.checkKey').mockResolvedValue({
      identityId: alice.identityId,
      username: 'alice.dash',
      keyId: 2,
      securityLevel: 2,
    });
    fakeEngine.method('session.signInWithKey').mockResolvedValue(alice);
    render(<KeySignInScreen />);

    expect(screen.getByTestId('key-sign-in').props.accessibilityState.disabled).toBe(true);
    fireEvent.changeText(screen.getByTestId('key-input'), KEY);
    expect(fakeEngine.method('session.checkKey')).not.toHaveBeenCalled();
    await act(async () => {
      jest.advanceTimersByTime(400);
    });

    expect(fakeEngine.method('session.checkKey')).toHaveBeenCalledWith({ key: KEY });
    expect(screen.getByText('Identity found: @alice')).toBeTruthy();
    expect(screen.getByText('Key matches this identity')).toBeTruthy();

    await act(async () => {
      fireEvent.press(screen.getByTestId('key-sign-in'));
    });
    expect(fakeEngine.method('session.signInWithKey')).toHaveBeenCalledWith({ key: KEY });
    expect(mockGoBack).toHaveBeenCalled();
    expect(loadSignedInAgain).not.toHaveBeenCalled();
  });

  it('keeps the key out of screenshots while the screen is open', () => {
    // Focus is mocked as always true here; the blur release is covered in src/ui/screen-capture.test.tsx.
    const native = jest.requireMock<{ isCaptureBlocked: () => boolean }>('../../../modules/secure-window');
    const view = render(<KeySignInScreen />);
    expect(native.isCaptureBlocked()).toBe(true);
    view.unmount();
    expect(native.isCaptureBlocked()).toBe(false);
  });

  it('shows the engine’s reason and keeps Sign in disabled', async () => {
    fakeEngine.method('session.checkKey').mockRejectedValue(coded('KEY_WRONG_NETWORK'));
    render(<KeySignInScreen />);

    fireEvent.changeText(screen.getByTestId('key-input'), KEY);
    await act(async () => {
      jest.advanceTimersByTime(400);
    });

    expect(screen.getByText('This key is for a different network')).toBeTruthy();
    expect(screen.getByTestId('key-sign-in').props.accessibilityState.disabled).toBe(true);
    expect(screen.queryByTestId('key-retry')).toBeNull();
  });

  it.each([
    ['an engine timeout', coded('RPC_TIMEOUT')],
    ['no DAPI node left to try', Object.assign(new Error('no available addresses to retry'), { code: -1 })],
  ])('offers "Try again" when Platform is unavailable (%s)', async (_, error) => {
    fakeEngine
      .method('session.checkKey')
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce({ identityId: alice.identityId, username: null, keyId: 2, securityLevel: 2 });
    render(<KeySignInScreen />);
    fireEvent.changeText(screen.getByTestId('key-input'), KEY);
    await act(async () => {
      jest.advanceTimersByTime(400);
    });

    await act(async () => {
      fireEvent.press(screen.getByTestId('key-retry'));
      jest.advanceTimersByTime(400);
    });
    expect(screen.getByTestId('key-found')).toBeTruthy();
  });

  it('offers to switch to an account already on this device instead of signing in again', async () => {
    useSessionStore.setState({
      accounts: [{ identityId: alice.identityId, username: 'alice', method: 'key', lastUsedAt: new Date(), active: false }],
    });
    fakeEngine.method('session.checkKey').mockResolvedValue({
      identityId: alice.identityId,
      username: 'alice',
      keyId: 2,
      securityLevel: 2,
    });
    render(<KeySignInScreen />);
    fireEvent.changeText(screen.getByTestId('key-input'), KEY);
    await act(async () => {
      jest.advanceTimersByTime(400);
    });

    expect(screen.getByText('Switch to this account')).toBeTruthy();
  });

  describe("an account on this device whose stored key is gone (D-973)", () => {
    /** Parked, then the app relaunched: switching to it brings the engine back with nobody. */
    const parkedWithoutKey = (securityLevel: number) => {
      useSessionStore.setState({
        status: 'signed-out',
        session: null,
        accounts: [{ identityId: alice.identityId, username: 'alice', method: 'key', lastUsedAt: new Date(), active: false }],
      });
      fakeEngine.method('session.checkKey').mockResolvedValue({ identityId: alice.identityId, username: 'alice', keyId: 1, securityLevel });
      fakeEngine.method('session.switchAccount').mockResolvedValue(undefined);
      fakeEngine.method('session.current').mockResolvedValue(null);
      jest.mocked(engineSupervisor.restart).mockImplementation(() => {
        fakeEngine.setStatus({ state: 'ready', epoch: engineSupervisor.getStatus().epoch + 1 });
      });
      fakeEngine.method('session.signInWithKey').mockResolvedValue(alice);
    };
    const typeKeyAndSwitch = async () => {
      render(<KeySignInScreen />);
      fireEvent.changeText(screen.getByTestId('key-input'), KEY);
      await act(async () => {
        jest.advanceTimersByTime(400);
      });
      expect(screen.getByText('Switch to this account')).toBeTruthy();
      await act(async () => fireEvent.press(screen.getByTestId('key-sign-in')));
      await act(async () => {
        jest.advanceTimersByTime(100);
      });
    };

    it('signs in with the CRITICAL key typed, and keeps this engine: a reload would drop that session-only key', async () => {
      act(() => fakeEngine.setStatus({ info: { capabilities: { walletSignIn: 'app-connect', walletCarriers: ['dashpay'] as CapabilitiesDTO['walletCarriers'] } as CapabilitiesDTO } }));
      parkedWithoutKey(1);
      // Checked on a boot bound to another account; the switch then binds it to this one, so no second restart.
      fakeEngine
        .method('session.checkKey')
        .mockResolvedValue({ identityId: alice.identityId, username: 'alice', keyId: 1, securityLevel: 1, restartFirst: true });
      await typeKeyAndSwitch();
      expect(fakeEngine.method('session.switchAccount')).toHaveBeenCalledWith(alice.identityId);
      expect(engineSupervisor.restart).toHaveBeenCalledTimes(1);
      expect(fakeEngine.method('session.signInWithKey')).toHaveBeenCalledWith({ key: KEY });
      expect(loadSignedInAgain).not.toHaveBeenCalled();
      expect(mockGoBack).toHaveBeenCalled();
    });

    it('reloads after signing in with a HIGH key, which survives it, to load the other stored keys', async () => {
      act(() => fakeEngine.setStatus({ info: { capabilities: { walletSignIn: 'app-connect', walletCarriers: ['dashpay'] as CapabilitiesDTO['walletCarriers'] } as CapabilitiesDTO } }));
      parkedWithoutKey(2);
      await typeKeyAndSwitch();
      expect(fakeEngine.method('session.signInWithKey')).toHaveBeenCalledWith({ key: KEY });
      expect(loadSignedInAgain).toHaveBeenCalledWith(alice);
    });

    /** Marked, on a boot still bound to the account whose restore failed: the engine asks for a restart first. */
    const boundToAnother = async () => {
      act(() => fakeEngine.setStatus({ info: { capabilities: { walletSignIn: 'app-connect', walletCarriers: ['dashpay'] as CapabilitiesDTO['walletCarriers'] } as CapabilitiesDTO } }));
      markSessionExpired(alice.identityId);
      useSessionStore.setState({
        status: 'signed-out',
        session: null,
        accounts: [{ identityId: alice.identityId, username: 'alice', method: 'key', lastUsedAt: new Date(), active: false }],
      });
      fakeEngine
        .method('session.checkKey')
        .mockResolvedValue({ identityId: alice.identityId, username: 'alice', keyId: 1, securityLevel: 1, restartFirst: true });
      fakeEngine.method('session.current').mockResolvedValue(null);
      fakeEngine.method('session.signInWithKey').mockResolvedValue(alice);
      render(<KeySignInScreen />);
      fireEvent.changeText(screen.getByTestId('key-input'), KEY);
      await act(async () => {
        jest.advanceTimersByTime(400);
      });
      await act(async () => fireEvent.press(screen.getByTestId('key-sign-in')));
      await act(async () => {
        jest.advanceTimersByTime(100);
      });
    };

    it('restarts into a boot bound to no account before signing in, when the engine asks: the boot is still bound to another', async () => {
      jest.mocked(engineSupervisor.restart).mockImplementation(() => {
        fakeEngine.setStatus({ state: 'ready', epoch: engineSupervisor.getStatus().epoch + 1 });
      });
      await boundToAnother();

      const restart = jest.mocked(engineSupervisor.restart);
      const signIn = fakeEngine.method('session.signInWithKey');
      expect(restart).toHaveBeenCalledTimes(1);
      expect(signIn).toHaveBeenCalledWith({ key: KEY });
      expect(restart.mock.invocationCallOrder[0]).toBeLessThan(signIn.mock.invocationCallOrder[0]);
      expect(fakeEngine.method('session.switchAccount')).not.toHaveBeenCalled();
      expect(loadSignedInAgain).not.toHaveBeenCalled();
      expect(mockGoBack).toHaveBeenCalled();
    });

    it('signs nothing in when that restart fails, and offers Try again', async () => {
      jest.mocked(engineSupervisor.restart).mockImplementation(() => {
        throw new Error('restart failed');
      });
      await boundToAnother();
      expect(fakeEngine.method('session.signInWithKey')).not.toHaveBeenCalled();
      expect(screen.getByTestId('key-error')).toBeTruthy();
      expect(screen.getByTestId('key-retry')).toBeTruthy();
      expect(mockGoBack).not.toHaveBeenCalled();
    });

    it('says on this screen when the switch failed for another reason, with Try again, and signs nothing in', async () => {
      useSessionStore.setState({
        status: 'signed-out',
        session: null,
        accounts: [{ identityId: alice.identityId, username: 'alice', method: 'key', lastUsedAt: new Date(), active: false }],
      });
      fakeEngine.method('session.checkKey').mockResolvedValue({ identityId: alice.identityId, username: 'alice', keyId: 2, securityLevel: 2 });
      fakeEngine.method('session.switchAccount').mockRejectedValue(Object.assign(new Error('timed out'), { code: 'ENGINE_TIMEOUT' }));
      await typeKeyAndSwitch();
      expect(screen.getByText("Couldn't switch accounts. Please try again.")).toBeTruthy();
      expect(screen.getByTestId('key-retry')).toBeTruthy();
      expect(fakeEngine.method('session.signInWithKey')).not.toHaveBeenCalled();
      expect(mockGoBack).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['being signed in again', true],
    ['added with "Add account"', false],
  ])(
    'signs a marked account %s in with the new key, never switching back to its old one, then reloads it (AUTH-14)',
    async (_flow, reauthFlow) => {
      markSessionExpired(alice.identityId);
      // The plain "Add account" flow has no target: the mark alone decides.
      useAccounts.setState({ reauth: reauthFlow ? alice.identityId : null });
      useSessionStore.setState({
        accounts: [{ identityId: alice.identityId, username: 'alice', method: 'key', lastUsedAt: new Date(), active: false }],
      });
      fakeEngine.method('session.checkKey').mockResolvedValue({ identityId: alice.identityId, username: 'alice', keyId: 2, securityLevel: 2 });
      fakeEngine.method('session.signInWithKey').mockImplementation(async () => {
        // The sign-in's session.changed clears the mark before the answer arrives.
        useExpiredSessions.setState({ ids: [] });
        return alice;
      });
      render(<KeySignInScreen />);
      fireEvent.changeText(screen.getByTestId('key-input'), KEY);
      await act(async () => {
        jest.advanceTimersByTime(400);
      });

      expect(screen.queryByText('Switch to this account')).toBeNull();
      await act(async () => fireEvent.press(screen.getByTestId('key-sign-in')));
      expect(fakeEngine.method('session.signInWithKey')).toHaveBeenCalledWith({ key: KEY });
      expect(fakeEngine.method('session.switchAccount')).not.toHaveBeenCalled();
      expect(engineSupervisor.restart).not.toHaveBeenCalled();
      expect(loadSignedInAgain).toHaveBeenCalledWith(alice);
      expect(mockGoBack).toHaveBeenCalled();
    },
  );
});

describe('sign-in methods (AUTH-03, AUTH-05)', () => {
  const walletSignIn = (
    kind: 'legacy' | 'app-connect',
    walletCarriers: CapabilitiesDTO['walletCarriers'] = kind === 'legacy' ? ['dash-key'] : ['dashpay'],
  ) => act(() => fakeEngine.setStatus({ info: { capabilities: { walletSignIn: kind, walletCarriers } as CapabilitiesDTO } }));
  beforeEach(() => walletSignIn('legacy'));

  it('explains a missing wallet and keeps the QR route', async () => {
    jest.spyOn(Linking, 'canOpenURL').mockResolvedValue(false);
    render(<SignInScreen />);
    await act(async () => {});

    expect(screen.getByTestId('sign-in-no-wallet')).toBeTruthy();
    expect(screen.queryByTestId('sign-in-open-wallet')).toBeNull();
    // "Get a Dash wallet" is the primary button: no second link to the same place.
    expect(screen.queryByTestId('sign-in-new-to-dash')).toBeNull();
    fireEvent.press(screen.getByTestId('sign-in-other-device'));
    expect(router.push).toHaveBeenCalledWith('/sign-in/qr');
  });

  it('says whose session expired when signing an account in again, and nothing for a leftover target (AUTH-14)', async () => {
    jest.spyOn(Linking, 'canOpenURL').mockResolvedValue(true);
    // Left over from a flow that ended: the account no longer needs signing in again.
    useAccounts.setState({ reauth: alice.identityId });
    const { unmount } = render(<SignInScreen />);
    await act(async () => {});
    expect(screen.queryByTestId('sign-in-reauth')).toBeNull();
    unmount();

    markSessionExpired(alice.identityId);
    useSessionStore.setState({
      accounts: [{ identityId: alice.identityId, username: 'alice.dash', method: 'key', lastUsedAt: new Date(), active: false }],
    });
    render(<SignInScreen />);
    await act(async () => {});
    expect(screen.getByTestId('sign-in-reauth')).toHaveTextContent(
      'Sign in again as @alice with its wallet or key.',
    );
  });

  it('leads with "Open wallet" when a wallet handles dash-key:, and hides the private key under "Advanced"', async () => {
    jest.spyOn(Linking, 'canOpenURL').mockResolvedValue(true);
    render(<SignInScreen />);
    await act(async () => {});

    fireEvent.press(screen.getByTestId('sign-in-open-wallet'));
    expect(router.push).toHaveBeenCalledWith('/sign-in/wallet');
    // Without an identity: the Dash wallet makes one.
    expect(screen.getByText('New to Dash?')).toBeTruthy();
    expect(screen.getByTestId('sign-in-new-to-dash')).toHaveTextContent('Get Dash Wallet');
    fireEvent.press(screen.getByTestId('sign-in-new-to-dash'));
    expect(WebBrowser.openBrowserAsync).toHaveBeenCalledWith('https://www.dash.org/download/');
    expect(screen.queryByTestId('sign-in-private-key')).toBeNull();
    expect(screen.getByTestId('sign-in-other-ways')).toHaveTextContent('Advanced');
    fireEvent.press(screen.getByTestId('sign-in-other-ways'));
    fireEvent.press(screen.getByTestId('sign-in-private-key'));
    expect(router.push).toHaveBeenCalledWith('/sign-in/key');
  });

  it('counts a wallet that answers for dashpay://connect for App Connect', async () => {
    jest.spyOn(Linking, 'canOpenURL').mockImplementation(async (url) => url === 'dashpay://connect');
    walletSignIn('app-connect');
    render(<SignInScreen />);
    await act(async () => {});
    expect(screen.getByTestId('sign-in-open-wallet')).toBeTruthy();
    expect(screen.queryByTestId('sign-in-no-wallet')).toBeNull();
  });

  it('does not count a dash-key:-only wallet for App Connect, which emits only dashpay://connect', async () => {
    jest.spyOn(Linking, 'canOpenURL').mockImplementation(async (url) => url === 'dash-key:yappr');
    walletSignIn('app-connect');
    render(<SignInScreen />);
    await act(async () => {});
    expect(screen.getByTestId('sign-in-no-wallet')).toBeTruthy();
    expect(screen.queryByTestId('sign-in-open-wallet')).toBeNull();
  });

  it('does not count a dashpay-only wallet for the legacy key exchange, which speaks only dash-key:', async () => {
    jest.spyOn(Linking, 'canOpenURL').mockImplementation(async (url) => url === 'dashpay://connect');
    render(<SignInScreen />);
    await act(async () => {});
    expect(screen.getByTestId('sign-in-no-wallet')).toBeTruthy();
    expect(screen.queryByTestId('sign-in-open-wallet')).toBeNull();
  });

  it('signs in with App Connect where the network runs it, on this device or another', async () => {
    jest.spyOn(Linking, 'canOpenURL').mockResolvedValue(true);
    walletSignIn('app-connect');
    render(<SignInScreen />);
    await act(async () => {});

    fireEvent.press(screen.getByTestId('sign-in-open-wallet'));
    expect(router.push).toHaveBeenCalledWith('/sign-in/connect?mode=wallet');
    fireEvent.press(screen.getByTestId('sign-in-other-device'));
    expect(router.push).toHaveBeenCalledWith('/sign-in/connect?mode=qr');
    expect(router.push).not.toHaveBeenCalledWith('/sign-in/wallet');
  });

  it('waits for the engine to say which wallet sign-in this network uses', async () => {
    jest.spyOn(Linking, 'canOpenURL').mockResolvedValue(true);
    act(() => fakeEngine.setStatus({ info: undefined }));
    render(<SignInScreen />);
    await act(async () => {});
    fireEvent.press(screen.getByTestId('sign-in-other-device'));
    expect(router.push).not.toHaveBeenCalled();
  });
});

describe('wallet requests show the QR code, the button and Copy link together', () => {
  const pending = { requestId: 'r1', uri: 'dash-key:r1', expiresAt: new Date(Date.now() + 600_000) };
  beforeEach(() => jest.spyOn(Linking, 'openURL').mockResolvedValue(true));
  afterEach(() => jest.mocked(Linking.openURL).mockRestore());

  it('the wallet sign-in on this device also shows the QR code and Copy link', () => {
    useKeyExchange.setState({ mode: 'wallet', phase: { name: 'waiting', request: pending }, request: pending });
    render(<WalletSignInScreen />);
    expect(screen.getByTestId('kx-qr')).toBeTruthy();
    expect(screen.getByTestId('kx-copy-link')).toBeTruthy();
    fireEvent.press(screen.getByTestId('kx-open-again'));
    expect(Linking.openURL).toHaveBeenCalledWith('dash-key:r1');
  });

  it.each(['wallet', 'qr'] as const)('the key registration shows all three in %s mode', (mode) => {
    useKeyExchange.setState({
      mode,
      phase: { name: 'registering', request: pending, uri: 'dash-st:r1', keys: [], slow: false },
      request: pending,
    });
    render(<RegisterKeysScreen />);
    expect(screen.getByTestId('kx-register-qr')).toBeTruthy();
    expect(screen.getByTestId('kx-copy-link')).toBeTruthy();
    fireEvent.press(screen.getByTestId('kx-continue-in-wallet'));
    expect(Linking.openURL).toHaveBeenCalledWith('dash-st:r1');
  });

  it('on this device says "Still confirming" only once "Continue in wallet" was pressed', () => {
    fakeEngine.method('session.awaitKeyRegistration').mockReturnValue(new Promise(() => undefined));
    useKeyExchange.setState({
      mode: 'wallet',
      phase: { name: 'registering', request: pending, uri: 'dash-st:r1', keys: [], slow: true },
      request: pending,
    });
    render(<RegisterKeysScreen />);
    expect(screen.queryByTestId('kx-check-now')).toBeNull();
    fireEvent.press(screen.getByTestId('kx-continue-in-wallet'));
    expect(screen.getByTestId('kx-check-now')).toBeTruthy();
  });
});

describe('key registration (AUTH-06)', () => {
  const pending = { requestId: 'r1', uri: 'dash-key:r1', expiresAt: new Date(Date.now() + 600_000) };
  const registration = { request: pending, uri: 'dash-st:r1', keys: [] };
  it('"Try again" after the request ended goes back to the QR screen for the new request', () => {
    fakeEngine.method('session.startKeyExchange').mockReturnValue(new Promise(() => undefined));
    useKeyExchange.setState({
      mode: 'qr',
      phase: { name: 'error', title: 'Sign-in failed', message: 'Expired', retry: 'start' },
      request: null,
    });
    render(<RegisterKeysScreen />);
    fireEvent.press(screen.getByTestId('kx-try-again'));

    expect(fakeEngine.method('session.startKeyExchange')).toHaveBeenCalled();
    expect(router.replace).toHaveBeenCalledWith('/sign-in/qr');
    expect(useKeyExchange.getState()).toMatchObject({ mode: 'qr', phase: { name: 'starting' } });
  });

  it('"Try again" after a failed check keeps checking the registration here', () => {
    fakeEngine.method('session.awaitKeyRegistration').mockReturnValue(new Promise(() => undefined));
    useKeyExchange.setState({
      mode: 'wallet',
      phase: { name: 'error', title: 'Sign-in failed', message: 'Offline', retry: 'registration', registration },
      request: pending,
    });
    render(<RegisterKeysScreen />);
    fireEvent.press(screen.getByTestId('kx-try-again'));

    expect(fakeEngine.method('session.awaitKeyRegistration')).toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalled();
  });
});

describe('terms gate (AUTH-09)', () => {
  beforeEach(() => useSessionStore.setState({ status: 'signed-in', session: alice, accounts: [] }));

  it('records acceptance for this identity and network', () => {
    render(<TermsGateScreen />);
    // Short and plain: no age line and no moderation lecture (those are in the Terms of Use).
    expect(screen.queryByText(/18 or older/)).toBeNull();
    expect(screen.queryByText(/centralized moderation|masternode/)).toBeNull();
    fireEvent.press(screen.getByTestId('terms-agree'));

    expect(Object.values(useTermsStore.getState().accepted)).toHaveLength(1);
    expect(Object.keys(useTermsStore.getState().accepted)[0]).toBe(`devnet-test:${alice.identityId}`);
    expect(router.back).toHaveBeenCalled();
  });

  it('"Not now" signs the account out', async () => {
    fakeEngine.method('session.signOut').mockResolvedValue(undefined);
    fakeEngine.method('session.accounts').mockResolvedValue([]);
    render(<TermsGateScreen />);

    await act(async () => {
      fireEvent.press(screen.getByTestId('terms-not-now'));
    });

    expect(fakeEngine.method('session.signOut')).toHaveBeenCalledWith({ identityId: alice.identityId });
    expect(useTermsStore.getState().accepted).toEqual({});
  });

  it('shows the full community rules on request', () => {
    render(<TermsGateScreen />);
    expect(screen.queryByText('Zero tolerance for abuse')).toBeNull();
    fireEvent.press(screen.getByTestId('terms-community-rules'));
    expect(screen.getByText('Zero tolerance for abuse')).toBeTruthy();
  });
});
