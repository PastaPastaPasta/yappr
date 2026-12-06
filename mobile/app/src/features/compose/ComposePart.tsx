import type { AuthorDTO } from '@engine/api';
import { forwardRef, useMemo } from 'react';
import {
  Text as RNText,
  TextInput,
  View,
  type LayoutChangeEvent,
  type NativeSyntheticEvent,
  type TextInputSelectionChangeEventData,
} from 'react-native';
import { CheckCircleIcon, XMarkIcon } from 'react-native-heroicons/outline';

import { Avatar } from '~/ui/Avatar';
import { IconButton } from '~/ui/IconButton';
import { Text } from '~/ui/Text';
import { useColors, useIsDark } from '~/ui/tokens';

import type { DraftPart } from './drafts';
import { isOverContentLimit, postedOverflowOffset, type ContentLimits } from './limits';
import { editorSpans, mentionLimitNote } from './text';

export interface ComposePartProps {
  index: number;
  part: DraftPart;
  author: AuthorDTO | null;
  placeholder: string;
  limits: ContentLimits;
  tagMax: number;
  /** The most people a post notifies (`capabilities.mentionsPerPost`), or null when the part says nothing about it. */
  mentionLimit: number | null;
  /** Social v16: why this part, the one published as the post, names too many tags (Post is off). */
  tagProblem?: string | null;
  /** The thread line continues below the avatar. */
  joined: boolean;
  removable: boolean;
  autoFocus: boolean;
  onChangeText: (index: number, text: string) => void;
  onFocus: (index: number) => void;
  onSelection: (index: number, caret: number) => void;
  onRemove: (index: number) => void;
  /** Where the part sits in compose's scroll content, hints included, whenever it moves or grows. */
  onLayout?: (index: number, frame: { y: number; height: number }) => void;
}

/**
 * One editor of compose (UX_SPEC §2.12): the avatar with the thread line,
 * a borderless `body.large` input whose mentions, tags and links are in the
 * link color and whose overflow has the error background, and the hints
 * under it. A part already posted (a resumed thread) is shown read-only.
 */
export const ComposePart = forwardRef<TextInput, ComposePartProps>(function ComposePart(
  {
    index,
    part,
    author,
    placeholder,
    limits,
    tagMax,
    mentionLimit,
    tagProblem = null,
    joined,
    removable,
    autoFocus,
    onChangeText,
    onFocus,
    onSelection,
    onRemove,
    onLayout,
  },
  ref,
) {
  const c = useColors();
  const dark = useIsDark();
  const { text } = part;
  // Measured as posted (trimmed), as the counter and Post are (PRD COMP-02).
  const overflowAt = postedOverflowOffset(text, limits);
  const spans = useMemo(() => editorSpans(text, tagMax, overflowAt), [text, tagMax, overflowAt]);
  // Plain text goes in as plain text: spans rebuilt on every keystroke break IME composition
  // (CJK, iOS marked text) and slow long pastes; only highlighted text needs them.
  const plain = spans.every((span) => span.style === 'plain' && !span.over);
  const mentionNote = useMemo(() => mentionLimitNote(text, mentionLimit), [text, mentionLimit]);
  const tooLong = isOverContentLimit(text.trim(), limits);
  const overBg = dark ? 'rgba(127,29,29,0.45)' : '#fee2e2';

  const onSelectionChange = (e: NativeSyntheticEvent<TextInputSelectionChangeEventData>) =>
    onSelection(index, e.nativeEvent.selection.end);

  const onPartLayout = onLayout
    ? (e: LayoutChangeEvent) => onLayout(index, { y: e.nativeEvent.layout.y, height: e.nativeEvent.layout.height })
    : undefined;

  return (
    <View className="flex-row gap-3 px-4" onLayout={onPartLayout} testID={`compose-part-${index}`}>
      <View className="items-center pt-1">
        {author ? (
          <Avatar avatar={author.avatar} identityId={author.id} size="sm" />
        ) : (
          <View className="h-8 w-8 rounded-full bg-gray-200 dark:bg-gray-800" />
        )}
        {joined ? <View className="mt-1 w-0.5 flex-1 bg-gray-200 dark:bg-gray-800" /> : null}
      </View>
      <View className="min-w-0 flex-1 pb-4">
        {part.postedId ? (
          <View accessible accessibilityLabel={`Posted: ${text}`}>
            <Text variant="bodyLarge" tone="secondary">
              {text}
            </Text>
            <View className="mt-1 flex-row items-center gap-1">
              <CheckCircleIcon size={14} color={c.repost} />
              <Text variant="caption" tone="repost">
                Posted
              </Text>
            </View>
          </View>
        ) : (
          <View className="flex-row items-start">
            <TextInput
              ref={ref}
              multiline
              autoFocus={autoFocus}
              placeholder={placeholder}
              placeholderTextColor={c.textPlaceholder}
              onChangeText={(next) => onChangeText(index, next)}
              onFocus={() => onFocus(index)}
              onSelectionChange={onSelectionChange}
              scrollEnabled={false}
              textAlignVertical="top"
              accessibilityLabel={index === 0 ? placeholder : `Thread post ${index + 1}`}
              testID={`compose-input-${index}`}
              className="min-h-12 flex-1 p-0 pt-1 text-[17px] leading-[26px]"
              style={{ color: c.textPrimary }}
            >
              {plain
                ? text
                : spans.map((span, i) => (
                    <RNText
                      key={i}
                      style={{
                        color: span.style === 'link' ? c.link : c.textPrimary,
                        backgroundColor: span.over ? overBg : undefined,
                      }}
                    >
                      {span.text}
                    </RNText>
                  ))}
            </TextInput>
            {removable ? (
              <IconButton
                icon={XMarkIcon}
                iconSize={18}
                accessibilityLabel="Remove this post"
                onPress={() => onRemove(index)}
                testID={`compose-remove-${index}`}
              />
            ) : null}
          </View>
        )}
        {tooLong ? (
          <Text variant="caption" tone="error" className="mt-1" testID={`compose-too-long-${index}`}>
            Your post is too long.
          </Text>
        ) : null}
        {tagProblem ? (
          <Text variant="caption" tone="error" className="mt-1" testID={`compose-too-many-tags-${index}`}>
            {tagProblem}
          </Text>
        ) : null}
        {mentionNote ? (
          <Text variant="caption" tone="secondary" className="mt-1" testID={`compose-mention-note-${index}`}>
            {mentionNote}
          </Text>
        ) : null}
      </View>
    </View>
  );
});
