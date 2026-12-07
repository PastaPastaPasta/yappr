import type { SettingsDTO } from '@engine/api';

import { TERMS_SUMMARY } from '~/features/auth/terms-copy';
import type { ThemePreference } from '~/state/appearance';

type NsfwMode = SettingsDTO['sensitiveContentMode'];
type NotificationType = 'likes' | 'reposts' | 'replies' | 'follows' | 'mentions';

/** Settings copy (UX_SPEC §5.10; PRD SET-01 – SET-09, AUTH-10, AUTH-11). */
export const copy = {
  title: 'Settings',
  sections: {
    account: 'Account',
    notifications: 'Notifications',
    privacy: 'Privacy & Safety',
    messages: 'Messages',
    privateFeed: 'Private feed',
    appearance: 'Appearance',
    about: 'About',
    /** About's last row (PRD SET-08): the diagnostics screen, reachable signed out. */
    diagnostics: 'Troubleshooting',
  },
  signedOut: {
    title: 'Sign in',
    description: 'Post, follow and message with your Dash identity.',
  },

  account: {
    copyId: 'Copy account ID',
    idCopied: 'Account ID copied',
    usernames: 'Usernames',
    noUsername: 'No username yet',
    register: 'Choose a username',
    registerAnother: 'Choose another username',
    created: 'Account created',
    balance: 'Balance',
    refreshFailed: "Couldn't refresh the balance. Please try again.",
    payWithYapp: 'Pay with YAPP when you can',
    payWithYappDescription: 'Use your YAPP for posts, replies and likes when you have enough',
    accounts: 'Accounts',
    appLock: 'App lock',
    signOut: 'Sign out',
    signInFirst: 'Sign in to see your account.',
    parkedNote: "You're signed out. Choose an account to switch back to it.",
    onDevice: (count: number) => (count === 1 ? '1 account' : `${count} accounts`),
  },

  notifications: {
    header: 'In-app notifications',
    note: 'Yappr checks for new activity while the app is open.',
    types: [
      { key: 'likes', label: 'Likes', description: 'When someone likes your posts' },
      { key: 'reposts', label: 'Reposts', description: 'When someone reposts your content' },
      { key: 'replies', label: 'Replies', description: 'When someone replies to you' },
      { key: 'follows', label: 'Follows', description: 'When someone follows you' },
      { key: 'mentions', label: 'Mentions', description: 'When someone mentions you' },
    ] as const satisfies readonly { key: NotificationType; label: string; description: string }[],
  },

  privacy: {
    linkPreviews: 'Link previews',
    linkPreviewsDescription: 'Show previews with titles, descriptions, and images for links',
    linkPreviewsNote:
      "Most previews are made from the link itself, without contacting the website. Links to IPFS and a few image hosts are read directly from those services. Pictures that aren't on IPFS load through the wsrv.nl image service, so the sites hosting them don't see your IP address.",
    mediaGate: "Blur media from people you don't follow",
    mediaGateDescription:
      "Images and link previews from accounts you don't follow stay hidden behind a blurred placeholder until you tap to reveal them",
    nsfw: 'NSFW content',
    nsfwModes: [
      { value: 'blur', title: 'Warn first', description: 'Cover NSFW posts until you choose to show them' },
      { value: 'show', title: 'Always show', description: 'Show NSFW posts without a warning' },
      { value: 'hide', title: 'Hide', description: 'Remove NSFW posts from your feeds' },
    ] as const satisfies readonly { value: NsfwMode; title: string; description: string }[],
    hidePrivateDescription: 'Skip them in your feeds instead of showing a locked card',
    blocked: 'Blocked accounts',
    blockLists: 'Block lists',
    readReceipts: 'Read receipts',
    readReceiptsDescription: "Let others see when you've read their messages",
  },

  appearance: {
    theme: 'Theme',
    themes: [
      { value: 'system', title: 'System', description: 'Match your device' },
      { value: 'light', title: 'Light' },
      { value: 'dark', title: 'Dark' },
    ] as const satisfies readonly { value: ThemePreference; title: string; description?: string }[],
    language: 'Feed language',
    languageNote: 'Choose the language for the "For You" feed. Posts in other languages will not appear.',
    /** The languages web's settings offer (`app/settings/page.tsx`), in its order. */
    languages: [
      { value: 'en', title: 'English' },
      { value: 'es', title: 'Spanish' },
      { value: 'fr', title: 'French' },
      { value: 'de', title: 'German' },
      { value: 'pt', title: 'Portuguese' },
      { value: 'ru', title: 'Russian' },
      { value: 'zh', title: 'Chinese' },
      { value: 'ja', title: 'Japanese' },
      { value: 'ko', title: 'Korean' },
      { value: 'ar', title: 'Arabic' },
      { value: 'hi', title: 'Hindi' },
      { value: 'it', title: 'Italian' },
      { value: 'nl', title: 'Dutch' },
      { value: 'pl', title: 'Polish' },
      { value: 'tr', title: 'Turkish' },
    ] as const satisfies readonly { value: string; title: string }[],
  },

  about: {
    name: 'Yappr',
    tagline: 'Decentralized social media on Dash Platform',
    version: 'Version',
    /** Long-pressing Version copies the build details (`buildDetails`). */
    versionCopied: 'Version info copied',
    /** The Version row's screen-reader hint: a tap does nothing, a long press copies. */
    versionHint: 'Long press to copy version info',
    terms: 'Terms of Use',
    privacy: 'Privacy Policy',
    communityRules: 'Community rules',
    support: 'Support',
    sendDiagnostics: 'Send diagnostics',
    /** The first line of the diagnostics the share sheet offers (no mail app), so any target still says where it goes. */
    sendDiagnosticsTo: (email: string) => `Send to ${email}`,
    licenses: 'Open-source licenses',
    web: 'Yappr on the web',
    supportCopied: 'Support address copied. Send it from any email app.',
    rulesIntro: 'Using Yappr on Dash Platform:',
    // The same legal and community-rules summary the terms gate shows.
    rulesSummary: TERMS_SUMMARY,
  },

  saveFailed: "Couldn't save that setting. Please try again.",
  loadFailed: "Couldn't load your settings.",
} as const;

export const THEME_LABEL: Record<ThemePreference, string> = { system: 'System', light: 'Light', dark: 'Dark' };
