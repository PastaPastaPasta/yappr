import type { CapabilitiesDTO, PostDTO, SessionDTO, SettingsDTO } from '@engine/api';
import { notifyManager, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import * as Clipboard from 'expo-clipboard';
import { Image } from 'expo-image';
import { router } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { ActionSheetIOS, Alert, Share, type AlertButton } from 'react-native';

import { queryKeys } from '~/data/keys';
import { useRemovedPosts } from '~/data/optimistic';
import { useEngineQuery } from '~/data/queries';
import { useSignInPrompt } from '~/data/require-auth';
import { useSessionStore } from '~/data/session';
import { advance, fakeEngine, ticket } from '~/data/testing/fake-engine';
import { queryClient } from '~/state/query-client';
import { syncStorage } from '~/state/storage';
import { keepHandlesWhole } from '~/ui/handle';
import { AUTHORS, POSTS, VIEWER_ID, fixturePost } from '~/ui/post/fixtures';
import { useToastStore } from '~/ui/toast';

import { useHiddenPrivateStore, useHideUnreadablePrivate } from './hidden-private';
import { refetchCardReads } from './poll-vote';
import { PostItem } from './PostItem';
import { likeWrite } from './post-writes';

jest.mock('~/engine', () => jest.requireActual('~/data/testing/fake-engine').engineModule);
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(async () => true) }));
jest.mock('expo-web-browser', () => ({ openBrowserAsync: jest.fn(async () => ({ type: 'opened' })) }));

const CAPABILITIES = {
  repostsAreQuotes: true,
  deletesAreTombstones: false,
  repostable: { post: true, reply: true },
  bookmarkable: { post: true, reply: false },
} as CapabilitiesDTO;

const viewer: SessionDTO = {
  identityId: VIEWER_ID,
  network: 'devnet',
  username: 'alice',
  credits: 1n,
  hasEncryptionKey: true,
  method: 'key',
};

/** Renders the post the way screens do: from the query cache, so optimistic updates show. */
function Cached({ id }: { id: string }) {
  const { data } = useEngineQuery(queryKeys.post.detail(id), (api) => api.posts.get(id), { enabled: false });
  return data ? <PostItem post={data} /> : null;
}

function renderPost(post: PostDTO) {
  queryClient.setQueryData(queryKeys.post.detail(post.id), post);
  return render(
    <QueryClientProvider client={queryClient}>
      <Cached id={post.id} />
    </QueryClientProvider>,
  );
}

const byId = (id: string) => screen.getByTestId(id);
const menuIds = (postId: string) =>
  (byId(`more-menu-${postId}`).props.actions as { id: string }[]).map((action) => action.id);
const selectMenu = (postId: string, id: string) =>
  act(() => fireEvent(byId(`more-menu-${postId}`), 'pressAction', { nativeEvent: { event: id } }));
const toastMessage = () => useToastStore.getState().current?.message;

let sheet: { options: string[]; choose: (label: string) => void } | null = null;
let alert: { title: string; message?: string; press: (text: string) => void } | null = null;

// Cache updates reach components at once (TanStack batches them on a timer otherwise).
beforeAll(() => notifyManager.setScheduler((callback) => callback()));
afterAll(() => queryClient.clear());

beforeEach(() => {
  jest.clearAllMocks();
  fakeEngine.reset();
  queryClient.clear();
  fakeEngine.setStatus({ info: { capabilities: CAPABILITIES } });
  useSessionStore.setState({ status: 'signed-in', session: viewer, accounts: [] });
  useToastStore.setState({ current: null });
  syncStorage.removeItem('yappr.bookmarks.public-noted');
  useSignInPrompt.setState({ open: false });
  useRemovedPosts.setState({ ids: new Set() });
  sheet = null;
  alert = null;
  jest.spyOn(Alert, 'alert').mockImplementation((title, message, buttons?: AlertButton[]) => {
    alert = { title, message, press: (text) => buttons?.find((b) => b.text === text)?.onPress?.() };
  });
  jest.spyOn(ActionSheetIOS, 'showActionSheetWithOptions').mockImplementation((options, callback) => {
    const labels = options.options;
    sheet = { options: labels, choose: (label) => callback(labels.indexOf(label)) };
  });
});

describe('PostItem actions', () => {
  it('disables likes on the viewer’s own post before any write', () => {
    const post = fixturePost({ id: 'own-post' });
    renderPost({ ...post, author: { ...post.author, id: VIEWER_ID } });
    expect(byId('like-btn-own-post')).toBeDisabled();
    fireEvent.press(byId('like-btn-own-post'));
    expect(fakeEngine.method('engage.like')).not.toHaveBeenCalled();
  });

  it('likes optimistically with the post as the target, and rolls back a failure', async () => {
    const post = fixturePost({ id: 'like-me' });
    const pending = ticket({ op: 'like' });
    fakeEngine.method('engage.like').mockResolvedValue(pending);
    renderPost(post);

    await act(async () => fireEvent.press(byId('like-btn-like-me')));
    expect(fakeEngine.method('engage.like')).toHaveBeenCalledWith({
      id: 'like-me',
      kind: 'post',
      ownerId: AUTHORS.bob.id,
      rootPostId: null,
    });
    expect(byId('like-btn-like-me')).toHaveAccessibleName('Unlike, 49 likes');

    act(() =>
      fakeEngine.emit(
        'write.status',
        advance(pending, {
          state: 'failed',
          error: { code: 'UNKNOWN', consensusCode: null, outcome: 'refused', retryable: false, userMessage: '' },
        }),
      ),
    );
    expect(byId('like-btn-like-me')).toHaveAccessibleName('Like, 48 likes');
    expect(toastMessage()).toBe("Couldn't like this post. Try again.");
  });

  it('asks a signed-out reader to sign in instead of writing', () => {
    useSessionStore.setState({ status: 'signed-out', session: null });
    renderPost(POSTS.basic);
    fireEvent.press(byId('like-btn-post-basic'));
    fireEvent.press(byId('bookmark-btn-post-basic'));
    fireEvent.press(byId('reply-btn-post-basic'));
    expect(fakeEngine.method('engage.like')).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
    expect(useSignInPrompt.getState().open).toBe(true);
  });

  it('opens the repost sheet by slot: repost or quote, and on v10 the own quote', async () => {
    fakeEngine.method('engage.repost').mockResolvedValue(ticket({ op: 'repost' }));
    renderPost(fixturePost({ id: 'rp' }));
    fireEvent.press(byId('repost-btn-rp'));
    expect(sheet?.options).toEqual(['Repost', 'Quote', 'Cancel']);
    await act(async () => sheet?.choose('Repost'));
    expect(fakeEngine.method('engage.repost')).toHaveBeenCalledWith(expect.objectContaining({ id: 'rp' }));
    expect(toastMessage()).toBe('Reposted!');
    expect(byId('repost-btn-rp')).toBeSelected();

    const quoted = fixturePost({ id: 'qd', viewer: { ...POSTS.basic.viewer!, ownQuoteId: 'my-quote' } });
    renderPost(quoted);
    fireEvent.press(byId('repost-btn-qd'));
    expect(sheet?.options).toEqual(['Delete your quote', 'View your quote', 'Cancel']);
    act(() => sheet?.choose('View your quote'));
    expect(router.push).toHaveBeenCalledWith({ pathname: '/post/[id]', params: { id: 'my-quote' } });
  });

  it('offers a v10 own quote with text, reposted (read "quoted") as on web, "Delete your quote" / "View your quote" (D-L3a-002)', async () => {
    const post = fixturePost({
      id: 'qw',
      stats: { likes: 0, reposts: 0, replies: 0, quotes: 1 },
      viewer: { ...POSTS.basic.viewer!, reposted: true, ownQuoteId: 'qw-quote', ownQuoteBare: false },
    });
    fakeEngine.method('posts.delete').mockResolvedValue(ticket({ op: 'post.delete' }));
    renderPost(post);
    expect(byId('repost-btn-qw')).toHaveAccessibleName('Repost or quote, 1 repost, quoted');

    fireEvent.press(byId('repost-btn-qw'));
    expect(sheet?.options).toEqual(['Delete your quote', 'View your quote', 'Cancel']);
    await act(async () => sheet?.choose('Delete your quote'));
    expect(alert?.title).toBe('Delete post?');
    await act(async () => alert?.press('Delete'));
    expect(fakeEngine.method('engage.unrepost')).not.toHaveBeenCalled();
    expect(fakeEngine.method('posts.delete')).toHaveBeenCalledWith({ id: 'qw-quote', kind: 'post', ownerId: VIEWER_ID, rootPostId: null });
    expect(toastMessage()).toBe('Quote deleted');
    // The slot is free and the quote out of the count at once, not after a refetch.
    expect(byId('repost-btn-qw')).toHaveAccessibleName('Repost or quote, 0 reposts');
    fireEvent.press(byId('repost-btn-qw'));
    expect(sheet?.options).toEqual(['Repost', 'Quote', 'Cancel']);
  });

  it('offers a v10 bare repost only "Undo repost", taking it out of the quotes it was read back in', async () => {
    const post = fixturePost({
      id: 'bare',
      stats: { likes: 0, reposts: 0, replies: 0, quotes: 2 },
      viewer: { ...POSTS.basic.viewer!, reposted: true, ownQuoteId: 'b1', ownQuoteBare: true },
    });
    fakeEngine.method('engage.unrepost').mockResolvedValue(ticket({ op: 'unrepost' }));
    renderPost(post);
    fireEvent.press(byId('repost-btn-bare'));
    expect(sheet?.options).toEqual(['Undo repost', 'Cancel']);
    await act(async () => sheet?.choose('Undo repost'));
    expect(fakeEngine.method('engage.unrepost')).toHaveBeenCalledWith(expect.objectContaining({ id: 'bare' }));
    expect(byId('repost-btn-bare')).toHaveAccessibleName('Repost or quote, 1 repost');
  });

  it('frees the v10 slot when the own quote is deleted from its own menu', async () => {
    const target = fixturePost({
      id: 'tq',
      stats: { likes: 0, reposts: 0, replies: 0, quotes: 1 },
      viewer: { ...POSTS.basic.viewer!, reposted: true, ownQuoteId: 'own-quote-post', ownQuoteBare: false },
    });
    const mine = fixturePost({ id: 'own-quote-post', author: AUTHORS.alice, quotedPostId: 'tq', quoted: target });
    fakeEngine.method('posts.delete').mockResolvedValue(ticket({ op: 'post.delete' }));
    renderPost(mine);
    selectMenu('own-quote-post', 'delete');
    await act(async () => alert?.press('Delete'));
    expect(fakeEngine.method('posts.delete')).toHaveBeenCalledWith(expect.objectContaining({ id: 'own-quote-post' }));
    expect(queryClient.getQueryData(queryKeys.post.detail('own-quote-post'))).toMatchObject({
      quoted: { stats: { quotes: 0 }, viewer: { reposted: false, ownQuoteId: null } },
    });
  });

  it('confirms deleting the own quote when undoing a repost meets QUOTE_HAS_TEXT', async () => {
    // The cache read the slot as a bare repost; the engine found text in it.
    const post = fixturePost({ id: 'qt', viewer: { ...POSTS.basic.viewer!, reposted: true, ownQuoteId: 'q1', ownQuoteBare: true } });
    fakeEngine.method('engage.unrepost').mockRejectedValue(Object.assign(new Error('text'), { code: 'QUOTE_HAS_TEXT' }));
    fakeEngine.method('posts.delete').mockResolvedValue(ticket({ op: 'post.delete' }));
    renderPost(post);

    fireEvent.press(byId('repost-btn-qt'));
    expect(sheet?.options).toEqual(['Undo repost', 'Cancel']);
    await act(async () => sheet?.choose('Undo repost'));
    expect(alert?.title).toBe('Delete post?');

    await act(async () => alert?.press('Delete'));
    expect(fakeEngine.method('posts.delete')).toHaveBeenCalledWith({
      id: 'q1',
      kind: 'post',
      ownerId: VIEWER_ID,
      rootPostId: null,
    });
    expect(toastMessage()).toBe('Quote deleted');
  });

  it('reads the slot when QUOTE_HAS_TEXT meets a quote not loaded yet, then confirms deleting it (no "try again in a moment")', async () => {
    const post = fixturePost({ id: 'qt2', viewer: { ...POSTS.basic.viewer!, reposted: true, ownQuoteId: null, ownQuoteBare: false } });
    fakeEngine.method('engage.unrepost').mockRejectedValue(Object.assign(new Error('text'), { code: 'QUOTE_HAS_TEXT' }));
    fakeEngine.method('engage.stats').mockResolvedValue({
      qt2: { stats: post.stats, viewer: { liked: false, reposted: true, bookmarked: false, ownQuoteId: 'q2', ownQuoteBare: false } },
    });
    fakeEngine.method('posts.delete').mockResolvedValue(ticket({ op: 'post.delete' }));
    renderPost(post);

    fireEvent.press(byId('repost-btn-qt2'));
    await act(async () => sheet?.choose('Undo repost'));
    expect(fakeEngine.method('engage.stats')).toHaveBeenCalledWith([{ id: 'qt2', kind: 'post' }]);
    expect(alert?.title).toBe('Delete post?');
    await act(async () => alert?.press('Delete'));
    expect(fakeEngine.method('posts.delete')).toHaveBeenCalledWith(expect.objectContaining({ id: 'q2' }));
    expect(toastMessage()).not.toMatch(/in a moment/);
  });

  it('bookmarks with a toast, and hides bookmark where the contract has none', async () => {
    fakeEngine.method('engage.bookmark').mockResolvedValue(ticket({ op: 'bookmark' }));
    renderPost(fixturePost({ id: 'bm' }));
    await act(async () => fireEvent.press(byId('bookmark-btn-bm')));
    expect(byId('bookmark-btn-bm')).toBeSelected();
    expect(toastMessage()).toBe('Added to bookmarks. Anyone can see your bookmarks.');

    renderPost(fixturePost({ id: 'bm2' }));
    await act(async () => fireEvent.press(byId('bookmark-btn-bm2')));
    expect(toastMessage()).toBe('Added to bookmarks');

    renderPost(fixturePost({ id: 'rep', kind: 'reply', rootPostId: 'root', parentId: 'root' }));
    expect(screen.queryByTestId('bookmark-btn-rep')).toBeNull();
  });

  it('opens the post, author, compose, media and the share sheet', () => {
    const share = jest.spyOn(Share, 'share').mockResolvedValue({ action: 'sharedAction' });
    renderPost(POSTS.oneImage);
    fireEvent.press(byId('post-card-post-1img'));
    expect(router.push).toHaveBeenLastCalledWith({ pathname: '/post/[id]', params: { id: 'post-1img' } });
    fireEvent.press(byId('avatar-post-1img'));
    expect(router.push).toHaveBeenLastCalledWith({ pathname: '/user/[id]', params: { id: AUTHORS.bob.id } });
    fireEvent.press(byId('reply-btn-post-1img'));
    expect(router.push).toHaveBeenLastCalledWith({ pathname: '/compose', params: { replyTo: 'post-1img' } });
    fireEvent.press(screen.getByLabelText('Image: Sample photo 1018'));
    expect(router.push).toHaveBeenLastCalledWith({ pathname: '/media', params: { postId: 'post-1img', index: '0' } });
    fireEvent.press(byId('share-btn-post-1img'));
    expect(share).toHaveBeenCalledWith({
      url: 'https://yap.pr/devnet/post?id=post-1img',
      message: 'Bob Builder on Yappr',
    });
  });

  it('routes links in the text: mentions, tags and safe external links', () => {
    renderPost(fixturePost({ id: 'links', content: 'Hi @Carol see #Dash at https://dash.org' }));
    fireEvent.press(screen.getByText('@Carol'));
    expect(router.push).toHaveBeenLastCalledWith({ pathname: '/user/[id]', params: { id: 'carol' } });
    fireEvent.press(screen.getByText('#Dash'));
    expect(router.push).toHaveBeenLastCalledWith({ pathname: '/hashtag/[tag]', params: { tag: 'dash' } });
    fireEvent.press(screen.getByText(/^https:\/\/dash\.org/));
    expect(WebBrowser.openBrowserAsync).toHaveBeenCalledWith('https://dash.org');
  });

  it('leaves a tag longer than the contract stores as plain text: 61 characters where tags are inline, else 63', () => {
    const tag = `#longtag${'x'.repeat(55)}`; // 62 characters
    fakeEngine.setStatus({ info: { capabilities: { ...CAPABILITIES, hashtagsInline: true } } });
    const { unmount } = renderPost(fixturePost({ id: 'long-tag', content: `see ${tag}` }));
    expect(screen.queryByText(tag)).toBeNull();
    expect(screen.getByText(`see ${tag}`)).toBeTruthy();
    unmount();

    fakeEngine.setStatus({ info: { capabilities: { ...CAPABILITIES, hashtagsInline: false } } });
    renderPost(fixturePost({ id: 'long-tag', content: `see ${tag}` }));
    fireEvent.press(screen.getByText(tag));
    expect(router.push).toHaveBeenLastCalledWith({ pathname: '/hashtag/[tag]', params: { tag: tag.slice(1) } });
  });
});

describe('PostItem links to Yappr posts (web internal post embed)', () => {
  const LINKED_ID = '4EfA9Jrvv3nnCFdSf7fad59851iiTRZ6Wcu6YVJ4iSeF';
  const link = `https://yap.pr/devnet/post?id=${LINKED_ID}`;
  const linked = fixturePost({ id: LINKED_ID, author: AUTHORS.carol, content: 'The linked post' });
  const REPLY_ID = 'GWRSAVFMjXx8HpQFaNJMqBV7MBgMK4br5UESsB4S31Ec';
  const setLinkPreviews = (on: boolean) =>
    queryClient.setQueryData(queryKeys.settings, {
      linkPreviewsEnabled: on,
      gateMediaFromNonFollowed: false,
      sensitiveContentMode: 'blur',
    } as SettingsDTO);

  beforeEach(() => setLinkPreviews(true));

  it('embeds the first link to a post like a quote, without the link, and opens it in the app', async () => {
    fakeEngine.method('posts.get').mockResolvedValue(linked);
    renderPost(fixturePost({ id: 'linker', content: `Read this ${link}` }));
    expect(screen.getByTestId('quote-skeleton')).toBeTruthy();

    expect(await screen.findByTestId('quote-embed')).toBeTruthy();
    expect(fakeEngine.method('posts.get')).toHaveBeenCalledWith(LINKED_ID, { fresh: true });
    expect(screen.getByText('The linked post')).toBeTruthy();
    expect(screen.queryByText(/yap\.pr/)).toBeNull();
    fireEvent.press(screen.getByTestId('quote-embed'));
    expect(router.push).toHaveBeenLastCalledWith({ pathname: '/post/[id]', params: { id: LINKED_ID } });
  });

  it('seeds the detail screen with the post as it is, not with the embed as its quote', async () => {
    fakeEngine.method('posts.get').mockResolvedValue(linked);
    renderPost(fixturePost({ id: 'linker-open', content: `Read this ${link}` }));
    await screen.findByTestId('quote-embed');
    queryClient.removeQueries({ queryKey: queryKeys.post.detail('linker-open'), exact: true });
    fireEvent.press(byId('post-card-linker-open'));
    const seeded = queryClient.getQueryData<PostDTO>(queryKeys.post.detail('linker-open'));
    expect(seeded).toMatchObject({ id: 'linker-open', content: `Read this ${link}` });
    expect(seeded?.quoted).toBeUndefined();
  });

  it('embeds a linked post the moderators hid as the hidden stub, never its content', async () => {
    fakeEngine.method('posts.get').mockResolvedValue({ ...linked, moderation: { withheld: true } });
    renderPost(fixturePost({ id: 'linker-hidden', content: `Read this ${link}` }));
    expect(await screen.findByTestId('stub-hidden')).toBeTruthy();
    expect(screen.queryByTestId('quote-embed')).toBeNull();
    expect(screen.queryByText('The linked post')).toBeNull();
    expect(screen.queryByText(/yap\.pr/)).toBeNull();
  });

  it('keeps the link of a post that is not there, and opens it in the app rather than the browser', async () => {
    fakeEngine.method('posts.get').mockResolvedValue(null);
    renderPost(fixturePost({ id: 'dangling', content: `Gone ${link}` }));
    const url = await screen.findByText(/yap\.pr/);
    expect(screen.queryByTestId('quote-embed')).toBeNull();
    expect(screen.queryByTestId('quote-skeleton')).toBeNull();
    fireEvent.press(url);
    expect(router.push).toHaveBeenLastCalledWith(`/post/${LINKED_ID}`);
    expect(WebBrowser.openBrowserAsync).not.toHaveBeenCalled();
  });

  it('leaves a post with its own quote, and a link that is not the first, as they are', () => {
    const quote = fixturePost({ id: 'quoting', content: `See ${link}`, quotedPostId: 'other', quoted: fixturePost({ id: 'other' }) });
    const { unmount } = renderPost(quote);
    unmount();
    renderPost(fixturePost({ id: 'second-link', content: `https://dash.org then ${link}` }));
    expect(fakeEngine.method('posts.get')).not.toHaveBeenCalled();
  });

  it("holds a linked post's thumbnail under the linking post's NSFW cover (Warn first) until Show", async () => {
    const withImage = { ...linked, media: [{ type: 'image' as const, url: 'https://example.com/linked.jpg' }] };
    fakeEngine.method('posts.get').mockResolvedValue(withImage);
    renderPost(fixturePost({ id: 'nsfw-linker', sensitive: true, content: `Read this ${link}` }));
    expect(await screen.findByTestId('quote-thumb-covered', { includeHiddenElements: true })).toBeTruthy();
    expect(screen.UNSAFE_queryAllByType(Image)).toHaveLength(0);
    fireEvent.press(screen.getByTestId('sensitive-show'));
    expect(screen.UNSAFE_queryAllByType(Image)).toHaveLength(1);
  });

  it('opens the embed of a shared reply link at the reply, highlighted in its thread', async () => {
    fakeEngine.method('posts.get').mockResolvedValue(linked);
    renderPost(fixturePost({ id: 'reply-linker', content: `This reply ${link}&reply=${REPLY_ID}` }));
    fireEvent.press(await screen.findByTestId('quote-embed'));
    expect(router.push).toHaveBeenLastCalledWith(`/post/${LINKED_ID}?reply=${REPLY_ID}`);
  });

  it('reads nothing and keeps the plain link with Link previews off, which still opens in the app', async () => {
    fakeEngine.method('posts.get').mockResolvedValue(linked);
    queryClient.setQueryData(queryKeys.post.linked(LINKED_ID), linked);
    setLinkPreviews(false);
    renderPost(fixturePost({ id: 'previews-off', content: `Read this ${link}` }));
    expect(fakeEngine.method('posts.get')).not.toHaveBeenCalled();
    expect(screen.queryByTestId('quote-embed')).toBeNull();
    fireEvent.press(screen.getByText(/yap\.pr/));
    expect(router.push).toHaveBeenLastCalledWith(`/post/${LINKED_ID}`);
  });

  it('names a linked post as linked, not quoted, to a screen reader', async () => {
    fakeEngine.method('posts.get').mockResolvedValue({ ...linked, id: LINKED_ID, sensitive: true });
    renderPost(fixturePost({ id: 'links-flagged', content: `Read this ${link}` }));
    await screen.findByTestId('quote-embed');
    const card = screen.getByTestId('post-card-links-flagged');
    const labels = card.props.accessibilityActions.map((a: { label: string }) => a.label);
    expect(labels).toEqual(expect.arrayContaining(['Show linked post', 'Open linked post']));
    expect(labels).not.toContain('Open quoted post');
    expect(card.props.accessibilityLabel).toContain('Linked post: Carol');
  });

  it('reads the embeds again on a pull to refresh: a post gone since gives its link back', async () => {
    fakeEngine.method('posts.get').mockResolvedValue(linked);
    renderPost(fixturePost({ id: 'refreshed', content: `Read this ${link}` }));
    await screen.findByTestId('quote-embed');
    fakeEngine.method('posts.get').mockResolvedValue(null);
    await act(async () => refetchCardReads());
    expect(await screen.findByText(/yap\.pr/)).toBeTruthy();
    expect(screen.queryByTestId('quote-embed')).toBeNull();
    expect(fakeEngine.method('posts.get')).toHaveBeenCalledTimes(2);
  });

  it("embeds the first link after a legacy poll's, which the card leaves out", async () => {
    fakeEngine.method('posts.get').mockResolvedValue(linked);
    const pollUrl = 'https://pollr.app/p/1';
    renderPost(fixturePost({ id: 'poll-linker', content: `Vote ${pollUrl} and ${link}`, poll: { id: 'p1', linkUrl: pollUrl } }));
    expect(await screen.findByTestId('quote-embed')).toBeTruthy();
    expect(fakeEngine.method('posts.get')).toHaveBeenCalledWith(LINKED_ID, { fresh: true });
  });

  it("opens another deployment's post link in the browser", () => {
    const other = `https://yap.pr/testing/post?id=${LINKED_ID}`;
    renderPost(fixturePost({ id: 'other-site', content: `Over there ${other}` }));
    expect(fakeEngine.method('posts.get')).not.toHaveBeenCalled();
    fireEvent.press(screen.getByText(/yap\.pr/));
    expect(router.push).not.toHaveBeenCalled();
    expect(WebBrowser.openBrowserAsync).toHaveBeenCalledWith(other);
  });
});

describe('PostItem menu', () => {
  it("offers web's ⋯ items for someone else's post, in order", async () => {
    renderPost(POSTS.basic);
    expect(menuIds('post-basic')).toEqual(['follow', 'engagements', 'copy-link', 'share', 'block', 'report']);
    const follow = (byId('more-menu-post-basic').props.actions as { title: string }[])[0].title;
    expect(follow).toBe(keepHandlesWhole('Unfollow @bob'));
    expect(follow.replace(/\u2060/g, '')).toBe('Unfollow @bob');

    await act(async () => selectMenu('post-basic', 'copy-link'));
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith('https://yap.pr/devnet/post?id=post-basic');
    expect(toastMessage()).toBe('Link copied to clipboard');

    selectMenu('post-basic', 'report');
    expect(router.push).toHaveBeenLastCalledWith({
      pathname: '/report/[postId]',
      params: { postId: 'post-basic', kind: 'post' },
    });
    selectMenu('post-basic', 'block');
    expect(router.push).toHaveBeenLastCalledWith({ pathname: '/block/[userId]', params: { userId: AUTHORS.bob.id } });
    selectMenu('post-basic', 'engagements');
    expect(router.push).toHaveBeenLastCalledWith({
      pathname: '/post/[id]/engagements',
      params: { id: 'post-basic', kind: 'post' },
    });
  });

  it('unfollows the author everywhere at once', async () => {
    fakeEngine.method('graph.unfollow').mockResolvedValue(ticket({ op: 'unfollow' }));
    renderPost(POSTS.basic);
    await act(async () => selectMenu('post-basic', 'follow'));
    expect(fakeEngine.method('graph.unfollow')).toHaveBeenCalledWith(AUTHORS.bob.id);
    expect((byId('more-menu-post-basic').props.actions as { title: string }[])[0].title).toBe(keepHandlesWhole('Follow @bob'));
  });

  it.each([
    ['real deletes', { deletesAreTombstones: false, repostsAreQuotes: false }],
    ['tombstones', { deletesAreTombstones: true, repostsAreQuotes: true }],
  ])('asks with the same plain sentence on a contract with %s, never how the network stores it', (_name, flags) => {
    fakeEngine.setStatus({ info: { capabilities: { ...CAPABILITIES, ...flags } } });
    renderPost(fixturePost({ id: 'mine-reply', kind: 'reply', author: AUTHORS.alice }));
    selectMenu('mine-reply', 'delete');
    expect(alert).toMatchObject({
      title: 'Delete reply?',
      message: "This can't be undone. Replies and quotes will show that it was deleted.",
    });
  });

  it('deletes the own post after the confirmation, removing it at once and restoring it on failure', async () => {
    const own = fixturePost({ id: 'mine', author: AUTHORS.alice });
    const pending = ticket({ op: 'post.delete' });
    fakeEngine.method('posts.delete').mockResolvedValue(pending);
    renderPost(own);
    expect(menuIds('mine')).toEqual(['engagements', 'copy-link', 'share', 'delete']);

    selectMenu('mine', 'delete');
    expect(alert).toMatchObject({
      title: 'Delete post?',
      message: "This can't be undone. Replies and quotes will show that it was deleted.",
    });
    await act(async () => alert?.press('Delete'));
    expect(fakeEngine.method('posts.delete')).toHaveBeenCalledWith(expect.objectContaining({ id: 'mine', ownerId: VIEWER_ID }));
    expect(screen.queryByTestId('post-card-mine')).toBeNull();
    expect(toastMessage()).toBe('Post deleted');

    act(() =>
      fakeEngine.emit(
        'write.status',
        advance(pending, {
          state: 'failed',
          error: { code: 'NETWORK', consensusCode: null, outcome: 'not-sent', retryable: true, userMessage: 'Network error.' },
          retryable: true,
        }),
      ),
    );
    expect(byId('post-card-mine')).toBeTruthy();
    expect(useToastStore.getState().current).toMatchObject({ message: "Couldn't delete post. Try again.", action: { label: 'Retry' } });
  });
});

describe('post write specs', () => {
  it('recognise a restored ticket only for the op they asked for', () => {
    const post = POSTS.basic;
    const target = { id: post.id, kind: 'post' as const, ownerId: post.author.id, rootPostId: null };
    expect(likeWrite.matches?.(ticket({ op: 'like', target }), { post, like: true })).toBe(true);
    expect(likeWrite.matches?.(ticket({ op: 'unlike', target }), { post, like: true })).toBe(false);
    expect(likeWrite.matches?.(ticket({ op: 'like', target: { ...target, id: 'other' } }), { post, like: true })).toBe(false);
  });
});

describe('PostItem private posts the viewer cannot read', () => {
  afterEach(() => useHiddenPrivateStore.setState({ hide: false }));

  const LOCKED = { state: 'locked', reason: 'none', feedOwnerId: AUTHORS.carol.id, own: false, messagingKey: 'ready' };

  /** A feed as screens wire it: the setting passed to each card. */
  function Feed({ posts }: { posts: PostDTO[] }) {
    const hide = useHideUnreadablePrivate();
    return (
      <>
        {posts.map((post) => (
          <PostItem key={post.id} post={post} hideUnreadablePrivate={hide} />
        ))}
      </>
    );
  }

  it('offers "Hide private posts I can\'t see" on a locked post, which leaves them out of feeds, with Undo', async () => {
    fakeEngine.method('privateFeed.read').mockResolvedValue(LOCKED as never);
    render(
      <QueryClientProvider client={queryClient}>
        <Feed posts={[POSTS.private]} />
      </QueryClientProvider>,
    );
    await act(async () => {});
    expect(menuIds('post-private')).toContain('hide-private');

    selectMenu('post-private', 'hide-private');
    expect(useHiddenPrivateStore.getState().hide).toBe(true);
    expect(screen.queryByTestId('post-card-post-private')).toBeNull();

    act(() => useToastStore.getState().current?.action?.onPress());
    expect(useHiddenPrivateStore.getState().hide).toBe(false);
    expect(screen.getByTestId('post-card-post-private')).toBeTruthy();
  });

  it("looks up no removal reason for a hidden post's missing quote", async () => {
    const missingStates = fakeEngine.method('moderation.missingStates');
    fakeEngine.method('privateFeed.read').mockResolvedValue(LOCKED as never);
    useHiddenPrivateStore.setState({ hide: true });
    render(
      <QueryClientProvider client={queryClient}>
        <Feed posts={[{ ...POSTS.private, quotedPostId: 'gone-quote', quotedKind: 'post' }]} />
      </QueryClientProvider>,
    );
    await act(async () => {});
    expect(screen.queryByTestId('post-card-post-private')).toBeNull();
    expect(missingStates).not.toHaveBeenCalled();
  });

  it("still looks up a removal reason for a readable private post's missing quote while hiding is on", async () => {
    const missingStates = fakeEngine.method('moderation.missingStates');
    fakeEngine
      .method('privateFeed.read')
      .mockResolvedValue({ state: 'open', text: 'for my followers', feedOwnerId: AUTHORS.carol.id, own: false, followerCount: null } as never);
    useHiddenPrivateStore.setState({ hide: true });
    render(
      <QueryClientProvider client={queryClient}>
        <Feed posts={[{ ...POSTS.private, quotedPostId: 'gone-quote', quotedKind: 'post' }]} />
      </QueryClientProvider>,
    );
    await act(async () => {});
    expect(screen.getByTestId('post-card-post-private')).toBeTruthy();
    expect(missingStates).toHaveBeenCalledWith([{ id: 'gone-quote', kind: 'post', proven: false }]);
  });

  it("doesn't offer it on a post the viewer can read, nor once hiding is on", async () => {
    fakeEngine
      .method('privateFeed.read')
      .mockResolvedValue({ state: 'open', text: 'for my followers', feedOwnerId: AUTHORS.carol.id, own: false, followerCount: null } as never);
    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <PostItem post={POSTS.private} />
      </QueryClientProvider>,
    );
    await act(async () => {});
    expect(menuIds('post-private')).not.toContain('hide-private');
    unmount();

    queryClient.clear();
    useHiddenPrivateStore.setState({ hide: true });
    fakeEngine.method('privateFeed.read').mockResolvedValue(LOCKED as never);
    render(
      <QueryClientProvider client={queryClient}>
        <PostItem post={POSTS.private} />
      </QueryClientProvider>,
    );
    await act(async () => {});
    // Outside a feed (a thread, a profile, bookmarks) the post still shows.
    expect(screen.getByTestId('post-card-post-private')).toBeTruthy();
    expect(menuIds('post-private')).not.toContain('hide-private');
  });
});

describe('PostItem removal', () => {
  it("shows a deleted post as the deleted line with removal='stub' (threads, detail)", () => {
    useRemovedPosts.setState({ ids: new Set(['gone']) });
    queryClient.setQueryData(queryKeys.post.detail('gone'), fixturePost({ id: 'gone', author: AUTHORS.alice }));
    render(
      <QueryClientProvider client={queryClient}>
        <PostItem post={fixturePost({ id: 'gone', author: AUTHORS.alice })} removal="stub" />
        <PostItem post={fixturePost({ id: 'gone', author: AUTHORS.alice })} />
      </QueryClientProvider>,
    );
    expect(screen.getAllByTestId('post-card-gone')).toHaveLength(1);
    expect(screen.getByText('This post was deleted by its author.')).toBeTruthy();
  });

  it("shows a reply's parent deleted here as the deleted stub at once", () => {
    const parent = fixturePost({ id: 'my-post', author: AUTHORS.alice, content: 'The post before its delete' });
    const reply = fixturePost({ id: 'their-reply', kind: 'reply', content: 'Replying to it' });
    queryClient.setQueryData(queryKeys.post.detail(reply.id), reply);
    render(
      <QueryClientProvider client={queryClient}>
        <PostItem post={reply} replyingTo="@alice" replyParent={parent} />
      </QueryClientProvider>,
    );
    expect(screen.getByTestId('parent-embed-their-reply')).toHaveTextContent('The post before its delete', { exact: false });

    act(() => useRemovedPosts.setState({ ids: new Set(['my-post']) }));
    expect(screen.queryByTestId('parent-embed-their-reply')).toBeNull();
    expect(screen.getByTestId('stub-parent-their-reply')).toHaveTextContent('This post was deleted by its author.');
    expect(screen.getByTestId('post-card-their-reply')).toBeTruthy();
  });

  it("gives a removed quote's stub the moderators' reason once its removal lookup answers", async () => {
    const missingStates = fakeEngine.method('moderation.missingStates');
    missingStates.mockResolvedValue({ 'taken-down': { state: 'removed', reason: 'Harassment' } });
    renderPost(fixturePost({ id: 'quoting', content: 'Look at this', quotedPostId: 'taken-down', quotedKind: 'post', quotedRemoved: true }));
    expect(byId('stub-removed')).toHaveTextContent('This post was removed by community moderators.');
    await act(async () => undefined);

    expect(missingStates).toHaveBeenCalledWith([{ id: 'taken-down', kind: 'post', proven: true }]);
    expect(byId('stub-removed')).toHaveTextContent(/removed by community moderators\.\s*Reason: Harassment/);
    expect(byId('post-card-quoting').props.accessibilityLabel).toContain(
      'Quote: This post was removed by community moderators. Reason: Harassment',
    );
  });

  it("looks up no removal reason on a blocked author's card: it shows only the blocked stub", async () => {
    const missingStates = fakeEngine.method('moderation.missingStates');
    const base = fixturePost({ id: 'blocked-quoting', quotedPostId: 'gone-reply', quotedKind: 'reply' });
    const blocked = { ...base, viewer: { ...base.viewer!, authorBlocked: true } };
    render(
      <QueryClientProvider client={queryClient}>
        <PostItem post={blocked} removal="stub" />
      </QueryClientProvider>,
    );
    await act(async () => undefined);
    expect(byId('stub-blocked')).toBeTruthy();
    expect(missingStates).not.toHaveBeenCalled();
  });

  it("looks up no removal reason for a blocked reply's missing parent", async () => {
    const missingStates = fakeEngine.method('moderation.missingStates');
    const base = fixturePost({ id: 'blocked-reply' });
    const blocked = { ...base, viewer: { ...base.viewer!, authorBlocked: true } };
    render(
      <QueryClientProvider client={queryClient}>
        <PostItem post={blocked} removal="stub" replyParentMissing={{ id: 'gone', kind: 'post' }} />
      </QueryClientProvider>,
    );
    await act(async () => undefined);
    expect(byId('stub-blocked')).toBeTruthy();
    expect(missingStates).not.toHaveBeenCalled();
  });

  it('looks nothing up for a quote that is there', async () => {
    const missingStates = fakeEngine.method('moderation.missingStates');
    renderPost(fixturePost({ id: 'quoting-ok', quotedPostId: 'there', quoted: fixturePost({ id: 'there' }) }));
    await act(async () => undefined);
    expect(missingStates).not.toHaveBeenCalled();
  });

  it('asks why an unresolved quote of a reply is gone, and says it was a removed reply', async () => {
    const missingStates = fakeEngine.method('moderation.missingStates');
    missingStates.mockResolvedValue({ 'gone-reply': { state: 'removed', reason: 'Spam' } });
    renderPost(fixturePost({ id: 'quoting-reply', quotedPostId: 'gone-reply', quotedKind: 'reply' }));
    expect(byId('stub-unavailable')).toHaveTextContent('This reply is unavailable.');
    expect(byId('post-card-quoting-reply').props.accessibilityLabel).toContain('Quote: This reply is unavailable.');
    await act(async () => undefined);

    expect(missingStates).toHaveBeenCalledWith([{ id: 'gone-reply', kind: 'reply', proven: false }]);
    expect(byId('stub-removed')).toHaveTextContent(/This reply was removed by community moderators\.\s*Reason: Spam/);
    expect(byId('post-card-quoting-reply').props.accessibilityLabel).toContain(
      'Quote: This reply was removed by community moderators. Reason: Spam',
    );
  });

  it("takes a bare repost of a reply moderators removed out of the list, once its lookup proves it, except for its reposter", async () => {
    const missingStates = fakeEngine.method('moderation.missingStates');
    missingStates.mockResolvedValue({ 'removed-reply': { state: 'removed', reason: 'Spam' } });
    const repost = (id: string, authorId: string) =>
      fixturePost({ id, content: '', bareRepost: true, quotedPostId: 'removed-reply', quotedKind: 'reply', author: { ...fixturePost().author, id: authorId } });
    renderPost(repost('their-repost', 'someone-else'));
    expect(byId('post-card-their-repost')).toBeTruthy();
    await act(async () => undefined);
    expect(missingStates).toHaveBeenCalledWith([{ id: 'removed-reply', kind: 'reply', proven: false }]);
    expect(screen.queryByTestId('post-card-their-repost')).toBeNull();

    renderPost(repost('my-repost', VIEWER_ID));
    await act(async () => undefined);
    expect(byId('post-card-my-repost')).toBeTruthy();
  });

  it('keeps a bare repost whose target is only unavailable, and one in a thread, which shows the stub', async () => {
    const missingStates = fakeEngine.method('moderation.missingStates');
    missingStates.mockResolvedValue({ 'lost-reply': { state: 'unavailable' }, 'removed-reply': { state: 'removed' } });
    const base = fixturePost({ id: 'unknown-repost', content: '', bareRepost: true, quotedPostId: 'lost-reply', quotedKind: 'reply', author: { ...fixturePost().author, id: 'someone-else' } });
    renderPost(base);
    await act(async () => undefined);
    expect(byId('post-card-unknown-repost')).toBeTruthy();

    render(
      <QueryClientProvider client={queryClient}>
        <PostItem post={{ ...base, id: 'thread-repost', quotedPostId: 'removed-reply' }} removal="stub" />
      </QueryClientProvider>,
    );
    await act(async () => undefined);
    expect(byId('post-card-thread-repost')).toBeTruthy();
  });

  it('asks again on a pull to refresh after the removal lookup failed', async () => {
    const missingStates = fakeEngine.method('moderation.missingStates');
    missingStates.mockResolvedValue({ 'taken-down': { state: 'failed' } });
    renderPost(fixturePost({ id: 'quoting-retry', quotedPostId: 'taken-down', quotedRemoved: true }));
    await act(async () => undefined);
    expect(byId('stub-failed')).toBeTruthy();

    missingStates.mockResolvedValue({ 'taken-down': { state: 'removed', reason: 'Harassment' } });
    await act(async () => refetchCardReads());
    expect(missingStates).toHaveBeenCalledTimes(2);
    expect(byId('stub-removed')).toHaveTextContent(/Reason: Harassment/);
  });

  it('shows a quote of a reply deleted here as the deleted line at once (RC16-I-04)', async () => {
    const reply = fixturePost({ id: 'my-reply', kind: 'reply', author: AUTHORS.alice, content: 'The reply before its delete' });
    const quote = fixturePost({ id: 'the-quote', content: 'Quoting it', quotedPostId: 'my-reply', quoted: reply });
    fakeEngine.method('posts.delete').mockResolvedValue(ticket({ op: 'post.delete' }));
    queryClient.setQueryData(queryKeys.post.detail(reply.id), reply);
    queryClient.setQueryData(queryKeys.post.detail(quote.id), quote);
    render(
      <QueryClientProvider client={queryClient}>
        <Cached id={reply.id} />
        <Cached id={quote.id} />
      </QueryClientProvider>,
    );
    expect(screen.getAllByText('The reply before its delete')).toHaveLength(2);

    selectMenu('my-reply', 'delete');
    await act(async () => alert?.press('Delete'));
    expect(screen.queryByTestId('post-card-my-reply')).toBeNull();
    expect(screen.queryByText('The reply before its delete')).toBeNull();
    expect(screen.getByTestId('quote-embed')).toBeTruthy();
    expect(screen.getByText('This reply was deleted by its author.')).toBeTruthy();
  });

  it("restores a quote's original text when the delete that hid it fails (RC16-I-04 rollback, item 11)", async () => {
    const reply = fixturePost({ id: 'my-reply-undo', kind: 'reply', author: AUTHORS.alice, content: 'The reply before its delete' });
    const quote = fixturePost({ id: 'the-quote-undo', content: 'Quoting it', quotedPostId: 'my-reply-undo', quoted: reply });
    const pending = ticket({ op: 'post.delete' });
    fakeEngine.method('posts.delete').mockResolvedValue(pending);
    queryClient.setQueryData(queryKeys.post.detail(reply.id), reply);
    queryClient.setQueryData(queryKeys.post.detail(quote.id), quote);
    render(
      <QueryClientProvider client={queryClient}>
        <Cached id={reply.id} />
        <Cached id={quote.id} />
      </QueryClientProvider>,
    );
    expect(screen.getAllByText('The reply before its delete')).toHaveLength(2);

    selectMenu('my-reply-undo', 'delete');
    await act(async () => alert?.press('Delete'));
    expect(screen.queryByTestId('post-card-my-reply-undo')).toBeNull();
    expect(screen.queryByText('The reply before its delete')).toBeNull();
    expect(screen.getByText('This reply was deleted by its author.')).toBeTruthy();

    act(() =>
      fakeEngine.emit(
        'write.status',
        advance(pending, {
          state: 'failed',
          error: { code: 'NETWORK', consensusCode: null, outcome: 'not-sent', retryable: true, userMessage: 'Network error.' },
          retryable: true,
        }),
      ),
    );
    expect(screen.getByTestId('post-card-my-reply-undo')).toBeTruthy();
    expect(screen.getAllByText('The reply before its delete')).toHaveLength(2);
    expect(screen.queryByText('This reply was deleted by its author.')).toBeNull();
  });
});

describe('PostItem bare reposts', () => {
  it("doesn't act on a bare repost's marks before they load: those buttons wait with a spinner, no toast", async () => {
    let answer: (stats: object) => void = () => undefined;
    fakeEngine.method('engage.stats').mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const target = fixturePost({ id: 'tgt', author: AUTHORS.carol, viewer: undefined });
    renderPost(fixturePost({ id: 'br', content: '', bareRepost: true, quoted: target, quotedPostId: 'tgt' }));
    for (const id of ['like-btn-tgt', 'repost-btn-tgt', 'bookmark-btn-tgt']) {
      expect(byId(id)).toBeDisabled();
      expect(byId(id).props.accessibilityState).toMatchObject({ busy: true });
    }
    fireEvent.press(byId('like-btn-tgt'));
    expect(fakeEngine.method('engage.like')).not.toHaveBeenCalled();
    expect(toastMessage()).toBeUndefined();
    // Reply and share need no marks.
    expect(byId('reply-btn-tgt')).not.toBeDisabled();

    // Signed out, the sign-in sheet comes first.
    act(() => useSessionStore.setState({ status: 'signed-out', session: null }));
    fireEvent.press(byId('like-btn-tgt'));
    expect(useSignInPrompt.getState().open).toBe(true);
    await act(async () => answer({}));
  });

  it("shows the reposted post under the reposter's banner, with its own fresh counts", async () => {
    const target = fixturePost({ id: 'target', author: AUTHORS.carol, content: 'The original', viewer: undefined });
    const bare = fixturePost({
      id: 'bare',
      author: AUTHORS.bob,
      content: '',
      bareRepost: true,
      quoted: target,
      quotedPostId: 'target',
    });
    fakeEngine.method('engage.stats').mockResolvedValue({
      target: {
        stats: { likes: 7, reposts: 1, replies: 0, quotes: 0 },
        viewer: { liked: true, reposted: false, bookmarked: false, ownQuoteId: null },
      },
    });
    renderPost(bare);
    // Bare reposts in one render share a batched engage.stats call (on a 0 ms timer).
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    expect(screen.getByText('The original')).toBeTruthy();
    expect(screen.getByTestId('repost-banner')).toHaveTextContent('Bob Builder reposted');
    expect(fakeEngine.method('engage.stats')).toHaveBeenCalledWith([{ id: 'target', kind: 'post' }]);
    expect(byId('like-btn-target')).toHaveAccessibleName('Unlike, 7 likes');
    // Whether the viewer follows the reposted author is unknown here: no follow item.
    expect(menuIds('target')).toEqual(['engagements', 'copy-link', 'share', 'block', 'report']);
  });

  it('shares a reply as its thread with the reply highlighted', async () => {
    renderPost(fixturePost({ id: 'r1', kind: 'reply', rootPostId: 'root1', parentId: 'root1' }));
    await act(async () => selectMenu('r1', 'copy-link'));
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith('https://yap.pr/devnet/post?id=root1&reply=r1');
  });
});
