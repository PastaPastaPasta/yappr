import { Image } from 'expo-image';
import { Pressable, View } from 'react-native';
import { PhotoIcon, PlayIcon } from 'react-native-heroicons/outline';
import { PlayIcon as PlaySolid } from 'react-native-heroicons/solid';

import { cn } from '~/lib-allowlist';

import { Button } from '../Button';
import { Text } from '../Text';
import { colors, motion, tw, useColors } from '../tokens';
import { useMediaUrlSource } from '../use-media-source';
import type { CardMedia } from './types';

const VIDEO = 16 / 9;
const TALL = 4 / 5;

/** One item keeps its own shape between 16:9 and 4:5; unknown sizes are 16:9 (UX_SPEC §2.4.6). */
export function singleAspectRatio(media: Pick<CardMedia, 'width' | 'height'>): number {
  if (!media.width || !media.height) return VIDEO;
  return Math.min(VIDEO, Math.max(TALL, media.width / media.height));
}

/**
 * The media gate (UX_SPEC §2.7): a flat `bg.muted` stand-in for media from
 * someone the viewer doesn't follow. Nothing remote loads before "Show".
 */
export function MediaGatePlaceholder({ onReveal, className }: { onReveal?: () => void; className?: string }) {
  const c = useColors();
  return (
    <View
      accessible
      accessibilityLabel="Media hidden. Media from someone you don't follow."
      accessibilityActions={onReveal ? [{ name: 'activate', label: 'Show' }] : undefined}
      onAccessibilityAction={onReveal}
      testID="media-gate"
      className={cn(
        'aspect-video w-full items-center justify-center gap-2 rounded-xl p-4',
        tw.bgMuted,
        className,
      )}
    >
      <PhotoIcon size={32} color={c.textSecondary} />
      <Text variant="subhead" tone="secondary" className="text-center">
        Media from someone you don&apos;t follow
      </Text>
      {onReveal ? (
        <Button label="Show" variant="secondary" size="sm" onPress={onReveal} testID="media-gate-show" />
      ) : null}
    </View>
  );
}

/** How a media item is named in labels: "Image", "Video" or "GIF". */
export function mediaKindLabel(type: CardMedia['type']): 'Image' | 'Video' | 'GIF' {
  return type === 'video' ? 'Video' : type === 'gif' ? 'GIF' : 'Image';
}

/** A centered badge on video and GIF thumbnails: a play circle, or a "GIF" chip. */
function PlayBadge({ gif }: { gif: boolean }) {
  return (
    <View pointerEvents="none" className="absolute inset-0 items-center justify-center">
      {gif ? (
        <View className="rounded bg-black/60 px-1.5 py-0.5">
          <Text variant="captionStrong" style={{ color: colors.white }}>
            GIF
          </Text>
        </View>
      ) : (
        <View className="h-12 w-12 items-center justify-center rounded-full bg-black/60">
          <PlaySolid size={24} color={colors.white} style={{ marginLeft: 3 }} />
        </View>
      )}
    </View>
  );
}

function MediaCell({
  media,
  held,
  onPress,
  className,
}: {
  media: CardMedia;
  held: boolean;
  onPress?: () => void;
  className?: string;
}) {
  const c = useColors();
  // 1.0 never plays video or GIF inline: thumbnails only (UX_SPEC 2.4.6). Without
  // one, both show the placeholder (an animated GIF's own URL would play).
  const still = media.type === 'image';
  // IPFS tries each gateway in turn (an error or 8 s moves on); failing all of them leaves Retry.
  const source = useMediaUrlSource(held ? undefined : still ? (media.thumbnail ?? media.url) : media.thumbnail);
  const failed = !held && !source.uri;
  const kind = mediaKindLabel(media.type);
  // A screen reader meets the cell as one control, so the visible Retry is out of its reach: offer it as an action.
  const canRetry = failed && source.retryable;
  return (
    <Pressable
      accessibilityRole="imagebutton"
      accessibilityLabel={media.alt ? `${kind}: ${media.alt}` : kind}
      accessibilityActions={canRetry ? [{ name: 'retry', label: 'Retry' }] : undefined}
      onAccessibilityAction={canRetry ? (e) => e.nativeEvent.actionName === 'retry' && source.retry() : undefined}
      disabled={!onPress}
      onPress={onPress}
      className={cn('overflow-hidden', tw.bgSkeleton, className)}
    >
      {failed ? (
        <View className={cn('flex-1 items-center justify-center gap-1', tw.bgMuted)}>
          {still ? (
            <PhotoIcon size={32} color={c.textSecondary} />
          ) : (
            <PlayIcon size={32} color={c.textSecondary} />
          )}
          <Text variant="caption" tone="secondary">
            {still ? 'Image unavailable' : kind}
          </Text>
          {canRetry ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={still ? 'Retry loading image' : 'Retry loading video preview'}
              onPress={source.retry}
              hitSlop={8}
              testID="media-retry"
            >
              <Text variant="captionStrong" tone="link">
                Retry
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : held ? null : (
        <Image
          source={{ uri: source.uri }}
          style={{ flex: 1 }}
          contentFit="cover"
          transition={motion.fast}
          recyclingKey={media.url}
          onLoad={source.onLoad}
          onProgress={source.onProgress}
          onError={source.onError}
          accessible={false}
        />
      )}
      {!failed && kind !== 'Image' ? <PlayBadge gif={kind === 'GIF'} /> : null}
    </Pressable>
  );
}

export interface MediaGridProps {
  media: CardMedia[];
  /** Media from a non-followed author: one placeholder for the whole grid. */
  gated?: boolean;
  /** The card is under its NSFW cover: the grid keeps its layout, unfetched, until its Show (PRD FEED-12). */
  held?: boolean;
  onReveal?: () => void;
  onMediaPress?: (index: number) => void;
}

/**
 * The post media grid (web `grid gap-1 rounded-xl`, UX_SPEC §2.4.6): one
 * item at its own clamped ratio; two side by side at 16:9 each; three with
 * the first spanning both rows; four in a 2 × 2; 2 pt gaps.
 */
export function MediaGrid({ media, gated = false, held = false, onReveal, onMediaPress }: MediaGridProps) {
  if (media.length === 0) return null;
  if (gated) return <MediaGatePlaceholder onReveal={onReveal} className="mt-3" />;

  const items = media.slice(0, 4);
  const cell = (index: number, className = 'flex-1') => (
    <MediaCell
      key={index}
      media={items[index]}
      held={held}
      className={className}
      onPress={onMediaPress && (() => onMediaPress(index))}
    />
  );

  return (
    <View testID="media-grid" className="mt-3 overflow-hidden rounded-xl">
      {items.length === 1 ? (
        <View style={{ aspectRatio: singleAspectRatio(items[0]) }}>{cell(0)}</View>
      ) : items.length === 2 ? (
        <View className="flex-row gap-0.5">
          {cell(0, 'flex-1 aspect-video')}
          {cell(1, 'flex-1 aspect-video')}
        </View>
      ) : (
        <View className="aspect-video flex-row gap-0.5">
          <View className="flex-1 gap-0.5">
            {cell(0)}
            {items.length === 4 ? cell(2) : null}
          </View>
          <View className="flex-1 gap-0.5">
            {cell(1)}
            {cell(items.length === 4 ? 3 : 2)}
          </View>
        </View>
      )}
    </View>
  );
}
