import type { CapabilitiesDTO } from '@engine/api';
import type { ProfileTab } from '@engine/api/profiles';

import { config } from '~/config';
import { webUrl } from '~/navigation/web-urls';
import { formatNumber, getSocialLinkUrl } from '~/lib-allowlist';

/** Pure helpers for the profile screens (PRD PROF-01 – PROF-12, UX_SPEC §4.12 – §4.14, copy §5.6). */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Joined Sep 2026" (copy `profile.joined`); "Joined recently" without a profile document's date, as web's. */
export function joinedLabel(date: Date | string | undefined): string {
  const at = date ? new Date(date) : null;
  if (!at || Number.isNaN(at.getTime())) return 'Joined recently';
  return `Joined ${MONTHS[at.getMonth()]} ${at.getFullYear()}`;
}

/** The stored website as a link: a bare `bob.dev` gets `https://`. Null for anything that isn't http(s). */
export function websiteUrl(website: string | undefined): string | null {
  const text = website?.trim();
  if (!text) return null;
  const url = /^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`;
  return /^https?:\/\/[^\s/?#]+/i.test(url) ? url : null;
}

/** What the header shows for the website: the host and path, without the scheme or a trailing slash. */
export function websiteLabel(website: string): string {
  return website
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/\/$/, '');
}

/** The profile on yap.pr (devnet: under `/devnet`), for share and copy (PRD PROF-12). */
export function profileWebUrl(identityId: string): string {
  return webUrl(config, '/user', { id: identityId });
}

const PLATFORM_LABELS: Record<string, string> = {
  email: 'Email',
  signal: 'Signal',
  twitter: 'Twitter/X',
  github: 'GitHub',
  discord: 'Discord',
  telegram: 'Telegram',
  youtube: 'YouTube',
  twitch: 'Twitch',
  instagram: 'Instagram',
  linkedin: 'LinkedIn',
  mastodon: 'Mastodon',
  nostr: 'Nostr',
  other: 'Other',
};

/** The platform's name on a social-link pill, as web's (`Twitter/X`); an unknown platform shows as stored. */
export function socialPlatformLabel(platform: string): string {
  return Object.hasOwn(PLATFORM_LABELS, platform) ? PLATFORM_LABELS[platform] : platform;
}

/** Where a social link opens, as on web, but only an http(s) page: no `mailto:` or other scheme from a stored handle. */
export function socialLinkUrl(platform: string, handle: string): string | null {
  const url = getSocialLinkUrl(platform, handle);
  return url && /^https?:\/\/[^\s/?#]+/i.test(url) ? url : null;
}

/** 1234 → "1.2K", as web's counts. */
export function formatCount(count: number): string {
  return formatNumber(count);
}

export interface ProfileTabSpec {
  value: ProfileTab;
  label: string;
  empty: { title: string; description?: string };
}

const TABS: Record<ProfileTab, ProfileTabSpec> = {
  posts: { value: 'posts', label: 'Posts', empty: { title: 'No posts yet' } },
  replies: { value: 'replies', label: 'Replies', empty: { title: 'No replies yet' } },
  top: { value: 'top', label: 'Top', empty: { title: 'No liked posts yet' } },
  mentions: {
    value: 'mentions',
    label: 'Mentions',
    empty: { title: 'No mentions yet', description: 'Posts that mention this user will appear here' },
  },
};

/** Posts, Replies, Top (proved like rankings only, PRD PROF-02) and Mentions. */
export function profileTabs(capabilities: Pick<CapabilitiesDTO, 'rankings'> | null): ProfileTabSpec[] {
  return [TABS.posts, TABS.replies, ...(capabilities?.rankings ? [TABS.top] : []), TABS.mentions];
}

/** A `?tab=` from a link (`/mentions?user=X` → `mentions`), when the build has that tab. */
export function initialTab(requested: string | undefined, tabs: readonly ProfileTabSpec[]): ProfileTab {
  return tabs.find((tab) => tab.value === requested)?.value ?? 'posts';
}

/** Base58 identity ids are 43 or 44 characters (UX_SPEC §3.5); anything else is a DPNS name to resolve. */
export function looksLikeIdentityId(value: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{43,44}$/.test(value);
}

/**
 * A DPNS name the engine can resolve (`alice`, `@alice`, `alice.dash`). Not a
 * full DPNS check: the engine decides. Rejects what can never be one (spaces,
 * slashes), so the screen says "Invalid identity ID" at once.
 */
export function looksLikeName(value: string): boolean {
  return /^@?[a-zA-Z0-9-]{3,63}(\.dash)?$/i.test(value);
}
