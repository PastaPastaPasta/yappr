import { syncStorage } from '~/state/storage';

const PUBLIC_NOTED_KEY = 'yappr.bookmarks.public-noted';

/** The first bookmark on this device also says that bookmarks are public; later ones just confirm (as web). */
export function addedToBookmarksMessage(): string {
  if (syncStorage.getItem(PUBLIC_NOTED_KEY) === '1') return 'Added to bookmarks';
  syncStorage.setItem(PUBLIC_NOTED_KEY, '1');
  return 'Added to bookmarks. Anyone can see your bookmarks.';
}
