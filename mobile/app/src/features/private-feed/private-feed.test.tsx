import type { CapabilitiesDTO, PostDTO, PrivateFeedOverviewDTO, SessionDTO, SettingsDTO, UserSummaryDTO } from '@engine/api';
import { dehydrate, notifyManager, onlineManager, QueryClientProvider } from '@tanstack/react-query';
import { act, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { Image } from 'expo-image';
import { router } from 'expo-router';
import type { ReactElement, ReactNode } from 'react';
import { Alert, type AlertButton } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { queryKeys } from '~/data/keys';
import { applyFollowing, useRemovedPosts } from '~/data/optimistic';
import { useSessionStore } from '~/data/session';
import { advance, fakeEngine, ticket } from '~/data/testing/fake-engine';
import { getLogs } from '~/engine/logs';
import { destinationOf } from '~/features/notifications/notification-model';
import { PostItem } from '~/features/post/PostItem';
import { resolveLink } from '~/navigation/deep-links';
import { persistOptions, queryClient } from '~/state/query-client';
import { AUTHORS, POSTS, VIEWER_ID, fixturePost } from '~/ui/post/fixtures';
import { useToastStore } from '~/ui/toast';

import { copy } from './copy';
import { PrivateFeedAccessButton } from './PrivateFeedAccessButton';
import { PrivateFeedScreen } from './PrivateFeedScreen';
import { PendingPrivateBody, splitImage, teaserOf } from './PrivatePostBody';
import { refreshPrivateFeedState } from './private-feed-data';

jest.mock('~/engine', () => jest.requireActual('~/data/testing/fake-engine').engineModule);
jest.mock('expo-router', () => ({ router: { push: jest.fn() }, Stack: { Screen: () => null } }));

const CAPABILITIES = {
  privateFeeds: true,
  repostsAreQuotes: true,
  repostable: { post: true, reply: true },
  bookmarkable: { post: true, reply: true },
} as CapabilitiesDTO;

const viewer: SessionDTO = {
  identityId: VIEWER_ID,
  network: 'devnet',
  username: 'alice',
  credits: 1n,
  hasEncryptionKey: true,
  method: 'app-connect' as SessionDTO['method'],
};

const OWNER = AUTHORS.carol.id;
/** Owners of their own for the profile tests: the tracker queues a write behind one still pending for the same owner. */
const ASKED = 'AskedAskedAskedAskedAskedAskedAskedAskedAsk1';
const MEMBER = 'MemberMemberMemberMemberMemberMemberMember1';
const METRICS = { frame: { x: 0, y: 0, width: 390, height: 844 }, insets: { top: 47, left: 0, right: 0, bottom: 34 } };
const person = (id: string, name: string): UserSummaryDTO => ({
  id,
  username: name,
  displayName: name,
  avatar: { uri: null, dicebear: { style: 'identicon', seed: id } },
  resolved: true,
});

/** As screens render: from the query client, inside the safe area the sheets read. */
function Providers({ children }: { children: ReactNode }) {
  return (
    <SafeAreaProvider initialMetrics={METRICS}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </SafeAreaProvider>
  );
}

function renderIn(ui: ReactElement) {
  return render(ui, { wrapper: Providers });
}

let alert: { title: string; press: (text: string) => void } | null = null;

// A post card's first render pulls in the whole post UI: on a busy machine that takes longer than RNTL's 1 s.
configure({ asyncUtilTimeout: 10_000 });
beforeAll(() => notifyManager.setScheduler((callback) => callback()));
afterAll(() => queryClient.clear());

beforeEach(() => {
  jest.clearAllMocks();
  fakeEngine.reset();
  queryClient.clear();
  fakeEngine.setStatus({ state: 'ready', info: { capabilities: CAPABILITIES } });
  useSessionStore.setState({ status: 'signed-in', session: viewer, accounts: [] });
  useToastStore.setState({ current: null });
  alert = null;
  jest.spyOn(Alert, 'alert').mockImplementation((title, _message, buttons?: AlertButton[]) => {
    alert = { title, press: (text) => buttons?.find((b) => b.text === text)?.onPress?.() };
  });
});

describe('a private post in a feed', () => {
  const post: PostDTO = { ...POSTS.private, author: AUTHORS.carol };

  it('shows the decrypted text in the private card, and offers Reply', async () => {
    fakeEngine
      .method('privateFeed.read')
      .mockResolvedValue({ state: 'open', text: 'for my followers', feedOwnerId: OWNER, own: false, followerCount: null });
    renderIn(<PostItem post={post} />);
    expect(await screen.findByText('for my followers')).toBeTruthy();
    expect(screen.queryByText('Only approved followers can see this.')).toBeNull();
    expect(screen.getByTestId(`reply-btn-${post.id}`)).toBeTruthy();
    expect(fakeEngine.method('privateFeed.read')).toHaveBeenCalledWith(post.id);
  });

  it('keeps reading a post afresh until every overlapping pull that shows it has settled', async () => {
    const read = fakeEngine
      .method('privateFeed.read')
      .mockResolvedValue({ state: 'locked', reason: 'pending', feedOwnerId: OWNER, own: false, messagingKey: 'ready' });
    renderIn(<PostItem post={post} />);
    await waitFor(() => expect(read).toHaveBeenCalledWith(post.id));

    // The older pull also shows a card whose running read is slow to stop.
    let stopSlow: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => { stopSlow = resolve; });
    const cancel = queryClient.cancelQueries.bind(queryClient);
    const cancelSpy = jest.spyOn(queryClient, 'cancelQueries').mockImplementation((filters) =>
      filters?.queryKey?.includes('slow-card') ? slow : cancel(filters),
    );
    try {
      const older = refreshPrivateFeedState(OWNER, [post.id, 'slow-card']);
      await act(() => refreshPrivateFeedState(OWNER, [post.id]));
      read.mockClear();
      await act(async () => {
        stopSlow();
        await older;
      });
    } finally {
      cancelSpy.mockRestore();
    }
    expect(read).toHaveBeenCalledWith(post.id, { fresh: expect.any(String) });
    expect(read).not.toHaveBeenCalledWith(post.id);
  });

  it('holds a decrypted image under the post’s NSFW cover until Show (PRD FEED-12)', async () => {
    const flagged: PostDTO = { ...post, id: 'private-nsfw-image', sensitive: true };
    fakeEngine.method('privateFeed.read').mockResolvedValue({
      state: 'open',
      text: 'for my followers\n\nhttps://img.example/a.png',
      feedOwnerId: OWNER,
      own: false,
      followerCount: null,
    });
    renderIn(<PostItem post={flagged} />);
    expect(await screen.findByText('for my followers', { includeHiddenElements: true })).toBeTruthy();
    expect(screen.getByTestId('media-grid', { includeHiddenElements: true })).toBeTruthy();
    const mediaImages = () => screen.UNSAFE_queryAllByType(Image).filter((i) => i.props.recyclingKey === 'https://img.example/a.png');
    expect(mediaImages()).toHaveLength(0);
    fireEvent.press(screen.getByTestId('sensitive-show'));
    expect(mediaImages()).toHaveLength(1);
  });

  it('asks a viewer who has not asked to request access, and sends the request natively', async () => {
    fakeEngine.method('privateFeed.read').mockResolvedValue({ state: 'locked', reason: 'none', feedOwnerId: OWNER, own: false, messagingKey: 'ready' });
    const sent = ticket({ op: 'privateFeed.request', target: { identityId: OWNER } });
    fakeEngine.method('privateFeed.request').mockResolvedValue(sent);
    renderIn(<PostItem post={post} />);
    fireEvent.press(await screen.findByTestId('private-request-access'));
    await waitFor(() => expect(fakeEngine.method('privateFeed.request')).toHaveBeenCalledWith(OWNER));
    expect(screen.queryByText('Open on yap.pr')).toBeNull();
    expect(screen.queryByTestId(`reply-btn-${post.id}`)).toBeNull();
    // Confirmed: the post and the access state are read again.
    fakeEngine.method('privateFeed.read').mockResolvedValue({ state: 'locked', reason: 'pending', feedOwnerId: OWNER, own: false, messagingKey: 'ready' });
    act(() => fakeEngine.emit('write.status', advance(sent, { state: 'confirmed' })));
    expect(await screen.findByTestId('private-pending')).toBeTruthy();
  });

  it('opens in the locked card’s shape, and a list may leave out what the viewer can’t read', async () => {
    let answer: (value: unknown) => void = () => undefined;
    fakeEngine.method('privateFeed.read').mockReturnValue(new Promise((resolve) => (answer = resolve)) as never);
    renderIn(<PostItem post={post} hideUnreadablePrivate />);
    // Loading is no answer: the card shows, shaped like the locked panel.
    expect(screen.getByTestId('private-post-loading')).toHaveTextContent('Private post', { exact: false });
    await act(async () => answer({ state: 'locked', reason: 'none', feedOwnerId: OWNER, own: false, messagingKey: 'ready' }));
    expect(screen.queryByTestId(`post-card-${post.id}`)).toBeNull();
  });

  it("never leaves out the viewer's own reply, nor a post they're approved for but can't open here", async () => {
    const mine = fixturePost({ id: 'my-private-reply', encrypted: true, content: '', author: { ...AUTHORS.alice, id: VIEWER_ID } });
    fakeEngine.method('privateFeed.read').mockResolvedValue({ state: 'locked', reason: 'none', feedOwnerId: OWNER, own: false, messagingKey: 'ready' });
    renderIn(<PostItem post={mine} hideUnreadablePrivate />);
    expect(await screen.findByTestId('private-request-access')).toBeTruthy();
    screen.unmount();
    queryClient.clear();
    fakeEngine.method('privateFeed.read').mockResolvedValue({ state: 'locked', reason: 'needs-key', feedOwnerId: OWNER, own: false, messagingKey: 'allow-in-wallet' });
    renderIn(<PostItem post={post} hideUnreadablePrivate />);
    expect(await screen.findByTestId('private-renew-wallet')).toBeTruthy();
    expect(screen.getByTestId(`post-card-${post.id}`).props.accessibilityActions).toContainEqual({ name: 'private', label: 'Renew in your wallet' });
  });

  it("offers the locked card's button to a screen reader, as an action of the card", async () => {
    fakeEngine.method('privateFeed.read').mockResolvedValue({ state: 'locked', reason: 'none', feedOwnerId: OWNER, own: false, messagingKey: 'ready' });
    const sent = ticket({ op: 'privateFeed.request', target: { identityId: OWNER } });
    fakeEngine.method('privateFeed.request').mockResolvedValue(sent);
    renderIn(<PostItem post={post} />);
    await screen.findByTestId('private-request-access');
    const card = screen.getByTestId(`post-card-${post.id}`);
    expect(card.props.accessibilityActions).toContainEqual({ name: 'private', label: 'Request access' });
    fireEvent(card, 'accessibilityAction', { nativeEvent: { actionName: 'private' } });
    await waitFor(() => expect(fakeEngine.method('privateFeed.request')).toHaveBeenCalledWith(OWNER));
    // Settled, so no request is left on its way for the next test.
    act(() => fakeEngine.emit('write.status', advance(sent, { state: 'confirmed' })));
  });

  it('cancels a pending request after a confirmation', async () => {
    fakeEngine.method('privateFeed.read').mockResolvedValue({ state: 'locked', reason: 'pending', feedOwnerId: OWNER, own: false, messagingKey: 'ready' });
    fakeEngine.method('privateFeed.leave').mockResolvedValue(ticket({ op: 'privateFeed.leave', target: { identityId: OWNER } }));
    renderIn(<PostItem post={post} />);
    fireEvent.press(await screen.findByTestId('private-cancel-request'));
    expect(alert?.title).toBe('Cancel your request?');
    act(() => alert?.press('Cancel request'));
    await waitFor(() => expect(fakeEngine.method('privateFeed.leave')).toHaveBeenCalledWith(OWNER));
  });

  it('sends a wallet session without the messaging key to renew in the wallet', async () => {
    fakeEngine
      .method('privateFeed.read')
      .mockResolvedValue({ state: 'locked', reason: 'needs-key', feedOwnerId: OWNER, own: false, messagingKey: 'allow-in-wallet' });
    renderIn(<PostItem post={post} />);
    fireEvent.press(await screen.findByTestId('private-renew-wallet'));
    expect(router.push).toHaveBeenCalledWith('/sign-in/renew');
  });

  it('says a removed follower was removed, and lets them ask again', async () => {
    fakeEngine.method('privateFeed.read').mockResolvedValue({ state: 'locked', reason: 'revoked', feedOwnerId: OWNER, own: false, messagingKey: 'ready' });
    renderIn(<PostItem post={post} />);
    expect(await screen.findByText('Your access to this private feed was removed.')).toBeTruthy();
    expect(screen.getByText('Ask again')).toBeTruthy();
  });

  it("says who a private post or reply goes to while it posts: the viewer's followers, or the thread's audience", () => {
    renderIn(<PendingPrivateBody post={{ content: 'a peek', kind: 'post' }} />);
    expect(screen.getByText('a peek')).toBeTruthy();
    expect(screen.getByText('Only followers you approve will see this.')).toBeTruthy();
    screen.unmount();
    renderIn(<PendingPrivateBody post={{ content: '', kind: 'reply' }} />);
    expect(screen.getByText('Only people who can see this thread will see this.')).toBeTruthy();
  });

  it('keeps the public teaser, and shows an encrypted image link as the image', () => {
    expect(teaserOf(fixturePost({ content: '🔒' }))).toBeNull();
    expect(teaserOf(fixturePost({ content: ' a peek ' }))).toBe('a peek');
    expect(splitImage('look\n\nhttps://img.example/a.png')).toEqual({ text: 'look', image: 'https://img.example/a.png' });
    expect(splitImage('no image here')).toEqual({ text: 'no image here', image: null });
    expect(splitImage('pin\n\nipfs://bafy123')).toEqual({ text: 'pin', image: 'ipfs://bafy123' });
    // A link someone wrote at the end stays theirs: text, not a broken image.
    const article = 'Read this\n\nhttps://example.com/article';
    expect(splitImage(article)).toEqual({ text: article, image: null });
  });

  it("keeps a decrypted image behind the post's media gate, like any other", async () => {
    fakeEngine.method('privateFeed.read').mockResolvedValue({
      state: 'open', text: 'look\n\nhttps://img.example/a.png', own: false, followerCount: null, feedOwnerId: OWNER,
    });
    renderIn(<PostItem post={post} mediaGated onRevealMedia={() => undefined} />);
    await screen.findByTestId('private-post-open');
    expect(screen.queryByTestId('media-gate')).toBeTruthy();
  });
});

describe('a link to a post in a private post (web internal post embed)', () => {
  const post: PostDTO = { ...POSTS.private, author: AUTHORS.carol };
  const LINKED_ID = '4EfA9Jrvv3nnCFdSf7fad59851iiTRZ6Wcu6YVJ4iSeF';
  const link = `https://yap.pr/devnet/post?id=${LINKED_ID}`;
  const linked = fixturePost({ id: LINKED_ID, author: AUTHORS.bob, content: 'The linked post' });
  const open = (text: string) => ({ state: 'open', text, feedOwnerId: OWNER, own: false, followerCount: null });
  const locked = { state: 'locked', reason: 'none', feedOwnerId: OWNER, own: false, messagingKey: 'ready' };
  const setLinkPreviews = (on: boolean, gateMedia = false) =>
    queryClient.setQueryData(queryKeys.settings, {
      linkPreviewsEnabled: on,
      gateMediaFromNonFollowed: gateMedia,
      sensitiveContentMode: 'blur',
    } as SettingsDTO);
  const withImage = { ...linked, media: [{ type: 'image' as const, url: 'https://example.com/linked.jpg' }] };

  beforeEach(() => setLinkPreviews(true));

  it('embeds the decrypted body’s first post link in the private card, and opens it in the app', async () => {
    fakeEngine.method('privateFeed.read').mockResolvedValue(open(`only for you ${link}`));
    fakeEngine.method('posts.get').mockResolvedValue(linked);
    renderIn(<PostItem post={post} />);
    expect(await screen.findByText('The linked post')).toBeTruthy();
    expect(fakeEngine.method('posts.get')).toHaveBeenCalledWith(LINKED_ID, { fresh: true, private: true });
    expect(within(screen.getByTestId('private-post-open')).getByTestId('quote-embed')).toBeTruthy();
    expect(screen.queryByText(/yap\.pr/)).toBeNull();
    fireEvent.press(screen.getByTestId('quote-embed'));
    expect(router.push).toHaveBeenLastCalledWith({ pathname: '/post/[id]', params: { id: LINKED_ID } });
    const card = screen.getByTestId(`post-card-${post.id}`);
    expect(card.props.accessibilityActions).toContainEqual({ name: 'linked', label: 'Open linked post' });
  });

  it('embeds a locked post’s teaser link as web does, and once open only the body’s', async () => {
    const teased: PostDTO = { ...post, id: 'private-teaser-link', content: `a peek ${link}` };
    fakeEngine.method('privateFeed.read').mockResolvedValue(locked);
    fakeEngine.method('posts.get').mockResolvedValue(linked);
    renderIn(<PostItem post={teased} />);
    expect(await screen.findByText('The linked post')).toBeTruthy();
    expect(screen.getByTestId('private-request-access')).toBeTruthy();
    expect(screen.queryByText(/yap\.pr/)).toBeNull();
    screen.unmount();
    queryClient.clear();
    setLinkPreviews(true);
    fakeEngine.method('privateFeed.read').mockResolvedValue(open('nothing linked here'));
    renderIn(<PostItem post={teased} />);
    expect(await screen.findByText('nothing linked here')).toBeTruthy();
    expect(screen.getByText(/yap\.pr/)).toBeTruthy();
    expect(screen.queryByTestId('quote-embed')).toBeNull();
  });

  it('keeps the decrypted text and the link read from it out of the disk cache and the diagnostics log', async () => {
    fakeEngine.method('privateFeed.read').mockResolvedValue(open(`secret plans ${link}`));
    fakeEngine.method('posts.get').mockResolvedValue(linked);
    renderIn(<PostItem post={post} />);
    await screen.findByText('The linked post');
    const onDisk = JSON.stringify(dehydrate(queryClient, persistOptions.dehydrateOptions));
    expect(onDisk).not.toContain(LINKED_ID);
    expect(onDisk).not.toContain('secret plans');
    expect(queryClient.getQueryCache().findAll({ queryKey: queryKeys.post.linked(LINKED_ID) })).toHaveLength(0);
    screen.unmount();
    queryClient.clear();
    setLinkPreviews(true);
    fakeEngine
      .method('posts.get')
      .mockRejectedValue(Object.assign(new Error(`Document ${LINKED_ID} upstream detail`), { code: 'NETWORK' }));
    renderIn(<PostItem post={post} />);
    expect(await screen.findByText(/yap\.pr/)).toBeTruthy();
    const logged = getLogs().map((line) => line.message);
    expect(logged).toContain('Read linkedPost failed (NETWORK)');
    expect(logged.some((line) => line.includes(LINKED_ID) || line.includes('upstream detail'))).toBe(false);
  });

  it('reads no block status keyed by the linked author: posts.get already says whether they are blocked', async () => {
    fakeEngine.method('privateFeed.read').mockResolvedValue(open(`only for you ${link}`));
    fakeEngine.method('posts.get').mockResolvedValue(linked);
    fakeEngine
      .method('safety.isBlocked')
      .mockRejectedValue(Object.assign(new Error(`Block lookup ${AUTHORS.bob.id} upstream detail`), { code: 'NETWORK' }));
    renderIn(<PostItem post={post} />);
    expect(await screen.findByText('The linked post')).toBeTruthy();
    const asked = fakeEngine.method('safety.isBlocked').mock.calls.flatMap((call) => call[0] as string[]);
    expect(asked).not.toContain(AUTHORS.bob.id);
    const logged = getLogs().map((line) => line.message);
    expect(logged.some((line) => line.includes(AUTHORS.bob.id) || line.includes('upstream detail'))).toBe(false);
  });

  it('embeds the link of a private post that also quotes a post, and opens the linked post', async () => {
    const QUOTED_ID = 'GWRSAVFMjXx8HpQFaNJMqBV7MBgMK4br5UESsB4S31Ec';
    const quoting: PostDTO = {
      ...post,
      id: 'private-quote-link',
      quotedPostId: QUOTED_ID,
      quoted: fixturePost({ id: QUOTED_ID, author: AUTHORS.bob, content: 'The quoted post' }),
    };
    fakeEngine.method('privateFeed.read').mockResolvedValue(open(`only for you ${link}`));
    fakeEngine.method('posts.get').mockResolvedValue(linked);
    renderIn(<PostItem post={quoting} />);
    expect(await screen.findByText('The linked post')).toBeTruthy();
    expect(fakeEngine.method('posts.get')).toHaveBeenCalledWith(LINKED_ID, { fresh: true, private: true });
    expect(within(screen.getByTestId('private-post-open')).getByTestId('quote-embed')).toBeTruthy();
    expect(screen.queryByText(/yap\.pr/)).toBeNull();
    fireEvent.press(within(screen.getByTestId('private-post-open')).getByTestId('quote-embed'));
    expect(router.push).toHaveBeenLastCalledWith({ pathname: '/post/[id]', params: { id: LINKED_ID } });
    // Its own quote is drawn too, under the private body, as on web.
    expect(screen.getAllByTestId('quote-embed')).toHaveLength(2);
    expect(screen.getByText('The quoted post')).toBeTruthy();
  });

  it("says why a private post's own quote is gone, as for any post", async () => {
    const missingStates = fakeEngine.method('moderation.missingStates');
    missingStates.mockResolvedValue({ 'gone-quote': { state: 'removed', reason: 'Spam' } });
    fakeEngine
      .method('privateFeed.read')
      .mockResolvedValue({ state: 'locked', reason: 'none', feedOwnerId: OWNER, own: false, messagingKey: 'ready' });
    renderIn(<PostItem post={{ ...post, id: 'private-gone-quote', content: '', quotedPostId: 'gone-quote', quotedKind: 'post' }} />);
    await screen.findByTestId('private-post-locked');
    expect(await screen.findByText(/Reason: Spam/)).toBeTruthy();
    expect(missingStates).toHaveBeenCalledWith([{ id: 'gone-quote', kind: 'post', proven: false }]);
    expect(screen.getByTestId('post-card-private-gone-quote').props.accessibilityLabel).toContain(
      'Quote: This post was removed by community moderators. Reason: Spam',
    );
  });

  it("draws a locked private post's own quote, and opens it", async () => {
    const QUOTED_ID = 'GWRSAVFMjXx8HpQFaNJMqBV7MBgMK4br5UESsB4S31Ec';
    const quoting: PostDTO = {
      ...post,
      id: 'private-quote-only',
      content: '',
      quotedPostId: QUOTED_ID,
      quoted: fixturePost({ id: QUOTED_ID, author: AUTHORS.bob, content: 'The quoted post' }),
    };
    fakeEngine
      .method('privateFeed.read')
      .mockResolvedValue({ state: 'locked', reason: 'none', feedOwnerId: OWNER, own: false, messagingKey: 'ready' });
    renderIn(<PostItem post={quoting} />);
    expect(await screen.findByText('The quoted post')).toBeTruthy();
    await screen.findByTestId('private-post-locked');
    const card = screen.getByTestId('post-card-private-quote-only');
    expect(card.props.accessibilityLabel).toContain('Quote: Bob Builder, The quoted post.');
    const names = card.props.accessibilityActions.map((a: { name: string }) => a.name);
    expect(names).toContain('quote');
    expect(names.indexOf('private')).toBeGreaterThanOrEqual(0);
    expect(names.indexOf('private')).toBeLessThan(names.indexOf('quote'));
    fireEvent(card, 'accessibilityAction', { nativeEvent: { actionName: 'quote' } });
    expect(router.push).toHaveBeenLastCalledWith({ pathname: '/post/[id]', params: { id: QUOTED_ID } });
    jest.mocked(router.push).mockClear();
    fireEvent.press(screen.getByTestId('quote-embed'));
    expect(router.push).toHaveBeenLastCalledWith({ pathname: '/post/[id]', params: { id: QUOTED_ID } });
  });

  it("lets a screen reader show a private post's NSFW quote in place, and then speaks it", async () => {
    const QUOTED_ID = 'GWRSAVFMjXx8HpQFaNJMqBV7MBgMK4br5UESsB4S31Ed';
    const quoting: PostDTO = {
      ...post,
      id: 'private-nsfw-quote',
      content: '',
      quotedPostId: QUOTED_ID,
      quoted: fixturePost({ id: QUOTED_ID, author: AUTHORS.bob, content: 'The flagged quote', sensitive: true }),
    };
    fakeEngine.method('privateFeed.read').mockResolvedValue(open('only for you'));
    renderIn(<PostItem post={quoting} />);
    await screen.findByText('only for you');
    const card = () => screen.getByTestId('post-card-private-nsfw-quote');
    const names = () => card().props.accessibilityActions.map((a: { name: string }) => a.name);
    expect(names()).toEqual(expect.arrayContaining(['showQuote', 'quote']));
    expect(names().indexOf('showQuote')).toBeLessThan(names().indexOf('quote'));
    expect(card().props.accessibilityLabel).not.toContain('The flagged quote');

    fireEvent(card(), 'accessibilityAction', { nativeEvent: { actionName: 'showQuote' } });
    expect(names()).not.toContain('showQuote');
    expect(card().props.accessibilityLabel).toContain('Quote: Bob Builder, The flagged quote.');
    expect(router.push).not.toHaveBeenCalled();
  });

  it('reads nothing and keeps the plain link with Link previews off', async () => {
    setLinkPreviews(false);
    fakeEngine.method('privateFeed.read').mockResolvedValue(open(`only for you ${link}`));
    fakeEngine.method('posts.get').mockResolvedValue(linked);
    renderIn(<PostItem post={post} />);
    expect(await screen.findByText(/yap\.pr/)).toBeTruthy();
    expect(fakeEngine.method('posts.get')).not.toHaveBeenCalled();
    expect(screen.queryByTestId('quote-embed')).toBeNull();
  });

  it('shows a blocked author’s linked post as the blocked stub, with nothing to open', async () => {
    fakeEngine.method('privateFeed.read').mockResolvedValue(open(`only for you ${link}`));
    fakeEngine.method('posts.get').mockResolvedValue({ ...linked, viewer: { ...linked.viewer, authorBlocked: true } });
    renderIn(<PostItem post={post} />);
    expect(await screen.findByTestId('stub-blocked')).toBeTruthy();
    expect(screen.queryByText('The linked post')).toBeNull();
    expect(screen.queryByTestId('quote-embed')).toBeNull();
    const actions = screen.getByTestId(`post-card-${post.id}`).props.accessibilityActions as { name: string }[];
    expect(actions.map((a) => a.name)).not.toContain('linked');
  });

  it('embeds the teaser’s link when the post can’t be read', async () => {
    const teased: PostDTO = { ...post, id: 'private-read-failed', content: `a peek ${link}` };
    fakeEngine.method('privateFeed.read').mockRejectedValue(Object.assign(new Error('unreachable'), { code: 'NETWORK' }));
    fakeEngine.method('posts.get').mockResolvedValue(linked);
    renderIn(<PostItem post={teased} />);
    expect(await screen.findByTestId('private-retry')).toBeTruthy();
    expect(await screen.findByText('The linked post')).toBeTruthy();
    expect(fakeEngine.method('posts.get')).toHaveBeenCalledWith(LINKED_ID, { fresh: true, private: true });
  });

  it('embeds only the body’s link once open, when the teaser links another post', async () => {
    const TEASER_ID = 'GWRSAVFMjXx8HpQFaNJMqBV7MBgMK4br5UESsB4S31Ec';
    const teased: PostDTO = { ...post, id: 'private-two-links', content: `a peek https://yap.pr/devnet/post?id=${TEASER_ID}` };
    fakeEngine.method('privateFeed.read').mockResolvedValue(open(`only for you ${link}`));
    fakeEngine.method('posts.get').mockImplementation(async (id: string) =>
      id === LINKED_ID ? linked : fixturePost({ id: TEASER_ID, author: AUTHORS.bob, content: 'The teaser post' }),
    );
    renderIn(<PostItem post={teased} />);
    expect(await screen.findByText('The linked post')).toBeTruthy();
    await waitFor(() => expect(screen.getAllByTestId('quote-embed')).toHaveLength(1));
    expect(within(screen.getByTestId('private-post-open')).getByTestId('quote-embed')).toBeTruthy();
    expect(screen.queryByText('The teaser post')).toBeNull();
    expect(screen.getByText(new RegExp(TEASER_ID.slice(0, 8)))).toBeTruthy();
  });

  it('keeps the link plain when the linked author’s block status could not be read', async () => {
    fakeEngine.method('privateFeed.read').mockResolvedValue(open(`only for you ${link}`));
    fakeEngine
      .method('posts.get')
      .mockRejectedValue(Object.assign(new Error('The linked post could not be read'), { code: 'NETWORK' }));
    renderIn(<PostItem post={post} />);
    expect(await screen.findByText(/yap\.pr/)).toBeTruthy();
    expect(screen.queryByTestId('quote-embed')).toBeNull();
    expect(screen.queryByText('The linked post')).toBeNull();
  });

  it('drops the embed when a refresh fails, rather than keeping an answer the author may since have blocked', async () => {
    fakeEngine.method('privateFeed.read').mockResolvedValue(open(`only for you ${link}`));
    fakeEngine.method('posts.get').mockResolvedValue(linked);
    renderIn(<PostItem post={post} />);
    expect(await screen.findByText('The linked post')).toBeTruthy();
    fakeEngine
      .method('posts.get')
      .mockRejectedValue(Object.assign(new Error('The linked post could not be read'), { code: 'NETWORK' }));
    await act(async () => queryClient.invalidateQueries({ queryKey: queryKeys.post.linkedAll }));
    expect(await screen.findByText(/yap\.pr/)).toBeTruthy();
    expect(screen.queryByTestId('quote-embed')).toBeNull();
    expect(screen.queryByText('The linked post')).toBeNull();
  });

  it('keeps a failed refresh’s embed gone when a follow of the linked author patches the cache', async () => {
    fakeEngine.method('privateFeed.read').mockResolvedValue(open(`only for you ${link}`));
    fakeEngine.method('posts.get').mockResolvedValue(linked);
    renderIn(<PostItem post={post} />);
    expect(await screen.findByText('The linked post')).toBeTruthy();
    fakeEngine
      .method('posts.get')
      .mockRejectedValue(Object.assign(new Error('The linked post could not be read'), { code: 'TIMEOUT' }));
    await act(async () => queryClient.invalidateQueries({ queryKey: queryKeys.post.linkedAll }));
    expect(await screen.findByText(/yap\.pr/)).toBeTruthy();
    act(() => {
      applyFollowing(linked.author.id, false);
      applyFollowing(linked.author.id, true);
    });
    expect(screen.queryByTestId('quote-embed')).toBeNull();
    expect(screen.queryByText('The linked post')).toBeNull();
    expect(getLogs().map((line) => line.message)).toContain('Read linkedPost failed (TIMEOUT)');
  });

  it('reads a link that failed offline again on reconnecting, but not one confirmed missing', async () => {
    fakeEngine.method('privateFeed.read').mockResolvedValue(open(`only for you ${link}`));
    fakeEngine.method('posts.get').mockRejectedValue(Object.assign(new Error('offline'), { code: 'NETWORK' }));
    renderIn(<PostItem post={post} />);
    await waitFor(() => expect(fakeEngine.method('posts.get')).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/yap\.pr/)).toBeTruthy();

    fakeEngine.method('posts.get').mockResolvedValue(linked);
    await act(async () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    });
    expect(await screen.findByText('The linked post')).toBeTruthy();
    expect(fakeEngine.method('posts.get')).toHaveBeenCalledTimes(2);

    screen.unmount();
    queryClient.clear();
    setLinkPreviews(true);
    fakeEngine.method('posts.get').mockClear().mockResolvedValue(null);
    renderIn(<PostItem post={post} />);
    await waitFor(() => expect(fakeEngine.method('posts.get')).toHaveBeenCalledTimes(1));
    await act(async () => undefined);
    await act(async () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    });
    expect(fakeEngine.method('posts.get')).toHaveBeenCalledTimes(1);
  });

  it('reads a link once more when the phone came back online while its read was stalled', async () => {
    fakeEngine.method('privateFeed.read').mockResolvedValue(open(`only for you ${link}`));
    let fail: (error: Error) => void = () => undefined;
    fakeEngine.method('posts.get').mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    renderIn(<PostItem post={post} />);
    await waitFor(() => expect(fakeEngine.method('posts.get')).toHaveBeenCalledTimes(1));

    fakeEngine.method('posts.get').mockResolvedValue(linked);
    await act(async () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    });
    await act(async () => fail(Object.assign(new Error('stalled'), { code: 'TIMEOUT' })));
    expect(await screen.findByText('The linked post')).toBeTruthy();
    expect(fakeEngine.method('posts.get')).toHaveBeenCalledTimes(2);
  });

  it('shows the plain link as soon as a refresh stalled through a reconnect fails, then reads it again', async () => {
    fakeEngine.method('privateFeed.read').mockResolvedValue(open(`only for you ${link}`));
    fakeEngine.method('posts.get').mockResolvedValue(linked);
    renderIn(<PostItem post={post} />);
    expect(await screen.findByText('The linked post')).toBeTruthy();

    let fail: (error: Error) => void = () => undefined;
    let answer: (value: PostDTO) => void = () => undefined;
    fakeEngine
      .method('posts.get')
      .mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)))
      .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    // A pull to refresh: the read it starts stalls, so nothing here waits for it.
    await act(async () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.post.linkedAll }).catch(() => undefined);
    });
    await act(async () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    });
    await act(async () => fail(Object.assign(new Error('stalled'), { code: 'TIMEOUT' })));
    expect(await screen.findByText(/yap\.pr/)).toBeTruthy();
    expect(screen.queryByText('The linked post')).toBeNull();

    await waitFor(() => expect(fakeEngine.method('posts.get')).toHaveBeenCalledTimes(3));
    await act(async () => answer(linked));
    expect(await screen.findByText('The linked post')).toBeTruthy();
    expect(fakeEngine.method('posts.get')).toHaveBeenCalledTimes(3);
  });

  it('lets a screen reader show a linked NSFW post in place, and then speaks it', async () => {
    const flagged = { ...linked, id: 'linked-nsfw', sensitive: true };
    fakeEngine.method('privateFeed.read').mockResolvedValue(open(`only for you ${link}`));
    fakeEngine.method('posts.get').mockResolvedValue(flagged);
    renderIn(<PostItem post={{ ...post, id: 'private-nsfw-linked' }} />);
    await screen.findByTestId('quote-embed');
    const card = () => screen.getByTestId('post-card-private-nsfw-linked');
    expect(card().props.accessibilityLabel).toContain('Linked post: Bob Builder.');
    expect(card().props.accessibilityActions).toContainEqual({ name: 'showLinked', label: 'Show linked post' });
    fireEvent(card(), 'accessibilityAction', { nativeEvent: { actionName: 'showLinked' } });
    expect(card().props.accessibilityLabel).toContain('Linked post: Bob Builder, The linked post.');
    const names = (card().props.accessibilityActions as { name: string }[]).map((a) => a.name);
    expect(names).not.toContain('showLinked');
  });

  it('offers no Show for a linked NSFW post that is itself private, only Open', async () => {
    const lockedLinked = { ...linked, id: 'linked-private-nsfw', sensitive: true, encrypted: true, content: '' };
    fakeEngine.method('privateFeed.read').mockResolvedValue(open(`only for you ${link}`));
    fakeEngine.method('posts.get').mockResolvedValue(lockedLinked);
    renderIn(<PostItem post={{ ...post, id: 'private-links-private' }} />);
    await screen.findByTestId('quote-embed');
    const names = (screen.getByTestId('post-card-private-links-private').props.accessibilityActions as { name: string }[]).map(
      (a) => a.name,
    );
    expect(names).toContain('linked');
    expect(names).not.toContain('showLinked');
  });

  it('offers no Show for a linked NSFW post deleted on this device', async () => {
    const flagged = { ...linked, id: 'linked-nsfw-deleted', sensitive: true };
    fakeEngine.method('privateFeed.read').mockResolvedValue(open(`only for you ${link}`));
    fakeEngine.method('posts.get').mockResolvedValue(flagged);
    renderIn(<PostItem post={{ ...post, id: 'private-links-deleted' }} />);
    await screen.findByTestId('quote-embed');
    const names = () =>
      (screen.getByTestId('post-card-private-links-deleted').props.accessibilityActions as { name: string }[]).map((a) => a.name);
    expect(names()).toContain('showLinked');
    act(() => useRemovedPosts.setState({ ids: new Set([flagged.id]) }));
    expect(names()).not.toContain('showLinked');
    act(() => useRemovedPosts.setState({ ids: new Set() }));
  });

  it('holds the linked post’s thumbnail under the private post’s NSFW cover (Warn first) until Show', async () => {
    fakeEngine.method('privateFeed.read').mockResolvedValue(open(`only for you ${link}`));
    fakeEngine.method('posts.get').mockResolvedValue(withImage);
    renderIn(<PostItem post={{ ...post, id: 'private-nsfw-link', sensitive: true }} />);
    expect(await screen.findByTestId('quote-thumb-covered', { includeHiddenElements: true })).toBeTruthy();
    expect(screen.UNSAFE_queryAllByType(Image)).toHaveLength(0);
    fireEvent.press(screen.getByTestId('sensitive-show'));
    expect(screen.UNSAFE_queryAllByType(Image)).toHaveLength(1);
  });

  it('speaks the linked post with the card, not its link', async () => {
    fakeEngine.method('privateFeed.read').mockResolvedValue(open(`only for you ${link}`));
    fakeEngine.method('posts.get').mockResolvedValue(linked);
    renderIn(<PostItem post={post} />);
    await screen.findByText('The linked post');
    const label = screen.getByTestId(`post-card-${post.id}`).props.accessibilityLabel as string;
    expect(label).toContain('Private post: only for you.');
    expect(label).toContain('Linked post: Bob Builder, The linked post.');
    expect(label).not.toContain('yap.pr');
  });

  it('offers Show media for a gated linked image, revealing it as the embed’s Show does', async () => {
    setLinkPreviews(true, true);
    fakeEngine.method('privateFeed.read').mockResolvedValue(open(`only for you ${link}`));
    fakeEngine.method('posts.get').mockResolvedValue({ ...withImage, viewer: { ...withImage.viewer, followsAuthor: false } });
    renderIn(<PostItem post={{ ...post, id: 'private-gated-link' }} />);
    expect(await screen.findByTestId('quote-media-gate')).toBeTruthy();
    const card = screen.getByTestId('post-card-private-gated-link');
    expect(card.props.accessibilityActions).toContainEqual({ name: 'showMedia', label: 'Show media' });
    expect(screen.UNSAFE_queryAllByType(Image)).toHaveLength(0);
    fireEvent(card, 'accessibilityAction', { nativeEvent: { actionName: 'showMedia' } });
    expect(screen.UNSAFE_queryAllByType(Image)).toHaveLength(1);
  });

  it('offers no Show media for a linked image that is not gated', async () => {
    fakeEngine.method('privateFeed.read').mockResolvedValue(open(`only for you ${link}`));
    fakeEngine.method('posts.get').mockResolvedValue(withImage);
    renderIn(<PostItem post={{ ...post, id: 'private-open-link' }} />);
    await screen.findByText('The linked post');
    const actions = screen.getByTestId('post-card-private-open-link').props.accessibilityActions as { name: string }[];
    expect(actions.map((a) => a.name)).not.toContain('showMedia');
    expect(screen.UNSAFE_queryAllByType(Image)).toHaveLength(1);
  });

  it('shows a linked post the moderators hid as the hidden stub, never its content', async () => {
    fakeEngine.method('privateFeed.read').mockResolvedValue(open(`only for you ${link}`));
    fakeEngine.method('posts.get').mockResolvedValue({ ...linked, moderation: { withheld: true } });
    renderIn(<PostItem post={post} />);
    expect(await screen.findByTestId('stub-hidden')).toBeTruthy();
    expect(screen.queryByText('The linked post')).toBeNull();
  });
});

describe('the profile control', () => {
  it('requests access to someone the viewer follows; shows only a badge for someone they do not', async () => {
    fakeEngine.method('privateFeed.access').mockResolvedValue({ hasFeed: true, status: 'none', messagingKey: 'ready' });
    fakeEngine.method('privateFeed.request').mockResolvedValue(ticket({ op: 'privateFeed.request', target: { identityId: ASKED } }));
    const { rerender } = renderIn(<PrivateFeedAccessButton ownerId={ASKED} following={false} name="Carol" />);
    const badge = await screen.findByTestId('profile-private-badge');
    expect(badge.props.accessibilityLabel).toBe('Carol has a private feed. Follow them to request access.');
    expect(screen.getByText('Private feed')).toBeTruthy();
    expect(screen.queryByTestId('profile-private-request')).toBeNull();
    rerender(<PrivateFeedAccessButton ownerId={ASKED} following name="Carol" />);
    expect(screen.queryByTestId('profile-private-badge')).toBeNull();
    fireEvent.press(await screen.findByTestId('profile-private-request'));
    await waitFor(() => expect(fakeEngine.method('privateFeed.request')).toHaveBeenCalledWith(ASKED));
  });

  it("shows no badge when they have no private feed, or on the viewer's own profile", async () => {
    const access = fakeEngine.method('privateFeed.access').mockResolvedValue({ hasFeed: false, status: 'none', messagingKey: 'ready' });
    const loaded = (id: string) => waitFor(() => expect(queryClient.getQueryState(queryKeys.privateFeed.access(id))?.status).toBe('success'));
    const { unmount } = renderIn(<PrivateFeedAccessButton ownerId={ASKED} following={false} name="Carol" />);
    await loaded(ASKED);
    expect(screen.queryByTestId('profile-private-access')).toBeNull();
    unmount();
    access.mockResolvedValue({ hasFeed: true, status: 'self', messagingKey: 'ready' });
    renderIn(<PrivateFeedAccessButton ownerId={VIEWER_ID} following={false} name="Alice" />);
    await loaded(VIEWER_ID);
    expect(screen.queryByTestId('profile-private-access')).toBeNull();
  });

  it('shows a signed-out viewer the badge for someone with a private feed, and nothing for someone without', async () => {
    useSessionStore.setState({ status: 'signed-out', session: null, accounts: [] });
    const access = fakeEngine.method('privateFeed.access');
    const hasFeed = fakeEngine.method('privateFeed.hasFeed').mockResolvedValue(true);
    const { unmount } = renderIn(<PrivateFeedAccessButton ownerId={ASKED} following={false} name="Carol" />);
    expect(await screen.findByTestId('profile-private-badge')).toBeTruthy();
    expect(screen.getByLabelText(copy.access.badgeLabel('Carol'))).toBeTruthy();
    expect(hasFeed).toHaveBeenCalledWith(ASKED);
    expect(access).not.toHaveBeenCalled();
    expect(screen.queryByTestId('profile-private-request')).toBeNull();
    unmount();
    hasFeed.mockResolvedValue(false);
    renderIn(<PrivateFeedAccessButton ownerId={MEMBER} following={false} name="Dan" />);
    await waitFor(() => expect(queryClient.getQueryState(queryKeys.privateFeed.exists(MEMBER))?.status).toBe('success'));
    expect(screen.queryByTestId('profile-private-access')).toBeNull();
  });

  it('reads nothing and shows nothing while the session is still restoring', async () => {
    useSessionStore.setState({ status: 'unknown', session: null, accounts: [] });
    renderIn(<PrivateFeedAccessButton ownerId={ASKED} following={false} name="Carol" />);
    await act(async () => undefined);
    expect(fakeEngine.method('privateFeed.access')).not.toHaveBeenCalled();
    expect(fakeEngine.method('privateFeed.hasFeed')).not.toHaveBeenCalled();
    expect(screen.queryByTestId('profile-private-access')).toBeNull();
  });

  it('reads no feed of its own for a signed-in viewer', async () => {
    fakeEngine.method('privateFeed.access').mockResolvedValue({ hasFeed: true, status: 'none', messagingKey: 'ready' });
    renderIn(<PrivateFeedAccessButton ownerId={ASKED} following={false} name="Carol" />);
    await screen.findByTestId('profile-private-badge');
    expect(fakeEngine.method('privateFeed.hasFeed')).not.toHaveBeenCalled();
  });

  it('keeps Private follower for an approved viewer who unfollowed, so they can still leave', async () => {
    fakeEngine.method('privateFeed.access').mockResolvedValue({ hasFeed: true, status: 'approved', messagingKey: 'ready' });
    renderIn(<PrivateFeedAccessButton ownerId={MEMBER} following={false} name="Carol" />);
    await screen.findByTestId('profile-private-approved');
    expect(screen.queryByTestId('profile-private-badge')).toBeNull();
  });

  it('lets an approved follower leave', async () => {
    fakeEngine.method('privateFeed.access').mockResolvedValue({ hasFeed: true, status: 'approved', messagingKey: 'ready' });
    fakeEngine.method('privateFeed.leave').mockResolvedValue(ticket({ op: 'privateFeed.leave', target: { identityId: MEMBER } }));
    renderIn(<PrivateFeedAccessButton ownerId={MEMBER} following name="Carol" />);
    fireEvent.press(await screen.findByTestId('profile-private-approved'));
    act(() => alert?.press('Leave private feed'));
    await waitFor(() => expect(fakeEngine.method('privateFeed.leave')).toHaveBeenCalledWith(MEMBER));
  });
});

describe('Settings → Private feed', () => {
  const ON: PrivateFeedOverviewDTO = {
    enabled: true,
    messagingKey: 'ready',
    since: new Date(2026, 9, 1),
    followers: 1,
    capacity: 4096,
    removals: 0,
    maxRemovals: 4094,
    keyRotated: false,
    nearlyFull: false,
    move: null,
  };

  it('turns the feed on with the wallet key, and explains how it works', async () => {
    fakeEngine.method('privateFeed.overview').mockResolvedValue({ enabled: false, messagingKey: 'ready', capacity: 4096 });
    const sent = ticket({ op: 'privateFeed.enable' });
    fakeEngine.method('privateFeed.enable').mockResolvedValue(sent);
    renderIn(<PrivateFeedScreen />);
    // Web's two caveats: images aren't private, and a report opens the feed's earlier posts to moderators (D-959).
    expect(await screen.findByText("Images aren't private: anyone with an image's link can see it")).toBeTruthy();
    expect(screen.getByText('If someone reports a private post, moderators can read it and earlier posts in your private feed')).toBeTruthy();
    // No implementation detail on the way in: no capacity, keys or encryption talk.
    expect(screen.queryByText(/4,096|encrypt|messaging key/)).toBeNull();
    fireEvent.press(screen.getByTestId('private-enable'));
    await waitFor(() => expect(fakeEngine.method('privateFeed.enable')).toHaveBeenCalled());
    // Its key is the owner's: settled, so the tests after it start with none on its way.
    act(() => fakeEngine.emit('write.status', advance(sent, { state: 'confirmed' })));
  });

  it("can't turn on without the messaging key, and says how to get it", async () => {
    fakeEngine.method('privateFeed.overview').mockResolvedValue({ enabled: false, messagingKey: 'allow-in-wallet', capacity: 4096 });
    renderIn(<PrivateFeedScreen />);
    expect(await screen.findByTestId('private-renew-wallet')).toBeTruthy();
    expect(screen.getByTestId('private-enable').props.accessibilityState).toMatchObject({ disabled: true });
  });

  it('approves a request, sets one aside, and removes a follower after a confirmation', async () => {
    const bob = person(AUTHORS.bob.id, 'bob');
    const dave = person('DaveDaveDaveDaveDaveDaveDaveDaveDaveDaveDave1', 'dave');
    const erin = person('ErinErinErinErinErinErinErinErinErinErinErin1', 'erin');
    fakeEngine.method('privateFeed.overview').mockResolvedValue(ON);
    fakeEngine.method('privateFeed.requests').mockResolvedValue([
      { user: bob, requestedAt: new Date(), renewal: false },
      { user: erin, requestedAt: new Date(), renewal: false },
    ]);
    fakeEngine.method('privateFeed.followers').mockResolvedValue([{ user: dave, grantedAt: new Date() }]);
    fakeEngine.method('privateFeed.approve').mockResolvedValue(ticket({ op: 'privateFeed.approve', target: { identityId: bob.id } }));
    fakeEngine.method('privateFeed.revoke').mockResolvedValue(ticket({ op: 'privateFeed.revoke', target: { identityId: dave.id } }));
    renderIn(<PrivateFeedScreen />);

    fireEvent.press(await screen.findByTestId(`private-approve-${bob.id}`));
    await waitFor(() => expect(fakeEngine.method('privateFeed.approve')).toHaveBeenCalledWith(bob.id));

    fireEvent.press(screen.getByTestId(`private-ignore-${erin.id}`));
    expect(screen.queryByTestId(`private-request-${erin.id}`)).toBeNull();

    fireEvent.press(screen.getByTestId(`private-remove-${dave.id}`));
    expect(alert?.title).toBe('Remove @dave?');
    act(() => alert?.press('Remove'));
    await waitFor(() => expect(fakeEngine.method('privateFeed.revoke')).toHaveBeenCalledWith(dave.id));
  });

  it('reads the follower list once more after an approval, for a node that had not caught up', async () => {
    const frank = person('FrankFrankFrankFrankFrankFrankFrankFrankFran1', 'frank');
    fakeEngine.method('privateFeed.overview').mockResolvedValue(ON);
    fakeEngine.method('privateFeed.requests').mockResolvedValue([{ user: frank, requestedAt: new Date(), renewal: false }]);
    fakeEngine.method('privateFeed.followers').mockResolvedValue([]);
    const sent = ticket({ op: 'privateFeed.approve', target: { identityId: frank.id } });
    fakeEngine.method('privateFeed.approve').mockResolvedValue(sent);
    renderIn(<PrivateFeedScreen />);
    fireEvent.press(await screen.findByTestId(`private-approve-${frank.id}`));
    await waitFor(() => expect(fakeEngine.method('privateFeed.approve')).toHaveBeenCalled());
    jest.useFakeTimers();
    // Confirmed, but the first read after it still misses the new follower.
    fakeEngine.method('privateFeed.requests').mockResolvedValue([]);
    act(() => fakeEngine.emit('write.status', advance(sent, { state: 'confirmed' })));
    await act(async () => {});
    expect(screen.queryByTestId(`private-remove-${frank.id}`)).toBeNull();
    fakeEngine.method('privateFeed.followers').mockResolvedValue([{ user: frank, grantedAt: new Date() }]);
    await act(async () => {
      jest.advanceTimersByTime(4_000);
    });
    jest.useRealTimers();
    expect(await screen.findByTestId(`private-remove-${frank.id}`)).toBeTruthy();
  });

  it('shows a paused follower move with Continue', async () => {
    fakeEngine.method('privateFeed.overview').mockResolvedValue({ ...ON, move: { done: 1, total: 3, error: 'The move paused.' } });
    fakeEngine.method('privateFeed.requests').mockResolvedValue([]);
    fakeEngine.method('privateFeed.followers').mockResolvedValue([]);
    fakeEngine.method('privateFeed.continueMove').mockResolvedValue(ticket({ op: 'privateFeed.move' }));
    renderIn(<PrivateFeedScreen />);
    expect(await screen.findByText('Moving followers: 1 of 3')).toBeTruthy();
    fireEvent.press(screen.getByTestId('private-continue-move'));
    await waitFor(() => expect(fakeEngine.method('privateFeed.continueMove')).toHaveBeenCalled());
  });
});

describe('links into the private feed', () => {
  it("opens an access request notification on the owner's private feed settings", () => {
    const row = { type: 'privateFeedRequest', actors: [AUTHORS.bob], unreadIds: [] } as unknown as Parameters<typeof destinationOf>[0];
    expect(destinationOf(row)).toEqual({ kind: 'privateFeedRequests' });
  });

  it("maps web's settings?section=privateFeed to the native screen", () => {
    const options = { viewerId: VIEWER_ID, initial: false, webBasePath: '', allowAppRoutes: false };
    expect(resolveLink('https://yap.pr/settings?section=privateFeed', options)).toMatchObject({
      kind: 'route',
      route: '/settings/private-feed',
    });
  });
});
