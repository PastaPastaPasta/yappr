import type { CapabilitiesDTO, SessionDTO, ThreadDTO, ThreadReplyDTO } from '@engine/api';
import { notifyManager, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { router } from 'expo-router';

import { queryKeys } from '~/data/keys';
import { hidePost, useRemovedPosts } from '~/data/optimistic';
import { useSignInPrompt } from '~/data/require-auth';
import { useSessionStore } from '~/data/session';
import { fakeEngine } from '~/data/testing/fake-engine';
import { waitOutRetry, withoutRetry, withProductionRetry } from '~/data/testing/production-retry';
import { queryClient } from '~/state/query-client';
import { useToastStore } from '~/ui/toast';
import { AUTHORS, VIEWER_ID, fixturePost } from '~/ui/post/fixtures';

import { ThreadScreen } from './ThreadScreen';
import { NOT_FOUND_RECHECK_MS } from './use-thread';

jest.mock('~/engine', () => jest.requireActual('~/data/testing/fake-engine').engineModule);
jest.mock('expo-router', () => ({
  router: { push: jest.fn(), back: jest.fn(), replace: jest.fn(), canGoBack: jest.fn(() => true) },
  Stack: { Screen: () => null },
}));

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

const root = fixturePost({ id: 'root', content: 'The root post', stats: { likes: 2, reposts: 0, replies: 2, quotes: 1 } });

function reply(id: string, content: string, overrides: Partial<ThreadReplyDTO> = {}): ThreadReplyDTO {
  return {
    ...fixturePost({ id, kind: 'reply', author: AUTHORS.carol, content, parentId: 'root', rootPostId: 'root' }),
    depth: 0,
    isAuthorThread: false,
    hiddenReplyCount: 0,
    ...overrides,
  };
}

function threadOf(replies: ThreadReplyDTO[], more: Partial<ThreadDTO> = {}, hasMore = false): ThreadDTO {
  return {
    focus: root,
    ancestors: [],
    removedAncestorIds: [],
    replies: { items: replies, cursor: hasMore ? 'next' : null, hasMore },
    ...more,
  };
}

function renderThread(id = 'root', highlightId?: string) {
  return render(
    <QueryClientProvider client={queryClient}>
      <ThreadScreen id={id} highlightId={highlightId} />
    </QueryClientProvider>,
  );
}

beforeAll(() => {
  notifyManager.setScheduler((callback) => callback());
  // The app retries a failed read once after a delay; these tests look at the failure itself.
  queryClient.setDefaultOptions({ queries: { ...queryClient.getDefaultOptions().queries, retry: false } });
});
afterAll(() => queryClient.clear());

beforeEach(() => {
  jest.clearAllMocks();
  fakeEngine.reset();
  queryClient.clear();
  fakeEngine.setStatus({ state: 'ready', info: { capabilities: CAPABILITIES } });
  useSessionStore.setState({ status: 'signed-in', session: viewer, accounts: [] });
  useSignInPrompt.setState({ open: false });
  useRemovedPosts.setState({ ids: new Set() });
  fakeEngine.method('profiles.get').mockResolvedValue(null);
});

describe('ThreadScreen', () => {
  it('paints the tapped card at once, then lists the replies (POST-01, POST-02)', async () => {
    let resolve!: (thread: ThreadDTO) => void;
    fakeEngine.method('posts.thread').mockReturnValue(new Promise<ThreadDTO>((r) => (resolve = r)));
    queryClient.setQueryData(queryKeys.post.detail('root'), root);
    renderThread();

    expect(screen.getByText('The root post')).toBeTruthy();
    expect(screen.getByText('Loading replies…')).toBeTruthy();

    await act(async () => resolve(threadOf([reply('r1', 'First reply'), reply('r2', 'Second reply')])));
    expect(screen.getByText('First reply')).toBeTruthy();
    expect(screen.getByText('Second reply')).toBeTruthy();
    expect(screen.queryByText('Loading replies…')).toBeNull();
    expect(fakeEngine.method('posts.thread')).toHaveBeenCalledWith('root', null);
  });

  it('shows the empty state and the docked reply bar, which opens compose for the focus (POST-10)', async () => {
    fakeEngine.method('posts.thread').mockResolvedValue(threadOf([]));
    renderThread();
    await act(async () => {});

    expect(screen.getByText('No replies yet. Be the first to reply!')).toBeTruthy();
    fireEvent.press(screen.getByTestId('reply-bar'));
    expect(router.push).toHaveBeenCalledWith({ pathname: '/compose', params: { replyTo: 'root' } });
  });

  it('reads "Sign in to reply" signed out, and opens the sign-in sheet', async () => {
    useSessionStore.setState({ status: 'signed-out', session: null });
    fakeEngine.method('posts.thread').mockResolvedValue(threadOf([]));
    renderThread();
    await act(async () => {});

    fireEvent.press(screen.getByLabelText('Sign in to reply'));
    expect(useSignInPrompt.getState().open).toBe(true);
    expect(router.push).not.toHaveBeenCalled();
  });

  it('replaces the reply bar on a deleted post', async () => {
    fakeEngine.method('posts.thread').mockResolvedValue(threadOf([], { focus: { ...root, deleted: true } }));
    renderThread();
    await act(async () => {});
    expect(screen.getByText("This post was deleted, so it can't be replied to.")).toBeTruthy();
    expect(screen.queryByTestId('reply-bar')).toBeNull();
  });

  it('closes the whole thread to replies when its root was removed (POST-05)', async () => {
    const focus = reply('r2', 'The focused reply', { author: AUTHORS.alice });
    fakeEngine.method('posts.thread').mockResolvedValue(
      threadOf([reply('r3', 'A reply below')], { focus, removedAncestorIds: ['root'] }),
    );
    renderThread('r2');
    await act(async () => {});

    expect(screen.getByTestId('ancestor-stub-root')).toBeTruthy();
    expect(screen.getByTestId('reply-bar-rootRemoved')).toHaveTextContent(
      'The post that started this thread was removed, so nothing in it can be replied to.',
    );
    expect(screen.queryByTestId('reply-bar')).toBeNull();
    expect(screen.getByText('A reply below')).toBeTruthy();
    expect(screen.queryByTestId('reply-btn-r2')).toBeNull();
    expect(screen.queryByTestId('reply-btn-r3')).toBeNull();
    expect(screen.getByTestId('action-bar-r3')).toBeTruthy();
  });

  it('takes Reply off an opened private reply in a thread whose root was removed', async () => {
    fakeEngine
      .method('privateFeed.read')
      .mockResolvedValue({ state: 'open', text: 'for my followers', feedOwnerId: AUTHORS.alice.id, own: false, followerCount: null } as never);
    const focus = reply('r2', '', { author: AUTHORS.alice, encrypted: true });
    fakeEngine.method('posts.thread').mockResolvedValue(
      threadOf([reply('r3', '', { encrypted: true })], { focus, removedAncestorIds: ['root'] }),
    );
    renderThread('r2');
    await act(async () => {});
    await act(async () => {});

    expect(screen.getAllByText('for my followers').length).toBe(2);
    expect(screen.getByTestId('reply-bar-rootRemoved')).toBeTruthy();
    expect(screen.queryByTestId('reply-btn-r2')).toBeNull();
    expect(screen.queryByTestId('reply-btn-r3')).toBeNull();
  });

  it('says the root is unavailable where moderators hide rather than delete', async () => {
    fakeEngine.setStatus({ state: 'ready', info: { capabilities: { ...CAPABILITIES, moderatorsHide: true } } });
    const focus = reply('r2', 'The focused reply', { author: AUTHORS.alice });
    fakeEngine.method('posts.thread').mockResolvedValue(threadOf([], { focus, removedAncestorIds: ['root'] }));
    renderThread('r2');
    await act(async () => {});

    expect(screen.getByTestId('reply-bar-rootRemoved')).toHaveTextContent(
      'The post that started this thread is unavailable, so nothing in it can be replied to.',
    );
    expect(screen.getByText('No replies yet.')).toBeTruthy();
  });

  it('keeps reply buttons on the cards of a thread whose root is there', async () => {
    fakeEngine.method('posts.thread').mockResolvedValue(threadOf([reply('r1', 'First reply')]));
    renderThread();
    await act(async () => {});
    expect(screen.getByTestId('reply-btn-root')).toBeTruthy();
    expect(screen.getByTestId('reply-btn-r1')).toBeTruthy();
  });

  it('says "Post not found" with Go back after re-checking a missing post', async () => {
    jest.useFakeTimers();
    try {
      fakeEngine.method('posts.thread').mockResolvedValue(threadOf([], { focus: null }));
      renderThread('missing');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(NOT_FOUND_RECHECK_MS);
      });
      expect(fakeEngine.method('posts.thread')).toHaveBeenCalledTimes(2);
      expect(screen.getByText('Post not found')).toBeTruthy();
      fireEvent.press(screen.getByText('Go back'));
      expect(router.back).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('shows a post the moderators removed, opened by link, as removed with their reason (POST-04)', async () => {
    jest.useFakeTimers();
    try {
      fakeEngine.method('posts.thread').mockResolvedValue(threadOf([], { focus: null }));
      fakeEngine.method('moderation.missingStates').mockResolvedValue({ missing: { state: 'removed', reason: 'Spam' } });
      renderThread('missing');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(NOT_FOUND_RECHECK_MS);
      });
      expect(fakeEngine.method('moderation.missingStates')).toHaveBeenCalledWith([{ id: 'missing', proven: false }]);
      expect(screen.getByTestId('post-removed')).toBeTruthy();
      expect(screen.getByText('This post was removed by community moderators.')).toBeTruthy();
      expect(screen.getByText('Reason: Spam')).toBeTruthy();
      expect(screen.queryByText('Post not found')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('re-reads the removal lookup on Try again, showing a takedown it missed the first time', async () => {
    jest.useFakeTimers();
    try {
      fakeEngine.method('posts.thread').mockResolvedValue(threadOf([], { focus: null }));
      fakeEngine
        .method('moderation.missingStates')
        .mockResolvedValueOnce({ missing: { state: 'unavailable' } })
        .mockResolvedValueOnce({ missing: { state: 'removed', reason: 'Spam' } });
      renderThread('missing');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(NOT_FOUND_RECHECK_MS);
      });
      expect(screen.getByText('Post not found')).toBeTruthy();
      await act(async () => fireEvent.press(screen.getByTestId('post-not-found-retry')));
      await act(async () => {
        await jest.advanceTimersByTimeAsync(NOT_FOUND_RECHECK_MS);
      });
      expect(fakeEngine.method('moderation.missingStates')).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('post-removed')).toBeTruthy();
      expect(screen.getByText('Reason: Spam')).toBeTruthy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps "Post not found" when the removal lookup finds no takedown', async () => {
    jest.useFakeTimers();
    try {
      fakeEngine.method('posts.thread').mockResolvedValue(threadOf([], { focus: null }));
      fakeEngine.method('moderation.missingStates').mockResolvedValue({ missing: { state: 'unavailable' } });
      renderThread('missing');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(NOT_FOUND_RECHECK_MS);
      });
      expect(screen.getByText('Post not found')).toBeTruthy();
      expect(screen.getByTestId('post-not-found-retry')).toBeTruthy();
      expect(screen.queryByText(/removed by community moderators/)).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('shows a spinner in place of Try again while it re-reads', async () => {
    jest.useFakeTimers();
    try {
      fakeEngine.method('posts.thread').mockResolvedValue(threadOf([], { focus: null }));
      renderThread('missing');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(NOT_FOUND_RECHECK_MS);
      });
      await act(async () => fireEvent.press(screen.getByTestId('post-not-found-retry')));
      expect(screen.getByTestId('post-not-found-checking')).toBeTruthy();
      expect(screen.queryByTestId('post-not-found-retry')).toBeNull();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(NOT_FOUND_RECHECK_MS);
      });
      expect(screen.getByTestId('post-not-found-retry')).toBeTruthy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('says "Post not found" for an empty id, without reading', async () => {
    renderThread('');
    await act(async () => {});
    expect(screen.getByText('Post not found')).toBeTruthy();
    expect(screen.queryByTestId('post-not-found-retry')).toBeNull();
    expect(fakeEngine.method('posts.thread')).not.toHaveBeenCalled();
  });

  it('keeps the replies but marks the post unavailable when a refresh comes back without it', async () => {
    jest.useFakeTimers();
    try {
      fakeEngine.method('posts.thread').mockResolvedValueOnce(threadOf([reply('r1', 'First reply')]));
      renderThread();
      await act(async () => {});
      expect(screen.getByText('First reply')).toBeTruthy();

      // A failed read: lib answers it as "absent", twice.
      fakeEngine.method('posts.thread').mockResolvedValue(threadOf([], { focus: null }));
      await act(async () => {
        queryClient.refetchQueries({ queryKey: queryKeys.post.thread('root') }).catch(() => undefined);
        await jest.advanceTimersByTimeAsync(NOT_FOUND_RECHECK_MS);
      });
      expect(fakeEngine.method('posts.thread')).toHaveBeenCalledTimes(3);
      expect(screen.getByText('First reply')).toBeTruthy();
      expect(screen.queryByText('No replies yet. Be the first to reply!')).toBeNull();
      // Never offered as live: the stub replaces it and the reply bar says why.
      expect(screen.queryByText('The root post')).toBeNull();
      expect(screen.getByTestId('thread-focus-stub')).toBeTruthy();
      expect(screen.queryByTestId('reply-bar')).toBeNull();
      expect(screen.getByText("This post is unavailable, so it can't be replied to.")).toBeTruthy();

      // A later read that finds it again brings it back.
      fakeEngine.method('posts.thread').mockResolvedValue(threadOf([reply('r1', 'First reply')]));
      await act(async () => {
        await queryClient.refetchQueries({ queryKey: queryKeys.post.thread('root') });
      });
      expect(screen.getByText('The root post')).toBeTruthy();
      expect(screen.getByTestId('reply-bar')).toBeTruthy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('says why a post shown before takes no replies once the read loses it', async () => {
    jest.useFakeTimers();
    try {
      queryClient.setQueryData(queryKeys.post.detail('root'), root);
      fakeEngine.method('posts.thread').mockResolvedValue(threadOf([], { focus: null }));
      renderThread();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(NOT_FOUND_RECHECK_MS);
      });
      expect(screen.getByTestId('thread-focus-stub')).toBeTruthy();
      expect(screen.getByText("This post is unavailable, so it can't be replied to.")).toBeTruthy();
      expect(screen.getByTestId('replies-error')).toBeTruthy();
      expect(screen.queryByText('No replies yet. Be the first to reply!')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it("reads the thread's private posts again on a pull to refresh (an approval since opens them)", async () => {
    fakeEngine.method('posts.thread').mockResolvedValue(threadOf([reply('r1', 'First reply')]));
    renderThread();
    await act(async () => {});
    queryClient.setQueryData(queryKeys.privateFeed.post('r1'), { state: 'locked', reason: 'pending' });
    await act(async () => screen.getByTestId('thread-list').props.refreshControl.props.onRefresh());
    expect(queryClient.getQueryState(queryKeys.privateFeed.post('r1'))?.isInvalidated).toBe(true);
  });

  it('toasts a failed pull to refresh and keeps the thread', async () => {
    fakeEngine.method('posts.thread').mockResolvedValueOnce(threadOf([reply('r1', 'First reply')]));
    renderThread();
    await act(async () => {});
    fakeEngine.method('posts.thread').mockRejectedValue(new Error('Request timed out'));
    const list = screen.getByTestId('thread-list');
    await act(async () => list.props.refreshControl.props.onRefresh());
    await act(async () => {});
    expect(screen.getByText('First reply')).toBeTruthy();
    expect(useToastStore.getState().current?.message).toBe(
      'Dash Platform is temporarily unavailable. Please try again in a few moments.',
    );
  });

  it('shows a reply deleted on this device as the stub, and leaves when the focus is deleted', async () => {
    fakeEngine.method('posts.thread').mockResolvedValue(threadOf([reply('r1', 'Mine')]));
    renderThread();
    await act(async () => {});
    act(() => {
      hidePost('r1');
    });
    expect(screen.getByTestId('reply-stub-r1')).toBeTruthy();
    expect(router.back).not.toHaveBeenCalled();
    act(() => {
      hidePost('root');
    });
    expect(router.back).toHaveBeenCalled();
  });

  it('opens a ?reply= target that is not a row here as its own detail', async () => {
    fakeEngine
      .method('posts.thread')
      .mockResolvedValue(threadOf([reply('r1', 'Top reply', { hiddenReplyCount: 1 })]));
    renderThread('root', 'deep');
    await act(async () => {});
    await act(async () => {});
    expect(router.replace).toHaveBeenCalledWith({ pathname: '/post/[id]', params: { id: 'deep' } });
  });

  it('shows the error state with Try again when the first read fails and nothing is cached', async () => {
    fakeEngine.method('posts.thread').mockRejectedValue(new Error('Request timed out'));
    renderThread();
    await act(async () => {});
    await act(async () => {});
    expect(screen.getByText('Dash Platform is temporarily unavailable. Please try again in a few moments.')).toBeTruthy();

    fakeEngine.method('posts.thread').mockResolvedValue(threadOf([]));
    await act(async () => fireEvent.press(screen.getByText('Try again')));
    expect(screen.getByText('No replies yet. Be the first to reply!')).toBeTruthy();
  });

  it('titles a reply "Reply", reads its parent, and puts it above with "Replying to" (POST-03)', async () => {
    const focus = reply('r2', 'The focused reply', { parentId: 'r1', author: AUTHORS.alice });
    fakeEngine.method('posts.thread').mockResolvedValue(threadOf([], { focus, ancestors: [root] }));
    fakeEngine.method('posts.get').mockResolvedValue(reply('r1', 'The parent reply', { author: AUTHORS.carol }));
    renderThread('r2');
    await act(async () => {});
    await act(async () => {});

    expect(fakeEngine.method('posts.get')).toHaveBeenCalledWith('r1');
    expect(screen.getByTestId('ancestor-root')).toBeTruthy();
    expect(screen.getByTestId('ancestor-r1')).toBeTruthy();
    expect(screen.getByText('The focused reply')).toBeTruthy();
    expect(screen.getByText(/^Replying to/)).toBeTruthy();
    expect(screen.getAllByText('@carol').length).toBeGreaterThanOrEqual(2);
  });

  it('nests replies one level, with "Continue thread" and deleted stubs', async () => {
    fakeEngine.method('posts.thread').mockResolvedValue(
      threadOf([
        reply('r1', 'Top reply'),
        reply('r1a', 'Nested reply', { depth: 1, parentId: 'r1', hiddenReplyCount: 2 }),
        reply('gone', '', { deletedStub: true, author: { ...AUTHORS.carol, id: '' } }),
      ]),
    );
    fakeEngine.method('moderation.missingStates').mockResolvedValue({ gone: { state: 'deleted' } });
    renderThread();
    await act(async () => {});
    await act(async () => {});

    expect(screen.getByText('Nested reply')).toBeTruthy();
    fireEvent.press(screen.getByLabelText('Continue thread, 2 more replies'));
    expect(router.push).toHaveBeenCalledWith({ pathname: '/post/[id]', params: { id: 'r1a' } });
    expect(screen.getByTestId('reply-stub-gone')).toBeTruthy();
    expect(screen.getByText('This reply was deleted by its author.')).toBeTruthy();
    expect(fakeEngine.method('moderation.missingStates')).toHaveBeenCalledWith([{ id: 'gone', kind: 'reply', proven: true }]);
  });

  it('says a reply the moderators removed was removed, with their reason (POST-04)', async () => {
    fakeEngine.method('posts.thread').mockResolvedValue(
      threadOf([reply('gone', '', { deletedStub: true, author: { ...AUTHORS.carol, id: '' } })]),
    );
    fakeEngine.method('moderation.missingStates').mockResolvedValue({ gone: { state: 'removed', reason: 'Spam' } });
    renderThread();
    await act(async () => {});
    await act(async () => {});

    expect(screen.getByText('This reply was removed by community moderators.')).toBeTruthy();
    expect(screen.getByText('Reason: Spam')).toBeTruthy();
    expect(screen.queryByText(/deleted by its author/)).toBeNull();
  });

  it('claims no author delete after the removal lookup failed', async () => {
    fakeEngine.method('posts.thread').mockResolvedValue(
      threadOf([reply('gone', '', { deletedStub: true, author: { ...AUTHORS.carol, id: '' } })]),
    );
    fakeEngine.method('moderation.missingStates').mockRejectedValue(new Error('Request timed out'));
    renderThread();
    await act(async () => {});
    await act(async () => {});

    expect(screen.getByText('This reply is unavailable.')).toBeTruthy();
    expect(screen.queryByText(/deleted by its author|removed by/)).toBeNull();
  });

  it('says a thread root the moderators removed was removed, looked up as an unproven post', async () => {
    const focus = reply('r1', 'The focused reply', { parentId: 'root' });
    fakeEngine.method('posts.thread').mockResolvedValue(threadOf([], { focus, removedAncestorIds: ['root'] }));
    fakeEngine.method('moderation.missingStates').mockResolvedValue({ root: { state: 'removed', reason: 'Off topic' } });
    renderThread('r1');
    await act(async () => {});
    await act(async () => {});

    expect(fakeEngine.method('moderation.missingStates')).toHaveBeenCalledWith([{ id: 'root', kind: 'post', proven: false }]);
    expect(screen.getByTestId('ancestor-stub-root')).toBeTruthy();
    expect(screen.getByText('This post was removed by community moderators.')).toBeTruthy();
    expect(screen.getByText('Reason: Off topic')).toBeTruthy();
  });

  it('holds a hidden reply\'s place with the hidden stub, keeping the reply nested under it', async () => {
    fakeEngine.method('posts.thread').mockResolvedValue(
      threadOf([
        reply('hid', '', {
          hiddenStub: true,
          author: { ...AUTHORS.carol, id: '' },
          moderation: { hidden: true, restricted: false, withheld: true },
        }),
        reply('kid', 'Still here', { depth: 1, parentId: 'hid' }),
      ]),
    );
    renderThread();
    await act(async () => {});

    expect(screen.getByTestId('reply-stub-hid')).toBeTruthy();
    expect(screen.getByText('This reply is hidden by moderators.')).toBeTruthy();
    expect(screen.getByText('Still here')).toBeTruthy();
    expect(screen.queryByText(/deleted|removed/i)).toBeNull();
  });

  it('pages replies cumulatively: the next page replaces the list', async () => {
    fakeEngine
      .method('posts.thread')
      .mockResolvedValueOnce(threadOf([reply('r1', 'Page one')], {}, true))
      .mockResolvedValueOnce(threadOf([reply('r1', 'Page one'), reply('r2', 'Page two')]));
    renderThread('root', 'r2');
    await act(async () => {});
    await act(async () => {});

    // Looking for the ?reply= target reads the next page on its own, as a delta; an engine that answers
    // with the whole thread (no `layout`) is taken as it is.
    expect(fakeEngine.method('posts.thread')).toHaveBeenLastCalledWith('root', 'next', { delta: true });
    expect(screen.getAllByText('Page one')).toHaveLength(1);
    expect(screen.getByText('Page two')).toBeTruthy();
  });

  it('merges a delta page into the replies it holds, keeping their marks (MARCH-5)', async () => {
    // As held: any mark this device put on it since (a like) stays.
    const liked = reply('r1', 'Page one');
    fakeEngine
      .method('posts.thread')
      .mockResolvedValueOnce(threadOf([liked], {}, true))
      // Only the new reply, nested under the held one, with the layout of both.
      .mockResolvedValueOnce(threadOf([reply('r2', 'Page two', { depth: 1 })], {
        focus: { ...root, content: 'stale root' },
        layout: [
          { id: 'r1', depth: 0, isAuthorThread: false, hiddenReplyCount: 0 },
          { id: 'r2', depth: 1, isAuthorThread: false, hiddenReplyCount: 0 },
        ],
      }));
    renderThread('root', 'r2');
    await act(async () => {});
    await act(async () => {});

    expect(fakeEngine.method('posts.thread')).toHaveBeenCalledTimes(2);
    const held = queryClient.getQueryData<{ pages: ThreadDTO[] }>(queryKeys.post.thread('root'))!.pages[0];
    expect(held.layout).toBeUndefined();
    expect(held.replies.items.map((item) => [item.id, item.depth])).toEqual([['r1', 0], ['r2', 1]]);
    // The held reply is the same object, like and all; the held focus stays.
    expect(held.replies.items[0]).toBe(liked);
    expect(held.focus).toBe(root);
    expect(screen.getByText('Page two')).toBeTruthy();
  });

  it('never asks for a delta on a refresh, which re-reads the held page through the cursor before it (MARCH-5)', async () => {
    fakeEngine
      .method('posts.thread')
      .mockResolvedValueOnce(threadOf([reply('r1', 'Page one')], {}, true))
      .mockResolvedValueOnce(threadOf([reply('r1', 'Page one'), reply('r2', 'Page two')]));
    renderThread('root', 'r2');
    await act(async () => {});
    await act(async () => {});
    expect(fakeEngine.method('posts.thread')).toHaveBeenLastCalledWith('root', 'next', { delta: true });

    // The held page came through 'next' and ends the thread: refreshing it asks for 'next' again, whole.
    fakeEngine.method('posts.thread').mockResolvedValueOnce(threadOf([reply('r1', 'Page one'), reply('r2', 'Page two fresh')]));
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: queryKeys.post.thread('root') });
    });
    expect(fakeEngine.method('posts.thread')).toHaveBeenLastCalledWith('root', 'next');
    expect(screen.getByText('Page two fresh')).toBeTruthy();
  });

  it('reads the whole page when a delta places a reply it does not hold (MARCH-5)', async () => {
    fakeEngine
      .method('posts.thread')
      .mockResolvedValueOnce(threadOf([reply('r1', 'Page one')], {}, true))
      .mockResolvedValueOnce(threadOf([reply('r2', 'Page two')], {
        layout: [
          { id: 'r0', depth: 0, isAuthorThread: false, hiddenReplyCount: 0 },
          { id: 'r2', depth: 0, isAuthorThread: false, hiddenReplyCount: 0 },
        ],
      }))
      .mockResolvedValueOnce(threadOf([reply('r0', 'Page zero'), reply('r1', 'Page one'), reply('r2', 'Page two')]));
    renderThread('root', 'r2');
    await act(async () => {});
    await act(async () => {});

    expect(fakeEngine.method('posts.thread')).toHaveBeenLastCalledWith('root', 'next');
    expect(screen.getByText('Page zero')).toBeTruthy();
    expect(screen.getByText('Page two')).toBeTruthy();
  });

  it('opens engagements on a tab from the counts row', async () => {
    fakeEngine.method('posts.thread').mockResolvedValue(threadOf([]));
    renderThread();
    await act(async () => {});

    expect(screen.queryByTestId('count-reposts')).toBeNull();
    fireEvent.press(screen.getByTestId('count-likes'));
    expect(router.push).toHaveBeenCalledWith({
      pathname: '/post/[id]/engagements',
      params: { id: 'root', kind: 'post', tab: 'likes' },
    });
  });

  it('counts a bare repost as a repost, not a quote, where reposts are quote posts (D-L4a-009)', async () => {
    fakeEngine.method('posts.thread').mockResolvedValue(threadOf([]));
    // The root's one quote post is a bare repost.
    fakeEngine.method('posts.engagementCounts').mockResolvedValue({ likes: 2, reposts: 1, quotes: 0, truncated: false });
    renderThread();
    await act(async () => {});

    expect(fakeEngine.method('posts.engagementCounts')).toHaveBeenCalledWith({ id: 'root', kind: 'post' }, false);
    expect(screen.getByTestId('count-reposts')).toHaveProp('accessibilityLabel', '1 Repost');
    expect(screen.queryByTestId('count-quotes')).toBeNull();
    expect(screen.getByTestId('count-likes')).toHaveProp('accessibilityLabel', '2 Likes');
  });

  it('leaves reposts and quotes out of the counts row until they are told apart (D-L4a-009)', async () => {
    fakeEngine.method('posts.thread').mockResolvedValue(threadOf([]));
    fakeEngine.method('posts.engagementCounts').mockReturnValue(new Promise(() => undefined));
    renderThread();
    await act(async () => {});

    expect(screen.queryByTestId('count-quotes')).toBeNull();
    expect(screen.queryByTestId('count-reposts')).toBeNull();
    expect(screen.getByTestId('count-likes')).toBeTruthy();
  });

  it('splits the quote list again when a refresh moves its count (D-L4a-009)', async () => {
    fakeEngine.method('posts.thread').mockResolvedValue(threadOf([]));
    fakeEngine.method('posts.engagementCounts').mockResolvedValue({ likes: 2, reposts: 0, quotes: 1, truncated: false });
    renderThread();
    await act(async () => {});
    expect(screen.getByTestId('count-quotes')).toHaveProp('accessibilityLabel', '1 Quote');
    // The repost control's label says what the row says (D-L4a-009).
    expect(screen.getByTestId('repost-btn-root')).toHaveAccessibleName('Repost or quote, 0 reposts, 1 quote');

    // Someone quoted the post with text since.
    const quoted = { ...root, stats: { ...root.stats, quotes: 2 } };
    fakeEngine.method('posts.thread').mockResolvedValue(threadOf([], { focus: quoted }));
    fakeEngine.method('posts.engagementCounts').mockResolvedValue({ likes: 2, reposts: 0, quotes: 2, truncated: false });
    await act(async () => screen.getByTestId('thread-list').props.refreshControl.props.onRefresh());
    await act(async () => {});

    // Past the engine's cached split, once.
    expect(fakeEngine.method('posts.engagementCounts')).toHaveBeenLastCalledWith({ id: 'root', kind: 'post' }, true);
    expect(fakeEngine.method('posts.engagementCounts')).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('count-quotes')).toHaveProp('accessibilityLabel', '2 Quotes');
    expect(screen.queryByTestId('count-reposts')).toBeNull();
    expect(screen.getByTestId('repost-btn-root')).toHaveAccessibleName('Repost or quote, 0 reposts, 2 quotes');
  });

  it('splits the quote list afresh through a retry when a refresh moves its count (D-L4a-009)', async () => {
    withProductionRetry();
    try {
      fakeEngine.method('posts.thread').mockResolvedValue(threadOf([]));
      const counts = fakeEngine.method('posts.engagementCounts');
      counts.mockResolvedValue({ likes: 2, reposts: 0, quotes: 1, truncated: false });
      renderThread();
      await act(async () => {});
      expect(counts.mock.calls).toEqual([[{ id: 'root', kind: 'post' }, false]]);

      // Someone quoted the post since; the re-split's first read fails, and TanStack's retry must read afresh too.
      jest.useFakeTimers();
      const quoted = { ...root, stats: { ...root.stats, quotes: 2 } };
      fakeEngine.method('posts.thread').mockResolvedValue(threadOf([], { focus: quoted }));
      counts.mockRejectedValueOnce(Object.assign(new Error('down'), { code: 'TIMEOUT' }));
      counts.mockResolvedValue({ likes: 2, reposts: 0, quotes: 2, truncated: false });
      await act(async () => {
        screen.getByTestId('thread-list').props.refreshControl.props.onRefresh();
      });
      await waitOutRetry();
      expect(counts.mock.calls.slice(1)).toEqual([
        [{ id: 'root', kind: 'post' }, true],
        [{ id: 'root', kind: 'post' }, true],
      ]);
      expect(screen.getByTestId('count-quotes')).toHaveProp('accessibilityLabel', '2 Quotes');

      // Settled, later reads use the engine's cached split again.
      await act(async () => {
        await queryClient.refetchQueries({ queryKey: queryKeys.post.engagementCounts('root') });
      });
      expect(counts).toHaveBeenLastCalledWith({ id: 'root', kind: 'post' }, false);
    } finally {
      withoutRetry();
    }
  });

  it("falls back to the post's own counts when the split cannot be read (D-L4a-009)", async () => {
    fakeEngine.method('posts.thread').mockResolvedValue(threadOf([]));
    fakeEngine.method('posts.engagementCounts').mockRejectedValue(new Error('Request timed out'));
    renderThread();
    await act(async () => {});

    // Still a way into the engagements screen, which splits the list again.
    expect(screen.getByTestId('count-quotes')).toHaveProp('accessibilityLabel', '1 Quote');
    expect(screen.getByTestId('count-likes')).toHaveProp('accessibilityLabel', '2 Likes');
  });
});
