import type { SessionDTO } from '@engine/api';
import { notifyManager, QueryClientProvider } from '@tanstack/react-query';
import { act, screen } from '@testing-library/react-native';
import { Stack } from 'expo-router';
import { renderRouter } from 'expo-router/testing-library';

import { useSessionStore } from '~/data/session';
import { fakeEngine } from '~/data/testing/fake-engine';
import { queryClient } from '~/state/query-client';
import { AUTHORS, fixturePost } from '~/ui/post/fixtures';
import { largeTitleScrollView } from '~/ui/testing/large-title';

import { BookmarksScreen } from './BookmarksScreen';

jest.mock('~/engine', () => jest.requireActual('~/data/testing/fake-engine').engineModule);

jest.mock('@shopify/flash-list/dist/recyclerview/utils/measureLayout', () => {
  const layout = { x: 0, y: 0, width: 400, height: 900 };
  return {
    ...jest.requireActual('@shopify/flash-list/dist/recyclerview/utils/measureLayout'),
    measureParentSize: () => layout,
    measureFirstChildLayout: () => layout,
    measureItemLayout: () => ({ x: 0, y: 0, width: 400, height: 100 }),
  };
});

const viewer: SessionDTO = {
  identityId: AUTHORS.alice.id,
  network: 'devnet',
  username: 'alice',
  credits: 1n,
  hasEncryptionKey: true,
  method: 'key',
};

const bookmarks = () => fakeEngine.method('engage.bookmarks');

function Layout() {
  return (
    <QueryClientProvider client={queryClient}>
      <Stack />
    </QueryClientProvider>
  );
}

async function renderScreen() {
  renderRouter({ _layout: Layout, index: BookmarksScreen }, { initialUrl: '/' });
  await act(async () => {});
}

beforeAll(() => {
  notifyManager.setScheduler((callback) => callback());
  queryClient.setDefaultOptions({ queries: { ...queryClient.getDefaultOptions().queries, retry: false } });
});
afterEach(() => queryClient.clear());

beforeEach(() => {
  jest.clearAllMocks();
  fakeEngine.reset();
  queryClient.clear();
  useSessionStore.setState({ status: 'signed-out', session: null, accounts: [] });
});

describe('Bookmarks', () => {
  it('says bookmarks are public above the saved posts, keeping the list first in the screen', async () => {
    useSessionStore.setState({ status: 'signed-in', session: viewer, accounts: [] });
    const post = fixturePost({ id: 'saved', content: 'worth keeping' });
    bookmarks().mockResolvedValue({ items: [{ ...post, viewer: { ...post.viewer, bookmarked: true } }], cursor: null, hasMore: false });
    await renderScreen();

    expect(screen.getByText('worth keeping')).toBeTruthy();
    expect(screen.getByTestId('bookmarks-public-note')).toHaveTextContent('Visible to everyone');
    expect(largeTitleScrollView(screen.UNSAFE_root)?.props.testID).toBe('bookmarks-list');
  });

  it('says it with no bookmarks yet too', async () => {
    useSessionStore.setState({ status: 'signed-in', session: viewer, accounts: [] });
    bookmarks().mockResolvedValue({ items: [], cursor: null, hasMore: false });
    await renderScreen();

    expect(screen.getByTestId('bookmarks-empty')).toBeTruthy();
    expect(screen.getByTestId('bookmarks-public-note')).toBeTruthy();
  });

  it('leaves it out for a signed-out visitor', async () => {
    await renderScreen();

    expect(screen.getByTestId('bookmarks-signed-out')).toBeTruthy();
    expect(screen.queryByTestId('bookmarks-public-note')).toBeNull();
    expect(bookmarks()).not.toHaveBeenCalled();
  });
});
