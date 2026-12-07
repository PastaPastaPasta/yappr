import type { LinkPreviewDTO, PostDTO } from '@engine/api';
import { useMemo } from 'react';

import { queryKeys } from '~/data/keys';
import { useEngineQuery } from '~/data/queries';
import { NO_READ_RETRY } from '~/data/read-retry';
import { useContentSettings } from '~/features/safety/content-settings';
import { queryClient } from '~/state/query-client';
import type { CardLinkPreview } from '~/ui/post/types';
import { extractFirstUrl, stripLink } from '~/ui/rich-text/parse';

import { postLink } from './post-navigation';

/**
 * The link a post's card would preview: its text's first link, past a legacy poll's own link (as PostCard
 * shows it). A link to a post on this build's yap.pr is embedded instead (`postLink`), never previewed.
 */
export function previewableLink(post: PostDTO): string | null {
  if (post.deleted || post.encrypted || post.moderation?.withheld || post.viewer?.authorBlocked) return null;
  const pollLink = post.poll?.linkUrl;
  const url = extractFirstUrl(pollLink ? stripLink(post.content, pollLink) : post.content);
  return url && !postLink(url) ? url : null;
}

/** Long enough for a scroll back up the feed; a preview is the linked page's, not the viewer's. */
const PREVIEW_STALE_MS = 60 * 60_000;

/**
 * A post's link preview card (PRD FEED-12, UX_SPEC §2.4.7): nothing with
 * Link previews off (SET-04), nothing fetched for an author whose media is
 * gated (SAFE-07: the card shows the gate over what the link alone gives, or
 * only the gate for a link its page would describe) or while the post is
 * under its NSFW cover (only what the link alone gives, until Show),
 * and no card for no metadata, an error or a timeout. While the engine
 * answers the link stays in the text.
 */
export function usePostLinkPreview(
  post: PostDTO,
  { mediaGated, nsfwCovered = false, enabled = true }: { mediaGated: boolean; nsfwCovered?: boolean; enabled?: boolean },
): CardLinkPreview | undefined {
  const { linkPreviews } = useContentSettings();
  const url = useMemo(() => (enabled && linkPreviews ? previewableLink(post) : null), [enabled, linkPreviews, post]);
  const network = !mediaGated && !nsfwCovered;
  // Under the cover, a page already read for this link lays the card out as Show will, unfetched (SAFE-06).
  const readFromCache =
    !mediaGated &&
    nsfwCovered &&
    url !== null &&
    queryClient.getQueryData(queryKeys.linkPreview(url, true)) !== undefined;
  const full = network || readFromCache;
  const { data } = useEngineQuery<LinkPreviewDTO | null>(
    queryKeys.linkPreview(url ?? '', full),
    (api) => api.linkPreviews.get(url ?? '', { network: full }),
    {
      enabled: url !== null && !readFromCache,
      staleTime: PREVIEW_STALE_MS,
      retry: false,
      meta: NO_READ_RETRY,
      // Revealing the author's media keeps the card the link alone gave while its page is read.
      placeholderData: () => {
        if (!full || url === null) return undefined;
        const offline = queryClient.getQueryData<LinkPreviewDTO | null>(queryKeys.linkPreview(url, false));
        return offline?.gated ? undefined : offline;
      },
    },
  );
  return url !== null && data ? data : undefined;
}
