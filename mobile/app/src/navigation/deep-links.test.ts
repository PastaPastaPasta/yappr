import { FALLBACK_ROUTE, resolveLink, toAppRoute, yapprPostLink, type LinkOptions } from './deep-links';

const X = '4EfA9Jrvv3nnCFdSf7fad59851iiTRZ6Wcu6YVJ4iSeF';
const Y = 'GWRSAVFMjXx8HpQFaNJMqBV7MBgMK4br5UESsB4S31Ec';
const CONVO = '8bGeMG2wFqjJ4V';

/** A release testnet build handling a warm link (the app is already open). */
const release: LinkOptions = { initial: false, webBasePath: '', allowAppRoutes: false };
const cold: LinkOptions = { ...release, initial: true };
const devnet: LinkOptions = { ...release, webBasePath: '/devnet' };
const dev: LinkOptions = { ...release, allowAppRoutes: true };

describe('toAppRoute: web links', () => {
  it.each([
    [`https://yap.pr/post?id=${X}&reply=${Y}`, `/post/${X}?reply=${Y}`],
    [`https://yap.pr/post?id=${X}`, `/post/${X}`],
    [`https://yap.pr/user?id=${X}`, `/user/${X}`],
    ['https://yap.pr/hashtag?tag=dash', '/hashtag/dash'],
    ['https://yap.pr/hashtag?tag=DASH', '/hashtag/dash'],
    ['https://yap.pr/hashtag?tag=%24DASH', '/hashtag/%24dash'],
    [`https://yap.pr/followers?id=${X}`, `/user/${X}/followers`],
    [`https://yap.pr/following?id=${X}`, `/user/${X}/following`],
    [`https://yap.pr/messages?startConversation=${X}`, `/messages/new?with=${X}`],
    [`https://yap.pr/post/engagements?id=${X}&kind=reply`, `/post/${X}/engagements?kind=reply`],
    [`yappr://post?id=${X}`, `/post/${X}`],
    [`yappr-beta://user/?id=${X}`, `/user/${X}`],
    ['https://yap.pr/', '/'],
    ['https://yap.pr/feed', '/'],
    ['yappr://explore', '/explore'],
    ['yappr://notifications', '/notifications'],
    ['yappr://messages', '/messages'],
    ['https://yap.pr/login', '/sign-in'],
    ['https://yap.pr/search?q=hello%20world', '/explore/search?q=hello%20world'],
    [`https://yap.pr/mentions?user=${X}`, `/user/${X}?tab=mentions`],
    ['https://yap.pr/settings?section=privacy', '/settings/privacy'],
    ['https://yap.pr/settings?section=messages', '/settings/messages'],
    ['https://yap.pr/settings?section=wallet', '/settings'],
  ])('%s → %s', (url, route) => {
    expect(toAppRoute(url, release)).toBe(route);
  });

  it.each([
    ['https://yap.pr/post?id=not-an-id'],
    ['https://yap.pr/post'],
    [`https://yap.pr/post?id=${X}0`],
    [`https://yap.pr/post/engagements?id=${X}&kind=evil`],
    ['https://yap.pr/hashtag?tag=a%2Fb'],
    ['https://yap.pr/hashtag?tag=%E0%A4%A'],
    ['https://yap.pr/hashtag?tag=caf%C3%A9'],
    ['https://yap.pr/user?id=%2E%2E%2Fsettings'],
    ['https://yap.pr/store/view?id=1'],
    ['https://yap.pr/terms'],
  ])('rejects %s', (url) => {
    expect(toAppRoute(url, release)).toBe(FALLBACK_ROUTE);
  });

  it('drops a reply id that is not an id', () => {
    expect(toAppRoute(`yappr://post?id=${X}&reply=nope`, release)).toBe(`/post/${X}`);
  });
});

describe('toAppRoute: path-form detail links', () => {
  it.each([
    [`yappr://post/${X}`, `/post/${X}`],
    [`yappr://post/${X}?reply=${Y}&utm=x`, `/post/${X}?reply=${Y}`],
    [`yappr://post/${X}/engagements?kind=post`, `/post/${X}/engagements?kind=post`],
    [`yappr://user/${X}`, `/user/${X}`],
    [`yappr://user/${X}?tab=mentions`, `/user/${X}?tab=mentions`],
    [`yappr://user/${X}/followers`, `/user/${X}/followers`],
    ['yappr://hashtag/Dash', '/hashtag/dash'],
    [`yappr://messages/${CONVO}`, `/messages/${CONVO}`],
  ])('%s → %s', (url, route) => {
    expect(toAppRoute(url, release)).toBe(route);
  });

  it.each([
    ['yappr:///post/not-an-id'],
    [`yappr://post/${X}/likes`],
    [`yappr://user/${X}/settings`],
    ['yappr://hashtag/a.b'],
    ['yappr://messages/0OIl'],
    [`yappr://messages/${CONVO}/info`],
  ])('rejects %s', (url) => {
    expect(toAppRoute(url, release)).toBe(FALLBACK_ROUTE);
  });
});

describe('toAppRoute: other app routes', () => {
  const sensitive = [
    'https://yap.pr/sign-in/key?wif=abc',
    'yappr://sign-in',
    'yappr://compose?mode=post&text=hi',
    'yappr://lockdown',
    'yappr://terms-gate',
    'yappr://settings/app-lock',
    'yappr://settings/accounts',
    `yappr://media?postId=${X}&index=0`,
    `yappr://block/${X}`,
    `yappr://report/${X}?kind=post`,
    `yappr://report/${X}?kind=profile`,
  ];

  it.each([...sensitive, 'yappr-dev:///__gallery', 'yappr://settings/privacy', 'yappr://messages/new'])(
    'release builds refuse %s',
    (url) => {
      expect(toAppRoute(url, release)).toBe(FALLBACK_ROUTE);
    },
  );

  it.each(sensitive)('dev builds still refuse %s', (url) => {
    expect(toAppRoute(url, dev)).toBe(FALLBACK_ROUTE);
  });

  it.each([
    ['yappr-dev:///__gallery', '/__gallery'],
    ['yappr-dev:///settings/appearance', '/settings/appearance'],
  ])('dev builds pass %s through', (url, route) => {
    expect(toAppRoute(url, dev)).toBe(route);
  });

  it("sends the dev client's launch link home", () => {
    const url = 'exp+yappr://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A8091';
    expect(toAppRoute(url, { ...dev, initial: true })).toBe(FALLBACK_ROUTE);
  });
});

describe('toAppRoute: cold vs warm links', () => {
  it('pins detail screens to Home for the launch link only', () => {
    expect(toAppRoute(`yappr://post?id=${X}`, cold)).toBe(`/(home)/post/${X}`);
    expect(toAppRoute(`yappr://user/${X}/followers`, cold)).toBe(`/(home)/user/${X}/followers`);
    // The store's screens live in every tab's stack too (D-970).
    expect(toAppRoute(`https://yap.pr/store/view?id=${X}`, cold)).toBe(`/(home)/store/${X}`);
    expect(toAppRoute('https://yap.pr/orders', cold)).toBe('/(home)/orders');
    expect(toAppRoute('yappr://cart', cold)).toBe('/(home)/cart');
    expect(toAppRoute(`yappr://post?id=${X}`, release)).toBe(`/post/${X}`);
  });

  it('pins notification settings to Profile for the launch link only', () => {
    const url = 'https://yap.pr/settings?section=notifications';
    expect(toAppRoute(url, cold)).toBe('/(profile)/settings/notifications');
    expect(toAppRoute(url, release)).toBe('/settings/notifications');
    expect(toAppRoute('https://yap.pr/settings?section=privacy', cold)).toBe('/settings/privacy');
  });

  it('opens username registration natively, pinned to Profile for the launch link', () => {
    expect(toAppRoute('https://yap.pr/dpns/register', release)).toBe('/settings/username');
    expect(toAppRoute('yappr://dpns/register', cold)).toBe('/(profile)/settings/username');
  });

  it('pins message settings to Profile for a dev launch link, as Settings opens it there', () => {
    expect(toAppRoute('yappr-dev:///settings/messages', { ...dev, initial: true })).toBe('/(profile)/settings/messages');
    expect(toAppRoute('yappr-dev:///settings/messages', dev)).toBe('/settings/messages');
    // The old Messages-tab route is gone: not a conversation id either.
    expect(resolveLink('yappr://messages/settings', release).kind).toBe('unsupported');
  });

  it('leaves tab roots and conversations alone', () => {
    expect(toAppRoute('yappr://explore', cold)).toBe('/explore');
    expect(toAppRoute(`yappr://messages/${CONVO}`, cold)).toBe(`/messages/${CONVO}`);
  });
});

describe('toAppRoute: web base paths', () => {
  it('devnet builds claim /devnet', () => {
    expect(toAppRoute(`https://yap.pr/devnet/post?id=${X}`, devnet)).toBe(`/post/${X}`);
    expect(toAppRoute('https://yap.pr/devnet', devnet)).toBe('/');
    // Scheme links carry no prefix.
    expect(toAppRoute(`yappr-dev://post?id=${X}`, devnet)).toBe(`/post/${X}`);
  });

  it("refuses another deployment's links", () => {
    expect(toAppRoute(`https://yap.pr/testing/post?id=${X}`, devnet)).toBe(FALLBACK_ROUTE);
    expect(toAppRoute(`https://yap.pr/devnet/post?id=${X}`, release)).toBe(FALLBACK_ROUTE);
    expect(toAppRoute(`https://yap.pr/testing/user?id=${X}`, release)).toBe(FALLBACK_ROUTE);
  });
});

describe('resolveLink: what a link does beyond its route (SR-13, PRD NET-11)', () => {
  const signedIn: LinkOptions = { ...release, viewerId: X };

  it.each([
    ['yappr://terms', 'https://yap.pr/terms'],
    ['yappr://about/team', 'https://yap.pr/about/team'],
    ['yappr://embed?post=1', 'https://yap.pr/embed?post=1'],
  ])('opens the web-only page %s in the in-app browser', (url, page) => {
    expect(resolveLink(url, release)).toEqual({ kind: 'browser', url: page });
  });

  it("opens web-only pages on this build's own deployment", () => {
    expect(resolveLink('yappr-dev://terms', devnet)).toEqual({ kind: 'browser', url: 'https://yap.pr/devnet/terms' });
  });

  it('opens blogs natively, from the web addresses `getBlogUrl` and `getBlogPostUrl` write', () => {
    expect(resolveLink('https://yap.pr/devnet/blog', devnet)).toEqual({ kind: 'route', route: '/blogs' });
    expect(resolveLink('https://yap.pr/blog?view=posts', release)).toEqual({ kind: 'route', route: '/blogs?view=posts' });
    expect(resolveLink(`https://yap.pr/blog?blog=${X}`, release)).toEqual({ kind: 'route', route: `/blog/${X}` });
    expect(resolveLink(`yappr://blog?blog=${X}&post=field-notes-2`, release)).toEqual({ kind: 'route', route: `/blog/${X}/post/field-notes-2` });
    expect(resolveLink(`https://yap.pr/blog?blog=${X}&post=..%2Fsettings`, release)).toEqual({ kind: 'unsupported', url: `https://yap.pr/blog?blog=${X}&post=..%2Fsettings` });
    expect(resolveLink('https://yap.pr/blog?blog=bad', release)).toEqual({ kind: 'unsupported', url: 'https://yap.pr/blog?blog=bad' });
  });

  it.each([
    ['yappr://does-not-exist', 'https://yap.pr/does-not-exist'],
    ['yappr://post?id=bad', 'https://yap.pr/post?id=bad'],
    ['yappr-dev:///__gallery', 'https://yap.pr/__gallery'],
  ])('sends the unknown link %s home with "Open in browser"', (url, page) => {
    expect(resolveLink(url, release)).toEqual({ kind: 'unsupported', url: page });
  });

  it("offers another deployment's link at its own address", () => {
    expect(resolveLink(`https://yap.pr/testing/post?id=${X}`, devnet)).toEqual({
      kind: 'unsupported',
      url: `https://yap.pr/testing/post?id=${X}`,
    });
  });

  it('never points the browser anywhere but yap.pr', () => {
    for (const url of ['yappr://%2F%2Fevil.example', 'yappr://a/../../x', 'yappr://x@evil.example/y']) {
      const target = resolveLink(url, release);
      expect(target.kind === 'browser' || target.kind === 'unsupported' ? target.url : '').toMatch(/^https:\/\/yap\.pr\//);
    }
  });

  it('ignores /login while signed in, and opens sign-in when signed out', () => {
    expect(resolveLink('yappr://login', signedIn)).toEqual({ kind: 'ignore' });
    expect(resolveLink('yappr://login', release)).toEqual({ kind: 'route', route: '/sign-in' });
  });

  it("opens the viewer's own profile on the Profile tab, and edit=true opens Edit profile", () => {
    expect(toAppRoute(`yappr://user?id=${X}`, signedIn)).toBe('/profile');
    expect(toAppRoute(`yappr://user?id=${X}&edit=true`, signedIn)).toBe('/profile/edit');
    // Someone else's profile ignores edit=true.
    expect(toAppRoute(`yappr://user?id=${Y}&edit=true`, signedIn)).toBe(`/user/${Y}`);
    expect(toAppRoute(`yappr://user?id=${X}&edit=true`, release)).toBe(`/user/${X}`);
  });

  it('defaults a missing followers/following id to the viewer', () => {
    expect(toAppRoute('yappr://followers', signedIn)).toBe(`/user/${X}/followers`);
    expect(toAppRoute('yappr://following', signedIn)).toBe(`/user/${X}/following`);
    expect(resolveLink('yappr://followers', release).kind).toBe('unsupported');
    expect(resolveLink('yappr://followers?id=bad', signedIn).kind).toBe('unsupported');
  });
});

describe('yapprPostLink: post links in post text', () => {
  it.each([
    [`https://yap.pr/post?id=${X}`, '', { id: X, route: `/post/${X}` }],
    [`https://www.yap.pr/post/?id=${X}`, '', { id: X, route: `/post/${X}` }],
    [`http://YAP.PR/post/${X}`, '', { id: X, route: `/post/${X}` }],
    [`https://yap.pr/post?id=${X}&reply=${Y}`, '', { id: X, route: `/post/${X}?reply=${Y}` }],
    [`https://yap.pr/devnet/post?id=${X}`, '/devnet', { id: X, route: `/post/${X}` }],
    [`https://yap.pr/post?id=${X}`, '/devnet', { id: X, route: `/post/${X}` }],
  ])('%s (prefix %j) → %j', (url, webBasePath, link) => {
    expect(yapprPostLink(url, webBasePath)).toEqual(link);
  });

  it.each([
    [`https://yap.pr/testing/post?id=${X}`, ''],
    [`https://yap.pr/devnet/post?id=${X}`, ''],
    [`https://yap.pr/staging/post?id=${X}`, '/devnet'],
    [`https://yap.pr/post?id=bad`, ''],
    [`https://yap.pr/post/engagements?id=${X}`, ''],
    [`https://yap.pr/user?id=${X}`, ''],
    [`https://yap.pr.evil.example/post?id=${X}`, ''],
    [`https://yap.pr@evil.example/post?id=${X}`, ''],
    [`https://evil.example/post?id=${X}`, ''],
    [`yappr://post?id=${X}`, ''],
  ])('%s (prefix %j) → null', (url, webBasePath) => {
    expect(yapprPostLink(url, webBasePath)).toBeNull();
  });
});
