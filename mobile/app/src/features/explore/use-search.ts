import type { TagDTO, UserSummaryDTO } from '@engine/api';
import { useEffect, useState } from 'react';

import { queryKeys } from '~/data/keys';
import { fetchEngineQuery, useEngineQuery, type EngineRemote } from '~/data/queries';
import { appendLog, errorMessage } from '~/engine/logs';

import { readFollowStatus, withFollowStatus } from './FollowableUserRow';
import { tagFromParam } from './tags';

/** People, and the engine's tag search, wait for 3 characters, as web's search does. */
export const SEARCH_MIN_LENGTH = 3;
/** PRD EXPL-05: searches run after 300 ms without typing. */
export const SEARCH_DEBOUNCE_MS = 300;
/** A pasted identity id (base58, 43–44 characters). */
const IDENTITY_ID = /^[1-9A-HJ-NP-Za-km-z]{43,44}$/;

export type SearchKind = 'people' | 'hashtags' | 'posts';

export const SEARCH_KINDS: readonly SearchKind[] = ['people', 'hashtags', 'posts'];

export const SEARCH_TITLES: Record<SearchKind, string> = {
  people: 'People',
  hashtags: 'Hashtags',
  posts: 'Recent posts',
};

export function isSearchKind(value: string | undefined): value is SearchKind {
  return SEARCH_KINDS.includes(value as SearchKind);
}

/** `value`, once it has stopped changing for `ms`. */
export function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

/**
 * People by DPNS name prefix (an exact name resolves too, in the engine),
 * plus the identity itself when the query is a pasted identity id, with the
 * viewer's follow of each. A failed name search rejects; a failed id lookup
 * rejects only when the name search found no one, so a failure never reads
 * as "No results".
 */
async function searchPeople(api: EngineRemote, q: string): Promise<UserSummaryDTO[]> {
  const [byName, byId] = await Promise.all([
    api.explore.searchUsers(q),
    IDENTITY_ID.test(q) ? findById(api, q) : { users: [] },
  ]);
  if ('error' in byId && byName.length === 0) throw byId.error;
  const users = [...byId.users, ...byName.filter((user) => !byId.users.some((found) => found.id === user.id))];
  const status = await readFollowStatus(api, users.map((user) => user.id));
  return users.map((user) => withFollowStatus(user, status));
}

/**
 * The identity a pasted id names. `profiles.batch` answers for any id, so a
 * row with no name, profile name or bio (a mistyped id, or an identity with
 * nothing to show) is left out. A failed read finds no one, with its error:
 * one that rejects, or a row whose name or profile read failed
 * (`resolved: false`) with nothing to show, which `profiles.batch` answers
 * rather than rejecting.
 */
async function findById(api: EngineRemote, id: string): Promise<{ users: UserSummaryDTO[]; error?: unknown }> {
  try {
    const rows = await api.profiles.batch([id]);
    const users = rows.filter((user) => user.username !== null || user.bio || user.displayName !== `User ${id.slice(-6)}`);
    if (users.length === 0 && rows.some((user) => !user.resolved)) {
      appendLog('warn', 'host', 'Identity lookup failed: its name or profile could not be read');
      return { users, error: Object.assign(new Error('Identity lookup failed'), { code: 'UNAVAILABLE' }) };
    }
    return { users };
  } catch (error) {
    appendLog('warn', 'host', `Identity lookup failed: ${errorMessage(error)}`);
    return { users: [], error };
  }
}

/** The tag search matches storage forms, so `$DASH` looks for `dash` (and finds `dash_cashtag`). */
const tagNeedle = (q: string) => q.replace(/^\$/, '');

/**
 * Tags for a query: the engine's search from 3 characters, the trending tags
 * below that. A `$TICKER` query also looks up its own storage form
 * (`dash_cashtag`), first: the ticker alone only finds the cashtag while it's
 * trending, since the engine's exact lookup would count `#dash`.
 */
async function searchTags(api: EngineRemote, q: string): Promise<TagDTO[]> {
  const needle = tagNeedle(q);
  const found = needle.length >= SEARCH_MIN_LENGTH ? api.explore.searchHashtags(needle) : searchTrendingTags(needle);
  const cashtag = q.startsWith('$') ? tagFromParam(q).storage : '';
  if (!cashtag) return found;
  const [exact, rest] = await Promise.all([api.explore.searchHashtags(cashtag), found]);
  return [...exact, ...rest.filter((tag) => !exact.some((hit) => hit.tag === tag.tag))];
}

/**
 * Tags for a 1–2 character query, which the engine's search doesn't serve
 * (PRD EXPL-05): the all-time trending tags (Explore's cached list on v2)
 * whose name contains it.
 */
async function searchTrendingTags(needle: string): Promise<TagDTO[]> {
  const text = needle.replace(/^#/, '').toLowerCase();
  const trending = await fetchEngineQuery(queryKeys.explore.trending('all'), (api) => api.explore.trending({ window: 'all' }), {
    persist: true,
  });
  return trending.filter((tag) => tag.display.slice(1).toLowerCase().includes(text));
}

/**
 * The three searches for a (settled) query, or just `only`: people from 3
 * characters; hashtags and posts from 1 (shorter tag queries match the
 * trending tags; posts are a substring of the newest 100, PD-10).
 */
export function useSearch(query: string, only?: SearchKind) {
  const q = query.trim();
  // People are found by name: `@alice` searches `alice`, as on web.
  const name = q.replace(/^@/, '');
  const wanted = (kind: SearchKind) => only === undefined || only === kind;
  const enabled = {
    people: wanted('people') && name.length >= SEARCH_MIN_LENGTH,
    hashtags: wanted('hashtags') && tagNeedle(q).replace(/^#/, '').length > 0,
    posts: wanted('posts') && q.length > 0,
  };
  // Its own key: the DM picker caches the same search without follow status.
  const people = useEngineQuery([...queryKeys.explore.search('users', name), 'withFollowStatus'], (api) => searchPeople(api, name), {
    enabled: enabled.people,
  });
  const hashtags = useEngineQuery(queryKeys.explore.search('hashtags', q), (api) => searchTags(api, q), {
    enabled: enabled.hashtags,
  });
  const posts = useEngineQuery(queryKeys.explore.search('posts', q), (api) => api.explore.searchPosts(q), {
    enabled: enabled.posts,
  });
  return { q, enabled, people, hashtags, posts };
}
