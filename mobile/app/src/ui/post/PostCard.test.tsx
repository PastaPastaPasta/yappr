import { act, fireEvent, render, screen, within } from '@testing-library/react-native';
import { Image } from 'expo-image';
import { AccessibilityInfo, View } from 'react-native';

import { singleAspectRatio } from './MediaGrid';
import { displayHost } from './LinkPreviewCard';
import { clearPollSelections, pollEndLabel, pollEndSpoken, pollPercents } from './poll-ballot';
import { PostCard } from './PostCard';
import { moderationLabelText } from './ModerationLabel';
import { PostStub, stubText } from './PostStub';
import { SensitiveGate, useMediaHeld } from './SensitiveGate';
import type { CardPost } from './types';
import { Text } from '../Text';
import { AUTHORS, POSTS, SAMPLE_POLL, SAMPLE_PREVIEW, VIEWER_ID, fixturePost } from './fixtures';

const hidden = { includeHiddenElements: true };

/** React Native's Jest setup reports fontScale 2, an accessibility size; default to 1. */
let mockFontScale = 1;
jest.mock('react-native/Libraries/Utilities/useWindowDimensions', () => ({
  __esModule: true,
  default: () => ({ width: 390, height: 844, scale: 3, fontScale: mockFontScale }),
}));
function setFontScale(fontScale: number) {
  mockFontScale = fontScale;
}
beforeEach(() => {
  setFontScale(1);
  // Unsent poll picks are kept per poll (`usePollSelection`): every test starts with none.
  clearPollSelections();
});

// The card is one accessible element, so query its controls by test id.
const byId = (id: string) => screen.getByTestId(id);

describe('PostCard (feed)', () => {
  it('shows the author line, text and formatted counts', () => {
    render(<PostCard post={POSTS.liked} />);
    expect(screen.getByText('Carol')).toBeTruthy();
    expect(screen.getByText('@carol')).toBeTruthy();
    expect(screen.getByText('· 25m')).toBeTruthy();
    expect(screen.getByText('1.2K')).toBeTruthy();
    // Reposts plus quotes: 56 + 4.
    expect(screen.getByText('60')).toBeTruthy();
  });

  it('labels and toggles the actions, with solid active states', () => {
    const actions = {
      onLike: jest.fn(),
      onReply: jest.fn(),
      onRepost: jest.fn(),
      onBookmark: jest.fn(),
      onShare: jest.fn(),
    };
    const { rerender } = render(<PostCard post={POSTS.basic} actions={actions} />);

    const like = byId('like-btn-post-basic');
    expect(like).toHaveAccessibleName('Like, 48 likes');
    expect(like).not.toBeSelected();
    fireEvent.press(like);
    expect(byId('reply-btn-post-basic')).toHaveAccessibleName('Reply, 12 replies');
    fireEvent.press(byId('reply-btn-post-basic'));
    expect(byId('repost-btn-post-basic')).toHaveAccessibleName('Repost or quote, 3 reposts');
    fireEvent.press(byId('repost-btn-post-basic'));
    expect(byId('bookmark-btn-post-basic')).toHaveAccessibleName('Bookmark');
    fireEvent.press(byId('bookmark-btn-post-basic'));
    expect(byId('share-btn-post-basic')).toHaveAccessibleName('Share');
    fireEvent.press(byId('share-btn-post-basic'));
    for (const fn of Object.values(actions)) expect(fn).toHaveBeenCalledTimes(1);

    rerender(<PostCard post={POSTS.liked} actions={actions} />);
    expect(byId('like-btn-post-liked')).toHaveAccessibleName('Unlike, 1234 likes');
    expect(byId('like-btn-post-liked')).toBeSelected();
    expect(byId('bookmark-btn-post-liked')).toHaveAccessibleName('Remove bookmark');
    expect(byId('bookmark-btn-post-liked')).toBeSelected();
  });

  it('leaves counts blank at zero', () => {
    render(<PostCard post={POSTS.nameless} />);
    expect(byId('like-btn-post-nameless')).toHaveAccessibleName('Like, 0 likes');
    expect(screen.queryByText('0')).toBeNull();
  });

  it('moves counts into the labels at accessibility text sizes', () => {
    setFontScale(2);
    render(<PostCard post={POSTS.liked} />);
    expect(screen.queryByText('1.2K')).toBeNull();
    expect(byId('like-btn-post-liked')).toHaveAccessibleName('Unlike, 1234 likes');
  });

  it('hides the slots the engine says the kind lacks', () => {
    render(<PostCard post={POSTS.reply} canRepost={false} canBookmark={false} />);
    expect(screen.queryByTestId('repost-btn-post-reply')).toBeNull();
    expect(screen.queryByTestId('bookmark-btn-post-reply')).toBeNull();
    expect(byId('reply-btn-post-reply')).toBeTruthy();
  });

  it('opens the post, the author and the menu', () => {
    const actions = { onPress: jest.fn(), onAuthorPress: jest.fn(), onMore: jest.fn() };
    render(<PostCard post={POSTS.reply} actions={actions} />);
    fireEvent.press(screen.getByTestId('post-card-post-reply'));
    fireEvent.press(screen.getByTestId('avatar-post-reply'));
    expect(byId('more-btn-post-reply')).toHaveAccessibleName('Reply options');
    fireEvent.press(byId('more-btn-post-reply'));
    for (const fn of Object.values(actions)) expect(fn).toHaveBeenCalledTimes(1);
  });

  it('summarizes the card for screen readers and exposes its actions', () => {
    const onLike = jest.fn();
    render(<PostCard post={POSTS.repost} viewerId={VIEWER_ID} replyingTo="@carol" actions={{ onLike }} />);
    const card = screen.getByTestId('post-card-post-repost');
    expect(card.props.accessibilityLabel).toBe(
      'Bob Builder, @bob, 3 hours ago. Reposted by Carol. Replying to @carol. Reposted into your feed.. 12 replies, 3 reposts, 48 likes.',
    );
    fireEvent(card, 'accessibilityAction', { nativeEvent: { actionName: 'like' } });
    expect(onLike).toHaveBeenCalled();
  });

  it('a reply whose parent is gone says so under "Replying to"', () => {
    render(<PostCard post={POSTS.reply} replyParentStub={{ state: 'unavailable', kind: 'post' }} />);
    expect(screen.getByText('Replying to')).toBeTruthy();
    expect(byId('stub-parent-post-reply')).toHaveTextContent('This post is unavailable.');
    expect(byId('post-card-post-reply').props.accessibilityLabel).toContain('Replying to a post that is unavailable.');
  });

  it('a parent its author deleted keeps the handle over a deleted stub, in the reply noun when it was one', () => {
    render(<PostCard post={POSTS.reply} replyingTo="@carol" replyParentStub={{ state: 'deleted', kind: 'reply' }} />);
    expect(screen.getByText(/Replying to/)).toHaveTextContent('Replying to @carol');
    expect(byId('stub-parent-post-reply')).toHaveTextContent('This reply was deleted by its author.');
    expect(byId('post-card-post-reply').props.accessibilityLabel).toContain('Replying to @carol. This reply was deleted by its author.');
  });

  it('puts a deleted parent after the reply text, as web does', () => {
    render(<PostCard post={POSTS.reply} replyingTo="@carol" replyParentStub={{ state: 'deleted', kind: 'post' }} />);
    expect(byId('post-card-post-reply')).toHaveTextContent(/Agreed, ship it\..*Replying to @carol.*This post was deleted by its author\./);
    expect(byId('post-card-post-reply').props.accessibilityLabel).toMatch(
      /Agreed, ship it\.\. Replying to @carol\. This post was deleted by its author\./,
    );
  });

  it('puts an unavailable parent after the reply text, with no handle', () => {
    render(<PostCard post={POSTS.reply} replyParentStub={{ state: 'unavailable', kind: 'post' }} />);
    expect(byId('post-card-post-reply')).toHaveTextContent(/Agreed, ship it\..*Replying to.*This post is unavailable\./);
    expect(byId('post-card-post-reply').props.accessibilityLabel).toMatch(/Agreed, ship it\.\. Replying to a post that is unavailable\./);
  });

  it('a deleted reply shows no parent stub', () => {
    render(<PostCard post={{ ...POSTS.reply, deleted: true }} replyingTo="@carol" replyParentStub={{ state: 'deleted', kind: 'post' }} />);
    expect(screen.queryByTestId('stub-parent-post-reply')).toBeNull();
    expect(screen.getByText(/Replying to/)).toHaveTextContent('Replying to @carol');
    expect(byId('post-card-post-reply').props.accessibilityLabel).not.toContain('This post was deleted');
  });

  it('embeds a loaded parent under "Replying to", after the reply text, and opens it', () => {
    const onReplyParentPress = jest.fn();
    render(<PostCard post={POSTS.reply} replyingTo="@carol" replyParent={POSTS.liked} actions={{ onReplyParentPress }} />);
    const card = byId('post-card-post-reply');
    expect(card).toHaveTextContent(new RegExp(`Agreed, ship it\\..*Replying to @carol.*${POSTS.liked.content}`));
    expect(screen.getAllByText(/Replying to/)).toHaveLength(1);
    expect(card.props.accessibilityLabel).toContain(`Replying to @carol: Carol, ${POSTS.liked.content}.`);
    fireEvent.press(byId('parent-embed-post-reply'));
    expect(onReplyParentPress).toHaveBeenCalledTimes(1);
    fireEvent(card, 'accessibilityAction', { nativeEvent: { actionName: 'parent' } });
    expect(onReplyParentPress).toHaveBeenCalledTimes(2);
    expect(card.props.accessibilityActions.map((a: { label: string }) => a.label)).toContain('Open the post it replies to');
  });

  it('covers an NSFW parent and gates its media, as a quote', () => {
    const onRevealMedia = jest.fn();
    const parent = { ...POSTS.mediaGated, id: 'parent-media', content: 'spicy', sensitive: true };
    const { rerender } = render(
      <PostCard post={POSTS.reply} replyingTo="@carol" replyParent={parent} onRevealMedia={onRevealMedia} />,
    );
    expect(screen.queryByText('spicy')).toBeNull();
    expect(byId('post-card-post-reply').props.accessibilityLabel).not.toContain('spicy');

    rerender(
      <PostCard
        post={POSTS.reply}
        replyParent={{ ...parent, sensitive: false }}
        replyParentMediaGated
        onRevealMedia={onRevealMedia}
      />,
    );
    fireEvent.press(byId('parent-embed-post-reply-media-gate'));
    expect(onRevealMedia).toHaveBeenCalledTimes(1);
    expect(byId('post-card-post-reply').props.accessibilityActions.map((a: { label: string }) => a.label)).toContain('Show media');
  });

  it("keeps the parent under an NSFW reply's cover, as web does", () => {
    render(<PostCard post={{ ...POSTS.reply, sensitive: true }} replyingTo="@carol" replyParent={POSTS.liked} actions={{ onReplyParentPress: jest.fn() }} />);
    expect(screen.queryByTestId('parent-embed-post-reply')).toBeNull();
    expect(screen.getByTestId('parent-embed-post-reply', hidden)).toBeTruthy();
    expect(screen.queryByText(/Replying to/)).toBeNull();
    fireEvent.press(byId('sensitive-show'));
    expect(byId('parent-embed-post-reply')).toBeTruthy();
  });

  it("shows a blocked or hidden parent's stub in place of its embed", () => {
    const { rerender } = render(
      <PostCard post={POSTS.reply} replyingTo="@carol" replyParent={{ ...POSTS.liked, viewer: { ...POSTS.liked.viewer!, authorBlocked: true } }} />,
    );
    expect(screen.queryByTestId('parent-embed-post-reply')).toBeNull();
    expect(byId('stub-parent-post-reply')).toHaveTextContent('Post from an account you blocked');
    expect(screen.queryByText(POSTS.liked.content)).toBeNull();

    rerender(
      <PostCard
        post={POSTS.reply}
        replyParent={{ ...POSTS.liked, kind: 'reply', moderation: { hidden: true, restricted: false, withheld: true } }}
      />,
    );
    expect(byId('stub-parent-post-reply')).toHaveTextContent('This reply is hidden by moderators.');
  });

  it('a parent that is itself deleted shows the deleted stub; a deleted reply shows no embed', () => {
    const { rerender } = render(
      <PostCard post={POSTS.reply} replyingTo="@carol" replyParent={{ ...POSTS.liked, deleted: true }} />,
    );
    expect(byId('stub-parent-post-reply')).toHaveTextContent('This post was deleted by its author.');

    rerender(<PostCard post={{ ...POSTS.reply, deleted: true }} replyingTo="@carol" replyParent={POSTS.liked} />);
    expect(screen.queryByTestId('parent-embed-post-reply')).toBeNull();
    expect(screen.getByText(/Replying to/)).toHaveTextContent('Replying to @carol');
  });

  it('speaks every count of the summary in the singular for 1 (D-rc5a-002)', () => {
    const post = fixturePost({ id: 'ones', stats: { likes: 1, reposts: 1, replies: 1, quotes: 0 } });
    const { rerender } = render(<PostCard post={post} />);
    expect(byId('post-card-ones').props.accessibilityLabel).toMatch(/ 1 reply, 1 repost, 1 like\.$/);
    rerender(<PostCard post={post} variant="detail" repostQuoteCounts={{ reposts: 1, quotes: 1, truncated: false }} />);
    expect(byId('post-card-ones').props.accessibilityLabel).toMatch(/ 1 reply, 1 repost, 1 quote, 1 like\.$/);
    // A floor stays plural, as the counts row reads it.
    rerender(<PostCard post={post} variant="detail" repostQuoteCounts={{ reposts: 1, quotes: 1, truncated: true }} />);
    expect(byId('post-card-ones').props.accessibilityLabel).toMatch(/ 1 reply, 1\+ reposts, 1\+ quotes, 1 like\.$/);
  });

  it('keeps the spoken time in its screen-reader summary current', () => {
    jest.useFakeTimers({ now: Date.UTC(2026, 9, 3, 12, 0, 30) });
    try {
      render(<PostCard post={{ ...POSTS.liked, createdAt: new Date(Date.now() - 5 * 60_000) }} />);
      const label = () => screen.getByTestId('post-card-post-liked').props.accessibilityLabel as string;
      expect(label()).toContain('5 minutes ago.');
      act(() => jest.advanceTimersByTime(5 * 60_000));
      expect(label()).toContain('10 minutes ago.');
      expect(screen.getByText('· 10m')).toBeTruthy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('names the reposter, or "You" for the viewer', () => {
    const { rerender } = render(<PostCard post={POSTS.repost} />);
    expect(screen.getByText('Carol')).toBeTruthy();
    rerender(<PostCard post={POSTS.repost} viewerId={AUTHORS.carol.id} />);
    expect(screen.getByText('You')).toBeTruthy();
  });

  it('shows a nameless author’s truncated id, which copies on tap', () => {
    const onCopyId = jest.fn();
    render(<PostCard post={POSTS.nameless} actions={{ onCopyId }} />);
    fireEvent.press(screen.getByText('B2vAkPq8...K1mJzE'));
    expect(onCopyId).toHaveBeenCalled();
    expect(screen.getByText('B2vAkPq8...K1mJzE')).toBeTruthy();
  });

  it('shows skeleton bars while the author resolves, and the time at once', () => {
    render(<PostCard post={POSTS.basic} authorPending />);
    expect(screen.queryByText('Bob Builder')).toBeNull();
    expect(screen.getByText('· 3h')).toBeTruthy();
  });

  it('becomes the blocked stub for a blocked author', () => {
    render(
      <PostCard
        post={fixturePost({
          viewer: {
            liked: false,
            reposted: false,
            bookmarked: false,
            ownQuoteId: null,
            ownQuoteBare: false,
            authorBlocked: true,
            followsAuthor: false,
          },
        })}
      />,
    );
    expect(screen.getByText('Post from an account you blocked')).toBeTruthy();
    // No menu given: no "⋯" and no "More" action.
    expect(screen.queryByTestId('more-menu-post-basic')).toBeNull();
    expect(screen.getByTestId('stub-blocked').props.accessibilityActions).toBeUndefined();
  });
});

describe('PostCard gates', () => {
  it('covers NSFW content, hidden from screen readers until Show', () => {
    render(<PostCard post={POSTS.nsfw} />);
    expect(screen.getByTestId('post-card-post-nsfw').props.accessibilityLabel).toBe('NSFW post, hidden');
    expect(screen.queryByText('Flagged by the author as sensitive.')).toBeNull();
    expect(screen.getByText('Flagged by the author as sensitive.', hidden)).toBeTruthy();

    expect(byId('sensitive-show')).toHaveAccessibleName('Show post flagged as NSFW');
    fireEvent.press(byId('sensitive-show'));
    expect(screen.getByText('Flagged by the author as sensitive.')).toBeTruthy();
    expect(screen.queryByTestId('sensitive-gate')).toBeNull();
  });

  it('gates a quote by the quoted author, not the quoting one', () => {
    render(<PostCard post={POSTS.quote} quoteNsfwGated quoteMediaGated />);
    const card = byId('post-card-post-quote');
    expect(card.props.accessibilityLabel).toContain('Quote: Carol.');
    expect(screen.getByTestId('sensitive-gate')).toBeTruthy();
  });

  it('respects the caller’s NSFW mode', () => {
    render(<PostCard post={{ ...POSTS.nsfw, id: 'nsfw-shown' }} nsfwGated={false} />);
    expect(screen.queryByTestId('sensitive-gate')).toBeNull();
  });

  it('replaces gated media with the placeholder until Show', () => {
    const onRevealMedia = jest.fn();
    render(<PostCard post={POSTS.mediaGated} mediaGated onRevealMedia={onRevealMedia} />);
    expect(screen.getByLabelText("Media hidden. Media from someone you don't follow.")).toBeTruthy();
    expect(screen.queryByTestId('media-grid')).toBeNull();
    fireEvent.press(screen.getByTestId('media-gate-show'));
    expect(onRevealMedia).toHaveBeenCalled();
  });

  it('gates a link-preview image like media, with the Show media action', () => {
    const onRevealMedia = jest.fn();
    render(
      <PostCard post={POSTS.linkPreview} linkPreview={SAMPLE_PREVIEW} mediaGated onRevealMedia={onRevealMedia} />,
    );
    expect(screen.getByTestId('media-gate')).toBeTruthy();
    const card = byId(`post-card-${POSTS.linkPreview.id}`);
    const labels = card.props.accessibilityActions.map((a: { label: string }) => a.label);
    expect(labels).toContain('Show media');
    fireEvent(card, 'accessibilityAction', { nativeEvent: { actionName: 'showMedia' } });
    expect(onRevealMedia).toHaveBeenCalled();
  });

  describe('the card’s own media under its NSFW cover (PRD FEED-12)', () => {
    const imagesIn = (testID: string) => within(screen.getByTestId(testID, hidden)).UNSAFE_queryAllByType(Image);
    const video = {
      type: 'video' as const,
      url: 'https://example.com/clip.mp4',
      thumbnail: 'https://picsum.photos/id/1011/1200/675',
    };

    it('keeps the grid’s images and video posters in place, unfetched, until Show', () => {
      render(<PostCard post={{ ...POSTS.nsfw, id: 'nsfw-grid-held', media: [...POSTS.nsfw.media, video] }} />);
      expect(screen.getAllByRole('imagebutton', hidden)).toHaveLength(2);
      expect(imagesIn('media-grid')).toHaveLength(0);
      expect(screen.queryByText('Image unavailable', hidden)).toBeNull();
      fireEvent.press(byId('sensitive-show'));
      expect(imagesIn('media-grid').filter((i) => i.props.source.uri)).toHaveLength(2);
    });

    it('keeps a held single item at its own shape', () => {
      const one = POSTS.oneImage.media[0];
      render(<PostCard post={{ ...POSTS.oneImage, id: 'nsfw-one-held', sensitive: true }} />);
      const grid = screen.getByTestId('media-grid', hidden);
      const shaped = within(grid).UNSAFE_getAllByType(View).find((v) => v.props.style?.aspectRatio !== undefined);
      expect(shaped?.props.style.aspectRatio).toBe(singleAspectRatio(one));
      expect(within(shaped!).getByRole('imagebutton', hidden)).toBeTruthy();
      expect(imagesIn('media-grid')).toHaveLength(0);
    });

    it('keeps the link-preview image in place, unfetched, until Show', () => {
      render(
        <PostCard post={{ ...POSTS.linkPreview, id: 'nsfw-preview-held', sensitive: true }} linkPreview={SAMPLE_PREVIEW} />,
      );
      expect(imagesIn('link-preview')).toHaveLength(0);
      fireEvent.press(byId('sensitive-show'));
      expect(imagesIn('link-preview')[0].props.source.uri).toBeTruthy();
    });

    it('loads at once when NSFW is set to always show', () => {
      render(
        <PostCard post={{ ...POSTS.nsfw, id: 'nsfw-always' }} nsfwGated={false} linkPreview={SAMPLE_PREVIEW} />,
      );
      expect(imagesIn('media-grid')).toHaveLength(1);
      expect(imagesIn('link-preview')).toHaveLength(1);
    });

    it('keeps the media gate’s Show tiles on a covered post, and they fetch nothing', () => {
      const onRevealMedia = jest.fn();
      render(
        <PostCard
          post={{ ...POSTS.nsfw, id: 'nsfw-media-gated' }}
          mediaGated
          linkPreview={SAMPLE_PREVIEW}
          onRevealMedia={onRevealMedia}
        />,
      );
      expect(screen.getAllByTestId('media-gate', hidden)).toHaveLength(2);
      fireEvent.press(byId('sensitive-show'));
      expect(screen.getAllByTestId('media-gate')).toHaveLength(2);
      expect(screen.queryByTestId('media-grid')).toBeNull();
      expect(imagesIn('link-preview')).toHaveLength(0);
      fireEvent.press(screen.getAllByTestId('media-gate-show')[0]);
      expect(onRevealMedia).toHaveBeenCalledTimes(1);
    });
  });

  it('gates quoted media alone behind its own Show, and the Show media action', () => {
    const onRevealMedia = jest.fn();
    // The quoting post has no media of its own: the quote's thumbnail is all there is to reveal.
    render(<PostCard post={POSTS.quote} quoteMediaGated onRevealMedia={onRevealMedia} />);
    expect(screen.queryByTestId('media-gate')).toBeNull();
    fireEvent.press(byId('quote-media-gate'));
    expect(onRevealMedia).toHaveBeenCalledTimes(1);
    const card = byId(`post-card-${POSTS.quote.id}`);
    const labels = card.props.accessibilityActions.map((a: { label: string }) => a.label);
    expect(labels).toContain('Show media');
    fireEvent(card, 'accessibilityAction', { nativeEvent: { actionName: 'showMedia' } });
    expect(onRevealMedia).toHaveBeenCalledTimes(2);
  });

  it('keeps the quoted thumbnail unfetched under the NSFW cover, in its place, until Show', () => {
    // Its own quoted id: a reveal is remembered per post for the session.
    const quoted = { ...POSTS.quote.quoted!, id: 'quoted-nsfw-thumb' };
    render(<PostCard post={{ ...POSTS.quote, id: 'quote-nsfw-thumb', quoted }} quoteNsfwGated />);
    expect(screen.getByTestId('quote-thumb-covered', { includeHiddenElements: true })).toBeTruthy();
    expect(screen.UNSAFE_queryAllByType(Image)).toHaveLength(0);
    fireEvent.press(byId('sensitive-show'));
    expect(screen.queryByTestId('quote-thumb-covered')).toBeNull();
    expect(screen.UNSAFE_queryAllByType(Image)).toHaveLength(1);
  });

  it('lets a screen reader show a covered quote in place, as the embed’s own Show does', () => {
    const quoted = { ...POSTS.quote.quoted!, id: 'quoted-nsfw-a11y' };
    render(<PostCard post={{ ...POSTS.quote, id: 'quote-nsfw-a11y', quoted }} quoteNsfwGated actions={{ onQuotePress: jest.fn() }} />);
    const card = () => byId('post-card-quote-nsfw-a11y');
    const names = () => card().props.accessibilityActions.map((a: { name: string }) => a.name);
    expect(names().indexOf('showQuote')).toBe(names().indexOf('quote') - 1);
    expect(card().props.accessibilityLabel).not.toContain(quoted.content);

    fireEvent(card(), 'accessibilityAction', { nativeEvent: { actionName: 'showQuote' } });
    expect(screen.queryByTestId('sensitive-gate')).toBeNull();
    expect(names()).not.toContain('showQuote');
    expect(card().props.accessibilityLabel).toContain(quoted.content);
  });

  it('lets a screen reader show a covered reply parent in place, as the embed’s own Show does', () => {
    const parent = { ...POSTS.liked, id: 'parent-nsfw-a11y', content: 'spicy parent', sensitive: true };
    render(<PostCard post={POSTS.reply} replyingTo="@carol" replyParent={parent} actions={{ onReplyParentPress: jest.fn() }} />);
    const card = () => byId('post-card-post-reply');
    const labels = () => card().props.accessibilityActions.map((a: { label: string }) => a.label);
    expect(labels().slice(-2)).toEqual(['Show the post it replies to', 'Open the post it replies to']);
    expect(card().props.accessibilityLabel).not.toContain('spicy parent');

    fireEvent(card(), 'accessibilityAction', { nativeEvent: { actionName: 'showParent' } });
    expect(screen.getByText('spicy parent')).toBeTruthy();
    expect(labels()).not.toContain('Show the post it replies to');
    expect(card().props.accessibilityLabel).toContain('Replying to @carol: Carol, spicy parent.');
  });

  it('offers no Show for a parent that is not covered, or one the cover cannot hide', () => {
    const { rerender } = render(<PostCard post={POSTS.reply} replyParent={POSTS.liked} actions={{ onReplyParentPress: jest.fn() }} />);
    const names = () => byId('post-card-post-reply').props.accessibilityActions.map((a: { name: string }) => a.name);
    expect(names()).not.toContain('showParent');
    rerender(
      <PostCard
        post={POSTS.reply}
        replyParent={{ ...POSTS.liked, id: 'parent-deleted-nsfw', deleted: true, sensitive: true }}
        actions={{ onReplyParentPress: jest.fn() }}
      />,
    );
    expect(names()).not.toContain('showParent');
    // A private parent the cover does not take: Open only, and nothing of its text.
    rerender(
      <PostCard
        post={POSTS.reply}
        replyParent={{ ...POSTS.liked, id: 'parent-private-nsfw', content: 'sealed', encrypted: true, sensitive: true }}
        actions={{ onReplyParentPress: jest.fn() }}
      />,
    );
    expect(names()).toContain('parent');
    expect(names()).not.toContain('showParent');
    expect(byId('post-card-post-reply').props.accessibilityLabel).not.toContain('sealed');
  });

  it('keeps an embed’s thumbnail unfetched under the card’s own NSFW cover until its Show', () => {
    const quoted = { ...POSTS.quote.quoted!, id: 'quoted-in-nsfw-card', sensitive: false };
    const { unmount } = render(
      <PostCard post={{ ...POSTS.quote, id: 'nsfw-quoting', sensitive: true, quoted }} quoteNsfwGated={false} />,
    );
    expect(screen.getByTestId('quote-thumb-covered', { includeHiddenElements: true })).toBeTruthy();
    expect(screen.UNSAFE_queryAllByType(Image)).toHaveLength(0);
    fireEvent.press(byId('sensitive-show'));
    expect(screen.queryByTestId('quote-thumb-covered')).toBeNull();
    expect(screen.UNSAFE_queryAllByType(Image)).toHaveLength(1);
    unmount();

    const parent = { ...quoted, id: 'parent-in-nsfw-card' };
    render(
      <PostCard post={{ ...POSTS.reply, id: 'nsfw-reply', sensitive: true }} replyingTo="@carol" replyParent={parent} />,
    );
    expect(screen.getByTestId('parent-embed-nsfw-reply-thumb-covered', { includeHiddenElements: true })).toBeTruthy();
    expect(screen.UNSAFE_queryAllByType(Image)).toHaveLength(0);
    fireEvent.press(byId('sensitive-show'));
    expect(screen.UNSAFE_queryAllByType(Image)).toHaveLength(1);
  });

  it('shows the quoted thumbnail, with no Show, when its media is not gated', () => {
    render(<PostCard post={POSTS.quote} onRevealMedia={jest.fn()} />);
    expect(screen.queryByTestId('quote-media-gate')).toBeNull();
    const card = byId(`post-card-${POSTS.quote.id}`);
    expect(card.props.accessibilityActions.map((a: { label: string }) => a.label)).not.toContain('Show media');
  });

  it('renders a private post as the placeholder, with no reply and no web link', () => {
    render(<PostCard post={POSTS.private} />);
    expect(screen.getByText('Private post')).toBeTruthy();
    // Who can see it, with no "not in the app yet" (#23).
    expect(screen.getByText('Only approved followers can see this.')).toBeTruthy();
    expect(screen.queryByTestId('reply-btn-post-private')).toBeNull();
    expect(screen.queryByText('Open on yap.pr')).toBeNull();
  });

  it("offers a private reply's parent after its body's action, as on the card", () => {
    render(
      <PostCard
        post={{ ...POSTS.private, kind: 'reply' }}
        privateAction={{ label: 'Request access', run: jest.fn() }}
        replyParent={POSTS.basic}
        actions={{ onReplyParentPress: jest.fn() }}
      />,
    );
    const names = byId(`post-card-${POSTS.private.id}`).props.accessibilityActions.map((a: { name: string }) => a.name);
    expect(names.indexOf('private')).toBeGreaterThan(-1);
    expect(names.indexOf('parent')).toBeGreaterThan(names.indexOf('private'));
  });

  it("offers Show for a private reply's covered parent after its body's action, before Open", () => {
    render(
      <PostCard
        post={{ ...POSTS.private, kind: 'reply' }}
        privateAction={{ label: 'Request access', run: jest.fn() }}
        replyParent={{ ...POSTS.basic, id: 'private-parent-nsfw', sensitive: true }}
        actions={{ onReplyParentPress: jest.fn() }}
      />,
    );
    const names = byId(`post-card-${POSTS.private.id}`).props.accessibilityActions.map((a: { name: string }) => a.name);
    expect(names.indexOf('private')).toBeGreaterThan(-1);
    expect(names.indexOf('showParent')).toBeGreaterThan(names.indexOf('private'));
    expect(names.indexOf('parent')).toBe(names.indexOf('showParent') + 1);
  });

  it("offers a covered private post's body action only once it is shown", () => {
    render(<PostCard post={{ ...POSTS.private, sensitive: true }} privateAction={{ label: 'Request access', run: jest.fn() }} />);
    const card = byId(`post-card-${POSTS.private.id}`);
    const names = () => card.props.accessibilityActions.map((a: { name: string }) => a.name);
    expect(names()).toContain('show');
    expect(names()).not.toContain('private');
  });

  it('renders a private post with the body it is given, and Reply when it opened', () => {
    render(
      <PostCard
        post={POSTS.private}
        privateBody={<Text testID="decrypted">for my followers</Text>}
        privateText="for my followers"
        canReply
        actions={{ onReply: jest.fn() }}
      />,
    );
    expect(screen.getByTestId('decrypted')).toBeTruthy();
    expect(screen.queryByText('Only approved followers can see this.')).toBeNull();
    expect(screen.getByTestId('reply-btn-post-private')).toBeTruthy();
    expect(byId(`post-card-${POSTS.private.id}`).props.accessibilityLabel).toContain('Private post: for my followers.');
  });
});

describe('SensitiveGate media hold', () => {
  function HeldProbe() {
    return <Text testID="held-probe">{String(useMediaHeld())}</Text>;
  }
  const nested = (outerRevealed: boolean, innerRevealed: boolean) => (
    <SensitiveGate active revealed={outerRevealed} onReveal={jest.fn()}>
      <SensitiveGate active revealed={innerRevealed} onReveal={jest.fn()} variant="embedded">
        <HeldProbe />
      </SensitiveGate>
    </SensitiveGate>
  );
  const held = () => screen.getByTestId('held-probe', hidden).props.children;

  it.each([
    ['outer closed, inner revealed: held', false, true, 'true'],
    ['outer revealed, inner closed: held', true, false, 'true'],
    ['both revealed: released', true, true, 'false'],
  ])('%s', (_case, outerRevealed, innerRevealed, expected) => {
    render(nested(outerRevealed, innerRevealed));
    expect(held()).toBe(expected);
  });

  it('holds nothing without a gate, or under an inactive one', () => {
    const { unmount } = render(<HeldProbe />);
    expect(held()).toBe('false');
    unmount();
    render(
      <SensitiveGate active={false} revealed={false} onReveal={jest.fn()}>
        <HeldProbe />
      </SensitiveGate>,
    );
    expect(held()).toBe('false');
  });
});

describe('PostCard embeds', () => {
  it('shows a quote, or the removed stub, the skeleton, or "unavailable"', () => {
    const onQuotePress = jest.fn();
    const { rerender } = render(<PostCard post={POSTS.quote} actions={{ onQuotePress }} />);
    fireEvent.press(screen.getByTestId('quote-embed'));
    expect(onQuotePress).toHaveBeenCalled();

    rerender(<PostCard post={POSTS.quoteRemoved} />);
    expect(screen.getByText('This post was removed by community moderators.')).toBeTruthy();

    rerender(<PostCard post={{ ...POSTS.quoteRemoved, quotedRemoved: false }} quoteLoading />);
    expect(screen.getByTestId('quote-skeleton')).toBeTruthy();

    rerender(<PostCard post={{ ...POSTS.quoteRemoved, quotedRemoved: false }} />);
    expect(screen.getByText('This post is unavailable.')).toBeTruthy();
  });

  it('shows the link preview and drops the link from the text', () => {
    const onLinkPreviewPress = jest.fn();
    render(
      <PostCard post={POSTS.linkPreview} linkPreview={SAMPLE_PREVIEW} actions={{ onLinkPreviewPress }} />,
    );
    expect(screen.queryByText('https://www.dash.org/platform/')).toBeNull();
    fireEvent.press(screen.getByTestId('link-preview'));
    expect(onLinkPreviewPress).toHaveBeenCalledWith(SAMPLE_PREVIEW.url);
  });

  it('keeps the link in the text when the preview failed', () => {
    render(<PostCard post={POSTS.linkPreview} linkPreview="error" />);
    expect(screen.getByText('https://www.dash.org/platform/')).toBeTruthy();
    expect(screen.queryByTestId('link-preview')).toBeNull();
  });

  it('shows a read-only poll as results only', () => {
    render(<PostCard post={POSTS.poll} poll={SAMPLE_POLL} actions={{ onVotePress: jest.fn() }} />);
    expect(screen.getByLabelText('Home, 62 percent')).toBeTruthy();
    expect(screen.getByText('50 votes · Ends in 2d')).toBeTruthy();
    expect(screen.queryByTestId('poll-vote')).toBeNull();
  });

  it('votes on a single-choice poll: one pick, sent with Vote', () => {
    const onVotePress = jest.fn();
    render(<PostCard post={POSTS.poll} poll={{ ...SAMPLE_POLL, voting: 'editable', myVotes: [] }} actions={{ onVotePress }} />);
    expect(screen.getByTestId('poll-vote')).toBeDisabled();
    fireEvent.press(screen.getByTestId('poll-option-0'));
    fireEvent.press(screen.getByTestId('poll-option-2'));
    expect(screen.getByTestId('poll-option-2')).toHaveProp('accessibilityState', expect.objectContaining({ checked: true }));
    expect(screen.getByTestId('poll-option-0')).toHaveProp('accessibilityState', expect.objectContaining({ checked: false }));
    fireEvent.press(screen.getByTestId('poll-vote'));
    expect(onVotePress).toHaveBeenCalledWith([2]);
    expect(screen.queryByTestId('poll-withdraw')).toBeNull();
  });

  it('changes or withdraws an editable ballot, and picks several on a multiple-choice poll', () => {
    const onVotePress = jest.fn();
    const poll = { ...SAMPLE_POLL, voting: 'editable' as const, multiChoice: true, myVotes: [1] };
    render(<PostCard post={POSTS.poll} poll={poll} actions={{ onVotePress }} />);
    expect(screen.getByText('Choose one or more')).toBeTruthy();
    // The ballot as cast: nothing to change yet.
    expect(screen.getByText('Change vote')).toBeTruthy();
    expect(screen.getByTestId('poll-vote')).toBeDisabled();
    fireEvent.press(screen.getByTestId('poll-option-0'));
    fireEvent.press(screen.getByTestId('poll-vote'));
    expect(onVotePress).toHaveBeenLastCalledWith([1, 0]);
    fireEvent.press(screen.getByTestId('poll-withdraw'));
    expect(onVotePress).toHaveBeenLastCalledWith([]);
  });

  it('keeps a final ballot, a closed poll and an unreadable ballot read-only, with the vote marked', () => {
    const { rerender } = render(
      <PostCard post={POSTS.poll} poll={{ ...SAMPLE_POLL, voting: 'once', myVotes: [0] }} actions={{ onVotePress: jest.fn() }} />,
    );
    expect(screen.getByLabelText('Home, 62 percent, your vote')).toBeTruthy();
    expect(screen.getByText('50 votes · Ends in 2d · You voted')).toBeTruthy();
    expect(screen.queryByTestId('poll-vote')).toBeNull();

    const ended = new Date(Date.now() - 60_000);
    rerender(<PostCard post={POSTS.poll} poll={{ ...SAMPLE_POLL, voting: 'editable', myVotes: [], endsAt: ended }} actions={{ onVotePress: jest.fn() }} />);
    expect(screen.getByText('50 votes · Ended')).toBeTruthy();
    expect(screen.queryByTestId('poll-vote')).toBeNull();

    rerender(<PostCard post={POSTS.poll} poll={{ ...SAMPLE_POLL, voting: 'editable', myVotes: null }} actions={{ onVotePress: jest.fn() }} />);
    expect(screen.queryByTestId('poll-vote')).toBeNull();
  });

  it("forgets another poll's unsent picks when its card is reused (FlashList)", () => {
    const fresh = { ...SAMPLE_POLL, voting: 'editable' as const, myVotes: [] };
    const { rerender } = render(<PostCard post={POSTS.poll} poll={{ ...fresh, id: 'a' }} actions={{ onVotePress: jest.fn() }} />);
    fireEvent.press(screen.getByTestId('poll-option-1'));
    expect(screen.getByTestId('poll-vote')).not.toBeDisabled();
    rerender(<PostCard post={POSTS.poll} poll={{ ...fresh, id: 'b' }} actions={{ onVotePress: jest.fn() }} />);
    expect(screen.getByTestId('poll-option-1')).toHaveProp('accessibilityState', expect.objectContaining({ checked: false }));
    expect(screen.getByTestId('poll-vote')).toBeDisabled();
  });

  it('waits while a ballot is on its way', () => {
    render(<PostCard post={POSTS.poll} poll={{ ...SAMPLE_POLL, voting: 'editable', myVotes: [0], saving: true }} actions={{ onVotePress: jest.fn() }} />);
    expect(screen.getByTestId('poll-vote')).toBeDisabled();
    expect(screen.getByTestId('poll-withdraw')).toBeDisabled();
    expect(screen.getByTestId('poll-option-1')).toBeDisabled();
  });

  describe('a poll for VoiceOver, where the card is one element (D-957)', () => {
    const card = () => screen.getByTestId('post-card-post-poll');
    const actionLabels = () => (card().props.accessibilityActions as { label: string }[]).map((a) => a.label);
    const pollActions = () => actionLabels().filter((l) => /^(Select|Deselect|Vote|Change vote|Withdraw vote)/.test(l));
    const act11y = (actionName: string) => fireEvent(card(), 'accessibilityAction', { nativeEvent: { actionName } });
    const open = { ...SAMPLE_POLL, voting: 'editable' as const, myVotes: [] };
    let announce: jest.SpyInstance;
    beforeEach(() => {
      announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockImplementation(() => undefined);
    });
    afterEach(() => announce.mockRestore());

    it('speaks the question, every option with its share, the vote count and the close in words', () => {
      render(<PostCard post={POSTS.poll} poll={SAMPLE_POLL} actions={{ onVotePress: jest.fn() }} />);
      expect(card().props.accessibilityLabel).toContain(
        'Poll: Which tab do you open first? Home, 62 percent. Explore, 24 percent. Messages, 14 percent. 50 votes, Ends in 2 days.',
      );
      // Results only: nothing to vote with.
      expect(pollActions()).toEqual([]);
    });

    it('picks an option, announces it, then sends it with Vote, as the card does', () => {
      const onVotePress = jest.fn();
      render(<PostCard post={POSTS.poll} poll={open} actions={{ onVotePress }} />);
      expect(pollActions()).toEqual(['Select Home', 'Select Explore', 'Select Messages']);

      act11y('poll-option-2');
      expect(announce).toHaveBeenCalledWith('Messages selected');
      expect(card().props.accessibilityLabel).toContain('Messages, 14 percent, selected.');
      // The card shows the same pick.
      expect(screen.getByTestId('poll-option-2')).toHaveProp('accessibilityState', expect.objectContaining({ checked: true }));
      expect(pollActions()).toEqual(['Select Home', 'Select Explore', 'Vote']);
      act11y('poll-vote');
      expect(onVotePress).toHaveBeenCalledWith([2]);
    });

    it('changes or withdraws an editable multiple-choice ballot, announcing what it drops', () => {
      const onVotePress = jest.fn();
      const poll = { ...open, multiChoice: true, myVotes: [1] };
      render(<PostCard post={POSTS.poll} poll={poll} actions={{ onVotePress }} />);
      expect(card().props.accessibilityLabel).toContain('Choose one or more. Home, 62 percent. Explore, 24 percent, your vote.');
      // The ballot as cast: nothing to change yet.
      expect(pollActions()).toEqual(['Select Home', 'Deselect Explore', 'Select Messages', 'Withdraw vote']);
      act11y('poll-option-0');
      act11y('poll-option-1');
      expect(announce).toHaveBeenLastCalledWith('Explore deselected');
      expect(pollActions()).toContain('Change vote');
      act11y('poll-vote');
      expect(onVotePress).toHaveBeenLastCalledWith([0]);
      act11y('poll-withdraw');
      expect(onVotePress).toHaveBeenLastCalledWith([]);
    });

    it("says a ballot is saving and offers nothing meanwhile; a final ballot or a closed poll offers nothing", () => {
      const { rerender } = render(
        <PostCard post={POSTS.poll} poll={{ ...open, myVotes: [0], saving: true }} actions={{ onVotePress: jest.fn() }} />,
      );
      expect(card().props.accessibilityLabel).toContain('50 votes, Ends in 2 days, saving your vote.');
      expect(pollActions()).toEqual([]);

      rerender(<PostCard post={POSTS.poll} poll={{ ...SAMPLE_POLL, voting: 'once', myVotes: [0] }} actions={{ onVotePress: jest.fn() }} />);
      expect(card().props.accessibilityLabel).toContain('Home, 62 percent, your vote.');
      expect(card().props.accessibilityLabel).toContain('50 votes, Ends in 2 days, You voted.');
      expect(pollActions()).toEqual([]);

      rerender(<PostCard post={POSTS.poll} poll={{ ...open, endsAt: new Date(Date.now() - 60_000) }} actions={{ onVotePress: jest.fn() }} />);
      expect(card().props.accessibilityLabel).toContain('50 votes, Ended.');
      expect(pollActions()).toEqual([]);
    });

    it("reads a reused row's new poll as it is now: closed, with nothing to vote on", () => {
      const { rerender } = render(<PostCard post={POSTS.poll} poll={{ ...open, id: 'a' }} actions={{ onVotePress: jest.fn() }} />);
      expect(pollActions()).toHaveLength(3);
      rerender(
        <PostCard post={POSTS.poll} poll={{ ...open, id: 'b', endsAt: new Date(Date.now() - 10 * 60_000) }} actions={{ onVotePress: jest.fn() }} />,
      );
      expect(card().props.accessibilityLabel).toContain('Ended.');
      expect(screen.getByTestId('poll-status')).toHaveTextContent('50 votes · Ended');
      expect(pollActions()).toEqual([]);
    });

    it("keeps each account's picks to itself, and finds them again after a vote that failed", () => {
      const { rerender } = render(<PostCard post={POSTS.poll} poll={open} viewerId="alice" actions={{ onVotePress: jest.fn() }} />);
      act11y('poll-option-1');
      // Another account (or signed out) on the same poll: nothing picked for it.
      rerender(<PostCard post={POSTS.poll} poll={open} viewerId="bob" actions={{ onVotePress: jest.fn() }} />);
      expect(screen.getByTestId('poll-option-1')).toHaveProp('accessibilityState', expect.objectContaining({ checked: false }));
      expect(pollActions()).not.toContain('Vote');

      rerender(<PostCard post={POSTS.poll} poll={open} viewerId="alice" actions={{ onVotePress: jest.fn() }} />);
      expect(screen.getByTestId('poll-option-1')).toHaveProp('accessibilityState', expect.objectContaining({ checked: true }));
      // Sent and saving, then rolled back: the pick is still there, to try again.
      rerender(<PostCard post={POSTS.poll} poll={{ ...open, myVotes: [1], saving: true }} viewerId="alice" actions={{ onVotePress: jest.fn() }} />);
      rerender(<PostCard post={POSTS.poll} poll={open} viewerId="alice" actions={{ onVotePress: jest.fn() }} />);
      expect(screen.getByTestId('poll-option-1')).toHaveProp('accessibilityState', expect.objectContaining({ checked: true }));
      expect(pollActions()).toContain('Vote');
    });

    it('says the close in words', () => {
      const now = Date.UTC(2026, 9, 20, 12);
      expect(pollEndSpoken(new Date(now + 50 * 60_000), now)).toBe('Ends in 50 minutes');
      expect(pollEndSpoken(new Date(now + 60_000), now)).toBe('Ends in 1 minute');
      expect(pollEndSpoken(new Date(now + 5 * 3_600_000), now)).toBe('Ends in 5 hours');
      expect(pollEndSpoken(new Date(now + 26 * 3_600_000), now)).toBe('Ends in 1 day');
      expect(pollEndSpoken(new Date(now - 1), now)).toBe('Ended');
      expect(pollEndSpoken(null, now)).toBe('No end date');
    });
  });

  it('lays out the media grid for each count', () => {
    for (const [post, cells] of [
      [POSTS.oneImage, 1],
      [POSTS.twoImages, 2],
      [POSTS.threeImages, 3],
      [POSTS.fourImages, 4],
    ] as const) {
      const { unmount } = render(<PostCard post={post} />);
      expect(screen.getAllByRole('imagebutton')).toHaveLength(cells);
      unmount();
    }
  });
});

describe('PostCard variants', () => {
  it('optimistic: the write status replaces the action bar, for screen readers too', () => {
    const onRetry = jest.fn();
    const onLike = jest.fn();
    render(
      <PostCard
        post={POSTS.optimistic}
        variant="optimistic"
        writeStatus={{ status: { state: 'failed' }, onRetry, onEdit: jest.fn() }}
        actions={{ onLike }}
      />,
    );
    expect(screen.queryByTestId('action-bar-post-optimistic')).toBeNull();
    expect(screen.getByText("Couldn't post")).toBeTruthy();
    fireEvent.press(screen.getByText('Retry'));
    expect(onRetry).toHaveBeenCalledTimes(1);

    const card = byId('post-card-post-optimistic');
    const names = card.props.accessibilityActions.map((a: { label: string }) => a.label);
    expect(names).toEqual(expect.arrayContaining(['Retry', 'Edit']));
    expect(names).not.toContain('Like');
    fireEvent(card, 'accessibilityAction', { nativeEvent: { actionName: 'Retry' } });
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it('detail: absolute time and the counts row', () => {
    render(<PostCard post={POSTS.liked} variant="detail" />);
    expect(screen.getByText(/\d{1,2}:\d{2} [AP]M · \w{3} \d{1,2}, \d{4}/)).toBeTruthy();
    expect(screen.getByText('56 Reposts')).toBeTruthy();
    expect(screen.getByText('4 Quotes')).toBeTruthy();
    expect(screen.getByText('1.2K Likes')).toBeTruthy();
  });

  it("detail: the repost control and the card's summary read the counts row's repost/quote split (D-L4a-009)", () => {
    // v10: the viewer's own quote with text is the one quote post; the card counts it as a repost.
    const post = fixturePost({
      id: 'own-quoted',
      stats: { likes: 0, reposts: 0, replies: 0, quotes: 1 },
      viewer: { ...POSTS.basic.viewer!, reposted: true, ownQuoteId: 'mine', ownQuoteBare: false },
    });
    const split = { reposts: 0, quotes: 1, truncated: false };
    const { rerender } = render(<PostCard post={post} variant="detail" repostQuoteCounts={split} />);
    expect(screen.getByText('1 Quote')).toBeTruthy();
    expect(byId('repost-btn-own-quoted')).toHaveAccessibleName('Repost or quote, 0 reposts, 1 quote, quoted');
    expect(byId('repost-btn-own-quoted')).toBeSelected();
    expect(byId('post-card-own-quoted').props.accessibilityLabel).toMatch(/0 replies, 0 reposts, 1 quote, 0 likes\.$/);

    // Floors off a list that filled up, as the row shows them.
    rerender(<PostCard post={post} variant="detail" repostQuoteCounts={{ reposts: 100, quotes: 3, truncated: true }} />);
    expect(byId('repost-btn-own-quoted')).toHaveAccessibleName('Repost or quote, 100+ reposts, 3+ quotes, quoted');
    // A filled-up list with no quotes in its first 100: the row reads "100+ Reposts", and so do these.
    rerender(<PostCard post={post} variant="detail" repostQuoteCounts={{ reposts: 100, quotes: 0, truncated: true }} />);
    expect(screen.getByText('100+ Reposts')).toBeTruthy();
    expect(screen.queryByText(/Quotes?$/)).toBeNull();
    expect(byId('repost-btn-own-quoted')).toHaveAccessibleName('Repost or quote, 100+ reposts, quoted');
    expect(byId('post-card-own-quoted').props.accessibilityLabel).toMatch(/0 replies, 100\+ reposts, 0 likes\.$/);

    // Feed cards have no split: the one count the control shows.
    rerender(<PostCard post={post} repostQuoteCounts={split} />);
    expect(byId('repost-btn-own-quoted')).toHaveAccessibleName('Repost or quote, 1 repost, quoted');
    expect(byId('post-card-own-quoted').props.accessibilityLabel).toMatch(/0 replies, 1 repost, 0 likes\.$/);
  });

  it('compact and tombstoned cards have no action bar', () => {
    const { rerender } = render(<PostCard post={POSTS.basic} variant="compact" />);
    expect(screen.queryByTestId('action-bar-post-basic')).toBeNull();
    rerender(<PostCard post={POSTS.tombstone} />);
    expect(screen.getByText('This post was deleted by its author.')).toBeTruthy();
    expect(screen.queryByTestId('action-bar-post-tombstone')).toBeNull();
  });

  it('feed: clamps long text at 12 lines with "Show more"', () => {
    const onPress = jest.fn();
    render(<PostCard post={POSTS.long} actions={{ onPress }} />);
    expect(screen.queryByTestId('show-more')).toBeNull();
    const body = screen.getByText(/Line 1 of a long post/);
    fireEvent(body, 'textLayout', { nativeEvent: { lines: Array.from({ length: 16 }, () => ({})) } });
    expect(screen.getByText(/Line 1 of a long post/).props.numberOfLines).toBe(12);
    fireEvent.press(screen.getByTestId('show-more'));
    expect(onPress).toHaveBeenCalled();
  });
});

describe('review fixes', () => {
  it('hides a legacy poll link from the text', () => {
    const post = fixturePost({
      id: 'legacy-poll',
      content: 'Vote here https://pollr.app/poll?id=abc',
      poll: { id: 'abc', linkUrl: 'https://pollr.app/poll?id=abc' },
    });
    render(<PostCard post={post} poll={SAMPLE_POLL} />);
    expect(screen.getByText('Vote here')).toBeTruthy();
    expect(screen.queryByText(/pollr\.app/)).toBeNull();
  });

  it('offers the quote, links, mentions, tags and images as screen-reader actions', () => {
    const actions = {
      onQuotePress: jest.fn(),
      onMentionPress: jest.fn(),
      onHashtagPress: jest.fn(),
      onLinkPress: jest.fn(),
      onMediaPress: jest.fn(),
    };
    const post = fixturePost({
      id: 'a11y-targets',
      content: 'Hi @Carol #Dash https://dash.org',
      media: [POSTS.oneImage.media[0]],
      quotedPostId: 'q',
      quoted: POSTS.quote.quoted,
    });
    render(<PostCard post={post} actions={actions} />);
    const card = screen.getByTestId('post-card-a11y-targets');
    const labels = card.props.accessibilityActions.map((a: { label: string }) => a.label);
    expect(labels).toEqual(
      expect.arrayContaining([
        'Open @Carol',
        'Open #Dash',
        'Open https://dash.org',
        'Open quoted post',
        'Open image 1',
      ]),
    );
    const run = (actionName: string) =>
      fireEvent(card, 'accessibilityAction', { nativeEvent: { actionName } });
    run('Open @Carol');
    run('Open #Dash');
    run('Open https://dash.org');
    run('quote');
    run('media-0');
    expect(actions.onMentionPress).toHaveBeenCalledWith('carol');
    expect(actions.onHashtagPress).toHaveBeenCalledWith('dash');
    expect(actions.onLinkPress).toHaveBeenCalledWith('https://dash.org');
    expect(actions.onQuotePress).toHaveBeenCalled();
    expect(actions.onMediaPress).toHaveBeenCalledWith(0);
  });

  it('keeps a covered quote’s text out of its label', () => {
    render(<PostCard post={{ ...POSTS.quote, id: 'quote-nsfw-label' }} quoteNsfwGated />);
    expect(screen.getByTestId('quote-embed').props.accessibilityLabel).toBe(
      'Quote: Carol, NSFW post, hidden',
    );
  });

  it("keeps a deleted quote's stale text out of its label (item 5)", () => {
    const quoted = POSTS.quote.quoted;
    if (!quoted) throw new Error('fixture missing quoted post');
    render(
      <PostCard
        post={{ ...POSTS.quote, id: 'quote-deleted-label', quoted: { ...quoted, deleted: true } }}
      />,
    );
    expect(screen.getByTestId('quote-embed').props.accessibilityLabel).toBe(
      'Quote: Carol, This post was deleted by its author.',
    );
  });

  it('labels video and GIF thumbnails, and never loads a video URL as an image', () => {
    const post = fixturePost({
      id: 'video-gif',
      media: [
        { type: 'video', url: 'https://x.org/v.mp4' },
        { type: 'gif', url: 'https://x.org/a.gif', alt: 'dance' },
      ],
    });
    render(<PostCard post={post} />);
    expect(screen.getByLabelText('Video')).toBeTruthy();
    expect(screen.getByLabelText('GIF: dance')).toBeTruthy();
    expect(screen.getByText('GIF')).toBeTruthy();
  });

  it('never hands out an unsafe link-preview target', () => {
    const onLinkPreviewPress = jest.fn();
    render(
      <PostCard
        post={POSTS.linkPreview}
        linkPreview={{ ...SAMPLE_PREVIEW, url: 'javascript:alert(1)' }}
        actions={{ onLinkPreviewPress }}
      />,
    );
    fireEvent.press(screen.getByTestId('link-preview'));
    expect(onLinkPreviewPress).not.toHaveBeenCalled();
  });
});

describe('stubs', () => {
  it.each([
    ['removed', 'post', 'This post was removed by community moderators.'],
    ['removed', 'reply', 'This reply was removed by community moderators.'],
    ['deleted', 'reply', 'This reply was deleted by its author.'],
    ['failed', 'post', 'This post could not be loaded. Try again later.'],
    ['unavailable', 'reply', 'This reply is unavailable.'],
    ['blocked', 'reply', 'Reply from an account you blocked'],
  ] as const)('%s %s reads "%s"', (state, kind, text) => {
    expect(stubText(state, kind)).toBe(text);
  });

  it('is one static element with the reason', () => {
    render(<PostStub state="removed" reason="Spam" />);
    expect(screen.getByLabelText('This post was removed by community moderators. Reason: Spam')).toBeTruthy();
  });

  it("shows no reason line without one, and never a moderator's reason on another stub", () => {
    const { rerender } = render(<PostStub state="removed" />);
    expect(screen.getByLabelText('This post was removed by community moderators.')).toBeTruthy();
    expect(screen.queryByText(/Reason:/)).toBeNull();
    rerender(<PostStub state="deleted" reason="Spam" />);
    expect(screen.getByLabelText('This post was deleted by its author.')).toBeTruthy();
    expect(screen.queryByText(/Reason:/)).toBeNull();
  });
});

describe('moderated posts (social v18)', () => {
  const WITHHELD = { hidden: true, restricted: false, withheld: true } as const;
  const withheldPost = (overrides: Partial<CardPost> = {}) =>
    fixturePost({
      id: 'post-hidden',
      author: { id: '', username: null, displayName: '', avatar: { uri: null, dicebear: null }, resolved: false },
      content: '',
      stats: { likes: 0, reposts: 0, replies: 0, quotes: 0 },
      viewer: undefined,
      moderation: WITHHELD,
      ...overrides,
    });

  it('reads "hidden" for a post and a reply, never "removed" or "deleted"', () => {
    expect(stubText('hidden', 'post')).toBe('This post is hidden by moderators.');
    expect(stubText('hidden', 'reply')).toBe('This reply is hidden by moderators.');
    expect(stubText('hidden', 'post')).not.toMatch(/removed|deleted|banned/i);
  });

  it('shows a withheld post as the calm hidden stub: no content, no actions', () => {
    render(<PostCard post={withheldPost()} actions={{ onLike: jest.fn(), onPress: jest.fn() }} />);
    expect(screen.getByLabelText('This post is hidden by moderators.')).toBeTruthy();
    expect(screen.getByTestId('stub-hidden-post-hidden')).toBeTruthy();
    expect(screen.queryByTestId('like-btn-post-hidden')).toBeNull();
    expect(screen.queryByText(/removed|deleted/i)).toBeNull();
  });

  it('shows a withheld reply as a hidden reply, in the detail card too', () => {
    render(<PostCard post={withheldPost({ kind: 'reply' })} variant="detail" />);
    expect(screen.getByLabelText('This reply is hidden by moderators.')).toBeTruthy();
  });

  it('replaces a withheld quoted post with the hidden stub inside the quote frame', () => {
    const quoted = withheldPost({ id: 'post-hidden-quoted' });
    render(<PostCard post={fixturePost({ quoted, quotedPostId: quoted.id })} actions={{ onQuotePress: jest.fn() }} />);
    expect(screen.getByLabelText('This post is hidden by moderators.')).toBeTruthy();
    expect(screen.queryByTestId('quote-embed')).toBeNull();
    expect(byId('post-card-post-basic').props.accessibilityLabel).toContain('Quote: This post is hidden by moderators.');
    const names = (byId('post-card-post-basic').props.accessibilityActions as { name: string }[]).map((a) => a.name);
    expect(names).not.toContain('quote');
  });

  it.each([
    ['hidden with a reason and a date', { hidden: true, restricted: false, label: 7, reason: 'Spam', at: new Date(2026, 9, 21, 12) }, 'Hidden · Spam · Oct 21, 2026'],
    ['hidden, its reason unresolved (never a number)', { hidden: true, restricted: false, label: 7, at: new Date(2026, 9, 21, 12) }, 'Hidden by moderators · Oct 21, 2026'],
    ['hidden without a reason', { hidden: true, restricted: false }, 'Hidden by moderators'],
    ['written by a restricted account', { hidden: false, restricted: true }, 'Restricted account'],
    ['both', { hidden: true, restricted: true, label: 3, reason: 'Harassment', at: new Date(2026, 9, 21, 12) }, 'Hidden · Harassment · Oct 21, 2026 · Restricted account'],
  ] as const)('labels an archival build\'s post that is %s above its content', (_name, moderation, label) => {
    render(<PostCard post={fixturePost({ moderation })} />);
    expect(moderationLabelText(moderation)).toBe(label);
    expect(label).not.toMatch(/Reason \d/);
    expect(screen.getByTestId('moderation-label')).toHaveAccessibleName(label);
    expect(screen.getByText('Shipping the design system today.', { exact: false })).toBeTruthy();
    expect(byId('post-card-post-basic').props.accessibilityLabel).toContain(`${label}.`);
  });

  it('labels a moderated quoted post inside its frame, keeping its content', () => {
    const quoted = fixturePost({ id: 'post-q', content: 'archived words', moderation: { hidden: true, restricted: false, label: 2, reason: 'Spam' } });
    render(<PostCard post={fixturePost({ quoted, quotedPostId: quoted.id })} />);
    expect(screen.getByTestId('quote-moderation-label')).toHaveAccessibleName('Hidden · Spam');
    expect(screen.getByText('archived words')).toBeTruthy();
  });

  it('draws no label for an ordinary post', () => {
    render(<PostCard post={fixturePost()} />);
    expect(screen.queryByTestId('moderation-label')).toBeNull();
  });
});

describe('helpers', () => {
  it('clamps a single image between 16:9 and 4:5', () => {
    expect(singleAspectRatio({})).toBeCloseTo(16 / 9);
    expect(singleAspectRatio({ width: 3000, height: 1000 })).toBeCloseTo(16 / 9);
    expect(singleAspectRatio({ width: 1000, height: 3000 })).toBeCloseTo(4 / 5);
    expect(singleAspectRatio({ width: 1000, height: 1000 })).toBe(1);
  });

  it('labels poll ends and shares', () => {
    const now = Date.UTC(2026, 9, 1);
    expect(pollEndLabel(null, now)).toBe('No end date');
    expect(pollEndLabel(new Date(now - 1), now)).toBe('Ended');
    expect(pollEndLabel(new Date(now + 30 * 60_000), now)).toBe('Ends in 30m');
    expect(pollEndLabel(new Date(now + 5 * 3_600_000), now)).toBe('Ends in 5h');
    expect(pollPercents({ ...SAMPLE_POLL, totalVotes: 0 })).toEqual([0, 0, 0]);
  });

  it('reads a host without URL.hostname', () => {
    expect(displayHost('https://www.dash.org/platform/')).toBe('dash.org');
    expect(displayHost('https://user@sub.example.com:8080/x')).toBe('sub.example.com');
  });
});
