import * as web from '@/lib/social-link-validation';

import { SOCIAL_PLATFORMS } from './profile-format';
import {
  FALLBACK_SOCIAL_LINK_LIMITS,
  handleMaxLength,
  maxSocialLinks,
  sameSocialLinks,
  socialLinkProblem,
  validateSocialHandle,
} from './social-links';

const LIMITS = FALLBACK_SOCIAL_LINK_LIMITS;
const NPUB = `npub1${'a'.repeat(58)}`;

const HANDLES = [
  '',
  'jana',
  '@jana',
  'jana_doe',
  'jana-doe',
  'jana--doe',
  '-jana',
  'jana.doe',
  'jana doe',
  'jana@example.com',
  'jana@example',
  '@jana@mastodon.social',
  'jana@mastodon.social',
  'jana#1234',
  'jana#12',
  NPUB,
  'npub1short',
  'https://jana.dev/links',
  'http://[bad',
  'ftp://jana.dev',
  '+1 555 0100',
  'ünïcode',
];

describe('social links mirror lib/social-link-validation.ts', () => {
  it.each(SOCIAL_PLATFORMS.map((p) => p.id))('checks %s handles as web does', (platform) => {
    for (const handle of HANDLES) {
      expect([handle, validateSocialHandle(platform, handle)]).toEqual([handle, web.validateSocialHandle(platform, handle)]);
    }
  });
});

describe('socialLinkProblem', () => {
  it('asks for a handle, then checks the platform rule, the stored size and repeats', () => {
    expect(socialLinkProblem([], 'github', '  ', LIMITS)).toBe('Please enter a handle or username');
    expect(socialLinkProblem([], 'github', 'jana--doe', LIMITS)).toBe('Use letters, numbers, and single hyphens between words');
    expect(socialLinkProblem([], 'github', ' jana ', LIMITS)).toBeNull();
    expect(socialLinkProblem([{ platform: 'github', handle: 'jana' }], 'github', ' jana ', LIMITS)).toBe(
      'This link is already added',
    );
    expect(socialLinkProblem([{ platform: 'github', handle: 'jana' }], 'twitter', 'jana', LIMITS)).toBeNull();
    // `other:` takes 6 of the 256 characters.
    expect(socialLinkProblem([], 'other', 'x'.repeat(250), LIMITS)).toBeNull();
    expect(socialLinkProblem([], 'other', 'x'.repeat(251), LIMITS)).toBe(
      'That handle is too long for Other. Shorten it and try again.',
    );
    // Bytes count too: 126 two-byte letters fit in 256 characters but not in 256 bytes.
    expect(socialLinkProblem([], 'other', 'é'.repeat(126), LIMITS)).toBe(
      'That handle is too long for Other. Shorten it and try again.',
    );
  });

  it('agrees with web on the stored size and repeats', () => {
    const existing = [{ platform: 'github', handle: 'jana' }];
    for (const [platform, handle] of [
      ['github', 'jana'],
      ['other', 'x'.repeat(250)],
      ['other', 'x'.repeat(251)],
      ['other', 'é'.repeat(125)],
      ['other', 'é'.repeat(126)],
    ] as const) {
      const label = SOCIAL_PLATFORMS.find((p) => p.id === platform)?.label ?? platform;
      expect(socialLinkProblem(existing, platform, handle, LIMITS)).toBe(
        web.socialLinkAddProblem(existing, { platform, handle }, label),
      );
    }
  });

  it("stops at web's ten links, or at the contract's own limit when that is lower", () => {
    const ten = Array.from({ length: 10 }, (_, i) => ({ platform: 'github', handle: `jana${i}` }));
    expect(maxSocialLinks(LIMITS)).toBe(10);
    expect(socialLinkProblem(ten, 'github', 'more', LIMITS)).toBe('Maximum 10 social links allowed');
    const three = { ...LIMITS, maxItems: 3 };
    expect(maxSocialLinks(three)).toBe(3);
    expect(socialLinkProblem(ten.slice(0, 3), 'github', 'more', three)).toBe('Maximum 3 social links allowed');
  });

  it('leaves the handle the room the stored `platform:handle` has', () => {
    expect(handleMaxLength('github', LIMITS)).toBe(249);
    expect(handleMaxLength('x', { ...LIMITS, maxLength: 100 })).toBe(98);
  });

  it('compares lists by what they would store, in order', () => {
    const a = { platform: 'github', handle: 'jana' };
    const b = { platform: 'twitter', handle: 'jana' };
    expect(sameSocialLinks([a, b], [{ ...a }, { ...b }])).toBe(true);
    expect(sameSocialLinks([a, b], [b, a])).toBe(false);
    expect(sameSocialLinks([a], [a, b])).toBe(false);
  });
});
