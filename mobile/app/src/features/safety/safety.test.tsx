import type {
  BlockedUserDTO,
  BlockListChoiceDTO,
  CapabilitiesDTO,
  DmStatusDTO,
  EngineErrorCode,
  OwnReportDTO,
  PostDTO,
  ProfileDTO,
  SessionDTO,
  SettingsDTO,
} from '@engine/api';
import { notifyManager, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react-native';
import * as Clipboard from 'expo-clipboard';
import { router, useLocalSearchParams } from 'expo-router';
import type { ReactElement } from 'react';
import { Alert, Linking, View, type AlertButton } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { queryKeys } from '~/data/keys';
import { useEngineQuery } from '~/data/queries';
import { useSessionStore } from '~/data/session';
import { advance, fakeEngine, ticket } from '~/data/testing/fake-engine';
import { resetWriteTracking, sendWrite } from '~/data/writes';
import { PostItem } from '~/features/post/PostItem';
import { queryClient } from '~/state/query-client';
import { syncStorage } from '~/state/storage';
import { AUTHORS, VIEWER_ID, fixturePost } from '~/ui/post/fixtures';
import { useToastStore } from '~/ui/toast';

import { BlockedAccountsScreen } from './BlockedAccountsScreen';
import { BlockListsScreen } from './BlockListsScreen';
import { blockWrite, refetchAfterBlockListChange, resetBlockDecisions } from './block-state';
import { BlockScreen } from './BlockScreen';
import { copy } from './copy';
import { ReportScreen } from './ReportScreen';
import { usePostSafety } from './use-post-safety';

jest.mock('~/engine', () => jest.requireActual('~/data/testing/fake-engine').engineModule);
jest.mock('expo-router', () => ({
  router: { push: jest.fn(), back: jest.fn(), replace: jest.fn(), canGoBack: () => true },
  useLocalSearchParams: jest.fn(() => ({})),
  Stack: { Screen: () => null },
}));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(async () => true) }));
jest.mock('expo-web-browser', () => ({ openBrowserAsync: jest.fn(async () => ({ type: 'opened' })) }));
jest.mock('@shopify/flash-list/dist/recyclerview/utils/measureLayout', () => {
  const layout = { x: 0, y: 0, width: 400, height: 900 };
  return {
    ...jest.requireActual('@shopify/flash-list/dist/recyclerview/utils/measureLayout'),
    measureParentSize: () => layout,
    measureFirstChildLayout: () => layout,
    measureItemLayout: () => ({ x: 0, y: 0, width: 400, height: 100 }),
  };
});

const BOB = AUTHORS.bob;
const CAPABILITIES = {
  reports: true,
  reportsResolved: true,
  repostable: { post: true, reply: true },
  bookmarkable: { post: true, reply: true },
} as CapabilitiesDTO;

const SETTINGS: SettingsDTO = {
  linkPreviewsEnabled: true,
  gateMediaFromNonFollowed: true,
  sendReadReceipts: false,
  sensitiveContentMode: 'blur',
  notificationSettings: {
    likes: true,
    reposts: true,
    replies: true,
    follows: true,
    mentions: true,
    messages: true,
    blogPosts: true,
    store: true,
  },
  payWith: 'credits',
  feedLanguage: 'en',
};

const viewer: SessionDTO = {
  identityId: VIEWER_ID,
  network: 'devnet',
  username: 'alice',
  credits: 1n,
  hasEncryptionKey: true,
  method: 'key',
};

const IMAGE = { type: 'image' as const, url: 'https://example.com/a.jpg', width: 1200, height: 675 };

/** `dm.status` on DM v5, with Messages unlocked on this device or not. */
function dmStatus(locked: boolean): DmStatusDTO {
  return {
    backend: 'v5',
    locked,
    ready: !locked,
    unreadTotal: 0,
    unreadConversations: 0,
    capReached: false,
    retention: locked ? null : 'never',
    blocked: [],
    recovery: null,
    error: null,
  };
}

function profileOf(blocks: boolean): ProfileDTO {
  return {
    id: BOB.id,
    username: 'bob',
    usernames: ['bob'],
    displayName: BOB.displayName,
    avatar: BOB.avatar,
    hasProfile: true,
    stats: { posts: 3, followers: 1, following: 2 },
    viewer: { follows: false, blocks, blockedBy: blocks ? 'self' : null, isSelf: false },
  };
}

const params = useLocalSearchParams as jest.Mock;
const toastMessage = () => useToastStore.getState().current?.message;
const settle = () => act(async () => undefined);

function withProviders(ui: ReactElement) {
  return render(
    <SafeAreaProvider
      initialMetrics={{ frame: { x: 0, y: 0, width: 400, height: 900 }, insets: { top: 0, left: 0, right: 0, bottom: 0 } }}
    >
      <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>
    </SafeAreaProvider>,
  );
}

/** A list of posts read from the cache, as feeds render them, so optimistic changes show. */
function CachedList({ removal }: { removal?: 'hide' | 'stub' }) {
  const { data } = useEngineQuery(queryKeys.feed.home({ tab: 'forYou' }), async () => [] as PostDTO[], {
    enabled: false,
  });
  return (
    <View>
      {(data ?? []).map((post) => (
        <PostItem key={post.id} post={post} removal={removal} />
      ))}
    </View>
  );
}

function renderPosts(posts: PostDTO[], removal?: 'hide' | 'stub') {
  queryClient.setQueryData(queryKeys.feed.home({ tab: 'forYou' }), posts);
  return withProviders(<CachedList removal={removal} />);
}

function setSettings(patch: Partial<SettingsDTO>) {
  queryClient.setQueryData(queryKeys.settings, { ...SETTINGS, ...patch });
}

beforeAll(() => notifyManager.setScheduler((callback) => callback()));
afterAll(() => queryClient.clear());

beforeEach(() => {
  jest.clearAllMocks();
  fakeEngine.reset();
  queryClient.clear();
  resetWriteTracking();
  resetBlockDecisions();
  fakeEngine.setStatus({ state: 'ready', info: { capabilities: CAPABILITIES } });
  fakeEngine.method('settings.get').mockResolvedValue(SETTINGS);
  setSettings({});
  useSessionStore.setState({ status: 'signed-in', session: viewer, accounts: [] });
  useToastStore.setState({ current: null });
  params.mockReturnValue({});
});

describe('content gates on posts', () => {
  it('covers NSFW posts in Warn first, shows them in Always show', () => {
    renderPosts([fixturePost({ id: 'nsfw', sensitive: true })]);
    expect(screen.getByTestId('sensitive-gate')).toBeTruthy();

    act(() => setSettings({ sensitiveContentMode: 'show' }));
    expect(screen.queryByTestId('sensitive-gate')).toBeNull();
  });

  it('drops a bare repost of an NSFW post in Hide, but keeps the cover on other cards', () => {
    const target = fixturePost({ id: 'target', sensitive: true });
    const repost = fixturePost({ id: 'repost', author: AUTHORS.carol, content: '', bareRepost: true, quoted: target, quotedPostId: 'target' });
    setSettings({ sensitiveContentMode: 'hide' });
    renderPosts([repost, fixturePost({ id: 'flagged', sensitive: true })]);

    expect(screen.queryByTestId('post-card-target')).toBeNull();
    expect(screen.getByTestId('post-card-flagged')).toBeTruthy();
    expect(screen.getByTestId('sensitive-gate')).toBeTruthy();
  });

  it('holds back media from authors the viewer does not follow until Show', () => {
    const stranger = fixturePost({
      id: 'stranger',
      media: [IMAGE],
      viewer: { ...fixturePost().viewer!, followsAuthor: false },
    });
    renderPosts([stranger, fixturePost({ id: 'friend', media: [IMAGE] })]);

    expect(screen.getAllByTestId('media-gate')).toHaveLength(1);
    fireEvent.press(screen.getByTestId('media-gate-show'));
    expect(screen.queryByTestId('media-gate')).toBeNull();
  });

  it("gates a stranger's card without attachments too, so a link-preview image waits", () => {
    const textOnly = fixturePost({ id: 'link', viewer: { ...fixturePost().viewer!, followsAuthor: false } });
    const { result } = renderHook(() => usePostSafety(textOnly, textOnly, 'hide', VIEWER_ID), {
      wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
    });
    expect(result.current.gates.mediaGated).toBe(true);
    act(() => result.current.gates.onRevealMedia());
    expect(result.current.gates.mediaGated).toBe(false);
  });

  it("gates a reply's parent by the parent's author, and marks a blocked one", () => {
    const reply = fixturePost({ id: 'reply', kind: 'reply' });
    const parent = fixturePost({
      id: 'parent',
      author: AUTHORS.carol,
      sensitive: true,
      viewer: { ...fixturePost().viewer!, followsAuthor: false, authorBlocked: true },
    });
    const { result } = renderHook(() => usePostSafety(reply, reply, 'hide', VIEWER_ID, parent), {
      wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
    });
    expect(result.current.gates).toMatchObject({ mediaGated: false, replyParentNsfwGated: true, replyParentMediaGated: true });
    expect(result.current.parent?.viewer?.authorBlocked).toBe(true);
    expect(result.current.hidden).toBe(false);
  });

  it('never gates own media, gates everyone signed out, and gates nothing with the setting off', () => {
    const own = fixturePost({ id: 'own', author: AUTHORS.alice, media: [IMAGE] });
    renderPosts([own]);
    expect(screen.queryByTestId('media-gate')).toBeNull();

    act(() => useSessionStore.setState({ status: 'signed-out', session: null, accounts: [] }));
    expect(screen.getByTestId('media-gate')).toBeTruthy();

    act(() => setSettings({ gateMediaFromNonFollowed: false }));
    expect(screen.queryByTestId('media-gate')).toBeNull();
  });

  describe('while the engine restores the session (D-L3a-009)', () => {
    const stranger = () =>
      fixturePost({ id: 'stranger', media: [IMAGE], viewer: { ...fixturePost().viewer!, followsAuthor: false } });
    const cards = () => [
      fixturePost({ id: 'own', author: AUTHORS.alice, media: [IMAGE] }),
      fixturePost({ id: 'friend', media: [IMAGE] }),
      stranger(),
    ];

    beforeEach(() => useSessionStore.setState({ status: 'unknown', session: null, accounts: [] }));
    afterEach(() => syncStorage.removeItem('yappr.session.identity'));

    it("never flashes the gate on the last account's own or followed media", () => {
      syncStorage.setItem('yappr.session.identity', VIEWER_ID);
      renderPosts(cards());
      expect(screen.getAllByTestId('media-gate')).toHaveLength(1);

      // Restored signed out after all: everything waits behind Show again.
      act(() => useSessionStore.setState({ status: 'signed-out', session: null, accounts: [] }));
      expect(screen.getAllByTestId('media-gate')).toHaveLength(3);
    });

    it('gates everything when nobody was signed in last time', () => {
      renderPosts(cards());
      expect(screen.getAllByTestId('media-gate')).toHaveLength(3);
    });
  });

  it('gates until the settings answer (nothing flagged shows before)', () => {
    queryClient.removeQueries({ queryKey: queryKeys.settings });
    fakeEngine.method('settings.get').mockReturnValue(new Promise(() => undefined));
    renderPosts([fixturePost({ id: 'early', sensitive: true })]);
    expect(screen.getByTestId('sensitive-gate')).toBeTruthy();
  });
});

describe('blocking', () => {
  const bobPosts = () => [
    fixturePost({ id: 'b1' }),
    fixturePost({ id: 'b2', content: 'Second post' }),
    fixturePost({ id: 'c1', author: AUTHORS.carol }),
  ];

  it("removes the author's posts from lists at once, and brings them back when the block fails", async () => {
    const pending = ticket({ op: 'block', target: { identityId: BOB.id } });
    fakeEngine.method('safety.block').mockResolvedValue(pending);
    renderPosts(bobPosts());

    const user = { username: 'bob', displayName: 'Bob', avatar: BOB.avatar };
    await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: BOB.id, block: true, user, handle: '@bob' }));
    expect(fakeEngine.method('safety.block')).toHaveBeenCalledWith(BOB.id, null);
    expect(screen.queryByTestId('post-card-b1')).toBeNull();
    expect(screen.queryByTestId('post-card-b2')).toBeNull();
    expect(screen.getByTestId('post-card-c1')).toBeTruthy();
    // Not confirmed yet: nothing says "Blocked" (RC16-A-02).
    expect(toastMessage()).toBeUndefined();
    // No Messages capability: nothing to block there.
    expect(fakeEngine.method('dm.setBlocked')).not.toHaveBeenCalled();

    act(() =>
      fakeEngine.emit(
        'write.status',
        advance(pending, {
          state: 'failed',
          error: { code: 'UNKNOWN', consensusCode: null, outcome: 'refused', retryable: false, userMessage: '' },
        }),
      ),
    );
    expect(screen.getByTestId('post-card-b1')).toBeTruthy();
    // The block's own sentence, naming who; web's generic text never shows.
    expect(toastMessage()).toBe("Couldn't block @bob. Try again.");
  });

  it('collapses a blocked author in threads, and their quotes everywhere', async () => {
    fakeEngine.method('safety.block').mockResolvedValue(ticket({ op: 'block' }));
    const quote = fixturePost({ id: 'q1', author: AUTHORS.carol, quotedPostId: 'b1', quoted: fixturePost({ id: 'b1' }) });
    renderPosts([fixturePost({ id: 'r1', kind: 'reply' }), quote], 'stub');

    await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: BOB.id, block: true }));
    expect(screen.getByText('Reply from an account you blocked')).toBeTruthy();
    expect(screen.getByText('Post from an account you blocked')).toBeTruthy();
    expect(screen.getByTestId('post-card-q1')).toBeTruthy();
  });

  it('asks the engine, in one batch, whether quoted authors are blocked from before this session', async () => {
    fakeEngine.method('safety.isBlocked').mockResolvedValue({ [BOB.id]: true, [AUTHORS.carol.id]: false });
    const quoteOf = (id: string, quoted: PostDTO) =>
      fixturePost({ id, author: AUTHORS.alice, quotedPostId: quoted.id, quoted });
    renderPosts([
      quoteOf('q1', fixturePost({ id: 'b1' })),
      quoteOf('q2', fixturePost({ id: 'c1', author: AUTHORS.carol, content: 'Carol says hi' })),
    ]);
    await settle();

    expect(fakeEngine.method('safety.isBlocked')).toHaveBeenCalledTimes(1);
    expect(fakeEngine.method('safety.isBlocked').mock.calls[0][0]).toEqual(
      expect.arrayContaining([BOB.id, AUTHORS.carol.id]),
    );
    expect(screen.getAllByText('Post from an account you blocked')).toHaveLength(1);
    expect(screen.getByText('Carol says hi')).toBeTruthy();
  });

  it('keeps a block made here across a relaunch, before the lists are read again (SR-25)', async () => {
    fakeEngine.method('safety.block').mockResolvedValue(ticket({ op: 'block' }));
    renderPosts(bobPosts());
    await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: BOB.id, block: true }));
    expect(screen.queryByTestId('post-card-b1')).toBeNull();

    // A relaunch: the decisions in memory are gone, the persisted feed is what the engine read before the block.
    act(() => resetBlockDecisions());
    expect(screen.queryByTestId('post-card-b1')).toBeNull();
  });

  it('never caches a failed block-status read as "not blocked" (SR-31)', async () => {
    fakeEngine.method('safety.isBlocked').mockRejectedValue(Object.assign(new Error('offline'), { code: 'NETWORK' }));
    renderPosts([fixturePost({ id: 'q1', author: AUTHORS.alice, quotedPostId: 'b1', quoted: fixturePost({ id: 'b1' }) })]);
    await settle();
    expect(fakeEngine.method('safety.isBlocked')).toHaveBeenCalled();
    expect(queryClient.getQueryData(queryKeys.blockStatus(BOB.id))).toBeUndefined();

    // The engine answers on the next ask: the quote collapses.
    fakeEngine.method('safety.isBlocked').mockResolvedValue({ [BOB.id]: true });
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: queryKeys.blockStatusAll });
    });
    expect(screen.getByText('Post from an account you blocked')).toBeTruthy();
  });

  it('forgets block decisions when the account changes, so the engine decides again', async () => {
    fakeEngine.method('safety.block').mockResolvedValue(ticket({ op: 'block' }));
    renderPosts(bobPosts());
    await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: BOB.id, block: true }));
    expect(screen.queryByTestId('post-card-b1')).toBeNull();

    // Signed out, then back in: an unblock made elsewhere meanwhile shows. (The sign-out resets the
    // cache; the posts read again say not blocked.)
    act(() => useSessionStore.setState({ status: 'signed-out', session: null, accounts: [] }));
    act(() => useSessionStore.setState({ status: 'signed-in', session: viewer, accounts: [] }));
    act(() => queryClient.setQueryData(queryKeys.feed.home({ tab: 'forYou' }), bobPosts()));
    expect(screen.getByTestId('post-card-b1')).toBeTruthy();
  });

  it('keeps a post the engine reports as blocked out of lists', () => {
    renderPosts([fixturePost({ id: 'b1', viewer: { ...fixturePost().viewer!, authorBlocked: true } })]);
    expect(screen.queryByTestId('post-card-b1')).toBeNull();
  });

  it('marks only what the engine filters by block status stale once confirmed', async () => {
    const pending = ticket({ op: 'block', target: { identityId: BOB.id } });
    fakeEngine.method('safety.block').mockResolvedValue(pending);
    const keys = {
      feed: queryKeys.feed.home({ tab: 'forYou' }),
      detail: queryKeys.post.detail('x'),
      thread: queryKeys.post.thread('x'),
      stats: queryKeys.post.stats('x'),
      ownReport: queryKeys.post.ownReport('x'),
      profilePosts: queryKeys.profile.posts(BOB.id, 'posts'),
      followers: queryKeys.profile.followers(BOB.id),
    };
    for (const key of Object.values(keys)) queryClient.setQueryData(key, []);
    await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: BOB.id, block: true }));
    act(() => fakeEngine.emit('write.status', advance(pending, { state: 'confirmed' })));

    const stale = (key: readonly unknown[]) => queryClient.getQueryState(key)?.isInvalidated;
    expect([keys.feed, keys.detail, keys.thread, keys.profilePosts].map(stale)).toEqual([true, true, true, true]);
    expect([keys.stats, keys.ownReport, keys.followers].map(stale)).toEqual([false, false, false]);
  });

  it('says "Blocked @bob" only once the block is confirmed (RC16-A-02)', async () => {
    const pending = ticket({ op: 'block', target: { identityId: BOB.id } });
    fakeEngine.method('safety.block').mockResolvedValue(pending);
    await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: BOB.id, block: true, handle: '@bob' }));
    expect(toastMessage()).toBeUndefined();

    act(() => fakeEngine.emit('write.status', advance(pending, { state: 'confirmed' })));
    expect(toastMessage()).toBe('Blocked @bob');
  });

  it('never says blocked for one stalled past its deadline: it stays busy while the app checks (RC16-A-02)', async () => {
    const pending = ticket({ op: 'block', target: { identityId: BOB.id } });
    fakeEngine.method('safety.block').mockResolvedValue(pending);
    renderPosts(bobPosts());
    await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: BOB.id, block: true, handle: '@bob' }));
    act(() =>
      fakeEngine.emit(
        'write.status',
        advance(pending, {
          state: 'unconfirmed',
          error: { code: 'STILL_SENDING', consensusCode: null, outcome: 'unknown', retryable: false, userMessage: '' },
        }),
      ),
    );
    expect(toastMessage()).toBeUndefined();
    // It may still land: the author stays hidden, as asked.
    expect(screen.queryByTestId('post-card-b1')).toBeNull();
  });

  it('says a followed block list still blocks after an unblock', async () => {
    const pending = ticket({ op: 'unblock', target: { identityId: BOB.id } });
    fakeEngine.method('safety.unblock').mockResolvedValue(pending);
    await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: BOB.id, block: false }));
    act(() =>
      fakeEngine.emit(
        'write.status',
        advance(pending, {
          state: 'failed',
          error: { code: 'STILL_BLOCKED', consensusCode: null, outcome: 'local', retryable: false, userMessage: 'x' },
        }),
      ),
    );
    expect(toastMessage()).toBe(copy.toast.stillBlocked);
    expect(toastMessage()).toBe('Unblocked, but a block list you follow still hides them.');
  });

  describe('on DM v5, one Block covers Messages too: the engine follows it there (SAFE-01, SAFE-02)', () => {
    const failed = {
      state: 'failed' as const,
      error: { code: 'UNKNOWN' as const, consensusCode: null, outcome: 'refused' as const, retryable: false, userMessage: '' },
    };

    beforeEach(() => {
      fakeEngine.setStatus({ state: 'ready', info: { capabilities: { ...CAPABILITIES, dm: 'v5' } } });
      // The engine says whether the call changed anything.
      fakeEngine.method('dm.setBlocked').mockResolvedValue(true);
    });

    it('leaves Messages to the engine, and re-reads their status once the block is confirmed (RC16-A-02)', async () => {
      const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
      const pending = ticket({ op: 'block', target: { identityId: BOB.id } });
      fakeEngine.method('safety.block').mockResolvedValue(pending);
      await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: BOB.id, block: true }));
      expect(invalidate).not.toHaveBeenCalledWith({ queryKey: queryKeys.dm.status });

      // The engine blocked them in Messages as the block confirmed (also after a relaunch): the app only re-reads.
      await act(async () => fakeEngine.emit('write.status', advance(pending, { state: 'confirmed' })));
      expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.dm.status });
      expect(fakeEngine.method('dm.setBlocked')).not.toHaveBeenCalled();
      invalidate.mockRestore();
    });

    it('leaves Messages alone when a block fails, stalls, or is proved never to have landed (RC16-A-02)', async () => {
      const first = ticket({ op: 'block', target: { identityId: BOB.id } });
      fakeEngine.method('safety.block').mockResolvedValue(first);
      await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: BOB.id, block: true }));
      await act(async () => fakeEngine.emit('write.status', advance(first, failed)));

      const second = ticket({ op: 'block', target: { identityId: BOB.id } });
      fakeEngine.method('safety.block').mockResolvedValue(second);
      await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: BOB.id, block: true }));
      await act(async () =>
        fakeEngine.emit(
          'write.status',
          advance(second, {
            state: 'unconfirmed',
            error: { code: 'STILL_SENDING', consensusCode: null, outcome: 'unknown', retryable: false, userMessage: '' },
          }),
        ),
      );
      await act(async () =>
        fakeEngine.emit(
          'write.status',
          advance(second, {
            state: 'unconfirmed',
            retryable: true,
            error: { code: 'NOT_RECORDED', consensusCode: null, outcome: 'not-recorded', retryable: true, userMessage: 'Checked.' },
          }),
        ),
      );
      // Nothing was saved in Messages, so nothing outlives the block there after a relaunch.
      expect(fakeEngine.method('dm.setBlocked')).not.toHaveBeenCalled();
    });

    describe('a block and an unblock never overlap (QA rc7 review 5419256414)', () => {
      const unconfirmed = { state: 'unconfirmed' as const };

      it('refuses an unblock while the block may still land, and sends it once the block is settled', async () => {
        const blocking = ticket({ op: 'block', target: { identityId: BOB.id } });
        fakeEngine.method('safety.block').mockResolvedValue(blocking);
        await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: BOB.id, block: true }));
        act(() => fakeEngine.emit('write.status', advance(blocking, unconfirmed)));

        // Nothing sent, nothing changed (Messages included), and a plain word why.
        await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: BOB.id, block: false }));
        expect(fakeEngine.method('safety.unblock')).not.toHaveBeenCalled();
        expect(fakeEngine.method('dm.setBlocked')).not.toHaveBeenCalled();
        expect(toastMessage()).toBe('Still blocking this account. Try again in a moment.');

        // The block confirmed (the engine follows it in Messages), and the unblock goes.
        fakeEngine.method('safety.unblock').mockResolvedValue(ticket({ op: 'unblock', target: { identityId: BOB.id } }));
        await act(async () => fakeEngine.emit('write.status', advance(blocking, { state: 'confirmed' })));
        await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: BOB.id, block: false }));
        expect(fakeEngine.method('safety.unblock')).toHaveBeenCalledWith(BOB.id);
      });

      it('shows the sheet busy while a block may still land, then offers Unblock once it settles', async () => {
        params.mockReturnValue({ userId: BOB.id });
        fakeEngine.method('profiles.get').mockResolvedValue(profileOf(false));
        fakeEngine.method('dm.status').mockResolvedValue(dmStatus(false));
        const blocking = ticket({ op: 'block', target: { identityId: BOB.id } });
        fakeEngine.method('safety.block').mockResolvedValue(blocking);
        await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: BOB.id, block: true }));
        act(() => fakeEngine.emit('write.status', advance(blocking, unconfirmed)));
        withProviders(<BlockScreen />);
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        // Shown as asked and not done yet: "Block @bob?" with its button busy, and the app checking.
        expect(screen.getByText('Block @bob?')).toBeTruthy();
        expect(screen.getByTestId('block-confirm')).toHaveTextContent('Blocking…');
        expect(screen.getByTestId('block-confirm')).toBeDisabled();
        expect(screen.getByTestId('block-unconfirmed')).toHaveTextContent(
          "Your block hasn't been confirmed yet. We'll keep checking.Check again",
        );

        // A check proved it landed: settled, and Unblock is offered again.
        act(() => fakeEngine.emit('write.status', advance(blocking, { state: 'confirmed' })));
        expect(screen.getByTestId('unblock-confirm')).toHaveTextContent('Unblock');
        expect(screen.getByTestId('unblock-confirm')).toBeEnabled();
      });

      it('holds a block back the same way while an unblock may still land', async () => {
        const unblocking = ticket({ op: 'unblock', target: { identityId: BOB.id } });
        fakeEngine.method('safety.unblock').mockResolvedValue(unblocking);
        await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: BOB.id, block: false }));
        act(() => fakeEngine.emit('write.status', advance(unblocking, unconfirmed)));
        await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: BOB.id, block: true }));
        expect(fakeEngine.method('safety.block')).not.toHaveBeenCalled();
        expect(toastMessage()).toBe('Still unblocking this account. Try again in a moment.');
        // Proved absent: settled (and undone), so a block can go.
        act(() =>
          fakeEngine.emit(
            'write.status',
            advance(unblocking, {
              state: 'unconfirmed',
              retryable: true,
              error: { code: 'NOT_RECORDED', consensusCode: null, outcome: 'not-recorded', retryable: true, userMessage: 'Checked.' },
            }),
          ),
        );
        fakeEngine.method('safety.block').mockResolvedValue(ticket({ op: 'block', target: { identityId: BOB.id } }));
        await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: BOB.id, block: true }));
        expect(fakeEngine.method('safety.block')).toHaveBeenCalled();
      });
    });

    it('says "Unblocked" once an unblock is confirmed, leaving Messages to the engine', async () => {
      const pending = ticket({ op: 'unblock', target: { identityId: BOB.id } });
      fakeEngine.method('safety.unblock').mockResolvedValue(pending);
      await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: BOB.id, block: false, handle: '@bob' }));
      expect(fakeEngine.method('dm.setBlocked')).not.toHaveBeenCalled();
      expect(toastMessage()).toBeUndefined();

      await act(async () => fakeEngine.emit('write.status', advance(pending, { state: 'confirmed' })));
      expect(fakeEngine.method('dm.setBlocked')).not.toHaveBeenCalled();
      expect(toastMessage()).toBe('Unblocked @bob');
    });

    it('keeps them blocked, everywhere, when the unblock could not read the block and sent nothing', async () => {
      const blocking = ticket({ op: 'block', target: { identityId: BOB.id } });
      fakeEngine.method('safety.block').mockResolvedValue(blocking);
      renderPosts(bobPosts());
      await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: BOB.id, block: true, handle: '@bob' }));
      await act(async () => fakeEngine.emit('write.status', advance(blocking, { state: 'confirmed' })));
      expect(screen.queryByTestId('post-card-b1')).toBeNull();

      const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
      const pending = ticket({ op: 'unblock', target: { identityId: BOB.id } });
      fakeEngine.method('safety.unblock').mockResolvedValue(pending);
      await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: BOB.id, block: false, handle: '@bob' }));
      await act(async () =>
        fakeEngine.emit(
          'write.status',
          advance(pending, {
            state: 'failed',
            retryable: true,
            error: { code: 'NETWORK', consensusCode: null, outcome: 'not-sent', retryable: true, userMessage: '' },
          }),
        ),
      );
      // Never "Unblocked", the posts stay hidden, and Messages are neither touched nor re-read.
      expect(toastMessage()).toBe("Couldn't unblock @bob. Try again.");
      expect(screen.queryByTestId('post-card-b1')).toBeNull();
      expect(fakeEngine.method('dm.setBlocked')).not.toHaveBeenCalled();
      expect(invalidate).not.toHaveBeenCalledWith({ queryKey: queryKeys.dm.status });
      invalidate.mockRestore();
    });

    it('re-reads Messages when a followed block list keeps the posts hidden after an unblock', async () => {
      const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
      const pending = ticket({ op: 'unblock', target: { identityId: BOB.id } });
      fakeEngine.method('safety.unblock').mockResolvedValue(pending);
      await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: BOB.id, block: false }));

      await act(async () =>
        fakeEngine.emit(
          'write.status',
          advance(pending, {
            state: 'failed',
            error: { code: 'STILL_BLOCKED', consensusCode: null, outcome: 'local', retryable: false, userMessage: 'x' },
          }),
        ),
      );
      // The own block is gone all the same: the engine lifts it in Messages, and the app re-reads them.
      expect(fakeEngine.method('dm.setBlocked')).not.toHaveBeenCalled();
      expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.dm.status });
      invalidate.mockRestore();
    });

    it('never touches Messages on the legacy backend, which follows the account blocks itself', async () => {
      fakeEngine.setStatus({ state: 'ready', info: { capabilities: { ...CAPABILITIES, dm: 'legacy' } } });
      fakeEngine.method('safety.block').mockResolvedValue(ticket({ op: 'block' }));
      await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: BOB.id, block: true }));
      expect(fakeEngine.method('dm.setBlocked')).not.toHaveBeenCalled();
    });
  });
});

describe('BlockScreen', () => {
  beforeEach(() => params.mockReturnValue({ userId: BOB.id }));

  const flush = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

  it('asks first, sends the note, and closes once the block is confirmed', async () => {
    fakeEngine.method('profiles.get').mockResolvedValue(profileOf(false));
    const pending = ticket({ op: 'block', target: { identityId: BOB.id } });
    fakeEngine.method('safety.block').mockResolvedValue(pending);
    withProviders(<BlockScreen />);
    await settle();

    expect(screen.getByText('Block @bob?')).toBeTruthy();
    // The public note waits behind "Add a note".
    expect(screen.queryByTestId('block-note')).toBeNull();
    fireEvent.press(screen.getByTestId('block-add-note'));
    expect(screen.getByText('Anyone can see this note.')).toBeTruthy();
    fireEvent.changeText(screen.getByTestId('block-note'), '  spam bot  ');
    await act(async () => fireEvent.press(screen.getByTestId('block-confirm')));

    expect(fakeEngine.method('safety.block')).toHaveBeenCalledWith(BOB.id, { message: 'spam bot' });
    // On its way: the sheet stays, busy, and nothing says "Blocked" yet (RC16-A-02).
    expect(router.back).not.toHaveBeenCalled();
    expect(toastMessage()).toBeUndefined();
    expect(screen.getByTestId('block-confirm')).toHaveTextContent('Blocking…');
    expect(screen.getByTestId('block-confirm')).toBeDisabled();
    expect(screen.getByTestId('block-cancel')).toHaveTextContent('Close');

    act(() => fakeEngine.emit('write.status', advance(pending, { state: 'confirmed' })));
    expect(router.back).toHaveBeenCalled();
    expect(toastMessage()).toBe('Blocked @bob');
  });

  it('brings the form back and says so when the block fails, with nothing left blocked (RC16-A-02)', async () => {
    fakeEngine.method('profiles.get').mockResolvedValue(profileOf(false));
    const pending = ticket({ op: 'block', target: { identityId: BOB.id } });
    fakeEngine.method('safety.block').mockResolvedValue(pending);
    withProviders(<BlockScreen />);
    await settle();
    await act(async () => fireEvent.press(screen.getByTestId('block-confirm')));
    expect(screen.getByTestId('block-confirm')).toHaveTextContent('Blocking…');

    act(() =>
      fakeEngine.emit(
        'write.status',
        advance(pending, {
          state: 'failed',
          error: { code: 'UNKNOWN', consensusCode: null, outcome: 'refused', retryable: false, userMessage: '' },
        }),
      ),
    );
    expect(router.back).not.toHaveBeenCalled();
    expect(toastMessage()).toBe("Couldn't block @bob. Try again.");
    expect(screen.getByTestId('block-confirm')).toHaveTextContent('Block');
    expect(screen.getByTestId('block-confirm')).toBeEnabled();
    expect(screen.getByTestId('block-cancel')).toHaveTextContent('Cancel');
  });

  it('says a stalled block is not confirmed yet, and "Check again" checks it now (RC16-A-02)', async () => {
    fakeEngine.method('profiles.get').mockResolvedValue(profileOf(false));
    const pending = ticket({ op: 'block', target: { identityId: BOB.id } });
    fakeEngine.method('safety.block').mockResolvedValue(pending);
    withProviders(<BlockScreen />);
    await settle();
    await act(async () => fireEvent.press(screen.getByTestId('block-confirm')));
    expect(screen.queryByTestId('block-unconfirmed')).toBeNull();

    const unconfirmed = advance(pending, {
      state: 'unconfirmed',
      error: { code: 'STILL_SENDING', consensusCode: null, outcome: 'unknown', retryable: false, userMessage: '' },
    });
    act(() => fakeEngine.emit('write.status', unconfirmed));
    expect(toastMessage()).toBeUndefined();
    expect(router.back).not.toHaveBeenCalled();
    expect(screen.getByTestId('block-confirm')).toHaveTextContent('Blocking…');
    expect(screen.getByTestId('block-unconfirmed')).toHaveTextContent(/Your block hasn't been confirmed yet/);

    fakeEngine.method('writes.check').mockImplementationOnce(async () => {
      const landed = advance(unconfirmed, { state: 'confirmed' });
      setTimeout(() => fakeEngine.emit('write.status', landed), 0);
      return landed;
    });
    await act(async () => fireEvent.press(screen.getByTestId('block-check-again')));
    await flush();
    expect(fakeEngine.method('writes.check')).toHaveBeenCalledWith(pending.id);
    expect(toastMessage()).toBe('Blocked @bob');
    expect(router.back).toHaveBeenCalled();
  });

  it('blocks without a note when none was added', async () => {
    fakeEngine.method('profiles.get').mockResolvedValue(profileOf(false));
    fakeEngine.method('safety.block').mockResolvedValue(ticket({ op: 'block' }));
    withProviders(<BlockScreen />);
    await settle();
    await act(async () => fireEvent.press(screen.getByTestId('block-confirm')));
    expect(fakeEngine.method('safety.block')).toHaveBeenCalledWith(BOB.id, null);
  });

  it.each([
    [
      'v5',
      "They won't be able to message you, and you won't see their posts or replies. Blocks are public on Dash Platform.",
    ],
    [
      'legacy',
      "You won't see their posts or replies. They can still message you, but it won't show as unread. Blocks are public on Dash Platform.",
    ],
    [undefined, "You won't see their posts or replies. Blocks are public on Dash Platform."],
  ] as const)('promises only what a block does to %s messages (SR-20)', async (dm, body) => {
    fakeEngine.setStatus({ state: 'ready', info: { capabilities: { ...CAPABILITIES, dm } as CapabilitiesDTO } });
    fakeEngine.method('profiles.get').mockResolvedValue(profileOf(false));
    fakeEngine.method('dm.status').mockResolvedValue(dmStatus(false));
    withProviders(<BlockScreen />);
    await settle();
    expect(screen.getByText(body)).toBeTruthy();
  });

  it('on DM v5 with Messages locked on this device, promises nothing about messages', async () => {
    fakeEngine.setStatus({ state: 'ready', info: { capabilities: { ...CAPABILITIES, dm: 'v5' } } });
    fakeEngine.method('profiles.get').mockResolvedValue(profileOf(false));
    fakeEngine.method('dm.status').mockResolvedValue(dmStatus(true));
    withProviders(<BlockScreen />);
    await settle();
    expect(screen.getByText("You won't see their posts or replies. Blocks are public on Dash Platform.")).toBeTruthy();
    expect(screen.queryByText(/message you/)).toBeNull();
  });

  it('on DM v5, a block from the sheet leaves Messages to the engine and re-reads them once confirmed', async () => {
    fakeEngine.setStatus({ state: 'ready', info: { capabilities: { ...CAPABILITIES, dm: 'v5' } } });
    fakeEngine.method('dm.status').mockResolvedValue(dmStatus(false));
    fakeEngine.method('profiles.get').mockResolvedValue(profileOf(false));
    const pending = ticket({ op: 'block', target: { identityId: BOB.id } });
    fakeEngine.method('safety.block').mockResolvedValue(pending);
    const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
    withProviders(<BlockScreen />);
    await settle();
    await act(async () => fireEvent.press(screen.getByTestId('block-confirm')));
    invalidate.mockClear();
    await act(async () => fakeEngine.emit('write.status', advance(pending, { state: 'confirmed' })));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.dm.status });
    expect(fakeEngine.method('dm.setBlocked')).not.toHaveBeenCalled();
    expect(toastMessage()).toBe('Blocked @bob');
    invalidate.mockRestore();
  });

  it('offers Unblock for an account already blocked', async () => {
    fakeEngine.method('profiles.get').mockResolvedValue(profileOf(true));
    const pending = ticket({ op: 'unblock', target: { identityId: BOB.id } });
    fakeEngine.method('safety.unblock').mockResolvedValue(pending);
    withProviders(<BlockScreen />);
    await settle();

    expect(screen.getByText('You blocked @bob')).toBeTruthy();
    await act(async () => fireEvent.press(screen.getByTestId('unblock-confirm')));
    expect(fakeEngine.method('safety.unblock')).toHaveBeenCalledWith(BOB.id);
    // Still shown as blocked, "Unblocking…", until it is confirmed.
    expect(screen.getByText('You blocked @bob')).toBeTruthy();
    expect(screen.getByTestId('unblock-confirm')).toHaveTextContent('Unblocking…');
    expect(toastMessage()).toBeUndefined();

    act(() => fakeEngine.emit('write.status', advance(pending, { state: 'confirmed' })));
    expect(toastMessage()).toBe('Unblocked @bob');
    expect(router.back).toHaveBeenCalled();
  });

  it('keeps the profile it holds when a refetch fails', async () => {
    queryClient.setQueryData(queryKeys.profile.detail(BOB.id), profileOf(false), { updatedAt: 1 });
    fakeEngine.method('profiles.get').mockRejectedValue(new Error('offline'));
    withProviders(<BlockScreen />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
    });
    expect(screen.queryByTestId('block-error')).toBeNull();
    expect(screen.getByTestId('block-confirm')).toBeTruthy();
  });

  it('paints a cached name at once, and waits for the block status before offering anything', async () => {
    queryClient.setQueryData(queryKeys.feed.home({ tab: 'forYou' }), [fixturePost({ id: 'b1' })]);
    fakeEngine.method('profiles.get').mockReturnValue(new Promise(() => undefined));
    withProviders(<BlockScreen />);
    await settle();
    expect(screen.getByText(BOB.displayName)).toBeTruthy();
    expect(screen.getByTestId('block-loading')).toBeTruthy();
    expect(screen.queryByTestId('block-confirm')).toBeNull();
    expect(screen.queryByTestId('unblock-confirm')).toBeNull();
  });

  it('refuses to block yourself, and asks to sign in when signed out', () => {
    params.mockReturnValue({ userId: VIEWER_ID });
    const { unmount } = withProviders(<BlockScreen />);
    expect(screen.getByText('You cannot block yourself')).toBeTruthy();
    unmount();

    useSessionStore.setState({ status: 'signed-out', session: null, accounts: [] });
    params.mockReturnValue({ userId: BOB.id });
    withProviders(<BlockScreen />);
    expect(screen.getByText(copy.block.signIn)).toBeTruthy();
  });
});

describe('ReportScreen', () => {
  const post = fixturePost({ id: 'p1' });
  const target = { id: 'p1', kind: 'post' as const, ownerId: BOB.id, rootPostId: null };
  const refused = (code: EngineErrorCode) => ({
    state: 'failed' as const,
    error: { code, consensusCode: null, outcome: 'refused' as const, retryable: false, userMessage: 'x' },
  });

  beforeEach(() => {
    params.mockReturnValue({ postId: 'p1', kind: 'post' });
    fakeEngine.method('posts.get').mockResolvedValue(post);
    fakeEngine.method('safety.reportsOpen').mockResolvedValue(true);
  });

  it('files a report with its reason and note, then offers to block', async () => {
    fakeEngine.method('safety.ownReport').mockResolvedValue(null);
    const pending = ticket({ op: 'report', target });
    fakeEngine.method('safety.report').mockResolvedValue(pending);
    withProviders(<ReportScreen />);
    await settle();

    expect(
      screen.getByText(
        'Reports go to the community-elected moderators, not to Yappr. They are public, including who sent them.',
      ),
    ).toBeTruthy();
    expect(screen.getByTestId('report-submit')).toBeDisabled();
    fireEvent.press(screen.getByTestId('report-reason-8'));
    expect(screen.getByText('Details (required)')).toBeTruthy();
    expect(screen.getByTestId('report-submit')).toBeDisabled();
    fireEvent.changeText(screen.getByTestId('report-note'), 'Phishing link');
    await act(async () => fireEvent.press(screen.getByTestId('report-submit')));

    expect(fakeEngine.method('safety.report')).toHaveBeenCalledWith(target, 8, 'Phishing link', { encrypted: false });
    expect(screen.getByText('Reporting…')).toBeTruthy();

    act(() => fakeEngine.emit('write.status', advance(pending, { state: 'confirmed' })));
    expect(screen.getByTestId('report-sent')).toBeTruthy();
    expect(screen.getByText('Your report is public on Dash Platform for the community-elected moderators.')).toBeTruthy();
    // The sheet says it; no toast on top.
    expect(toastMessage()).toBeUndefined();
    expect(screen.getByText('Also block @bob')).toBeTruthy();
    fireEvent.press(screen.getByTestId('report-also-block'));
    expect(router.replace).toHaveBeenCalledWith({ pathname: '/block/[userId]', params: { userId: BOB.id } });
  });

  it('counts a report the network has not confirmed yet as sent, and brings the form back only when it proved absent', async () => {
    fakeEngine.method('safety.ownReport').mockResolvedValue(null);
    const pending = ticket({ op: 'report', target });
    fakeEngine.method('safety.report').mockResolvedValue(pending);
    withProviders(<ReportScreen />);
    await settle();
    fireEvent.press(screen.getByTestId('report-reason-0'));
    await act(async () => fireEvent.press(screen.getByTestId('report-submit')));

    const unconfirmed = advance(pending, {
      state: 'unconfirmed',
      error: { code: 'TIMEOUT', consensusCode: null, outcome: 'unknown', retryable: false, userMessage: 'x' },
    });
    act(() => fakeEngine.emit('write.status', unconfirmed));
    expect(screen.getByTestId('report-sent')).toBeTruthy();
    expect(screen.queryByText(/not confirmed/i)).toBeNull();
    expect(toastMessage()).toBeUndefined();

    // A check proved it never landed: the form is back with the reason chosen, and the toast says so.
    act(() =>
      fakeEngine.emit('write.status', advance(unconfirmed, { retryable: true, lastCheckedAt: new Date() })),
    );
    expect(screen.getByTestId('report-sheet')).toBeTruthy();
    expect(screen.getByTestId('report-submit')).toBeEnabled();
    expect(toastMessage()).toMatch(/report/i);
  });

  it('shows a report not confirmed yet as sent when the sheet reopens, never the form for a second one', async () => {
    fakeEngine.method('safety.ownReport').mockResolvedValue(null);
    const pending = ticket({ op: 'report', target });
    fakeEngine.method('safety.report').mockResolvedValue(pending);
    const first = withProviders(<ReportScreen />);
    await settle();
    fireEvent.press(screen.getByTestId('report-reason-0'));
    await act(async () => fireEvent.press(screen.getByTestId('report-submit')));
    act(() =>
      fakeEngine.emit(
        'write.status',
        advance(pending, {
          state: 'unconfirmed',
          error: { code: 'TIMEOUT', consensusCode: null, outcome: 'unknown', retryable: false, userMessage: 'x' },
        }),
      ),
    );
    first.unmount();

    withProviders(<ReportScreen />);
    await settle();
    expect(screen.getByTestId('report-sent')).toBeTruthy();
    expect(screen.queryByTestId('report-submit')).toBeNull();
  });

  it('sends one report for a double tap, and says it went when the sheet closed before the engine took it', async () => {
    fakeEngine.method('safety.ownReport').mockResolvedValue(null);
    const pending = ticket({ op: 'report', target });
    let answer: (value: typeof pending) => void = () => undefined;
    fakeEngine.method('safety.report').mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const { unmount } = withProviders(<ReportScreen />);
    await settle();
    fireEvent.press(screen.getByTestId('report-reason-0'));
    fireEvent.press(screen.getByTestId('report-submit'));
    fireEvent.press(screen.getByTestId('report-submit'));
    unmount();
    await act(async () => answer(pending));
    expect(fakeEngine.method('safety.report')).toHaveBeenCalledTimes(1);
    expect(toastMessage()).toBe('Report sent');

    // Its confirmation is reconciled silently, and nothing was queued behind it to go out now.
    act(() => useToastStore.setState({ current: null }));
    await act(async () => fakeEngine.emit('write.status', advance(pending, { state: 'confirmed' })));
    expect(toastMessage()).toBeUndefined();
    expect(fakeEngine.method('safety.report')).toHaveBeenCalledTimes(1);
  });

  it('follows a report still on its way when the sheet is dismissed and reopened, and sends no second one', async () => {
    fakeEngine.method('safety.ownReport').mockResolvedValue(null);
    const pending = ticket({ op: 'report', target });
    fakeEngine.method('safety.report').mockResolvedValue(pending);
    const first = withProviders(<ReportScreen />);
    await settle();
    fireEvent.press(screen.getByTestId('report-reason-0'));
    await act(async () => fireEvent.press(screen.getByTestId('report-submit')));
    first.unmount();
    // Dismissed while it was on its way: the toast says it went.
    expect(toastMessage()).toBe('Report sent');
    act(() => useToastStore.setState({ current: null }));

    const second = withProviders(<ReportScreen />);
    await settle();
    // The reopened sheet shows the first report going out, not a fresh form.
    expect(screen.getByText('Reporting…')).toBeTruthy();
    await act(async () => fireEvent.press(screen.getByTestId('report-submit')));
    await act(async () => fakeEngine.emit('write.status', advance(pending, { state: 'confirmed' })));
    expect(screen.getByTestId('report-sent')).toBeTruthy();
    expect(fakeEngine.method('safety.report')).toHaveBeenCalledTimes(1);
    // The sheet says it now, and the report was already announced: no toast on top, nor when it closes.
    second.unmount();
    expect(toastMessage()).toBeUndefined();
  });

  it('says "Report sent" once when the sheet is dismissed while the report is on its way, and nothing more when it confirms', async () => {
    fakeEngine.method('safety.ownReport').mockResolvedValue(null);
    const pending = ticket({ op: 'report', target });
    fakeEngine.method('safety.report').mockResolvedValue(pending);
    const sheet = withProviders(<ReportScreen />);
    await settle();
    fireEvent.press(screen.getByTestId('report-reason-0'));
    await act(async () => fireEvent.press(screen.getByTestId('report-submit')));
    expect(screen.getByText('Reporting…')).toBeTruthy();
    expect(toastMessage()).toBeUndefined();

    sheet.unmount();
    expect(toastMessage()).toBe('Report sent');
    act(() => useToastStore.setState({ current: null }));
    await act(async () => fakeEngine.emit('write.status', advance(pending, { state: 'confirmed' })));
    expect(toastMessage()).toBeUndefined();
  });

  it('drops a report sent from a reopened sheet before the first one has its ticket', async () => {
    fakeEngine.method('safety.ownReport').mockResolvedValue(null);
    const pending = ticket({ op: 'report', target });
    let answer: (value: typeof pending) => void = () => undefined;
    fakeEngine.method('safety.report').mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const first = withProviders(<ReportScreen />);
    await settle();
    fireEvent.press(screen.getByTestId('report-reason-0'));
    fireEvent.press(screen.getByTestId('report-submit'));
    first.unmount();

    withProviders(<ReportScreen />);
    await settle();
    fireEvent.press(screen.getByTestId('report-reason-1'));
    await act(async () => fireEvent.press(screen.getByTestId('report-submit')));
    await act(async () => answer(pending));
    expect(screen.getByText('Reporting…')).toBeTruthy();
    await act(async () => fakeEngine.emit('write.status', advance(pending, { state: 'confirmed' })));
    expect(screen.getByTestId('report-sent')).toBeTruthy();
    expect(fakeEngine.method('safety.report')).toHaveBeenCalledTimes(1);
  });

  it('never puts the moderation fee in front of a report (owner finding #3 pattern)', async () => {
    fakeEngine.method('safety.ownReport').mockResolvedValue(null);
    fakeEngine.setStatus({ state: 'ready', info: { capabilities: { ...CAPABILITIES, reportFeeCredits: 50_000_000 } } });
    withProviders(<ReportScreen />);
    await settle();
    expect(screen.getByTestId('report-sheet')).toBeTruthy();
    expect(screen.queryByText(/fee|DASH/)).toBeNull();
  });

  it("shows the form at once while it reads the viewer's report, and the report once it is found", async () => {
    let found: (report: OwnReportDTO | null) => void = () => undefined;
    fakeEngine.method('safety.ownReport').mockReturnValue(new Promise((resolve) => (found = resolve)));
    withProviders(<ReportScreen />);
    await settle();
    expect(screen.getByTestId('report-sheet')).toBeTruthy();
    expect(screen.queryByText(/Checking/)).toBeNull();

    await act(async () =>
      found({ id: 'r1', reason: 0, note: null, createdAt: new Date(2026, 8, 30), status: null, resolution: null, moderatedAt: null, withdrawable: true }),
    );
    expect(screen.getByTestId('report-existing')).toBeTruthy();
    expect(screen.queryByTestId('report-submit')).toBeNull();
  });

  it('lets the report go when that read fails, and shows the report a DUPLICATE refusal finds', async () => {
    fakeEngine.method('safety.ownReport').mockRejectedValue(new Error('unavailable'));
    const pending = ticket({ op: 'report', target });
    fakeEngine.method('safety.report').mockResolvedValue(pending);
    withProviders(<ReportScreen />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
    });
    expect(screen.getByTestId('report-sheet')).toBeTruthy();
    fireEvent.press(screen.getByTestId('report-reason-0'));
    await act(async () => fireEvent.press(screen.getByTestId('report-submit')));
    expect(fakeEngine.method('safety.report')).toHaveBeenCalledTimes(1);

    fakeEngine.method('safety.ownReport').mockResolvedValue({
      id: 'r1', reason: 0, note: null, createdAt: new Date(2026, 8, 30), status: null, resolution: null, moderatedAt: null, withdrawable: true,
    });
    await act(async () => fakeEngine.emit('write.status', advance(pending, refused('DUPLICATE'))));
    await settle();
    expect(toastMessage()).toBe('You already reported this.');
    expect(screen.getByTestId('report-existing')).toBeTruthy();
  });

  it('trusts a listed copy when the fresh read finds nothing, and says gone without one', async () => {
    fakeEngine.method('posts.get').mockResolvedValue(null);
    fakeEngine.method('safety.ownReport').mockResolvedValue(null);
    queryClient.setQueryData(queryKeys.feed.home({ tab: 'forYou' }), [post]);
    const { unmount } = withProviders(<ReportScreen />);
    await settle();
    expect(screen.getByTestId('report-sheet')).toBeTruthy();
    unmount();

    queryClient.clear();
    setSettings({});
    withProviders(<ReportScreen />);
    await settle();
    expect(screen.getByText('This post no longer exists.')).toBeTruthy();
  });

  it("says the post couldn't load when it can't be read, never that the report check failed", async () => {
    fakeEngine.method('posts.get').mockRejectedValue(new Error('unavailable'));
    withProviders(<ReportScreen />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
    });
    expect(screen.getByTestId('report-error')).toBeTruthy();
    expect(screen.getByText("Couldn't load this post. Try again.")).toBeTruthy();
  });

  it.each([
    [2, null, 'You reported this on Sep 30, 2026 for spam or scam · Resolved: Content removed'],
    [null, null, 'You reported this on Sep 30, 2026 for spam or scam · Awaiting moderator action'],
  ] as const)('shows an existing report instead of the form (status %s)', async (status, _resolution, line) => {
    const report: OwnReportDTO = {
      id: 'r1',
      reason: 0,
      note: 'Same link everywhere',
      createdAt: new Date(2026, 8, 30, 12),
      status,
      resolution: null,
      moderatedAt: status === null ? null : new Date(2026, 9, 1, 12),
      withdrawable: true,
    };
    fakeEngine.method('safety.ownReport').mockResolvedValue(report);
    withProviders(<ReportScreen />);
    await settle();

    expect(screen.getByText(line)).toBeTruthy();
    expect(screen.getByText('Same link everywhere')).toBeTruthy();
    expect(screen.getByText('Reports close after 90 days.')).toBeTruthy();
    expect(screen.queryByTestId('report-submit')).toBeNull();
  });

  it('offers no Withdraw on a report the network keeps (v14: resolved)', async () => {
    fakeEngine.method('safety.ownReport').mockResolvedValue({
      id: 'r1', reason: 0, note: null, createdAt: new Date(2026, 8, 30, 12), status: 2, resolution: null,
      moderatedAt: new Date(2026, 9, 1, 12), withdrawable: false,
    });
    withProviders(<ReportScreen />);
    await settle();

    expect(screen.getByTestId('report-existing')).toBeTruthy();
    expect(screen.queryByTestId('report-withdraw')).toBeNull();
    expect(screen.getByText(copy.report.resolvedKept)).toBeTruthy();
    expect(screen.getByTestId('report-done')).toBeTruthy();
  });

  describe('withdrawing an existing report (SAFE-04)', () => {
    const report: OwnReportDTO = {
      id: 'r1',
      reason: 8,
      note: 'Phishing link',
      createdAt: new Date('2026-09-30T12:00:00Z'),
      status: null,
      resolution: null,
      moderatedAt: null,
      withdrawable: true,
    };
    let answer: (choice: 'Withdraw' | 'Cancel') => void = () => undefined;

    beforeEach(() => {
      fakeEngine.method('safety.ownReport').mockResolvedValue(report);
      jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons?: AlertButton[]) => {
        answer = (choice) => buttons?.find((button) => button.text === choice)?.onPress?.();
      });
    });

    afterEach(() => jest.mocked(Alert.alert).mockRestore());

    async function withdraw() {
      const pending = ticket({ op: 'report.withdraw', target });
      fakeEngine.method('safety.withdrawReport').mockResolvedValue(pending);
      const sheet = withProviders(<ReportScreen />);
      await settle();
      fireEvent.press(screen.getByTestId('report-withdraw'));
      await act(async () => answer('Withdraw'));
      return { pending, sheet };
    }

    it('asks first, then withdraws at once: "Report withdrawn", and the sheet closes', async () => {
      const pending = ticket({ op: 'report.withdraw', target });
      fakeEngine.method('safety.withdrawReport').mockResolvedValue(pending);
      withProviders(<ReportScreen />);
      await settle();

      expect(screen.getByTestId('report-done')).toBeTruthy();
      fireEvent.press(screen.getByTestId('report-withdraw'));
      expect(Alert.alert).toHaveBeenCalledWith(
        copy.report.withdrawTitle,
        copy.report.withdrawBody,
        expect.arrayContaining([expect.objectContaining({ text: 'Withdraw', style: 'destructive' })]),
        expect.anything(),
      );
      await act(async () => answer('Withdraw'));
      expect(fakeEngine.method('safety.withdrawReport')).toHaveBeenCalledWith(target, 'r1');
      expect(toastMessage()).toBe('Report withdrawn');
      expect(router.back).toHaveBeenCalledTimes(1);
      // The sheet keeps the report on screen while it closes, though the cache dropped it.
      expect(screen.getByTestId('report-existing')).toBeTruthy();
      expect(queryClient.getQueryData(queryKeys.post.ownReport('p1'))).toBeNull();

      act(() => fakeEngine.emit('write.status', advance(pending, { state: 'confirmed' })));
      expect(router.back).toHaveBeenCalledTimes(1);
      expect(queryClient.getQueryData(queryKeys.post.ownReport('p1'))).toBeNull();
    });

    it('sends nothing when the confirmation is cancelled', async () => {
      withProviders(<ReportScreen />);
      await settle();
      fireEvent.press(screen.getByTestId('report-withdraw'));
      await act(async () => answer('Cancel'));
      expect(fakeEngine.method('safety.withdrawReport')).not.toHaveBeenCalled();
      expect(screen.getByText(copy.report.withdraw)).toBeTruthy();
    });

    it('brings the report back only when the withdrawal fails', async () => {
      const { pending } = await withdraw();
      act(() =>
        fakeEngine.emit(
          'write.status',
          advance(pending, {
            state: 'failed',
            error: { code: 'UNKNOWN', consensusCode: null, outcome: 'refused', retryable: false, userMessage: '' },
          }),
        ),
      );
      expect(toastMessage()).toBe("Couldn't withdraw your report. Try again.");
      expect(queryClient.getQueryData(queryKeys.post.ownReport('p1'))).toEqual(report);
    });

    it('says so in a neutral toast when the report is already closed, and reads it again', async () => {
      const { pending } = await withdraw();
      fakeEngine.method('safety.ownReport').mockResolvedValue(null);
      await act(async () => fakeEngine.emit('write.status', advance(pending, refused('REPORT_GONE'))));
      await settle();
      expect(useToastStore.getState().current).toMatchObject({ kind: 'info', message: 'This report was already closed.' });
      expect(fakeEngine.method('safety.ownReport')).toHaveBeenCalledTimes(2);
    });

    it('says so in a neutral toast when the moderators resolved the report meanwhile (v14), and reads it again', async () => {
      const { pending } = await withdraw();
      fakeEngine.method('safety.ownReport').mockResolvedValue({ ...report, status: 2, withdrawable: false });
      await act(async () => fakeEngine.emit('write.status', advance(pending, refused('REPORT_RESOLVED'))));
      await settle();
      expect(useToastStore.getState().current).toMatchObject({ kind: 'info', message: copy.toast.reportResolved });
      expect(fakeEngine.method('safety.ownReport')).toHaveBeenCalledTimes(2);
      expect(queryClient.getQueryData(queryKeys.post.ownReport('p1'))).toMatchObject({ status: 2, withdrawable: false });
    });

    it('never keeps the closed report cached once its sheet is gone', async () => {
      const { pending, sheet } = await withdraw();
      sheet.unmount();
      await act(async () => fakeEngine.emit('write.status', advance(pending, refused('REPORT_GONE'))));
      expect(queryClient.getQueryData(queryKeys.post.ownReport('p1'))).toBeNull();

      // Reopened, the sheet offers the form, not Withdraw for a report that is gone.
      fakeEngine.method('safety.ownReport').mockResolvedValue(null);
      withProviders(<ReportScreen />);
      expect(screen.queryByTestId('report-withdraw')).toBeNull();
      await settle();
      expect(screen.getByTestId('report-sheet')).toBeTruthy();
    });

    it('reconciles a withdrawal not confirmed yet silently, and a reopened sheet never offers Withdraw again', async () => {
      const { pending, sheet } = await withdraw();
      sheet.unmount();
      act(() => useToastStore.setState({ current: null }));
      act(() =>
        fakeEngine.emit(
          'write.status',
          advance(pending, {
            state: 'unconfirmed',
            error: { code: 'TIMEOUT', consensusCode: null, outcome: 'unknown', retryable: false, userMessage: 'x' },
          }),
        ),
      );
      expect(toastMessage()).toBeUndefined();

      withProviders(<ReportScreen />);
      await settle();
      expect(screen.getByTestId('report-withdrawn')).toBeTruthy();
      expect(screen.queryByTestId('report-withdraw')).toBeNull();
      expect(screen.queryByTestId('report-submit')).toBeNull();
      expect(fakeEngine.method('safety.withdrawReport')).toHaveBeenCalledTimes(1);
    });

    it('checks an unconfirmed withdrawal by itself once its sheet is gone, and still says nothing', async () => {
      const pending = ticket({ op: 'report.withdraw', identityId: VIEWER_ID, target });
      fakeEngine.method('safety.withdrawReport').mockResolvedValue(pending);
      const sheet = withProviders(<ReportScreen />);
      await settle();
      fireEvent.press(screen.getByTestId('report-withdraw'));
      await act(async () => answer('Withdraw'));
      sheet.unmount();
      // "Report withdrawn" showed when the engine took it (optimistic); the network's answer is silent.
      act(() => useToastStore.setState({ current: null }));
      jest.useFakeTimers();
      try {
        const unconfirmed = advance(pending, { state: 'unconfirmed' });
        fakeEngine.method('writes.check').mockImplementation(async () => {
          const confirmed = advance(unconfirmed, { state: 'confirmed', lastCheckedAt: new Date() });
          fakeEngine.emit('write.status', confirmed);
          return confirmed;
        });
        act(() => fakeEngine.emit('write.status', unconfirmed));
        expect(toastMessage()).toBeUndefined();
        await act(async () => {
          await jest.advanceTimersByTimeAsync(5_000);
        });
        expect(fakeEngine.method('writes.check')).toHaveBeenCalledWith(pending.id);
        expect(toastMessage()).toBeUndefined();
        expect(queryClient.getQueryData(queryKeys.post.ownReport('p1'))).toBeNull();
      } finally {
        jest.useRealTimers();
      }
    });
  });

  it('goes straight to email where reports wait for a moderation team that is not seated', async () => {
    fakeEngine.method('safety.reportsOpen').mockResolvedValue(false);
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValueOnce(true);
    withProviders(<ReportScreen />);
    await settle();

    expect(screen.getByTestId('report-email')).toBeTruthy();
    expect(screen.queryByTestId('report-sheet')).toBeNull();
    expect(screen.queryByTestId('report-refused')).toBeNull();
    expect(screen.getByText('Report by email')).toBeTruthy();
    expect(
      screen.getByText(
        'You can email support@dash.org with a link and the reason you chose. Email does not file an on-chain report or guarantee moderator action.',
      ),
    ).toBeTruthy();
    // The link stays inside the email.
    expect(screen.queryByText(/\/post\?id=p1/)).toBeNull();
    expect(screen.getByTestId('report-email-send')).toBeDisabled();
    fireEvent.press(screen.getByTestId('report-reason-0'));
    fireEvent.changeText(screen.getByTestId('report-note'), 'Same link everywhere');
    await act(async () => fireEvent.press(screen.getByTestId('report-email-send')));
    expect(decodeURIComponent(openURL.mock.calls[0]?.[0] ?? '')).toContain(
      '/post?id=p1\n\nReason: Spam or scam\n\nSame link everywhere',
    );
    expect(fakeEngine.method('safety.report')).not.toHaveBeenCalled();
  });

  it('offers email with what was chosen when the network refuses for want of a seated team', async () => {
    fakeEngine.method('safety.ownReport').mockResolvedValue(null);
    const pending = ticket({ op: 'report', target });
    fakeEngine.method('safety.report').mockResolvedValue(pending);
    withProviders(<ReportScreen />);
    await settle();
    fireEvent.press(screen.getByTestId('report-reason-0'));
    await act(async () => fireEvent.press(screen.getByTestId('report-submit')));
    act(() => fakeEngine.emit('write.status', advance(pending, refused('MODERATION_NOT_SEATED'))));
    expect(screen.getByTestId('report-refused')).toBeTruthy();
    expect(screen.getAllByText("Your report wasn't sent because no moderation team is elected yet.").length).toBeGreaterThan(0);
    expect(screen.getByTestId('report-email-send')).toBeEnabled();
    expect(screen.queryByText(/elects its moderation team|Nothing was posted/)).toBeNull();
  });

  it("opens the email report from a post's menu even signed out, where the contract takes no reports", () => {
    fakeEngine.setStatus({ info: { capabilities: { ...CAPABILITIES, reports: false } } });
    useSessionStore.setState({ status: 'signed-out', session: null, accounts: [] });
    renderPosts([post]);
    act(() =>
      fireEvent(screen.getByTestId('more-menu-p1'), 'pressAction', { nativeEvent: { event: 'report' } }),
    );
    expect(router.push).toHaveBeenCalledWith({ pathname: '/report/[postId]', params: { postId: 'p1', kind: 'post' } });
  });

  it('reports by email where the contract takes no reports, copying when no mail app opens', async () => {
    fakeEngine.setStatus({ info: { capabilities: { ...CAPABILITIES, reports: false } } });
    const openURL = jest.spyOn(Linking, 'openURL').mockRejectedValueOnce(new Error('no mail app'));
    queryClient.setQueryData(queryKeys.post.detail('p1'), post);
    withProviders(<ReportScreen />);

    expect(screen.getByText('Report by email')).toBeTruthy();
    fireEvent.press(screen.getByTestId('report-reason-1'));
    await act(async () => fireEvent.press(screen.getByTestId('report-email-send')));

    const url = openURL.mock.calls[0]?.[0] ?? '';
    expect(url).toMatch(/^mailto:support@dash\.org\?subject=Report%3A%20post%20p1&body=/);
    expect(decodeURIComponent(url)).toContain('/post?id=p1\n\nReason: Harassment or bullying');
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(expect.stringContaining('support@dash.org'));
    expect(toastMessage()).toBe(copy.toast.reportCopied);
    expect(fakeEngine.method('safety.report')).not.toHaveBeenCalled();
    expect(fakeEngine.method('safety.reportsOpen')).not.toHaveBeenCalled();
  });
});

describe('ReportScreen for a profile', () => {
  const target = { id: BOB.id, kind: 'profile' as const, ownerId: BOB.id, rootPostId: null };

  beforeEach(() => {
    params.mockReturnValue({ postId: BOB.id, kind: 'profile' });
    fakeEngine.setStatus({ state: 'ready', info: { capabilities: { ...CAPABILITIES, profileReports: true } } });
    fakeEngine.method('profiles.get').mockResolvedValue(profileOf(false));
    fakeEngine.method('safety.reportsOpen').mockResolvedValue(true);
  });

  it('files a report naming the identity as target and owner, then offers to block', async () => {
    fakeEngine.method('safety.ownReport').mockResolvedValue(null);
    const pending = ticket({ op: 'report', target });
    fakeEngine.method('safety.report').mockResolvedValue(pending);
    withProviders(<ReportScreen />);
    await settle();

    expect(fakeEngine.method('safety.ownReport')).toHaveBeenCalledWith(target);
    expect(
      screen.getByText(
        'Reports go to the community-elected moderators, not to Yappr. They are public, including who sent them.',
      ),
    ).toBeTruthy();
    expect(screen.getByText('Report profile')).toBeTruthy();
    fireEvent.press(screen.getByTestId('report-reason-0'));
    fireEvent.changeText(screen.getByTestId('report-note'), 'Spam bot');
    await act(async () => fireEvent.press(screen.getByTestId('report-submit')));
    expect(fakeEngine.method('safety.report')).toHaveBeenCalledWith(target, 0, 'Spam bot', { encrypted: false });
    expect(fakeEngine.method('posts.get')).not.toHaveBeenCalled();

    act(() => fakeEngine.emit('write.status', advance(pending, { state: 'confirmed' })));
    expect(screen.getByTestId('report-sent')).toBeTruthy();
    fireEvent.press(screen.getByTestId('report-also-block'));
    expect(router.replace).toHaveBeenCalledWith({ pathname: '/block/[userId]', params: { userId: BOB.id } });
  });

  it("shows the viewer's existing report on the profile instead of the form", async () => {
    fakeEngine.method('safety.ownReport').mockResolvedValue({
      id: 'r1', reason: 0, note: null, createdAt: new Date(2026, 8, 30), status: null, resolution: null, moderatedAt: null, withdrawable: true,
    });
    withProviders(<ReportScreen />);
    await settle();
    expect(screen.getByTestId('report-existing')).toBeTruthy();
    expect(queryClient.getQueryData(queryKeys.profile.ownReport(BOB.id))).toMatchObject({ id: 'r1' });
    expect(screen.queryByTestId('report-submit')).toBeNull();
  });

  it("never offers a report of the viewer's own profile, and asks a signed-out reader to sign in", async () => {
    params.mockReturnValue({ postId: VIEWER_ID, kind: 'profile' });
    const own = withProviders(<ReportScreen />);
    await settle();
    expect(screen.getByText('You cannot report your own profile')).toBeTruthy();
    expect(fakeEngine.method('profiles.get')).not.toHaveBeenCalled();
    own.unmount();

    params.mockReturnValue({ postId: BOB.id, kind: 'profile' });
    useSessionStore.setState({ status: 'signed-out', session: null, accounts: [] });
    withProviders(<ReportScreen />);
    await settle();
    expect(screen.getByText('Sign in to report accounts')).toBeTruthy();
  });

  it('goes to email with the profile link where reports wait for a moderation team', async () => {
    fakeEngine.method('safety.reportsOpen').mockResolvedValue(false);
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValueOnce(true);
    withProviders(<ReportScreen />);
    await settle();

    expect(screen.getByTestId('report-email')).toBeTruthy();
    fireEvent.press(screen.getByTestId('report-reason-0'));
    await act(async () => fireEvent.press(screen.getByTestId('report-email-send')));
    const url = openURL.mock.calls[0]?.[0] ?? '';
    expect(url).toContain(`subject=${encodeURIComponent(`Report: profile ${BOB.id}`)}`);
    expect(decodeURIComponent(url)).toContain(`/user?id=${BOB.id}\n\nReason: Spam or scam`);
    expect(fakeEngine.method('safety.report')).not.toHaveBeenCalled();
  });
});

describe('BlockedAccountsScreen', () => {
  const blocked: BlockedUserDTO[] = [
    { ...BOB, message: 'Spam' },
    { ...AUTHORS.carol, message: null },
  ];

  it('lists blocks with their notes, and unblocks at once', async () => {
    fakeEngine.method('safety.blocked').mockResolvedValue({ items: blocked, cursor: null, hasMore: false });
    fakeEngine.method('safety.unblock').mockResolvedValue(ticket({ op: 'unblock' }));
    withProviders(<BlockedAccountsScreen />);
    await settle();

    expect(screen.getByText('Spam')).toBeTruthy();
    // Following no block list: nothing about them.
    expect(screen.queryByTestId('blocked-lists-note')).toBeNull();
    await act(async () => fireEvent.press(screen.getByTestId(`unblock-${BOB.id}`)));
    expect(fakeEngine.method('safety.unblock')).toHaveBeenCalledWith(BOB.id);
    expect(screen.queryByTestId(`blocked-${BOB.id}`)).toBeNull();
    expect(screen.getByTestId(`blocked-${AUTHORS.carol.id}`)).toBeTruthy();
  });

  it('shows a block made here before the engine lists it, and hides an unblock it still lists', async () => {
    fakeEngine.method('safety.blocked').mockResolvedValue({ items: [blocked[1]], cursor: null, hasMore: false });
    fakeEngine.method('safety.block').mockResolvedValue(ticket({ op: 'block' }));
    fakeEngine.method('safety.unblock').mockResolvedValue(ticket({ op: 'unblock' }));
    await act(async () =>
      sendWrite(blockWrite, {
        viewerId: VIEWER_ID,
        userId: BOB.id,
        block: true,
        message: 'Spam',
        user: { username: 'bob', displayName: BOB.displayName, avatar: BOB.avatar },
      }),
    );
    await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: AUTHORS.carol.id, block: false }));
    withProviders(<BlockedAccountsScreen />);
    await settle();

    expect(screen.getByTestId(`blocked-${BOB.id}`)).toBeTruthy();
    expect(screen.getByText('Spam')).toBeTruthy();
    expect(screen.queryByTestId(`blocked-${AUTHORS.carol.id}`)).toBeNull();
  });

  it('drops the own block after STILL_BLOCKED, while the posts stay hidden', async () => {
    // The engine's cached list still has bob after the unblock deleted the own block.
    fakeEngine.method('safety.blocked').mockResolvedValue({ items: blocked, cursor: null, hasMore: false });
    const pending = ticket({ op: 'unblock', target: { identityId: BOB.id } });
    fakeEngine.method('safety.unblock').mockResolvedValue(pending);
    queryClient.setQueryData(queryKeys.feed.home({ tab: 'forYou' }), [fixturePost({ id: 'b1' })]);
    withProviders(
      <>
        <BlockedAccountsScreen />
        <CachedList />
      </>,
    );
    await settle();
    await act(async () => fireEvent.press(screen.getByTestId(`unblock-${BOB.id}`)));
    act(() =>
      fakeEngine.emit(
        'write.status',
        advance(pending, {
          state: 'failed',
          error: { code: 'STILL_BLOCKED', consensusCode: null, outcome: 'local', retryable: false, userMessage: 'x' },
        }),
      ),
    );
    await settle();

    expect(toastMessage()).toBe(copy.toast.stillBlocked);
    expect(screen.queryByTestId(`blocked-${BOB.id}`)).toBeNull();
    expect(screen.getByTestId(`blocked-${AUTHORS.carol.id}`)).toBeTruthy();
    expect(screen.queryByTestId('post-card-b1')).toBeNull();

    // Then the list that blocked bob is dropped: the decision made from it no longer holds, and the
    // feed read again (bob blocked by nobody now) shows his post.
    act(() => refetchAfterBlockListChange(VIEWER_ID));
    act(() => queryClient.setQueryData(queryKeys.feed.home({ tab: 'forYou' }), [fixturePost({ id: 'b1' })]));
    await settle();
    expect(screen.getByTestId('post-card-b1')).toBeTruthy();
  });

  it('keeps own blocks, and any block still on its way, when a block list changes', async () => {
    queryClient.setQueryData(queryKeys.feed.home({ tab: 'forYou' }), [fixturePost({ id: 'b1' })]);
    fakeEngine.method('safety.block').mockResolvedValue(ticket({ op: 'block', target: { identityId: BOB.id } }));
    withProviders(<CachedList />);
    await settle();
    await act(async () => sendWrite(blockWrite, { viewerId: VIEWER_ID, userId: BOB.id, block: true }));
    expect(screen.queryByTestId('post-card-b1')).toBeNull();
    act(() => refetchAfterBlockListChange(VIEWER_ID));
    await settle();
    expect(screen.queryByTestId('post-card-b1')).toBeNull();
  });

  it.each([
    [1, 'Also hidden by 1 block list you follow ·'],
    [3, 'Also hidden by 3 block lists you follow ·'],
  ])('mentions the %s block lists the viewer follows, with where to manage them', async (lists, note) => {
    fakeEngine.method('safety.blocked').mockResolvedValue({ items: blocked, cursor: null, hasMore: false });
    fakeEngine.method('safety.followedBlockLists').mockResolvedValue(lists);
    withProviders(<BlockedAccountsScreen />);
    await settle();
    expect(screen.getByText(note)).toBeTruthy();
    fireEvent.press(screen.getByTestId('blocked-lists-link'));
    expect(router.push).toHaveBeenCalledWith('/settings/blocked-lists');
  });

  it('says nothing about block lists to someone who follows none', async () => {
    fakeEngine.method('safety.blocked').mockResolvedValue({ items: blocked, cursor: null, hasMore: false });
    fakeEngine.method('safety.followedBlockLists').mockResolvedValue(0);
    withProviders(<BlockedAccountsScreen />);
    await settle();
    expect(screen.queryByTestId('blocked-lists-note')).toBeNull();
    expect(screen.queryByText(/block list/)).toBeNull();
  });

  it('says when nobody is blocked', async () => {
    fakeEngine.method('safety.blocked').mockResolvedValue({ items: [], cursor: null, hasMore: false });
    withProviders(<BlockedAccountsScreen />);
    await settle();
    expect(screen.getByText("You haven't blocked anyone")).toBeTruthy();
  });
});

describe('BlockListsScreen', () => {
  const choices: BlockListChoiceDTO[] = [
    { ...BOB, listFollowed: true },
    { ...AUTHORS.carol, listFollowed: false },
  ];

  it('lists the people followed, and uses or stops using their block lists at once', async () => {
    fakeEngine.method('safety.blockListChoices').mockResolvedValue(choices);
    const use = ticket({ op: 'block-list.follow', target: { identityId: AUTHORS.carol.id } });
    fakeEngine.method('safety.setBlockListFollowed').mockResolvedValue(use);
    withProviders(<BlockListsScreen />);
    await settle();

    expect(screen.getByTestId(`block-list-${BOB.id}`)).toHaveTextContent('Using list');
    expect(screen.getByTestId(`block-list-${AUTHORS.carol.id}`)).toHaveTextContent('Use list');
    await act(async () => fireEvent.press(screen.getByTestId(`block-list-${AUTHORS.carol.id}`)));
    expect(fakeEngine.method('safety.setBlockListFollowed')).toHaveBeenCalledWith(AUTHORS.carol.id, true);
    // On its way: the row waits, already showing the change once it lands.
    expect(screen.getByTestId(`block-list-${AUTHORS.carol.id}`)).toHaveTextContent('Saving…');
    // One change at a time: they all rewrite the viewer's one block-list document.
    expect(screen.getByTestId(`block-list-${BOB.id}`)).toBeDisabled();
    expect(screen.getByTestId(`block-list-${BOB.id}`)).toHaveTextContent('Using list');
    act(() => fakeEngine.emit('write.status', advance(use, { state: 'confirmed', stage: null })));
    await settle();
    // Kept as changed: no re-read that a lagging node could answer with the old list.
    expect(screen.getByTestId(`block-list-${AUTHORS.carol.id}`)).toHaveTextContent('Using list');
    expect(fakeEngine.method('safety.blockListChoices')).toHaveBeenCalledTimes(1);
  });

  it('keeps the change over a refresh that answers before it lands, and shows it once confirmed', async () => {
    fakeEngine.method('safety.blockListChoices').mockResolvedValue(choices);
    const use = ticket({ op: 'block-list.follow', target: { identityId: AUTHORS.carol.id } });
    fakeEngine.method('safety.setBlockListFollowed').mockResolvedValue(use);
    withProviders(<BlockListsScreen />);
    await settle();
    await act(async () => fireEvent.press(screen.getByTestId(`block-list-${AUTHORS.carol.id}`)));
    // A pull to refresh while the change is on its way still reads carol's list as unused.
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: queryKeys.blockListChoices });
    });
    act(() => fakeEngine.emit('write.status', advance(use, { state: 'confirmed', stage: null })));
    await settle();
    expect(screen.getByTestId(`block-list-${AUTHORS.carol.id}`)).toHaveTextContent('Using list');
  });

  it('puts the list back with a toast when the change fails', async () => {
    fakeEngine.method('safety.blockListChoices').mockResolvedValue(choices);
    const stop = ticket({ op: 'block-list.unfollow', target: { identityId: BOB.id } });
    fakeEngine.method('safety.setBlockListFollowed').mockResolvedValue(stop);
    withProviders(<BlockListsScreen />);
    await settle();
    await act(async () => fireEvent.press(screen.getByTestId(`block-list-${BOB.id}`)));
    expect(fakeEngine.method('safety.setBlockListFollowed')).toHaveBeenCalledWith(BOB.id, false);
    act(() =>
      fakeEngine.emit(
        'write.status',
        advance(stop, {
          state: 'failed',
          stage: null,
          error: { code: 'UNKNOWN', consensusCode: null, outcome: 'refused', retryable: false, userMessage: 'x' },
        }),
      ),
    );
    await settle();
    expect(screen.getByTestId(`block-list-${BOB.id}`)).toHaveTextContent('Using list');
    expect(toastMessage()).toBe(copy.blockLists.unfollowFailed);
  });

  it('says when nobody is followed, and offers a retry for an unreadable list', async () => {
    fakeEngine.method('safety.blockListChoices').mockResolvedValueOnce([]);
    const { unmount } = withProviders(<BlockListsScreen />);
    await settle();
    expect(screen.getByText(copy.blockLists.empty)).toBeTruthy();
    unmount();
    queryClient.clear();

    fakeEngine.method('safety.blockListChoices').mockRejectedValue(new Error('Network down'));
    // No retries with backoff here: the first failure shows.
    queryClient.setQueryDefaults(queryKeys.blockListChoices, { retry: false });
    withProviders(<BlockListsScreen />);
    await settle();
    expect(screen.getByTestId('block-lists-error')).toBeTruthy();
  });
});
