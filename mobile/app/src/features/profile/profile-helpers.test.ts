import type { PostDTO, ProfileDTO, UserSummaryDTO } from '@engine/api';

import { filterBookmarks, stillBookmarked } from './bookmarks-filter';
import { filterUsers, isSearching } from './connections-search';
import {
  avatarChoiceOf,
  avatarDtoOf,
  formFromProfile,
  isFormDirty,
  isMediaUrl,
  normalizeWebsite,
  partialSaveFailure,
  patchOf,
  randomSeed,
  validateForm,
} from './edit-profile-form';
import {
  initialTab,
  joinedLabel,
  looksLikeIdentityId,
  looksLikeName,
  profileTabs,
  profileWebUrl,
  socialLinkUrl,
  socialPlatformLabel,
  websiteLabel,
  websiteUrl,
} from './profile-format';
import { FALLBACK_SOCIAL_LINK_LIMITS } from './social-links';

const ID = 'as7CNcWaqWqJND2pxfnKjc6da6AhWVpsXGR92yraATc';

const profile = (overrides: Partial<ProfileDTO> = {}): ProfileDTO => ({
  id: ID,
  username: 'jana',
  usernames: ['jana'],
  displayName: 'Jana Abara',
  avatar: { uri: null, dicebear: { style: 'thumbs', seed: ID } },
  hasProfile: true,
  stats: { posts: 3, followers: 3, following: 7 },
  ...overrides,
});

const DEV_LIMITS = {
  profileLimits: { displayName: 25, bio: 140 },
  dashpayProfile: true,
  socialLinkLimits: FALLBACK_SOCIAL_LINK_LIMITS,
};
const V2_LIMITS = {
  profileLimits: { displayName: 50, bio: 160 },
  dashpayProfile: false,
  socialLinkLimits: FALLBACK_SOCIAL_LINK_LIMITS,
};

describe('profile-format', () => {
  it('says when the user joined', () => {
    expect(joinedLabel(new Date(2026, 8, 14))).toBe('Joined Sep 2026');
    expect(joinedLabel(undefined)).toBe('Joined recently');
    expect(joinedLabel('not a date')).toBe('Joined recently');
  });

  it('links websites over http(s) only, and shows them without the scheme', () => {
    expect(websiteUrl('bob.dev')).toBe('https://bob.dev');
    expect(websiteUrl('http://bob.dev/a')).toBe('http://bob.dev/a');
    expect(websiteUrl('javascript:alert(1)')).toBeNull();
    expect(websiteUrl('  ')).toBeNull();
    expect(websiteLabel('https://www.bob.dev/')).toBe('bob.dev');
  });

  it('names social platforms as web does and links only http(s) pages', () => {
    expect(socialPlatformLabel('twitter')).toBe('Twitter/X');
    expect(socialPlatformLabel('github')).toBe('GitHub');
    expect(socialPlatformLabel('myspace')).toBe('myspace');
    expect(socialPlatformLabel('constructor')).toBe('constructor');
    expect(socialLinkUrl('github', '@jana')).toBe('https://github.com/jana');
    expect(socialLinkUrl('mastodon', '@jana@mastodon.social')).toBe('https://mastodon.social/@jana');
    expect(socialLinkUrl('other', 'https://jana.dev/links')).toBe('https://jana.dev/links');
    expect(socialLinkUrl('other', 'javascript:alert(1)')).toBeNull();
    expect(socialLinkUrl('email', 'jana@example.com')).toBeNull();
    expect(socialLinkUrl('discord', 'jana#1234')).toBeNull();
    expect(socialLinkUrl('twitter', '   ')).toBeNull();
  });

  it('shares the yap.pr profile link for this variant', () => {
    expect(profileWebUrl(ID)).toBe(`https://yap.pr/devnet/user?id=${ID}`);
  });

  it('offers Top only where likes are ranked, and honours ?tab=', () => {
    expect(profileTabs({ rankings: false }).map((t) => t.label)).toEqual(['Posts', 'Replies', 'Mentions']);
    const tabs = profileTabs({ rankings: true });
    expect(tabs.map((t) => t.label)).toEqual(['Posts', 'Replies', 'Top', 'Mentions']);
    expect(initialTab('mentions', tabs)).toBe('mentions');
    expect(initialTab('top', profileTabs(null))).toBe('posts');
    expect(initialTab(undefined, tabs)).toBe('posts');
  });

  it('tells identity ids from names, and rejects anything else', () => {
    expect(looksLikeIdentityId(ID)).toBe(true);
    expect(looksLikeIdentityId('abc123')).toBe(false);
    expect(looksLikeName('@emil1987')).toBe(true);
    expect(looksLikeName('alice.dash')).toBe(true);
    expect(looksLikeName('a b')).toBe(false);
    expect(looksLikeName('../etc')).toBe(false);
  });
});

describe('edit-profile-form', () => {
  it('starts from the profile; without one, the name is the DPNS label', () => {
    expect(formFromProfile(profile({ bio: 'Hi', pronouns: 'she/her' }), 'thumbs')).toMatchObject({
      displayName: 'Jana Abara',
      bio: 'Hi',
      pronouns: 'she/her',
      avatar: null,
    });
    expect(formFromProfile(profile({ hasProfile: false, displayName: 'jana' }), 'thumbs').displayName).toBe('jana');
    const longLabel = 'a-very-long-dpns-username-over-25-chars';
    const unnamed = formFromProfile(profile({ hasProfile: true, hasDisplayName: false, username: longLabel, displayName: longLabel }), 'thumbs');
    expect(unnamed.displayName).toBe('');
    expect(validateForm(unnamed, DEV_LIMITS)).toEqual({});
    expect(patchOf(unnamed, { ...unnamed, bio: 'Updated bio' }, false)).toEqual({ bio: 'Updated bio' });
  });

  it('reads the default avatar as none, and anything else as a choice', () => {
    expect(avatarChoiceOf({ uri: null, dicebear: { style: 'thumbs', seed: ID } }, ID, 'thumbs')).toBeNull();
    expect(avatarChoiceOf({ uri: null, dicebear: { style: 'bottts', seed: 'x' } }, ID, 'thumbs')).toEqual({
      dicebear: { style: 'bottts', seed: 'x' },
    });
    expect(avatarChoiceOf({ uri: 'https://a/b.png', dicebear: null }, ID, 'thumbs')).toEqual({ uri: 'https://a/b.png' });
    expect(avatarDtoOf(null, ID, 'thumbs')).toEqual({ uri: null, dicebear: { style: 'thumbs', seed: ID } });
  });

  it('validates against the build’s limits', () => {
    const form = formFromProfile(profile(), 'thumbs');
    expect(validateForm(form, DEV_LIMITS)).toEqual({});
    expect(validateForm({ ...form, displayName: 'x'.repeat(26) }, DEV_LIMITS).displayName).toBe('At most 25 characters');
    expect(validateForm({ ...form, displayName: 'x'.repeat(26) }, V2_LIMITS)).toEqual({});
    // v2 requires a name; a blank DashPay name keeps the stored one.
    expect(validateForm({ ...form, displayName: ' ' }, V2_LIMITS).displayName).toBe('Name is required');
    expect(validateForm({ ...form, displayName: ' ' }, DEV_LIMITS)).toEqual({});
    expect(validateForm({ ...form, website: 'http://example.com' }, DEV_LIMITS).website).toBe('Website must start with https://');
    // Compose's copy: no URL schemes named.
    expect(validateForm({ ...form, bannerUri: 'http://x/y.png' }, DEV_LIMITS).bannerUri).toBe("That doesn't look like an image link.");
    expect(validateForm({ ...form, bannerUri: 'ipfs://bafy' }, DEV_LIMITS)).toEqual({});
    // Code points, not UTF-16 units: 25 emoji fit a 25-character name.
    expect(validateForm({ ...form, displayName: '😀'.repeat(25) }, DEV_LIMITS)).toEqual({});
  });

  it('checks the contract’s byte limits, which non-ASCII text reaches before the character limits', () => {
    const form = formFromProfile(profile(), 'thumbs');
    // 97 two-byte letters after `https://`: 105 characters, 202 bytes.
    expect(validateForm({ ...form, website: `https://${'é'.repeat(97)}` }, DEV_LIMITS).website).toBe(
      'Too long. Shorten it and try again.',
    );
    expect(validateForm({ ...form, website: `https://${'é'.repeat(96)}` }, DEV_LIMITS)).toEqual({});
    expect(validateForm({ ...form, pronouns: '😀'.repeat(16) }, DEV_LIMITS).pronouns).toBe('Too long. Shorten it and try again.');
    expect(validateForm({ ...form, pronouns: '😀'.repeat(15) }, DEV_LIMITS)).toEqual({});
    expect(validateForm({ ...form, location: '😀'.repeat(38) }, DEV_LIMITS).location).toBe('Too long. Shorten it and try again.');
    expect(validateForm({ ...form, location: '😀'.repeat(37) }, DEV_LIMITS)).toEqual({});
    // Exactly 150 bytes fits; 151 does not.
    expect(validateForm({ ...form, location: `${'😀'.repeat(37)}é` }, DEV_LIMITS)).toEqual({});
    expect(validateForm({ ...form, location: `${'😀'.repeat(37)}éa` }, DEV_LIMITS).location).toBe('Too long. Shorten it and try again.');
    expect(validateForm({ ...form, bannerUri: `https://x/${'é'.repeat(252)}` }, DEV_LIMITS).bannerUri).toBe(
      'Too long. Shorten it and try again.',
    );
    expect(validateForm({ ...form, bannerUri: `https://x/${'é'.repeat(251)}` }, DEV_LIMITS)).toEqual({});
  });

  it('adds https:// to a website typed without a scheme when it still fits, as web does', () => {
    expect(normalizeWebsite(' bob.dev ')).toBe('https://bob.dev');
    expect(normalizeWebsite('https://bob.dev')).toBe('https://bob.dev');
    expect(normalizeWebsite('HTTPS://bob.dev')).toBe('HTTPS://bob.dev');
    expect(normalizeWebsite('http://bob.dev')).toBe('http://bob.dev');
    expect(normalizeWebsite('   ')).toBe('');
    expect(normalizeWebsite('x'.repeat(192))).toBe(`https://${'x'.repeat(192)}`);
    expect(normalizeWebsite('x'.repeat(193))).toBe('x'.repeat(193));

    const form = formFromProfile(profile(), 'thumbs');
    expect(validateForm({ ...form, website: 'bob.dev' }, DEV_LIMITS)).toEqual({});
    expect(validateForm({ ...form, website: 'bob dev' }, DEV_LIMITS).website).toBe('Website must start with https://');
    expect(validateForm({ ...form, website: 'x'.repeat(193) }, DEV_LIMITS).website).toBe('Website must start with https://');
  });

  it('saves a bare-domain website with https://, and never re-saves one already stored', () => {
    const initial = formFromProfile(profile(), 'thumbs');
    expect(patchOf(initial, { ...initial, website: ' bob.dev ' }, false)).toEqual({ website: 'https://bob.dev' });
    expect(patchOf(initial, { ...initial, website: 'bob.dev' }, true)).toMatchObject({ website: 'https://bob.dev' });
    const stored = formFromProfile(profile({ website: 'https://bob.dev' }), 'thumbs');
    expect(patchOf(stored, { ...stored, website: 'bob.dev' }, false)).toEqual({});
  });

  it('patches only what changed; a first save sends what is filled', () => {
    const initial = formFromProfile(profile({ bio: 'Hi' }), 'thumbs');
    expect(patchOf(initial, initial, false)).toEqual({});
    expect(patchOf(initial, { ...initial, pronouns: ' she/her ', bio: '' }, false)).toEqual({ pronouns: 'she/her', bio: '' });
    expect(patchOf(initial, { ...initial, bannerUri: 'https://x/b.png', nsfw: true }, false)).toEqual({
      bannerUri: 'https://x/b.png',
      nsfw: true,
    });
    expect(patchOf({ ...initial, bannerUri: 'https://x/b.png' }, initial, false)).toEqual({ bannerUri: null });
    const avatar = { dicebear: { style: 'bottts', seed: 'x' } };
    expect(patchOf(initial, { ...initial, avatar }, false)).toEqual({ avatar });
    expect(patchOf(initial, initial, true)).toEqual({ displayName: 'Jana Abara', bio: 'Hi' });
  });

  it('sends the whole links list only when it changed, and an empty one to clear it', () => {
    const links = [{ platform: 'github', handle: 'jana' }];
    const initial = formFromProfile(profile({ socialLinks: links }), 'thumbs');
    expect(initial.socialLinks).toEqual(links);
    expect(patchOf(initial, { ...initial, socialLinks: [{ platform: 'github', handle: 'jana' }] }, false)).toEqual({});
    const more = [...links, { platform: 'twitter', handle: 'jana' }];
    expect(patchOf(initial, { ...initial, socialLinks: more }, false)).toEqual({ socialLinks: more });
    expect(patchOf(initial, { ...initial, socialLinks: [] }, false)).toEqual({ socialLinks: [] });
    const fresh = formFromProfile(profile({ hasProfile: false }), 'thumbs');
    expect(patchOf(fresh, fresh, true)).not.toHaveProperty('socialLinks');
    expect(patchOf(fresh, { ...fresh, socialLinks: links }, true)).toMatchObject({ socialLinks: links });
  });

  it('saves the add row with the list, checks it, and counts only its handle as a change', () => {
    const initial = formFromProfile(profile({ socialLinks: [{ platform: 'github', handle: 'jana' }] }), 'thumbs');
    const typed = { ...initial, linkDraft: { platform: 'twitter', handle: ' jana_films ' } };
    expect(patchOf(initial, typed, false)).toEqual({
      socialLinks: [
        { platform: 'github', handle: 'jana' },
        { platform: 'twitter', handle: 'jana_films' },
      ],
    });
    expect(validateForm(typed, DEV_LIMITS)).toEqual({});
    expect(validateForm({ ...typed, linkDraft: { platform: 'twitter', handle: 'jana films' } }, DEV_LIMITS)).toEqual({
      linkDraft: 'Only letters, numbers, and underscores allowed',
    });
    expect(validateForm({ ...typed, linkDraft: { platform: 'github', handle: 'jana' } }, DEV_LIMITS)).toEqual({
      linkDraft: 'This link is already added',
    });
    expect(isFormDirty(initial, typed)).toBe(true);
    expect(isFormDirty(initial, { ...initial, linkDraft: { platform: 'github', handle: ' ' } })).toBe(false);
    expect(patchOf(initial, { ...initial, linkDraft: { platform: 'github', handle: ' ' } }, false)).toEqual({});
  });

  it('accepts https and ipfs image links', () => {
    expect(isMediaUrl('https://example.com/a.png')).toBe(true);
    expect(isMediaUrl('ipfs://bafy123')).toBe(true);
    expect(isMediaUrl('http://example.com/a.png')).toBe(false);
    expect(isMediaUrl('data:image/png;base64,AA')).toBe(false);
  });

  it('randomizes seeds within the maximum length', () => {
    expect(randomSeed(100, () => 0)).toBe('aaaaaaaaaaaa');
    expect(randomSeed(5)).toMatch(/^[a-z0-9]{5}$/);
  });
});

describe('list filters', () => {
  const user = (id: string, username: string | null, displayName: string): UserSummaryDTO => ({
    id,
    username,
    displayName,
    avatar: { uri: null, dicebear: null },
    resolved: true,
  });
  const users = [user('1', 'emil1987', 'Emil Dubois'), user('2', 'carol9', 'Carol'), user('3', null, 'User abcdef')];

  it('filters followers by username prefix or name, from three characters', () => {
    expect(filterUsers(users, 'em')).toHaveLength(3);
    expect(filterUsers(users, '@emi').map((u) => u.id)).toEqual(['1']);
    expect(filterUsers(users, 'dubois').map((u) => u.id)).toEqual(['1']);
    expect(filterUsers(users, 'abcdef').map((u) => u.id)).toEqual(['3']);
    expect(filterUsers(users, 'zzz')).toEqual([]);
    // The search mode counts the query as the filter does: a leading `@` is not a character.
    expect(isSearching('@em')).toBe(false);
    expect(isSearching(' emi ')).toBe(true);
  });

  it('drops un-bookmarked posts and searches the rest', () => {
    const post = (id: string, content: string, bookmarked?: boolean) =>
      ({
        id,
        content,
        author: users[0],
        viewer: bookmarked === undefined ? undefined : { bookmarked },
      }) as unknown as PostDTO;
    const posts = [post('a', 'Film grain', true), post('b', 'Salt', false), post('c', 'Ceramics')];
    expect(posts.filter(stillBookmarked).map((p) => p.id)).toEqual(['a', 'c']);
    expect(filterBookmarks(posts, 'grain').map((p) => p.id)).toEqual(['a']);
    expect(filterBookmarks(posts, '@emil').map((p) => p.id)).toEqual(['a', 'b', 'c']);
    expect(filterBookmarks(posts, '')).toHaveLength(3);
  });
});

describe('partialSaveFailure (#20)', () => {
  const failed = (done: number, total: number, code = 'NETWORK') => ({
    progress: { done, total },
    error: { code, consensusCode: null, outcome: 'refused', retryable: true, userMessage: '' } as never,
  });

  it('names the fields the second document holds once the first was written', () => {
    const patch = { bio: 'Hi', pronouns: 'she/her', location: 'Lagos', website: 'https://jana.film' };
    expect(partialSaveFailure(failed(1, 2), patch)).toBe("Couldn't save pronouns, location and website. Try again.");
    expect(partialSaveFailure(failed(1, 2), { pronouns: 'she/her' })).toBe("Couldn't save pronouns. Try again.");
    expect(partialSaveFailure(failed(1, 2), { socialLinks: [] })).toBe("Couldn't save links. Try again.");
    expect(partialSaveFailure(failed(1, 2), { bannerUri: null, nsfw: true })).toBe(
      "Couldn't save banner and NSFW setting. Try again.",
    );
    // Only the avatar went second (it lands in either document).
    expect(partialSaveFailure(failed(1, 2), { avatar: { uri: 'https://x.y/a.png' } })).toBe(
      "Couldn't save all of your changes. Try again.",
    );
  });

  it('keeps the write\'s own sentence when nothing saved, for one document, and for credits or YAPP', () => {
    expect(partialSaveFailure(failed(0, 2), { pronouns: 'x' })).toBeNull();
    expect(partialSaveFailure(failed(0, 1), { pronouns: 'x' })).toBeNull();
    expect(partialSaveFailure({ progress: null, error: null }, { pronouns: 'x' })).toBeNull();
    expect(partialSaveFailure(failed(1, 2, 'INSUFFICIENT_CREDITS'), { pronouns: 'x' })).toBeNull();
  });
});
