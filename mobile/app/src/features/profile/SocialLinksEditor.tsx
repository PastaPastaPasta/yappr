import { useRef, useState } from 'react';
import { Pressable, View } from 'react-native';
import { ChevronDownIcon, PlusIcon, XMarkIcon } from 'react-native-heroicons/outline';

import { cn } from '~/lib-allowlist';
import { Button } from '~/ui/Button';
import { IconButton } from '~/ui/IconButton';
import type { TextResetHandle } from '~/ui/native-text';
import { RadioGroup } from '~/ui/RadioGroup';
import { Sheet } from '~/ui/Sheet';
import { Text } from '~/ui/Text';
import { TextField } from '~/ui/TextField';
import { tw, useColors } from '~/ui/tokens';

import { SOCIAL_PLATFORMS, socialPlatformLabel } from './profile-format';
import {
  handleMaxLength,
  maxSocialLinks,
  socialLinkProblem,
  type SocialLink,
  type SocialLinkLimits,
} from './social-links';

const PLATFORM_OPTIONS = SOCIAL_PLATFORMS.map((p) => ({ value: p.id as string, title: p.label }));

const placeholderOf = (platform: string) => SOCIAL_PLATFORMS.find((p) => p.id === platform)?.placeholder ?? 'handle';

/** Edit profile's links (web `components/profile/profile-edit-form.tsx`): the saved ones, each removable, and a row to add one. */
export function SocialLinksEditor({
  links,
  onChange,
  limits,
  disabled,
}: {
  links: SocialLink[];
  onChange: (links: SocialLink[]) => void;
  limits: SocialLinkLimits;
  disabled: boolean;
}) {
  const c = useColors();
  const [platform, setPlatform] = useState('twitter');
  const [handle, setHandle] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const handleRef = useRef<TextResetHandle>(null);
  const canAdd = links.length < maxSocialLinks(limits);

  const add = () => {
    const problem = socialLinkProblem(links, platform, handle, limits);
    if (problem) {
      setError(problem);
      return;
    }
    onChange([...links, { platform, handle: handle.trim() }]);
    handleRef.current?.reset('');
    setHandle('');
    setError(null);
  };

  return (
    <View className="gap-2" testID="edit-links">
      <Text variant="subheadStrong">Links</Text>
      {links.map((link, index) => (
        <View
          key={`${link.platform}:${link.handle}`}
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
            onPress={() => onChange(links.filter((_, i) => i !== index))}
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
              accessibilityLabel={`Link type: ${socialPlatformLabel(platform)}`}
              onPress={() => setPickerOpen(true)}
              disabled={disabled}
              className={cn('min-h-[42px] flex-row items-center gap-1 rounded-lg border px-3', tw.borderStrong, tw.pressed)}
              testID="edit-link-platform"
            >
              <Text variant="subhead">{socialPlatformLabel(platform)}</Text>
              <ChevronDownIcon size={14} color={c.textSecondary} />
            </Pressable>
            <TextField
              ref={handleRef}
              value={handle}
              onChangeText={(text) => {
                setHandle(text);
                setError(null);
              }}
              accessibilityLabel={`${socialPlatformLabel(platform)} handle`}
              placeholder={placeholderOf(platform)}
              maxLength={handleMaxLength(platform, limits)}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="done"
              onSubmitEditing={add}
              editable={!disabled}
              className="flex-1"
              testID="edit-link-handle"
            />
          </View>
          {error ? (
            <Text variant="caption" tone="destructive" accessibilityLiveRegion="polite" testID="edit-link-error">
              {error}
            </Text>
          ) : null}
          <Button
            label="Add link"
            variant="secondary"
            size="sm"
            icon={PlusIcon}
            onPress={add}
            disabled={disabled || !handle.trim()}
            layoutStyle={{ alignSelf: 'flex-start' }}
            testID="edit-link-add"
          />
        </>
      ) : null}
      {pickerOpen ? (
        <Sheet open onClose={() => setPickerOpen(false)} title="Link type" scrollable testID="edit-link-platforms">
          <RadioGroup
            options={PLATFORM_OPTIONS}
            value={platform}
            onChange={(next) => {
              setPlatform(next);
              setError(null);
              setPickerOpen(false);
            }}
            accessibilityLabel="Link type"
            testID="edit-link-platform-options"
          />
        </Sheet>
      ) : null}
    </View>
  );
}
