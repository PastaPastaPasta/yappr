/**
 * The only door from the app into the web's `lib/` (ADR-001 E2).
 *
 * A web module may be re-exported here only if it is pure, including
 * everything it imports: no SDK, no browser globals, no storage, no
 * `process.env`, and no dependency on `lib/constants` or
 * `lib/contract-topology`. Those read the web's build-time env, which Metro
 * does not inline, so they would silently fall back to testnet defaults.
 * Contract limits and capabilities come from the engine instead.
 *
 *   export { formatSomething } from '@/lib/some-pure-module';   // LIB_ALLOWLIST
 *   export type { Post } from '@/lib/types';                     // LIB_TYPE_ALLOWLIST
 *
 * Import them elsewhere as `~/lib-allowlist`. ESLint (`eslint.config.js`)
 * rejects `lib/` imports everywhere else, and anything not on the lists here.
 * Both lists and this file are append-only (mobile/CLAUDE.md).
 */
// Env-free (PRD §11.1 OQ-10): imports only clsx and tailwind-merge, both in mobile/app/node_modules.
export {
  cn,
  formatNumber,
  formatTimeCompact,
  isEmojiOnly,
  truncateId,
} from '@/lib/utils/common';
// Env-free: imports nothing. Tag max length is passed in (engine capabilities), never read from lib/constants.
export {
  cashtagDisplayToStorage,
  hashtagDisplayToStorage,
  normalizeDpnsUsername,
} from '@/lib/post-helpers';
// Spoken times for screen readers ("5 minutes ago"), from the same env-free module.
export { formatTime } from '@/lib/utils/common';
// Stored-tag display (`dash_cashtag` → `$DASH`), from the same import-free module.
export { cashtagStorageToDisplay, isCashtagStorage } from '@/lib/post-helpers';
// Media URL safety, IPFS routing and the wsrv.nl image proxy. Pure: no imports or env.
export { imageSourceFor, isSafeMediaUrl } from '@/lib/media/remote-media';
// Post-text tag matching (a whole ASCII word, so `#café` is no tag) and the over-long check, from the same import-free module.
export { CASHTAG_PATTERN, HASHTAG_PATTERN, tagStorage } from '@/lib/post-helpers';
// Prices in a currency's smallest unit, order ids and dates for the storefront. Imports nothing.
export {
  formatDate,
  formatOrderId,
  formatPrice,
  fromSmallestUnit,
  getCurrencyDecimals,
  toSmallestUnit,
} from '@/lib/utils/format';
// The "Posting opens on <date>" sentence. Pure: no imports. The date comes from the engine (`moderation.postingOpening`).
export { postingOpensText } from '@/lib/posting-opens';
// The @mentions a post's text names, as publishing reads them (deduped, normalized). Import-free.
export { extractMentions } from '@/lib/post-helpers';
// A profile's social-link handle as a link (x.com/…, github.com/…), or null when it can't be one. Imports nothing.
export { getSocialLinkUrl } from '@/lib/profile-links';
