import { Image } from 'expo-image';
import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { PlayIcon } from 'react-native-heroicons/solid';

import { cn, isSafeMediaUrl } from '~/lib-allowlist';

import { Skeleton, SkeletonGroup } from '../Skeleton';
import { Text } from '../Text';
import { colors, tw } from '../tokens';
import { useMediaUrls } from '../media-url';
import { EMBED_FRAME } from './embed-frame';
import { MediaGatePlaceholder } from './MediaGrid';
import type { CardLinkPreview, Loadable } from './types';

/**
 * The host without `www.`. A regex, not `new URL`: React Native's URL
 * polyfill doesn't implement `hostname`.
 */
export function displayHost(url: string): string {
  const match = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?([^/?#:]+)/i.exec(url);
  return (match?.[1] ?? url).replace(/^www\./i, '');
}

const FRAME = cn(EMBED_FRAME, 'overflow-hidden');

export interface LinkPreviewCardProps {
  preview: Loadable<CardLinkPreview>;
  /** The author is media-gated: the image box shows the gate instead. */
  mediaGated?: boolean;
  /** The card is under its NSFW cover: the image box keeps its place, unfetched, until its Show (PRD FEED-12). */
  mediaHeld?: boolean;
  onRevealMedia?: () => void;
  onPress?: (url: string) => void;
}

/**
 * The link card under a post (UX_SPEC §2.4.7, web link-preview.tsx): image
 * on top, then domain, title and description. YouTube links get a play
 * button over the thumbnail and open outside the app (no inline player in
 * 1.0). A failed fetch renders nothing.
 */
export function LinkPreviewCard({
  preview,
  mediaGated = false,
  mediaHeld = false,
  onRevealMedia,
  onPress,
}: LinkPreviewCardProps) {
  // Keyed by URL, so a recycled cell retries.
  const [failedImage, setFailedImage] = useState<string>();
  const urls = useMediaUrls();

  // Refuse malformed URLs before rendering a card.
  if (preview === 'error' || (preview !== 'loading' && !isSafeMediaUrl(preview.url))) return null;
  if (preview === 'loading') {
    return (
      <SkeletonGroup label="Loading link preview" className={FRAME} testID="link-preview-skeleton">
        <View className={cn('aspect-video', tw.bgSkeleton)} />
        <View className="gap-2 p-3">
          <Skeleton width="40%" />
          <Skeleton width="80%" />
        </View>
      </SkeletonGroup>
    );
  }

  if (preview.gated) {
    if (!mediaGated) return null;
    return (
      <View className={FRAME} testID="link-preview-gate">
        <MediaGatePlaceholder onReveal={onRevealMedia} className="rounded-none" />
      </View>
    );
  }

  const host = displayHost(preview.url);
  const youtube = preview.youtubeVideoId;
  // A YouTube thumbnail goes through the image proxy like any other remote image.
  const image = urls.media(
    youtube ? `https://img.youtube.com/vi/${encodeURIComponent(youtube)}/hqdefault.jpg` : preview.image,
  );
  // Fetched metadata is untrusted: only a safe target is ever handed out.
  const target = urls.external(preview.url);
  const label = [youtube ? 'YouTube video' : host, preview.title].filter(Boolean).join(', ');

  let imageBox = null;
  if (mediaGated && image) {
    imageBox = <MediaGatePlaceholder onReveal={onRevealMedia} className="rounded-none" />;
  } else if (image && failedImage !== image) {
    imageBox = (
      <View className={cn('aspect-video', youtube ? 'bg-black' : tw.bgSkeleton)}>
        {mediaHeld ? null : (
          <Image
            source={{ uri: image }}
          style={{ flex: 1 }}
            contentFit="cover"
            recyclingKey={image}
            onError={() => setFailedImage(image)}
            accessible={false}
          />
        )}
        {youtube ? (
          <View className="absolute inset-0 items-center justify-center">
            <View className="h-12 w-12 items-center justify-center rounded-full bg-red-600 shadow-lg">
              <PlayIcon size={24} color={colors.white} style={{ marginLeft: 3 }} />
            </View>
          </View>
        ) : null}
      </View>
    );
  }

  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={label}
      onPress={onPress && target ? () => onPress(target) : undefined}
      disabled={!target}
      testID="link-preview"
      className={cn(FRAME, tw.pressed)}
    >
      {imageBox}
      <View className="gap-0.5 px-3 py-2.5">
        <Text variant="caption" tone="secondary" numberOfLines={1}>
          {youtube ? 'YouTube' : (preview.siteName ?? host)}
        </Text>
        {preview.title ? (
          <Text variant="subheadStrong" numberOfLines={2}>
            {preview.title}
          </Text>
        ) : null}
        {preview.description && !youtube ? (
          <Text variant="subhead" tone="secondary" numberOfLines={2}>
            {preview.description}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}
