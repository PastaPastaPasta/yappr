import { Image } from 'expo-image';
import { Pressable, View } from 'react-native';
import { PhotoIcon } from 'react-native-heroicons/outline';

import { cn } from '~/lib-allowlist';

import { Avatar } from '../Avatar';
import { RichText } from '../rich-text/RichText';
import { handleOf } from '../handle';
import { useMediaUrls } from '../media-url';
import { Skeleton, SkeletonGroup } from '../Skeleton';
import { Text } from '../Text';
import { tw, useColors } from '../tokens';
import { RelativeTime } from '../RelativeTime';
import { PrivatePostPlaceholder } from './PrivatePostPlaceholder';
import { SensitiveGate, useMediaHeld, useSensitiveReveal } from './SensitiveGate';
import { EMBED_FRAME } from './embed-frame';
import { DeletedLine, stubText } from './PostStub';
import { ModerationLabel } from './ModerationLabel';
import type { CardPost } from './types';

const FRAME = cn(EMBED_FRAME, 'p-3');

/** An embed shows its text, behind the NSFW cover when gated; a deleted or private one shows a line instead, never a cover. */
export function embedCanBeCovered(post: CardPost): boolean {
  return !post.deleted && !post.encrypted;
}

export interface QuoteEmbedProps {
  post: CardPost;
  /** Cover the quoted content with the embedded NSFW gate. */
  nsfwGated?: boolean;
  /** Hide the quoted media thumbnail (author media-gated) behind a "Show" tile. */
  mediaGated?: boolean;
  /** The gated thumbnail's "Show": reveals the card's media. */
  onRevealMedia?: () => void;
  onPress?: () => void;
  /** What the screen reader calls the embed: a quote, or the post a reply answers. */
  spokenAs?: string;
  testID?: string;
}

/**
 * A quoted post, or a reply's parent, inside a card (UX_SPEC §2.4.5, web embedded-post-card.tsx):
 * a one-line author row, up to four lines of text and the first image as a
 * thumbnail. The whole frame opens the post it shows.
 */
export function QuoteEmbed({
  post,
  nsfwGated = false,
  mediaGated = false,
  onRevealMedia,
  onPress,
  spokenAs = 'Quote',
  testID,
}: QuoteEmbedProps) {
  const idPrefix = testID ?? 'quote';
  const [revealed, reveal] = useSensitiveReveal(post.id);
  const c = useColors();
  const handle = handleOf(post.author);
  const urls = useMediaUrls();
  const cardHeld = useMediaHeld();
  const first = post.media[0];
  const source = first ? (first.thumbnail ?? (first.type === 'video' ? undefined : first.url)) : undefined;
  const covered = nsfwGated && !revealed;
  // Under an NSFW cover, its own or its card's, the thumbnail keeps its place but is not fetched until "Show" (PRD FEED-12).
  const held = covered || cardHeld;
  const thumb = source && !mediaGated && !held ? urls.media(source) : undefined;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${spokenAs}: ${post.author.displayName}, ${
        post.deleted
          ? stubText('deleted', post.kind)
          : post.encrypted
            ? 'private post'
            : covered
              ? 'NSFW post, hidden'
              : post.content
      }`}
      onPress={onPress}
      testID={testID ?? 'quote-embed'}
      className={cn(FRAME, tw.pressed)}
    >
      <View className="flex-row items-center gap-1.5">
        <Avatar avatar={post.author.avatar} identityId={post.author.id} size="xs" />
        <Text variant="subheadStrong" numberOfLines={1} className="shrink">
          {post.author.displayName}
        </Text>
        <Text variant="subhead" tone="secondary" numberOfLines={1} className="shrink">
          {handle}
        </Text>
        <RelativeTime date={post.createdAt} prefix="· " variant="subhead" tone="secondary" />
      </View>
      <ModerationLabel moderation={post.moderation} testID={`${idPrefix}-moderation-label`} />
      {!embedCanBeCovered(post) ? (
        post.deleted ? (
          <DeletedLine kind={post.kind} />
        ) : (
          <PrivatePostPlaceholder compact />
        )
      ) : (
        <SensitiveGate active={nsfwGated} revealed={revealed} onReveal={reveal} variant="embedded">
          <View className="mt-1 flex-row gap-3">
            <View className="flex-1">
              <RichText text={post.content} variant="subhead" numberOfLines={4} />
            </View>
            {thumb ? (
              <Image
                source={{ uri: thumb }}
                style={{ width: 64, height: 64, borderRadius: 8 }}
                contentFit="cover"
                recyclingKey={thumb}
                accessible={false}
              />
            ) : source && held && !mediaGated ? (
              <View style={{ width: 64, height: 64 }} testID={`${idPrefix}-thumb-covered`} />
            ) : source && mediaGated ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Show media. Media from someone you don't follow."
                onPress={onRevealMedia}
                disabled={!onRevealMedia}
                testID={`${idPrefix}-media-gate`}
                className={cn('items-center justify-center gap-0.5 rounded-lg', tw.bgMuted, tw.pressedMuted)}
                style={{ width: 64, height: 64 }}
              >
                <PhotoIcon size={20} color={c.textSecondary} />
                <Text variant="caption" tone="secondary">
                  Show
                </Text>
              </Pressable>
            ) : null}
          </View>
        </SensitiveGate>
      )}
    </Pressable>
  );
}

/** The quote slot while the quoted post loads: two bars in the frame. */
export function QuoteSkeleton() {
  return (
    <SkeletonGroup label="Loading quoted post" className={cn(FRAME, 'gap-2')} testID="quote-skeleton">
      <Skeleton width="50%" />
      <Skeleton width="85%" />
    </SkeletonGroup>
  );
}
