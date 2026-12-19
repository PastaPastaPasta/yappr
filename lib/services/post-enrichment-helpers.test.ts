import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Post } from '../types';
import { authorName } from '../author-name';

const { loadIdentityBatch } = vi.hoisted(() => ({ loadIdentityBatch: vi.fn() }));
vi.mock('./identity-batch', () => ({ loadIdentityBatch }));

import { resolvePostAuthor } from './post-enrichment-helpers';

const AUTHOR_ID = '7FfS68UTzjAiTNdRQhHEEZMNX2NThoj28chdPLecbMLU';

function makePost(): Post {
  return {
    id: 'post-1',
    author: {
      id: AUTHOR_ID,
      username: '',
      displayName: 'Unknown User',
      avatar: '',
      followers: 0,
      following: 0,
      joinedAt: new Date(0),
    },
    content: 'hello',
    createdAt: new Date(1),
    likes: 0,
    reposts: 0,
    replies: 0,
    quotes: 0,
    views: 0,
  };
}

beforeEach(() => {
  loadIdentityBatch.mockReset();
});

describe('resolvePostAuthor', () => {
  it('resolves DPNS username for an author without a profile document', async () => {
    loadIdentityBatch.mockResolvedValueOnce({
      usernames: new Map([[AUTHOR_ID, 'pasta.dash']]),
      profiles: [],
      avatars: new Map([[AUTHOR_ID, 'https://example.com/default.svg']]),
    });

    const post = makePost();
    await resolvePostAuthor(post);

    expect(post.author.username).toBe('pasta.dash');
    expect(post.author.hasDpns).toBe(true);
    expect(post.author.avatar).toBe('https://example.com/default.svg');
    expect(authorName(post.author)).toBe('pasta');
  });

  it('resolves DPNS root for an author with an avatar-only profile lacking displayName', async () => {
    loadIdentityBatch.mockResolvedValueOnce({
      usernames: new Map([[AUTHOR_ID, 'pasta.dash']]),
      profiles: [{ $ownerId: AUTHOR_ID, displayName: '', avatar: 'https://example.com/pasta.jpg' }],
      avatars: new Map([[AUTHOR_ID, 'https://example.com/pasta.jpg']]),
    });

    const post = makePost();
    await resolvePostAuthor(post);

    expect(post.author.username).toBe('pasta.dash');
    expect(post.author.hasDpns).toBe(true);
    expect(post.author.avatar).toBe('https://example.com/pasta.jpg');
    expect(authorName(post.author)).toBe('pasta');
  });

  it('keeps an explicitly set profile displayName', async () => {
    loadIdentityBatch.mockResolvedValueOnce({
      usernames: new Map([[AUTHOR_ID, 'pasta.dash']]),
      profiles: [{ $ownerId: AUTHOR_ID, displayName: 'Pasta', bio: 'hi' }],
      avatars: new Map([[AUTHOR_ID, 'https://example.com/pasta.jpg']]),
    });

    const post = makePost();
    await resolvePostAuthor(post);

    expect(post.author.displayName).toBe('Pasta');
    expect(post.author.bio).toBe('hi');
    expect(post.author.hasDpns).toBe(true);
    expect(authorName(post.author)).toBe('Pasta');
  });
});
