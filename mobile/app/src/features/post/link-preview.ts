import type { LinkPreviewDTO, PostDTO } from '@engine/api';
import { useMemo } from 'react';

import { queryKeys } from '~/data/keys';
import { useEngineQuery } from '~/data/queries';
import { NO_READ_RETRY } from '~/data/read-retry';
import { useContentSettings } from '~/features/safety/content-settings';
import { queryClient } from '~/state/query-client';
import type { CardLinkPreview } from '~/ui/post/types';
import { extractFirstUrl, stripLink } from '~/ui/rich-text/parse';

/** Web `extractYapprPostId`'s hosts and route: a link to a Yappr post never gets an external preview. */
const YAPPR_POST_LINK = /^https?:\/\/(?:www\.)?yap\.pr(?:\/[^?#]*)?\/post(?:\/[^/?#]+)?\/?(?:[?#]|$)/i;

export function isYapprPostLink(url: string): boolean {
  return YAPPR_POST_LINK.test(url);
}

/** The link a post's card would preview: its text's first link, past a legacy poll's own link (as PostCard shows it). */
export function previewableLink(post: PostDTO): string | null {
  if (post.deleted || post.encrypted || post.moderation?.withheld || post.viewer?.authorBlocked) return null;
  const pollLink = post.poll?.linkUrl;
  const url = extractFirstUrl(pollLink ? stripLink(post.content, pollLink) : post.content);
  return url && !isYapprPostLink(url) ? url : null;
}

/** Long enough for a scroll back up the feed; a preview is the linked page's, not the viewer's. */
const PREVIEW_STALE_MS = 60 * 60_000;

/**
 * A post's link preview card (PRD FEED-12, UX_SPEC §2.4.7): nothing with
 * Link previews off (SET-04), nothing fetched for an author whose media is
 * gated (SAFE-07: the card shows the gate over what the link alone gives, or
 * only the gate for a link its page would describe),
 * and no card for no metadata, an error or a timeout. While the engine
 * answers the link stays in the text.
 */
export function usePostLinkPreview(
  post: PostDTO,
  { mediaGated, enabled = true }: { mediaGated: boolean; enabled?: boolean },
): CardLinkPreview | undefined {
  const { linkPreviews } = useContentSettings();
  const url = useMemo(() => (enabled && linkPreviews ? previewableLink(post) : null), [enabled, linkPreviews, post]);
  const network = !mediaGated;
  const { data } = useEngineQuery<LinkPreviewDTO | null>(
    queryKeys.linkPreview(url ?? '', network),
    (api) => api.linkPreviews.get(url ?? '', { network }),
    {
      enabled: url !== null,
      staleTime: PREVIEW_STALE_MS,
      retry: false,
      meta: NO_READ_RETRY,
      // Revealing the author's media keeps the card the link alone gave while its page is read.
      placeholderData: () => {
        if (!network || url === null) return undefined;
        const offline = queryClient.getQueryData<LinkPreviewDTO | null>(queryKeys.linkPreview(url, false));
        return offline?.gated ? undefined : offline;
      },
    },
  );
  return url !== null && data ? data : undefined;
}
