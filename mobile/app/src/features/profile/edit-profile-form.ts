import type { AvatarDTO, CapabilitiesDTO, ProfileDTO, ProfilePatchDTO, WriteTicket } from '@engine/api';

import { utf8ByteCount } from '~/features/compose/limits';

import { sameSocialLinks, socialLinkProblem, type SocialLink } from './social-links';

/**
 * The Edit profile form as plain data (PRD PROF-06 – PROF-08): its values
 * from a profile, its validation, and the patch `profiles.update` takes,
 * holding only what changed.
 */

/** The fields the engine does not bound by capability (web `app/user/page.tsx`). */
export const FIXED_LIMITS = { pronouns: 20, location: 50, website: 200, banner: 512 } as const;

/** The same fields' UTF-8 byte limits in the contract's `yapprProfile`, which non-ASCII text reaches first. */
export const FIXED_BYTE_LIMITS = { pronouns: 60, location: 150, website: 200, banner: 512 } as const;

const TOO_LONG = 'Too long. Shorten it and try again.';

export type AvatarChoice = { uri: string } | { dicebear: { style: string; seed: string } } | null;

export interface ProfileForm {
  displayName: string;
  bio: string;
  pronouns: string;
  location: string;
  website: string;
  bannerUri: string;
  nsfw: boolean;
  /** `null`: the identity's default avatar. */
  avatar: AvatarChoice;
  socialLinks: SocialLink[];
  /** The link being typed in the add row: saved with the rest, as web keeps a half-typed row. */
  linkDraft: SocialLink;
}

export type FormLimits = Pick<CapabilitiesDTO, 'profileLimits' | 'dashpayProfile' | 'socialLinkLimits'>;

/** The stored avatar as a choice: the identity's own default counts as none. */
export function avatarChoiceOf(avatar: AvatarDTO, identityId: string, defaultStyle: string): AvatarChoice {
  if (avatar.uri) return { uri: avatar.uri };
  const recipe = avatar.dicebear;
  if (!recipe || (recipe.style === defaultStyle && recipe.seed === identityId)) return null;
  return { dicebear: { style: recipe.style, seed: recipe.seed } };
}

/** The choice as the engine's `AvatarDTO`, for the preview. */
export function avatarDtoOf(choice: AvatarChoice, identityId: string, defaultStyle: string): AvatarDTO {
  if (choice === null) return { uri: null, dicebear: { style: defaultStyle, seed: identityId } };
  if ('uri' in choice) return { uri: choice.uri, dicebear: null };
  return { uri: null, dicebear: choice.dicebear };
}

/**
 * The form's starting values. Without a profile document the name starts as
 * the DPNS label (what everyone sees today), and the first save creates the
 * profile (#605).
 */
export function formFromProfile(profile: ProfileDTO, defaultStyle: string): ProfileForm {
  return {
    displayName: profile.hasProfile
      ? (profile.hasDisplayName === false ? '' : profile.displayName)
      : (profile.username ?? ''),
    bio: profile.bio ?? '',
    pronouns: profile.pronouns ?? '',
    location: profile.location ?? '',
    website: profile.website ?? '',
    bannerUri: profile.bannerUrl ?? '',
    nsfw: profile.nsfw === true,
    avatar: avatarChoiceOf(profile.avatar, profile.id, defaultStyle),
    socialLinks: (profile.socialLinks ?? []).map(({ platform, handle }) => ({ platform, handle })),
    linkDraft: { platform: 'twitter', handle: '' },
  };
}

/** Code points, as the engine and web count them (`characters` in the engine's handler kit). */
export function charCount(text: string): number {
  return Array.from(text).length;
}

const MEDIA_URL = /^(https:\/\/[^\s/?#]+\S*|ipfs:\/\/\S+)$/i;

/** An image link the engine accepts: https or ipfs (PRD PROF-08). */
export function isMediaUrl(value: string): boolean {
  return MEDIA_URL.test(value.trim());
}

/** A website typed without a scheme gets `https://` when it still fits, as web saves it (`lib/profile/edit-rows.ts`). */
export function normalizeWebsite(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed;
  const withScheme = `https://${trimmed}`;
  return withScheme.length <= FIXED_LIMITS.website ? withScheme : trimmed;
}

export type FormErrors = Partial<Record<keyof ProfileForm, string>>;

/** Per-field errors; empty when the form can be saved. */
export function validateForm(form: ProfileForm, limits: FormLimits): FormErrors {
  const errors: FormErrors = {};
  const name = form.displayName.trim();
  // v2's profile requires a name (PRD PROF-06); a blank DashPay name keeps the stored one.
  if (!name && !limits.dashpayProfile) errors.displayName = 'Name is required';
  if (charCount(name) > limits.profileLimits.displayName) {
    errors.displayName = `At most ${limits.profileLimits.displayName} characters`;
  }
  if (charCount(form.bio.trim()) > limits.profileLimits.bio) errors.bio = `At most ${limits.profileLimits.bio} characters`;
  const pronouns = form.pronouns.trim();
  if (charCount(pronouns) > FIXED_LIMITS.pronouns) errors.pronouns = `At most ${FIXED_LIMITS.pronouns} characters`;
  else if (utf8ByteCount(pronouns) > FIXED_BYTE_LIMITS.pronouns) errors.pronouns = TOO_LONG;
  const location = form.location.trim();
  if (charCount(location) > FIXED_LIMITS.location) errors.location = `At most ${FIXED_LIMITS.location} characters`;
  else if (utf8ByteCount(location) > FIXED_BYTE_LIMITS.location) errors.location = TOO_LONG;
  const website = normalizeWebsite(form.website);
  if (charCount(website) > FIXED_LIMITS.website) errors.website = `At most ${FIXED_LIMITS.website} characters`;
  else if (utf8ByteCount(website) > FIXED_BYTE_LIMITS.website) errors.website = TOO_LONG;
  if (website && !/^https:\/\/\S+$/.test(website)) errors.website = 'Website must start with https://';
  const banner = form.bannerUri.trim();
  if (banner && !isMediaUrl(banner)) errors.bannerUri = "That doesn't look like an image link.";
  else if (banner.length > FIXED_LIMITS.banner) errors.bannerUri = `At most ${FIXED_LIMITS.banner} characters`;
  else if (utf8ByteCount(banner) > FIXED_BYTE_LIMITS.banner) errors.bannerUri = TOO_LONG;
  const { platform, handle } = form.linkDraft;
  const linkProblem = handle.trim() ? socialLinkProblem(form.socialLinks, platform, handle, limits.socialLinkLimits) : null;
  if (linkProblem) errors.linkDraft = linkProblem;
  return errors;
}

const TEXT_FIELDS = ['displayName', 'bio', 'pronouns', 'location', 'website'] as const;

const sameAvatar = (a: AvatarChoice, b: AvatarChoice) => JSON.stringify(a) === JSON.stringify(b);

/** The links a save stores: the list, and the add row's link when one is typed (`validateForm` checks it). */
export function linksToSave(form: ProfileForm): SocialLink[] {
  const handle = form.linkDraft.handle.trim();
  return handle ? [...form.socialLinks, { platform: form.linkDraft.platform, handle }] : form.socialLinks;
}

/** Whether the user changed anything; picking a platform for an empty add row is not a change. */
export function isFormDirty(initial: ProfileForm, form: ProfileForm): boolean {
  const key = (f: ProfileForm) => JSON.stringify({ ...f, linkDraft: undefined, socialLinks: linksToSave(f) });
  return key(form) !== key(initial);
}

/**
 * The patch for `profiles.update`: only the fields that changed (all of the
 * filled ones when there is no profile yet, since the save creates it).
 * Empty when nothing would change.
 */
export function patchOf(initial: ProfileForm, form: ProfileForm, creating: boolean): ProfilePatchDTO {
  const patch: ProfilePatchDTO = {};
  for (const field of TEXT_FIELDS) {
    const clean = field === 'website' ? normalizeWebsite : (value: string) => value.trim();
    const next = clean(form[field]);
    if (creating ? next !== '' : next !== clean(initial[field])) patch[field] = next;
  }
  const banner = form.bannerUri.trim();
  if (creating ? banner !== '' : banner !== initial.bannerUri.trim()) patch.bannerUri = banner || null;
  if (creating ? form.nsfw : form.nsfw !== initial.nsfw) patch.nsfw = form.nsfw;
  if (creating ? form.avatar !== null : !sameAvatar(form.avatar, initial.avatar)) patch.avatar = form.avatar;
  const links = linksToSave(form);
  if (creating ? links.length > 0 : !sameSocialLinks(links, initial.socialLinks)) patch.socialLinks = links;
  return patch;
}

export function isEmptyPatch(patch: ProfilePatchDTO): boolean {
  return Object.keys(patch).length === 0;
}

/** A random DiceBear seed ("Randomize"), within the seed's maximum length. */
export function randomSeed(maxLength: number, random: () => number = Math.random): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const length = Math.max(1, Math.min(12, maxLength));
  let seed = '';
  for (let i = 0; i < length; i += 1) seed += alphabet[Math.floor(random() * alphabet.length)];
  return seed;
}

/**
 * The fields a dev save writes in its second document (the Yappr profile,
 * after the DashPay one), as the failure names them. Name, bio and an image
 * avatar go in the first; an avatar can land in either, so it is not named.
 */
const SECOND_DOCUMENT_FIELDS: readonly [keyof ProfilePatchDTO, string][] = [
  ['pronouns', 'pronouns'],
  ['location', 'location'],
  ['website', 'website'],
  ['bannerUri', 'banner'],
  ['nsfw', 'NSFW setting'],
  ['socialLinks', 'links'],
];

/** Engine codes whose own copy says what to do (credits): the partial-save wording never hides them. */
const OWN_COPY_CODES = new Set(['INSUFFICIENT_CREDITS']);

/** "pronouns", "pronouns and website", "pronouns, location and website". */
function listOf(names: readonly string[]): string {
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * A dev save that wrote the DashPay profile and then failed on the Yappr
 * profile (the ticket's progress says 1 of 2 were done): the failure names
 * what did not save, "Couldn't save pronouns, location and website. Try
 * again." (UX_SPEC edit.partialFailed). Null for any other failure, which
 * keeps the write's own sentence.
 */
export function partialSaveFailure(
  ticket: Pick<WriteTicket, 'progress' | 'error'>,
  patch: ProfilePatchDTO,
): string | null {
  const { progress } = ticket;
  if (!progress || progress.total < 2 || progress.done < 1) return null;
  if (ticket.error && OWN_COPY_CODES.has(ticket.error.code)) return null;
  const names = SECOND_DOCUMENT_FIELDS.filter(([field]) => patch[field] !== undefined).map(([, name]) => name);
  return names.length > 0
    ? `Couldn't save ${listOf(names)}. Try again.`
    : "Couldn't save all of your changes. Try again.";
}
