import { useRef } from 'react';
import { Pressable, View } from 'react-native';
import { ChevronDownIcon, PlusIcon, XMarkIcon } from 'react-native-heroicons/outline';

import { cn } from '~/lib-allowlist';
import { showActionSheet } from '~/ui/action-sheet';
import { Button } from '~/ui/Button';
import { IconButton } from '~/ui/IconButton';
import type { TextResetHandle } from '~/ui/native-text';
import { Text } from '~/ui/Text';
import { TextField } from '~/ui/TextField';
import { tw, useColors } from '~/ui/tokens';

import { SOCIAL_PLATFORMS, socialPlatformLabel } from './profile-format';
import { handleMaxLength, maxSocialLinks, type SocialLink, type SocialLinkLimits } from './social-links';

const placeholderOf = (platform: string) => SOCIAL_PLATFORMS.find((p) => p.id === platform)?.placeholder ?? 'handle';

/**
 * Edit profile's links (web `components/profile/profile-edit-form.tsx`): the
 * saved ones, each removable, and a row to add one. The row's link is the
 * form's (`linkDraft`), so Save stores it even without Add, and `error`
 * (`validateForm`) holds Save back until it is fixed.
 */
export function SocialLinksEditor({
  links,
  draft,
  error,
  onLinksChange,
  onDraftChange,
  limits,
  disabled,
}: {
  links: SocialLink[];
  draft: SocialLink;
  error: string | undefined;
  onLinksChange: (links: SocialLink[]) => void;
  onDraftChange: (draft: SocialLink) => void;
  limits: SocialLinkLimits;
  disabled: boolean;
}) {
  const c = useColors();
  const handleRef = useRef<TextResetHandle>(null);
  const canAdd = links.length < maxSocialLinks(limits);
  const label = socialPlatformLabel(draft.platform);

  const add = () => {
    if (error || !draft.handle.trim()) return;
    onLinksChange([...links, { platform: draft.platform, handle: draft.handle.trim() }]);
    handleRef.current?.reset('');
    onDraftChange({ ...draft, handle: '' });
  };

  const pickPlatform = () =>
    showActionSheet({
      title: 'Link type',
      actions: SOCIAL_PLATFORMS.map((p) => ({ label: p.label, onPress: () => onDraftChange({ ...draft, platform: p.id }) })),
    });

  return (
    <View className="gap-2" testID="edit-links">
      <Text variant="subheadStrong">Links</Text>
      {links.map((link, index) => (
        <View
          key={index}
          className={cn('min-h-12 flex-row items-center gap-2 rounded-lg pl-3', tw.bgMuted)}
          testID={`edit-link-${index}`}
        >
          <View className="rounded bg-gray-200 px-2 py-0.5 dark:bg-gray-800">
            <Text variant="caption">{socialPlatformLabel(link.platform)}</Text>
          </View>
          <Text variant="subhead" tone="secondary" numberOfLines={1} className="flex-1">
            {link.handle}
          </Text>
          <IconButton
            icon={XMarkIcon}
            accessibilityLabel={`Remove ${socialPlatformLabel(link.platform)} link`}
            onPress={() => onLinksChange(links.filter((_, i) => i !== index))}
            disabled={disabled}
            testID={`edit-link-remove-${index}`}
          />
        </View>
      ))}
      {canAdd ? (
        <>
          <View className="flex-row items-start gap-2">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Link type: ${label}`}
              onPress={pickPlatform}
              disabled={disabled}
              className={cn('min-h-[42px] flex-row items-center gap-1 rounded-lg border px-3', tw.borderStrong, tw.pressed)}
              testID="edit-link-platform"
            >
              <Text variant="subhead">{label}</Text>
              <ChevronDownIcon size={14} color={c.textSecondary} />
            </Pressable>
            <TextField
              ref={handleRef}
              value={draft.handle}
              onChangeText={(handle) => onDraftChange({ ...draft, handle })}
              accessibilityLabel={`${label} handle`}
              placeholder={placeholderOf(draft.platform)}
              maxLength={handleMaxLength(draft.platform, limits)}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="done"
              onSubmitEditing={add}
              editable={!disabled}
              error={error}
              className="flex-1"
              testID="edit-link-handle"
            />
          </View>
          <Button
            label="Add link"
            variant="secondary"
            size="sm"
            icon={PlusIcon}
            onPress={add}
            disabled={disabled || !draft.handle.trim() || error !== undefined}
            layoutStyle={{ alignSelf: 'flex-start' }}
            testID="edit-link-add"
          />
        </>
      ) : null}
    </View>
  );
}
