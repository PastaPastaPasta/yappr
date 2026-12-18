import type { CapabilitiesDTO, PostDTO, ProfileDTO, SessionDTO } from '@engine/api';
import { notifyManager, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react-native';
import { router } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { ActionSheetIOS, RefreshControl, StyleSheet } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { queryKeys } from '~/data/keys';
import { useSignInPrompt } from '~/data/require-auth';
import { useSessionStore } from '~/data/session';
import { advance, fakeEngine, ticket } from '~/data/testing/fake-engine';
import { waitOutRetry, withoutRetry, withProductionRetry } from '~/data/testing/production-retry';
import { resetWriteTracking } from '~/data/writes';
import { queryClient } from '~/state/query-client';
import { resetBlockDecisions, useAuthorBlocked } from '~/features/safety/block-state';
import { keepHandlesWhole } from '~/ui/handle';
import { fixturePost } from '~/ui/post/fixtures';
import { useToastStore } from '~/ui/toast';

import { ProfileScreen } from './ProfileScreen';

jest.mock('~/engine', () => jest.requireActual('~/data/testing/fake-engine').engineModule);
// The root of the profile's stack: another screen for a pushed profile, the profile itself at a tab root.
let mockStackRoot = 'home';
jest.mock('expo-router', () => ({
  router: { push: jest.fn(), back: jest.fn(), canGoBack: () => true, replace: jest.fn() },
  Stack: { Screen: () => null },
  useFocusEffect: jest.fn(),
  // canGoBack() also asks the tab navigator, which could go back to another tab.
  useNavigation: () => ({
    getState: () => ({ index: 1, routes: [{ key: mockStackRoot }, { key: 'post' }] }),
    canGoBack: () => true,
    goBack: jest.fn(),
  }),
  useRoute: () => ({ key: 'profile' }),
}));
jest.mock('expo-status-bar', () => ({ setStatusBarStyle: jest.fn() }));
// FlashList's own Jest setup (@shopify/flash-list/jestSetup): fixed layouts, so cells render.
jest.mock('@shopify/flash-list/dist/recyclerview/utils/measureLayout', () => {
  const layout = { x: 0, y: 0, width: 400, height: 900 };
  return {
    ...jest.requireActual('@shopify/flash-list/dist/recyclerview/utils/measureLayout'),
    measureParentSize: () => layout,
    measureFirstChildLayout: () => layout,
    measureItemLayout: () => ({ x: 0, y: 0, width: 400, height: 100 }),
  };
});

const VIEWER = 'as7CNcWaqWqJND2pxfnKjc6da6AhWVpsXGR92yraATc';
const OTHER = '53KCzjNSdd659otdCFWfKk46zPDuHzcn1LchBbNNHijz';

const viewer: SessionDTO = {
  identityId: VIEWER,
  network: 'devnet',
  username: 'jana',
  credits: 1n,
  hasEncryptionKey: true,
  method: 'key',
};

const profile = (overrides: Partial<ProfileDTO> = {}): ProfileDTO => ({
  id: OTHER,
  username: 'sigrid',
  usernames: ['sigrid', 'sigrid-alt'],
  displayName: 'Sigrid Dahl',
  avatar: { uri: null, dicebear: { style: 'thumbs', seed: OTHER } },
  hasProfile: true,
  bio: 'Home cook.',
  location: 'Colombo',
  website: 'https://sigrid.dev',
  pronouns: 'she/her',
  joinedAt: new Date(2026, 9, 1),
  stats: { posts: 1, followers: 3, following: 4 },
  viewer: { follows: false, blocks: false, blockedBy: null, isSelf: false },
  ...overrides,
});

const emptyPage = { items: [], cursor: null, hasMore: false };

function renderProfile(idOrName = OTHER, props: { ownTab?: boolean } = {}) {
  return render(
    <SafeAreaProvider initialMetrics={{ frame: { x: 0, y: 0, width: 390, height: 844 }, insets: { top: 47, left: 0, right: 0, bottom: 34 } }}>
      <QueryClientProvider client={queryClient}>
        <ProfileScreen idOrName={idOrName} {...props} />
      </QueryClientProvider>
    </SafeAreaProvider>,
  );
}

/** Lets the reads resolve and FlashList finish its layout pass (it measures on a timer). */
const flush = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });

beforeAll(() => {
  notifyManager.setScheduler((callback) => callback());
  queryClient.setDefaultOptions({ queries: { ...queryClient.getDefaultOptions().queries, retry: false } });
});
// Unanswered reads would otherwise keep retrying (and Jest from exiting).
afterEach(() => {
  queryClient.clear();
  withoutRetry();
});

let sheet: { options: string[]; choose: (label: string) => void } | null = null;

beforeEach(() => {
  jest.clearAllMocks();
  fakeEngine.reset();
  // A write a test left pending would keep its key busy for the next.
  resetWriteTracking();
  // A block decision a test made would hold for the next (features/safety).
  resetBlockDecisions();
  queryClient.clear();
  fakeEngine.setStatus({ info: { capabilities: { rankings: true } as CapabilitiesDTO } });
  useSessionStore.setState({ status: 'signed-in', session: viewer, accounts: [] });
  useToastStore.setState({ current: null });
  useSignInPrompt.setState({ open: false });
  fakeEngine.method('settings.get').mockResolvedValue({ gateMediaFromNonFollowed: false, sensitiveContentMode: 'blur' });
  fakeEngine.method('profiles.posts').mockResolvedValue(emptyPage);
  sheet = null;
  jest.spyOn(ActionSheetIOS, 'showActionSheetWithOptions').mockImplementation((options, callback) => {
    const labels = options.options;
    sheet = { options: labels, choose: (label) => callback(labels.indexOf(label)) };
  });
});

describe('ProfileScreen', () => {
  it('shows the header: name, handle, pronouns, bio, meta, counts and aliases', async () => {
    fakeEngine.method('profiles.get').mockResolvedValue(profile());
    renderProfile();
    await flush();

    expect(screen.getByTestId('profile-name')).toHaveTextContent('Sigrid Dahl');
    expect(screen.getByTestId('profile-handle')).toHaveTextContent('@sigrid');
    expect(screen.getByText('· she/her')).toBeTruthy();
    expect(screen.getByText('Home cook.')).toBeTruthy();
    expect(StyleSheet.flatten(screen.getByText('Home cook.').props.style)).toMatchObject({ textAlign: 'left' });
    expect(screen.getByText('Colombo')).toBeTruthy();
    expect(screen.getByTestId('profile-website')).toHaveTextContent('sigrid.dev');
    expect(screen.getByText('Joined Oct 2026')).toBeTruthy();
    expect(screen.getByText('Also known as @sigrid-alt')).toBeTruthy();
    expect(screen.getByLabelText('3 Followers')).toBeTruthy();
    expect(screen.getByLabelText('Message Sigrid Dahl')).toBeTruthy();
    expect(screen.getByTestId('profile-tabs-top')).toBeTruthy();
    expect(fakeEngine.method('profiles.posts')).toHaveBeenCalledWith({ id: OTHER, tab: 'posts', cursor: null });
    expect(await screen.findByText('No posts yet')).toBeTruthy();
    expect(screen.queryByTestId('profile-social-links')).toBeNull();
  });

  it('shows the social links as pills, opening only the http(s) ones', async () => {
    const open = jest.spyOn(WebBrowser, 'openBrowserAsync').mockResolvedValue({ type: 'opened' } as never);
    fakeEngine.method('profiles.get').mockResolvedValue(
      profile({
        socialLinks: [
          { platform: 'twitter', handle: '@sigrid' },
          { platform: 'email', handle: 'sigrid@example.com' },
          { platform: 'other', handle: 'javascript:alert(1)' },
          { platform: 'discord', handle: 'sigrid#1234' },
        ],
      }),
    );
    renderProfile();
    await flush();

    const pills = within(screen.getByTestId('profile-social-links')).getAllByTestId('profile-social-link');
    expect(pills.map((pill) => pill.props.accessibilityLabel)).toEqual([
      'Twitter/X: @sigrid',
      'Email: sigrid@example.com',
      'Other: javascript:alert(1)',
      'Discord: sigrid#1234',
    ]);
    expect(screen.getAllByRole('link', { name: /^(Twitter|Email|Other|Discord)/ })).toHaveLength(1);

    fireEvent.press(screen.getByRole('link', { name: 'Twitter/X: @sigrid' }));
    expect(open).toHaveBeenCalledWith('https://x.com/sigrid');
    for (const name of ['Email: sigrid@example.com', 'Other: javascript:alert(1)', 'Discord: sigrid#1234']) {
      fireEvent.press(screen.getByLabelText(name));
    }
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('right-aligns an RTL paragraph of the bio', async () => {
    fakeEngine.method('profiles.get').mockResolvedValue(profile({ bio: 'Home cook.\nשלום עולם' }));
    renderProfile();
    await flush();

    const style = (text: string) => StyleSheet.flatten(screen.getByText(text).props.style);
    expect(style('Home cook.')).toMatchObject({ textAlign: 'left', writingDirection: 'ltr' });
    expect(style('שלום עולם')).toMatchObject({ textAlign: 'right', writingDirection: 'rtl' });
  });

  it('follows at once, and asks before unfollowing', async () => {
    fakeEngine.method('profiles.get').mockResolvedValue(profile());
    const pending = ticket({ op: 'follow', target: { identityId: OTHER } });
    fakeEngine.method('graph.follow').mockResolvedValue(pending);
    renderProfile();
    await flush();

    await act(async () => fireEvent.press(screen.getByTestId('profile-follow')));
    expect(fakeEngine.method('graph.follow')).toHaveBeenCalledWith(OTHER);
    expect(screen.getByTestId('profile-follow')).toHaveAccessibleName('Following Sigrid Dahl');
    expect(screen.getByLabelText('4 Followers')).toBeTruthy();
    expect(useToastStore.getState().current?.message).toBe('Following!');
    act(() => fakeEngine.emit('write.status', advance(pending, { state: 'confirmed' })));

    fakeEngine.method('graph.unfollow').mockResolvedValue(ticket({ op: 'unfollow', target: { identityId: OTHER } }));
    fireEvent.press(screen.getByTestId('profile-follow'));
    expect(sheet?.options).toEqual(['Unfollow', 'Cancel']);
    await act(async () => sheet?.choose('Unfollow'));
    expect(fakeEngine.method('graph.unfollow')).toHaveBeenCalledWith(OTHER);
    expect(screen.getByTestId('profile-follow')).toHaveAccessibleName('Follow Sigrid Dahl');
    expect(screen.getByLabelText('3 Followers')).toBeTruthy();
  });

  it("says on the profile when the person hasn't set up messaging yet, by handle (D-900)", async () => {
    fakeEngine.method('profiles.get').mockResolvedValue(profile());
    fakeEngine
      .method('dm.startDirect')
      .mockRejectedValue(Object.assign(new Error("This person hasn't set up messaging yet."), { code: 'PEER_NO_MESSAGING' }));
    renderProfile();
    await flush();

    await act(async () => fireEvent.press(screen.getByTestId('profile-message')));
    expect(fakeEngine.method('dm.startDirect')).toHaveBeenCalledWith(OTHER);
    expect(useToastStore.getState().current?.message).toBe(keepHandlesWhole("@sigrid hasn't set up messaging yet."));
    // Stays on the profile: New message would only fail the same way.
    expect(router.push).not.toHaveBeenCalledWith(expect.objectContaining({ pathname: '/messages/new' }));
  });

  it('rolls the follow back when the write is refused', async () => {
    fakeEngine.method('profiles.get').mockResolvedValue(profile());
    fakeEngine.method('graph.follow').mockRejectedValue(Object.assign(new Error('Not enough credits'), { code: 'INSUFFICIENT_CREDITS' }));
    renderProfile();
    await flush();

    await act(async () => fireEvent.press(screen.getByTestId('profile-follow')));
    await flush();
    expect(fakeEngine.method('graph.follow')).toHaveBeenCalledWith(OTHER);
    expect(screen.getByTestId('profile-follow')).toHaveAccessibleName('Follow Sigrid Dahl');
    expect(screen.getByLabelText('3 Followers')).toBeTruthy();
  });

  it('asks a signed-out reader to sign in instead of following', async () => {
    useSessionStore.setState({ status: 'signed-out', session: null });
    fakeEngine.method('profiles.get').mockResolvedValue(profile({ viewer: undefined }));
    renderProfile();
    await flush();
    fireEvent.press(screen.getByTestId('profile-follow'));
    expect(fakeEngine.method('graph.follow')).not.toHaveBeenCalled();
    expect(useSignInPrompt.getState().open).toBe(true);
  });

  it("shows a signed-out reader the private feed badge after a pull to refresh finds one", async () => {
    useSessionStore.setState({ status: 'signed-out', session: null });
    fakeEngine.setStatus({ info: { capabilities: { privateFeeds: true } as CapabilitiesDTO } });
    fakeEngine.method('profiles.get').mockResolvedValue(profile({ viewer: undefined }));
    const hasFeed = fakeEngine.method('privateFeed.hasFeed').mockResolvedValue(false);
    renderProfile();
    await flush();
    expect(hasFeed).toHaveBeenCalledWith(OTHER);
    expect(screen.queryByTestId('profile-private-badge')).toBeNull();

    hasFeed.mockResolvedValue(true);
    await act(async () => {
      screen.UNSAFE_getByType(RefreshControl).props.onRefresh();
    });
    await flush();
    expect(hasFeed).toHaveBeenCalledTimes(2);
    expect(hasFeed).toHaveBeenLastCalledWith(OTHER, { fresh: true });
    expect(screen.getByTestId('profile-private-badge')).toBeTruthy();
  });

  it('reads the badge afresh when the pull comes before the first read is back', async () => {
    useSessionStore.setState({ status: 'signed-out', session: null });
    fakeEngine.setStatus({ info: { capabilities: { privateFeeds: true } as CapabilitiesDTO } });
    fakeEngine.method('profiles.get').mockResolvedValue(profile({ viewer: undefined }));
    let answerFirst: (hasFeed: boolean) => void = () => undefined;
    const hasFeed = fakeEngine
      .method('privateFeed.hasFeed')
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => { answerFirst = resolve; }))
      .mockResolvedValue(true);
    renderProfile();
    await flush();
    expect(hasFeed).toHaveBeenCalledTimes(1);

    await act(async () => {
      screen.UNSAFE_getByType(RefreshControl).props.onRefresh();
    });
    await flush();
    expect(hasFeed).toHaveBeenLastCalledWith(OTHER, { fresh: true });
    await act(async () => answerFirst(false));
    expect(screen.getByTestId('profile-private-badge')).toBeTruthy();
  });

  it('reads a signed-in reader’s private feed access again on pull to refresh, never the signed-out badge read', async () => {
    fakeEngine.setStatus({
      info: { capabilities: { privateFeeds: true, repostable: { post: true, reply: true }, bookmarkable: { post: true, reply: true } } as CapabilitiesDTO },
    });
    fakeEngine.method('profiles.get').mockResolvedValue(profile());
    const access = fakeEngine.method('privateFeed.access').mockResolvedValue({ hasFeed: false, status: 'none', messagingKey: 'ready' });
    const locked = fixturePost({ id: 'p-locked', author: { ...fixturePost().author, id: OTHER }, encrypted: true }) as PostDTO;
    fakeEngine.method('profiles.posts').mockResolvedValue({ items: [locked], cursor: null, hasMore: false });
    const read = fakeEngine
      .method('privateFeed.read')
      .mockResolvedValue({ state: 'locked', reason: 'none', feedOwnerId: OTHER, own: false, messagingKey: 'ready' } as never);
    renderProfile();
    await flush();
    expect(access).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenLastCalledWith('p-locked');

    access.mockResolvedValue({ hasFeed: true, status: 'approved', messagingKey: 'ready' });
    read.mockResolvedValue({ state: 'open', text: 'Approved just now', feedOwnerId: OTHER, own: false, followerCount: null } as never);
    await act(async () => {
      screen.UNSAFE_getByType(RefreshControl).props.onRefresh();
    });
    await flush();
    expect(access).toHaveBeenCalledTimes(2);
    expect(access).toHaveBeenLastCalledWith(OTHER, { fresh: true });
    // The locked post is read again, afresh: the pull may be what opens it.
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenLastCalledWith('p-locked', { fresh: expect.any(String) });
    expect(screen.getByText('Approved just now')).toBeTruthy();
    expect(fakeEngine.method('privateFeed.hasFeed')).not.toHaveBeenCalled();
  });

  it('reads every private post on the tab afresh on a pull, one pull’s reads under one id', async () => {
    fakeEngine.setStatus({
      info: { capabilities: { privateFeeds: true, repostable: { post: true, reply: true }, bookmarkable: { post: true, reply: true } } as CapabilitiesDTO },
    });
    fakeEngine.method('profiles.get').mockResolvedValue(profile());
    fakeEngine.method('privateFeed.access').mockResolvedValue({ hasFeed: true, status: 'approved', messagingKey: 'ready' });
    const author = { ...fixturePost().author, id: OTHER };
    const items = ['p-open', 'p-elsewhere', 'p-locked'].map((id) => fixturePost({ id, author, encrypted: true }) as PostDTO);
    fakeEngine.method('profiles.posts').mockResolvedValue({ items, cursor: null, hasMore: false });
    const read = fakeEngine.method('privateFeed.read').mockImplementation(async (id: string) => {
      if (id === 'p-open') return { state: 'open', text: 'Already open', feedOwnerId: OTHER, own: false, followerCount: null } as never;
      const feedOwnerId = id === 'p-elsewhere' ? 'someone-else' : OTHER;
      return { state: 'locked', reason: 'pending', feedOwnerId, own: false, messagingKey: 'ready' } as never;
    });
    renderProfile();
    await flush();
    expect(read).toHaveBeenCalledTimes(3);

    const pull = async () => {
      read.mockClear();
      await act(async () => {
        screen.UNSAFE_getByType(RefreshControl).props.onRefresh();
      });
      await flush();
      // Open cards too: one that failed since, or the owner's audience count, may have changed.
      expect(read.mock.calls.map(([id]) => id).sort()).toEqual(['p-elsewhere', 'p-locked', 'p-open']);
      const ids = new Set(read.mock.calls.map(([, options]) => (options as { fresh: string }).fresh));
      expect(ids.size).toBe(1);
      return [...ids][0];
    };
    // A second pull never shares the lookups of the first, which may predate an approval.
    expect(await pull()).not.toBe(await pull());
  });

  it('reads a locked post afresh when the pull comes before its first read is back', async () => {
    fakeEngine.setStatus({
      info: { capabilities: { privateFeeds: true, repostable: { post: true, reply: true }, bookmarkable: { post: true, reply: true } } as CapabilitiesDTO },
    });
    fakeEngine.method('profiles.get').mockResolvedValue(profile());
    fakeEngine.method('privateFeed.access').mockResolvedValue({ hasFeed: true, status: 'approved', messagingKey: 'ready' });
    const locked = fixturePost({ id: 'p-locked', author: { ...fixturePost().author, id: OTHER }, encrypted: true }) as PostDTO;
    fakeEngine.method('profiles.posts').mockResolvedValue({ items: [locked], cursor: null, hasMore: false });
    let answerFirst: (dto: unknown) => void = () => undefined;
    const read = fakeEngine
      .method('privateFeed.read')
      .mockImplementationOnce(() => new Promise((resolve) => { answerFirst = resolve; }) as never)
      .mockResolvedValue({ state: 'open', text: 'Approved just now', feedOwnerId: OTHER, own: false, followerCount: null } as never);
    renderProfile();
    await flush();
    expect(read).toHaveBeenCalledTimes(1);

    await act(async () => {
      screen.UNSAFE_getByType(RefreshControl).props.onRefresh();
    });
    await flush();
    expect(read).toHaveBeenLastCalledWith('p-locked', { fresh: expect.any(String) });
    await act(async () => answerFirst({ state: 'locked', reason: 'pending', feedOwnerId: OTHER, own: false, messagingKey: 'ready' }));
    expect(screen.getByText('Approved just now')).toBeTruthy();
  });

  it('reads private feed access afresh on a pull to refresh, retry included, and only then', async () => {
    withProductionRetry();
    fakeEngine.setStatus({ info: { capabilities: { privateFeeds: true } as CapabilitiesDTO } });
    fakeEngine.method('profiles.get').mockResolvedValue(profile());
    const access = fakeEngine.method('privateFeed.access').mockResolvedValue({ hasFeed: true, status: 'none', messagingKey: 'ready' });
    renderProfile();
    await flush();
    expect(access).toHaveBeenLastCalledWith(OTHER);

    // The refresh's first read fails; TanStack's retry must read afresh too.
    jest.useFakeTimers();
    access.mockRejectedValueOnce(Object.assign(new Error('down'), { code: 'TIMEOUT' }));
    const calls = access.mock.calls.length;
    await act(async () => {
      screen.UNSAFE_getByType(RefreshControl).props.onRefresh();
    });
    await waitOutRetry();
    expect(access.mock.calls.slice(calls)).toEqual([[OTHER, { fresh: true }], [OTHER, { fresh: true }]]);

    await act(async () => {
      await queryClient.refetchQueries({ queryKey: queryKeys.privateFeed.access(OTHER) });
    });
    expect(access).toHaveBeenLastCalledWith(OTHER);
  });

  it('replaces the tabs with the blocked notice, and unblocks optimistically', async () => {
    fakeEngine.method('profiles.get').mockResolvedValue(profile({ viewer: { follows: false, blocks: true, blockedBy: 'self', isSelf: false } }));
    fakeEngine.method('safety.unblock').mockResolvedValue(ticket({ op: 'unblock', target: { identityId: OTHER } }));
    renderProfile();
    await flush();

    expect(screen.getByText('You blocked this user')).toBeTruthy();
    expect(screen.queryByTestId('profile-tabs')).toBeNull();
    expect(screen.queryByLabelText('Message Sigrid Dahl')).toBeNull();
    expect(fakeEngine.method('profiles.posts')).not.toHaveBeenCalled();

    await act(async () => fireEvent.press(screen.getByText('Unblock')));
    expect(fakeEngine.method('safety.unblock')).toHaveBeenCalledWith(OTHER);
    expect(screen.queryByText('You blocked this user')).toBeNull();
    expect(screen.getByTestId('profile-tabs')).toBeTruthy();
    // The shared unblock (features/safety): the author's posts come back everywhere else too.
    expect(renderHook(() => useAuthorBlocked(OTHER, true)).result.current).toBe(false);
  });

  it('brings the blocked notice back when the unblock is refused (a followed block list)', async () => {
    const blocked = profile({ viewer: { follows: false, blocks: true, blockedBy: 'self', isSelf: false } });
    fakeEngine.method('profiles.get').mockResolvedValue(blocked);
    fakeEngine
      .method('safety.unblock')
      .mockRejectedValue(Object.assign(new Error('Blocked through a block list you follow'), { code: 'STILL_BLOCKED' }));
    renderProfile();
    await flush();

    await act(async () => fireEvent.press(screen.getByText('Unblock')));
    await flush();
    expect(fakeEngine.method('safety.unblock')).toHaveBeenCalledWith(OTHER);
    expect(screen.getByText('You blocked this user')).toBeTruthy();
    expect(screen.queryByTestId('profile-tabs')).toBeNull();
  });

  it('says when the block comes from a followed block list, with no Unblock (PROF-11)', async () => {
    fakeEngine
      .method('profiles.get')
      .mockResolvedValue(profile({ viewer: { follows: false, blocks: true, blockedBy: 'list', isSelf: false } }));
    renderProfile();
    await flush();

    expect(screen.getByText('This user is blocked')).toBeTruthy();
    expect(screen.getByText('A block list you follow hides their posts.')).toBeTruthy();
    expect(screen.queryByText('Unblock')).toBeNull();
    expect(screen.queryByTestId('profile-tabs')).toBeNull();
  });

  it('offers "Report @handle" where the contract takes profile reports, never on the viewer’s own profile', async () => {
    const menuIds = () =>
      (screen.getByTestId('profile-menu').props.actions as { id: string; title: string }[]).map((action) => action.id);
    fakeEngine.method('profiles.get').mockResolvedValue(profile());
    const first = renderProfile();
    await flush();
    expect(menuIds()).not.toContain('report');
    first.unmount();

    fakeEngine.setStatus({ info: { capabilities: { rankings: true, reports: true, profileReports: true } as CapabilitiesDTO } });
    const second = renderProfile();
    await flush();
    const menu = screen.getByTestId('profile-menu');
    expect(menu.props.actions).toContainEqual(expect.objectContaining({ id: 'report', title: keepHandlesWhole('Report @sigrid') }));
    act(() => fireEvent(menu, 'pressAction', { nativeEvent: { event: 'report' } }));
    expect(router.push).toHaveBeenCalledWith({ pathname: '/report/[postId]', params: { postId: OTHER, kind: 'profile' } });
    second.unmount();

    fakeEngine.method('profiles.get').mockResolvedValue(
      profile({ id: VIEWER, username: 'jana', viewer: { follows: false, blocks: false, blockedBy: null, isSelf: true } }),
    );
    renderProfile(VIEWER);
    await flush();
    expect(menuIds()).not.toContain('report');
  });

  it('treats the Profile tab as the viewer’s own while the session restores', async () => {
    useSessionStore.setState({ status: 'unknown', session: null, accounts: [] });
    fakeEngine.method('profiles.get').mockResolvedValue(
      profile({ id: VIEWER, username: 'jana', displayName: 'Jana Abara', viewer: undefined }),
    );
    renderProfile(VIEWER, { ownTab: true });
    await flush();

    expect(screen.getByTestId('profile-edit')).toBeTruthy();
    expect(screen.getByTestId('profile-settings')).toBeTruthy();
    expect(screen.queryByTestId('profile-follow')).toBeNull();
    expect(screen.queryByLabelText('Message Jana Abara')).toBeNull();
  });

  it('has Back on a pushed profile and none at the Profile tab root', async () => {
    fakeEngine.method('profiles.get').mockResolvedValue(
      profile({ id: VIEWER, username: 'jana', displayName: 'Jana Abara', viewer: undefined }),
    );
    renderProfile(VIEWER, { ownTab: true });
    await flush();
    expect(screen.getByTestId('profile-back')).toBeTruthy();

    // A pushed screen above the root (index 1) still leaves the root without Back.
    mockStackRoot = 'profile';
    try {
      screen.unmount();
      renderProfile(VIEWER, { ownTab: true });
      await flush();
      expect(screen.queryByTestId('profile-back')).toBeNull();
    } finally {
      mockStackRoot = 'home';
    }
  });

  it('shows the own profile with Edit profile and the username card when nameless', async () => {
    fakeEngine.method('profiles.get').mockResolvedValue(
      profile({ id: VIEWER, username: null, usernames: [], hasProfile: false, displayName: 'User yraATc', viewer: { follows: false, blocks: false, blockedBy: null, isSelf: true } }),
    );
    renderProfile(VIEWER, { ownTab: true });
    await flush();

    fireEvent.press(screen.getByTestId('profile-edit'));
    expect(router.push).toHaveBeenCalledWith('/profile/edit');
    expect(screen.queryByTestId('profile-follow')).toBeNull();
    // Nameless: the truncated id is the name, and copies.
    expect(screen.getByTestId('profile-copy-id')).toBeTruthy();
    expect(screen.getByText('Get a username')).toBeTruthy();
    fireEvent.press(screen.getByTestId('username-card-dismiss'));
    expect(screen.queryByText('Get a username')).toBeNull();
  });

  it('says "Joined recently" for an identity without a profile document, as web, but not when the read fails', async () => {
    fakeEngine
      .method('profiles.get')
      .mockResolvedValue(profile({ hasProfile: false, bio: undefined, location: undefined, website: undefined, pronouns: undefined, joinedAt: undefined }));
    renderProfile();
    await flush();
    expect(screen.getByText('Joined recently')).toBeTruthy();

    queryClient.clear();
    fakeEngine.method('profiles.get').mockRejectedValue(new Error('The profile could not be read'));
    renderProfile();
    await flush();
    expect(screen.getByTestId('profile-error')).toBeTruthy();
    expect(screen.queryByText('Joined recently')).toBeNull();
  });

  it('keeps a non-followed banner gated until the media setting says otherwise', async () => {
    let settle: (value: { gateMediaFromNonFollowed: boolean; sensitiveContentMode: 'blur' }) => void = () => undefined;
    fakeEngine.method('settings.get').mockReturnValue(new Promise((resolve) => (settle = resolve)));
    fakeEngine.method('profiles.get').mockResolvedValue(profile({ bannerUrl: 'https://example.com/banner.jpg' }));
    renderProfile();
    await flush();
    // The banner is decorative, so hidden from accessibility.
    const hidden = { includeHiddenElements: true };
    expect(screen.getByTestId('profile-banner', hidden)).toBeTruthy();
    expect(screen.queryByTestId('profile-banner-image', hidden)).toBeNull();

    await act(async () => settle({ gateMediaFromNonFollowed: false, sensitiveContentMode: 'blur' }));
    await flush();
    expect(screen.getByTestId('profile-banner-image', hidden)).toBeTruthy();
  });

  it('gates an NSFW profile behind the interstitial', async () => {
    fakeEngine.method('profiles.get').mockResolvedValue(profile({ nsfw: true }));
    renderProfile();
    await flush();
    expect(screen.getByText('This profile may contain adult content')).toBeTruthy();
    expect(screen.queryByTestId('profile-header')).toBeNull();
    fireEvent.press(screen.getByTestId('profile-nsfw-view'));
    expect(screen.getByTestId('profile-header')).toBeTruthy();
  });

  it('says when a user does not exist, and when an id is invalid', async () => {
    fakeEngine.method('profiles.get').mockResolvedValue(null);
    renderProfile();
    await flush();
    expect(screen.getByText('User not found')).toBeTruthy();

    queryClient.clear();
    renderProfile('not/a valid id');
    await flush();
    expect(screen.getByText('Invalid identity ID')).toBeTruthy();
  });

  // A post deleted on another device must leave Top on a pull to refresh,
  // not wait out the engine's minute-long ranked page (RC16-I-04).
  it('reads the Top tab afresh on a pull to refresh, retry included, and only then', async () => {
    withProductionRetry();
    fakeEngine.method('profiles.get').mockResolvedValue(profile());
    const posts = fakeEngine.method('profiles.posts');
    renderProfile();
    await flush();
    fireEvent.press(screen.getByTestId('profile-tabs-top'));
    await flush();
    const top = { id: OTHER, tab: 'top', cursor: null };
    expect(posts).toHaveBeenLastCalledWith(top);

    // The refresh's first read fails; TanStack's retry must read afresh too.
    jest.useFakeTimers();
    posts.mockRejectedValueOnce(Object.assign(new Error('down'), { code: 'TIMEOUT' }));
    const calls = posts.mock.calls.length;
    await act(async () => {
      screen.UNSAFE_getByType(RefreshControl).props.onRefresh();
    });
    await waitOutRetry();
    expect(posts.mock.calls.slice(calls)).toEqual([[{ ...top, refresh: true }], [{ ...top, refresh: true }]]);

    await act(async () => {
      await queryClient.refetchQueries({ queryKey: queryKeys.profile.posts(OTHER, 'top') });
    });
    expect(fakeEngine.method('profiles.posts')).toHaveBeenLastCalledWith({ id: OTHER, tab: 'top', cursor: null });
  });

  it('keeps the Top tab’s posts when a pull to refresh fails, and says so (FEED-06)', async () => {
    // Posts render here, so the cards need what each kind of post allows.
    const capabilities = { rankings: true, repostable: { post: true, reply: true }, bookmarkable: { post: true, reply: false } };
    fakeEngine.setStatus({ info: { capabilities: capabilities as CapabilitiesDTO } });
    fakeEngine.method('profiles.get').mockResolvedValue(profile());
    const posts = fakeEngine.method('profiles.posts');
    posts.mockResolvedValue({ items: [fixturePost({ id: 't1', content: 'most liked of theirs' }) as PostDTO], cursor: null, hasMore: false });
    renderProfile();
    await flush();
    fireEvent.press(screen.getByTestId('profile-tabs-top'));
    await flush();
    expect(screen.getByText('most liked of theirs')).toBeTruthy();

    posts.mockRejectedValue(Object.assign(new Error('down'), { code: 'TIMEOUT' }));
    await act(async () => {
      screen.UNSAFE_getByType(RefreshControl).props.onRefresh();
    });
    await flush();

    expect(posts).toHaveBeenLastCalledWith({ id: OTHER, tab: 'top', cursor: null, refresh: true });
    expect(screen.getByText('most liked of theirs')).toBeTruthy();
    expect(useToastStore.getState().current?.message).toMatch(/temporarily unavailable/);
  });

  it('names what each reply on the Replies tab answers: a handle, a nameless author’s id, or a parent that is gone', async () => {
    const capabilities = { rankings: true, repostable: { post: true, reply: true }, bookmarkable: { post: true, reply: false } };
    fakeEngine.setStatus({ info: { capabilities: capabilities as CapabilitiesDTO } });
    fakeEngine.method('profiles.get').mockResolvedValue(profile());
    const named = fixturePost({ id: 'p-named' });
    const nameless = fixturePost({
      id: 'p-nameless',
      author: { ...named.author, id: 'NamelessAuthorId1234', username: null, displayName: 'User 1234' },
    });
    const reply = (id: string, extra: object) => ({ ...fixturePost({ id, kind: 'reply' }), parentRemoved: false, ...extra }) as PostDTO;
    fakeEngine.method('profiles.posts').mockResolvedValue({
      items: [
        reply('r-named', { parent: named }),
        reply('r-nameless', { parent: nameless }),
        reply('r-gone', { parentId: 'p-gone', parentRemoved: true }),
        reply('r-gone-reply', { parentId: 'p-gone-reply', parentRemoved: true, parentRemovedKind: 'reply' }),
        reply('r-taken-down', { parentId: 'p-taken-down', parentRemoved: true, parentRemovedKind: 'reply' }),
        reply('r-deleted', { parent: { ...named, id: 'p-deleted', deleted: true } }),
      ],
      cursor: null,
      hasMore: false,
    });
    // Each gone parent's removal lookup: one the moderators removed, one unanswered, one its author deleted.
    const missingStates = fakeEngine.method('moderation.missingStates');
    missingStates.mockImplementation(async ([target]: { id: string }[]) => {
      if (target.id === 'p-taken-down') return { 'p-taken-down': { state: 'removed', reason: 'Spam links' } };
      if (target.id === 'p-gone') return new Promise(() => undefined);
      return { [target.id]: { state: 'deleted' } };
    });
    renderProfile();
    await flush();
    fireEvent.press(screen.getByTestId('profile-tabs-replies'));
    await flush();

    expect(missingStates).toHaveBeenCalledWith([{ id: 'p-gone', proven: true }]);
    expect(missingStates).toHaveBeenCalledWith([{ id: 'p-gone-reply', kind: 'reply', proven: true }]);
    expect(screen.getByTestId('stub-parent-r-taken-down')).toHaveTextContent(
      /This reply was removed by community moderators\.\s*Reason: Spam links/,
    );
    expect(screen.getByTestId('post-card-r-taken-down').props.accessibilityLabel).toContain(
      'Replying to: This reply was removed by community moderators. Reason: Spam links',
    );
    expect(screen.getByTestId('post-card-r-named')).toHaveTextContent(`Replying to @${named.author.username}`, { exact: false });
    expect(screen.getByTestId('post-card-r-nameless')).toHaveTextContent('Replying to Nameless...Id1234', { exact: false });
    expect(screen.getByTestId('post-card-r-nameless')).not.toHaveTextContent('@User 1234', { exact: false });
    expect(screen.getByTestId('parent-embed-r-nameless')).toHaveTextContent('User 1234', { exact: false });
    expect(screen.getByTestId('stub-parent-r-gone')).toHaveTextContent('This post is unavailable.');
    expect(screen.getByTestId('stub-parent-r-gone-reply')).toHaveTextContent('This reply was deleted by its author.');
    expect(screen.getByTestId('post-card-r-deleted')).toHaveTextContent(`Replying to @${named.author.username}`, { exact: false });
    expect(screen.getByTestId('stub-parent-r-deleted')).toHaveTextContent('This post was deleted by its author.');
    expect(screen.queryByTestId('stub-parent-r-named')).toBeNull();
  });

  it('embeds the parent of each reply on the Replies tab, gated and blocked as a quote is, and opens it', async () => {
    const capabilities = { rankings: true, repostable: { post: true, reply: true }, bookmarkable: { post: true, reply: false } };
    fakeEngine.setStatus({ info: { capabilities: capabilities as CapabilitiesDTO } });
    fakeEngine.method('profiles.get').mockResolvedValue(profile());
    const parent = fixturePost({ id: 'p-shown', content: 'What should we ship first?' });
    const flagged = fixturePost({ id: 'p-nsfw', content: 'spicy parent', sensitive: true });
    const blocked = fixturePost({ id: 'p-blocked', content: 'from a blocked account', viewer: { ...fixturePost().viewer!, authorBlocked: true } });
    const reply = (id: string, extra: object) => ({ ...fixturePost({ id, kind: 'reply' }), parentRemoved: false, ...extra }) as PostDTO;
    fakeEngine.method('profiles.posts').mockResolvedValue({
      items: [reply('r-shown', { parent }), reply('r-nsfw', { parent: flagged }), reply('r-blocked', { parent: blocked })],
      cursor: null,
      hasMore: false,
    });
    renderProfile();
    await flush();
    fireEvent.press(screen.getByTestId('profile-tabs-replies'));
    await flush();

    const embed = screen.getByTestId('parent-embed-r-shown');
    expect(embed).toHaveTextContent('What should we ship first?', { exact: false });
    expect(screen.getByTestId('post-card-r-shown')).toHaveTextContent(`Replying to @${parent.author.username}`, { exact: false });
    expect(screen.getByTestId('post-card-r-shown').props.accessibilityLabel).toContain(
      `Replying to @${parent.author.username}: ${parent.author.displayName}, What should we ship first?.`,
    );
    fireEvent.press(embed);
    expect(router.push).toHaveBeenCalledWith({ pathname: '/post/[id]', params: { id: 'p-shown' } });

    expect(screen.getByTestId('parent-embed-r-nsfw')).toBeTruthy();
    expect(screen.queryByText('spicy parent')).toBeNull();
    expect(screen.getByText('spicy parent', { includeHiddenElements: true })).toBeTruthy();
    expect(screen.getByTestId('post-card-r-nsfw').props.accessibilityLabel).not.toContain('spicy parent');

    expect(screen.queryByTestId('parent-embed-r-blocked')).toBeNull();
    expect(screen.getByTestId('stub-parent-r-blocked')).toHaveTextContent('Post from an account you blocked');
    expect(screen.getByTestId('post-card-r-blocked')).not.toHaveTextContent('from a blocked account', { exact: false });
  });

  it('loads the tab picked, with each tab’s own empty state', async () => {
    fakeEngine.method('profiles.get').mockResolvedValue(profile());
    renderProfile();
    await flush();
    fireEvent.press(screen.getByTestId('profile-tabs-mentions'));
    await flush();
    expect(fakeEngine.method('profiles.posts')).toHaveBeenCalledWith({ id: OTHER, tab: 'mentions', cursor: null });
    expect(screen.getByText('No mentions yet')).toBeTruthy();
    expect(queryClient.getQueryData(queryKeys.profile.posts(OTHER, 'mentions'))).toBeDefined();
  });
});
