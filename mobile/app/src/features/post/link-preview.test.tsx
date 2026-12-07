import type { CapabilitiesDTO, LinkPreviewDTO, PostDTO, SessionDTO, SettingsDTO } from '@engine/api';
import { notifyManager, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, within } from '@testing-library/react-native';
import { Image } from 'expo-image';
import * as WebBrowser from 'expo-web-browser';
import { View } from 'react-native';

import { queryKeys } from '~/data/keys';
import { useSessionStore } from '~/data/session';
import { fakeEngine } from '~/data/testing/fake-engine';
import { describeQueryKey, queryClient } from '~/state/query-client';
import { VIEWER_ID, fixturePost } from '~/ui/post/fixtures';

import { previewableLink } from './link-preview';
import { PostItem } from './PostItem';

jest.mock('~/engine', () => jest.requireActual('~/data/testing/fake-engine').engineModule);
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(async () => true) }));
jest.mock('expo-web-browser', () => ({ openBrowserAsync: jest.fn(async () => ({ type: 'opened' })) }));

const CAPABILITIES = {
  repostable: { post: true, reply: true },
  bookmarkable: { post: true, reply: true },
} as CapabilitiesDTO;

const SETTINGS = {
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
} satisfies SettingsDTO;

const viewer: SessionDTO = {
  identityId: VIEWER_ID,
  network: 'devnet',
  username: 'alice',
  credits: 1n,
  hasEncryptionKey: true,
  method: 'key',
};

const VIDEO = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const YOUTUBE: LinkPreviewDTO = { url: VIDEO, siteName: 'YouTube', youtubeVideoId: 'dQw4w9WgXcQ' };
const ARTICLE = 'https://i.imgur.com/gallery/cats';
const ARTICLE_PREVIEW: LinkPreviewDTO = {
  url: ARTICLE,
  siteName: 'Imgur',
  title: 'Cats on a keyboard',
  description: 'A short clip',
  image: 'https://i.imgur.com/cats.png',
};

const get = () => fakeEngine.method('linkPreviews.get');

function renderPost(post: PostDTO) {
  return render(
    <QueryClientProvider client={queryClient}>
      <PostItem post={post} />
    </QueryClientProvider>,
  );
}

const followed = (overrides: Partial<PostDTO>) => fixturePost(overrides);
const unfollowed = (overrides: Partial<PostDTO>) => {
  const post = fixturePost(overrides);
  return { ...post, viewer: { ...post.viewer, followsAuthor: false } } as PostDTO;
};

beforeAll(() => notifyManager.setScheduler((callback) => callback()));
afterAll(() => queryClient.clear());

beforeEach(() => {
  jest.clearAllMocks();
  fakeEngine.reset();
  queryClient.clear();
  fakeEngine.setStatus({ state: 'ready', info: { capabilities: CAPABILITIES } });
  fakeEngine.method('settings.get').mockResolvedValue(SETTINGS);
  queryClient.setQueryData(queryKeys.settings, SETTINGS);
  useSessionStore.setState({ status: 'signed-in', session: viewer, accounts: [] });
});

describe('post link previews (PRD FEED-12)', () => {
  it("shows the engine's card for the first link in place of the link, and opens it outside the app", async () => {
    get().mockResolvedValue(ARTICLE_PREVIEW);
    renderPost(followed({ id: 'article', content: `Look at this ${ARTICLE}` }));

    expect(await screen.findByText('Cats on a keyboard')).toBeTruthy();
    expect(get()).toHaveBeenCalledWith(ARTICLE, { network: true });
    expect(screen.getByText('Imgur')).toBeTruthy();
    expect(screen.getByText('A short clip')).toBeTruthy();
    expect(screen.queryByText(/i\.imgur\.com\/gallery/)).toBeNull();

    fireEvent.press(screen.getByTestId('link-preview'));
    expect(WebBrowser.openBrowserAsync).toHaveBeenCalledWith(expect.stringContaining('i.imgur.com/gallery/cats'));
  });

  it('gives a YouTube link its thumbnail card', async () => {
    get().mockResolvedValue(YOUTUBE);
    renderPost(followed({ id: 'video', content: `Watch ${VIDEO}` }));
    const card = await screen.findByTestId('link-preview');
    expect(card.props.accessibilityLabel).toBe('YouTube video');
  });

  it('leaves the link in the text when there is no card: no metadata, or a failed read', async () => {
    get().mockResolvedValueOnce(null);
    const { unmount } = renderPost(followed({ id: 'plain', content: 'Read https://dash.org/news' }));
    expect(await screen.findByText(/dash\.org\/news/)).toBeTruthy();
    expect(get()).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('link-preview')).toBeNull();
    unmount();

    get().mockRejectedValueOnce(new Error('timed out'));
    renderPost(followed({ id: 'failed', content: `Look ${ARTICLE}` }));
    expect(await screen.findByText(/i\.imgur\.com\/gallery/)).toBeTruthy();
    expect(screen.queryByTestId('link-preview')).toBeNull();
    expect(screen.queryByTestId('link-preview-skeleton')).toBeNull();
  });

  it('fetches nothing with Link previews off', () => {
    queryClient.setQueryData(queryKeys.settings, { ...SETTINGS, linkPreviewsEnabled: false });
    renderPost(followed({ id: 'off', content: `Look ${ARTICLE}` }));
    expect(get()).not.toHaveBeenCalled();
    expect(screen.getByText(/i\.imgur\.com\/gallery/)).toBeTruthy();
  });

  it("contacts no site for an author whose media is gated, and covers the card's image with the gate", async () => {
    get().mockResolvedValue(YOUTUBE);
    renderPost(unfollowed({ id: 'gated', content: `Watch ${VIDEO}` }));
    expect(await screen.findByTestId('link-preview')).toBeTruthy();
    expect(get()).toHaveBeenCalledWith(VIDEO, { network: false });
    expect(screen.getByTestId('media-gate')).toBeTruthy();

    get().mockResolvedValue(YOUTUBE);
    fireEvent.press(screen.getByTestId('media-gate-show'));
    expect(get()).toHaveBeenLastCalledWith(VIDEO, { network: true });
    expect(screen.getByTestId('link-preview')).toBeTruthy();
    expect(screen.queryByTestId('media-gate')).toBeNull();
  });

  it("shows a quote's link card under its quoted post, as web does", async () => {
    get().mockResolvedValue(ARTICLE_PREVIEW);
    const quoted = fixturePost({ id: 'quoted', content: 'The quoted words' });
    renderPost(followed({ id: 'quote', content: `So true ${ARTICLE}`, quotedPostId: 'quoted', quoted }));
    expect(await screen.findByText('Cats on a keyboard')).toBeTruthy();
    expect(screen.getByTestId('quote-embed')).toBeTruthy();
    expect(screen.getByText('The quoted words')).toBeTruthy();
    expect(screen.queryByText(/i\.imgur\.com\/gallery/)).toBeNull();
  });

  it('offers only the gate for a gated link its page would describe, and reads the page on Show', async () => {
    const ipfs = 'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';
    get().mockResolvedValueOnce({ url: ipfs, gated: true });
    renderPost(unfollowed({ id: 'gated-page', content: `Pinned ${ipfs}` }));
    expect(await screen.findByTestId('link-preview-gate')).toBeTruthy();
    expect(get()).toHaveBeenCalledWith(ipfs, { network: false });
    expect(screen.queryByTestId('link-preview')).toBeNull();
    expect(screen.getByText(/ipfs:\/\/bafy/)).toBeTruthy();

    get().mockResolvedValueOnce({ url: ipfs, title: 'Pinned page', image: 'https://ipfs.io/ipfs/bafy/cover.png' });
    fireEvent.press(screen.getByTestId('media-gate-show'));
    expect(screen.queryByTestId('link-preview-gate')).toBeNull();
    expect(await screen.findByText('Pinned page')).toBeTruthy();
    expect(get()).toHaveBeenLastCalledWith(ipfs, { network: true });
  });

  describe('under the NSFW cover', () => {
    const ipfs = 'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';

    it('reads nothing over the network for a followed author until Show, then reads the page', async () => {
      get().mockResolvedValueOnce({ url: ipfs, gated: true });
      renderPost(followed({ id: 'nsfw-ipfs', sensitive: true, content: `Pinned ${ipfs}` }));
      expect(await screen.findByTestId('sensitive-gate')).toBeTruthy();
      expect(get()).toHaveBeenCalledWith(ipfs, { network: false });
      expect(get()).not.toHaveBeenCalledWith(ipfs, { network: true });

      get().mockResolvedValueOnce({ url: ipfs, title: 'Pinned page' });
      fireEvent.press(screen.getByTestId('sensitive-show'));
      expect(await screen.findByText('Pinned page')).toBeTruthy();
      expect(get()).toHaveBeenLastCalledWith(ipfs, { network: true });
    });

    it('lays out a page already read for the link, unfetched, so Show changes nothing but the image', async () => {
      const page = { url: ipfs, title: 'Pinned page', image: 'https://i.imgur.com/cats.png' };
      queryClient.setQueryData(queryKeys.linkPreview(ipfs, true), page);
      renderPost(followed({ id: 'nsfw-cached-ipfs', sensitive: true, content: `Pinned ${ipfs}` }));
      const card = () => within(screen.getByTestId('link-preview', { includeHiddenElements: true }));
      const views = () => card().UNSAFE_getAllByType(View).length;
      expect(card().getByText('Pinned page', { includeHiddenElements: true })).toBeTruthy();
      expect(card().UNSAFE_queryAllByType(Image)).toHaveLength(0);
      const before = views();
      expect(get()).not.toHaveBeenCalled();

      fireEvent.press(screen.getByTestId('sensitive-show'));
      expect(card().getByText('Pinned page')).toBeTruthy();
      expect(card().UNSAFE_getAllByType(Image)).toHaveLength(1);
      expect(views()).toBe(before);
      expect(get()).not.toHaveBeenCalled();
    });

    it('lays out a page another card reads while it is covered, so Show changes nothing but the image', async () => {
      let answer: (page: LinkPreviewDTO) => void = () => undefined;
      get().mockImplementation(async (_url: string, options?: { network?: boolean }) =>
        options?.network ? new Promise<LinkPreviewDTO>((resolve) => (answer = resolve)) : { url: ipfs, gated: true },
      );
      render(
        <QueryClientProvider client={queryClient}>
          <PostItem post={followed({ id: 'nsfw-shared-ipfs', sensitive: true, content: `Pinned ${ipfs}` })} />
          <PostItem post={followed({ id: 'plain-shared-ipfs', content: `Also ${ipfs}` })} />
        </QueryClientProvider>,
      );
      await act(async () => answer({ url: ipfs, title: 'Pinned page', image: 'https://i.imgur.com/cats.png' }));
      expect(get()).toHaveBeenCalledTimes(2);

      const covered = () => within(screen.getByTestId('post-card-nsfw-shared-ipfs', { includeHiddenElements: true }));
      const card = () => within(covered().getByTestId('link-preview', { includeHiddenElements: true }));
      const views = () => card().UNSAFE_getAllByType(View).length;
      expect(card().getByText('Pinned page', { includeHiddenElements: true })).toBeTruthy();
      expect(card().UNSAFE_queryAllByType(Image)).toHaveLength(0);
      const before = views();

      fireEvent.press(screen.getByTestId('sensitive-show'));
      expect(card().UNSAFE_getAllByType(Image)).toHaveLength(1);
      expect(views()).toBe(before);
      expect(get()).toHaveBeenCalledTimes(2);
    });

    describe('when the cover closes over a page read still in flight', () => {
      const SHOW = { ...SETTINGS, sensitiveContentMode: 'show' } as const;
      const pageKey = queryKeys.linkPreview(ipfs, true);
      let answer: (page: LinkPreviewDTO) => void = () => undefined;
      beforeEach(() => {
        fakeEngine.method('settings.get').mockResolvedValue(SHOW);
        queryClient.setQueryData(queryKeys.settings, SHOW);
        get().mockImplementation(async (_url: string, options?: { network?: boolean }) =>
          options?.network ? new Promise<LinkPreviewDTO>((resolve) => (answer = resolve)) : { url: ipfs, gated: true },
        );
      });
      const warnFirst = () =>
        act(async () => {
          fakeEngine.method('settings.get').mockResolvedValue(SETTINGS);
          queryClient.setQueryData(queryKeys.settings, SETTINGS);
        });

      it('cancels the read, so the page never lands', async () => {
        renderPost(followed({ id: 'nsfw-inflight', sensitive: true, content: `Pinned ${ipfs}` }));
        expect(get()).toHaveBeenCalledWith(ipfs, { network: true });
        expect(queryClient.getQueryState(pageKey)?.fetchStatus).toBe('fetching');

        await warnFirst();
        expect(screen.getByTestId('sensitive-gate')).toBeTruthy();
        expect(queryClient.getQueryState(pageKey)?.fetchStatus).toBe('idle');
        await act(async () => answer({ url: ipfs, title: 'Pinned page' }));
        expect(queryClient.getQueryData(pageKey)).toBeUndefined();
      });

      it('keeps the read another card on screen still shows', async () => {
        render(
          <QueryClientProvider client={queryClient}>
            <PostItem post={followed({ id: 'nsfw-inflight-shared', sensitive: true, content: `Pinned ${ipfs}` })} />
            <PostItem post={followed({ id: 'plain-inflight-shared', content: `Also ${ipfs}` })} />
          </QueryClientProvider>,
        );
        await warnFirst();
        expect(queryClient.getQueryState(pageKey)?.fetchStatus).toBe('fetching');
        await act(async () => answer({ url: ipfs, title: 'Pinned page' }));
        expect(queryClient.getQueryData(pageKey)).toEqual({ url: ipfs, title: 'Pinned page' });
        const plain = within(screen.getByTestId('post-card-plain-inflight-shared'));
        expect(plain.getByText('Pinned page')).toBeTruthy();
      });
    });

    it('keeps a cached page behind the media gate for an author the viewer does not follow', async () => {
      queryClient.setQueryData(queryKeys.linkPreview(ipfs, true), { url: ipfs, title: 'Pinned page' });
      get().mockResolvedValueOnce({ url: ipfs, gated: true });
      renderPost(unfollowed({ id: 'nsfw-cached-gated', sensitive: true, content: `Pinned ${ipfs}` }));
      expect(await screen.findByTestId('link-preview-gate', { includeHiddenElements: true })).toBeTruthy();
      expect(screen.queryByText('Pinned page', { includeHiddenElements: true })).toBeNull();
      expect(get()).toHaveBeenCalledWith(ipfs, { network: false });
    });

    it('still shows a card the link alone gives, read without the network', async () => {
      get().mockResolvedValueOnce(YOUTUBE);
      renderPost(followed({ id: 'nsfw-video', sensitive: true, content: `Watch ${VIDEO}` }));
      expect(await screen.findByTestId('link-preview', { includeHiddenElements: true })).toBeTruthy();
      expect(get()).toHaveBeenCalledWith(VIDEO, { network: false });
    });

    it('reads the page at once when NSFW is set to always show', async () => {
      queryClient.setQueryData(queryKeys.settings, { ...SETTINGS, sensitiveContentMode: 'show' });
      get().mockResolvedValueOnce({ url: ipfs, title: 'Pinned page' });
      renderPost(followed({ id: 'nsfw-shown-ipfs', sensitive: true, content: `Pinned ${ipfs}` }));
      expect(await screen.findByText('Pinned page')).toBeTruthy();
      expect(get()).toHaveBeenCalledWith(ipfs, { network: true });
      expect(screen.queryByTestId('sensitive-gate')).toBeNull();
    });
  });

  it("offers the gate-only card's Show to screen readers, and the card's link once it is read", async () => {
    const ipfs = 'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';
    get().mockResolvedValueOnce({ url: ipfs, gated: true });
    renderPost(unfollowed({ id: 'gated-a11y', content: `Pinned ${ipfs}` }));
    await screen.findByTestId('link-preview-gate');
    const names = () =>
      (screen.getByTestId('post-card-gated-a11y').props.accessibilityActions as { name: string }[]).map((a) => a.name);
    expect(names()).toContain('showMedia');
    expect(names().some((name) => name.startsWith('Open ipfs://'))).toBe(true);
    expect(names()).not.toContain('preview');

    get().mockResolvedValueOnce({ url: ipfs, title: 'Pinned page' });
    fireEvent(screen.getByTestId('post-card-gated-a11y'), 'accessibilityAction', {
      nativeEvent: { actionName: 'showMedia' },
    });
    expect(get()).toHaveBeenLastCalledWith(ipfs, { network: true });
    await screen.findByText('Pinned page');
    expect(names()).toContain('preview');
    expect(names()).not.toContain('showMedia');
  });

  it('previews nothing for a linked Yappr post, or a private, deleted or blocked post', () => {
    renderPost(followed({ id: 'yappr', content: 'See https://yap.pr/post?id=4EfA9Jrvv3nnCFdSf7fad59851iiTRZ6Wcu6YVJ4iSeF' }));
    renderPost(followed({ id: 'private', content: ARTICLE, encrypted: true }));
    renderPost(followed({ id: 'deleted', content: ARTICLE, deleted: true }));
    const blocked = fixturePost({ id: 'blocked', content: ARTICLE });
    render(
      <QueryClientProvider client={queryClient}>
        <PostItem post={{ ...blocked, viewer: { ...blocked.viewer, authorBlocked: true } } as PostDTO} removal="stub" />
      </QueryClientProvider>,
    );
    expect(get()).not.toHaveBeenCalled();
  });
});

describe('link preview query keys', () => {
  it('keep the link out of the diagnostics label', () => {
    const label = describeQueryKey(queryKeys.linkPreview('https://i.imgur.com/private?token=secret', true));
    expect(label).toBe('linkPreview');
  });
});

describe('previewableLink', () => {
  const ID = '4EfA9Jrvv3nnCFdSf7fad59851iiTRZ6Wcu6YVJ4iSeF';

  it("leaves out a link to a post on this build's yap.pr, which is embedded instead", () => {
    expect(previewableLink(fixturePost({ content: `See https://yap.pr/devnet/post?id=${ID}` }))).toBeNull();
    expect(previewableLink(fixturePost({ content: `See https://www.yap.pr/post/${ID}` }))).toBeNull();
  });

  it('previews any other link, after a legacy poll link', () => {
    expect(previewableLink(fixturePost({ content: 'See https://yap.pr/user?id=abc' }))).toBe('https://yap.pr/user?id=abc');
    const poll = fixturePost({ content: `Vote https://pollr.app/p/1 ${ARTICLE}`, poll: { id: 'p1', linkUrl: 'https://pollr.app/p/1' } });
    expect(previewableLink(poll)).toBe(ARTICLE);
  });
});
