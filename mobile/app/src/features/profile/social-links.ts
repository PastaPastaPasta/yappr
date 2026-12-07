import type { CapabilitiesDTO } from '@engine/api';

import { characterCount, utf8ByteCount } from '~/features/compose/limits';

import { socialPlatformLabel } from './profile-format';

/**
 * Social links on Edit profile, as web's form checks them
 * (`lib/social-link-validation.ts`, `components/profile/profile-edit-form.tsx`).
 */

export interface SocialLink {
  platform: string;
  handle: string;
}

export type SocialLinkLimits = CapabilitiesDTO['socialLinkLimits'];

/** Web's form shows at most this many link rows, within the contract's own list limit. */
const MAX_LINK_ROWS = 10;

/** Before the engine has said: the stored list's limits on every cut (lib's `LIST_LIMITS.profileSocialLinks`). */
export const FALLBACK_SOCIAL_LINK_LIMITS: SocialLinkLimits = { maxItems: 16, maxLength: 256, maxBytes: 256 };

/** How many links the form lets the user have. */
export function maxSocialLinks(limits: SocialLinkLimits): number {
  return Math.min(MAX_LINK_ROWS, limits.maxItems);
}

/** The handle's room once `platform:` takes its share of the stored string. */
export function handleMaxLength(platform: string, limits: SocialLinkLimits): number {
  return limits.maxLength - characterCount(`${platform}:`);
}

/** The platform's own rule for a handle, with web's wording; null when it passes. */
export function validateSocialHandle(platform: string, handle: string): string | null {
  const trimmed = handle.trim();
  switch (platform) {
    case 'twitter':
    case 'twitch':
    case 'telegram':
      if (!/^@?[\w]+$/.test(trimmed)) return 'Only letters, numbers, and underscores allowed';
      break;
    case 'github':
      if (!/^@?[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*$/.test(trimmed)) return 'Use letters, numbers, and single hyphens between words';
      break;
    case 'instagram':
      if (!/^@?[\w.]+$/.test(trimmed)) return 'Only letters, numbers, underscores, and periods allowed';
      break;
    case 'youtube':
      if (!/^@?[\w.-]+$/.test(trimmed)) return 'Invalid YouTube handle';
      break;
    case 'linkedin':
      if (!/^[\w-]+$/.test(trimmed)) return 'Only letters, numbers, and hyphens allowed';
      break;
    case 'email':
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return 'Invalid email address';
      break;
    case 'mastodon':
      if (!/^@?[\w]+@[a-zA-Z0-9.-]+$/.test(trimmed)) return 'Use format @user@instance.social';
      break;
    case 'discord':
      if (!/^[\w.]+(?:#\d{4})?$/.test(trimmed)) return 'Invalid Discord username (e.g., username or username#1234)';
      break;
    case 'nostr':
      if (!/^npub1[a-z0-9]{58}$/.test(trimmed)) return 'Invalid npub format';
      break;
    case 'other':
      if (/^https?:\/\//i.test(trimmed)) {
        try {
          if (!['http:', 'https:'].includes(new URL(trimmed).protocol)) return 'Only http/https URLs allowed';
        } catch {
          return 'Invalid URL';
        }
      }
      break;
  }
  return null;
}

const stored = (link: SocialLink) => `${link.platform}:${link.handle}`;

/** Why `platform`/`handle` can't be added to `links` (web's `handleAddLink`), or null when it can. */
export function socialLinkProblem(
  links: readonly SocialLink[],
  platform: string,
  handle: string,
  limits: SocialLinkLimits,
): string | null {
  const trimmed = handle.trim();
  if (!trimmed) return 'Please enter a handle or username';
  const max = maxSocialLinks(limits);
  if (links.length >= max) return `Maximum ${max} social links allowed`;
  const rule = validateSocialHandle(platform, trimmed);
  if (rule) return rule;
  const link = stored({ platform, handle: trimmed });
  if (characterCount(link) > limits.maxLength || utf8ByteCount(link) > limits.maxBytes) {
    return `That handle is too long for ${socialPlatformLabel(platform)}. Shorten it and try again.`;
  }
  if (links.some((other) => stored(other) === link)) return 'This link is already added';
  return null;
}

/** Whether two lists would save the same links. */
export function sameSocialLinks(a: readonly SocialLink[], b: readonly SocialLink[]): boolean {
  return a.length === b.length && a.every((link, i) => stored(link) === stored(b[i]));
}
