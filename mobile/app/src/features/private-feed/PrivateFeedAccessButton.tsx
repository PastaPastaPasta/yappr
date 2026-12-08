import type { PrivateAccessDTO } from '@engine/api';
import type { ReactNode } from 'react';
import { View } from 'react-native';
import { ArrowPathIcon, CheckIcon, ClockIcon, LockClosedIcon } from 'react-native-heroicons/outline';

import { useSessionStore } from '~/data/session';
import { useLandingIntent } from '~/data/writes';
import { cn } from '~/lib-allowlist';
import { Button } from '~/ui/Button';
import { Text } from '~/ui/Text';
import { tw, useColors } from '~/ui/tokens';

import { copy } from './copy';
import { accessKey, confirmLeave, requestAccess, usePrivateAccess, usePrivateFeedExists } from './private-feed-data';

/** The control for one access state; null for the viewer's own feed. */
function control(status: PrivateAccessDTO['status'], ownerId: string, name: string, busy: boolean): ReactNode {
  const request = () => requestAccess(ownerId);
  const leave = (member: boolean) => () => {
    confirmLeave(ownerId, member).catch(() => undefined);
  };
  switch (status) {
    case 'pending':
      return (
        <Button
          label={copy.access.pending}
          accessibilityLabel={`${copy.access.pending}. ${copy.access.cancel}`}
          variant="outline"
          size="sm"
          icon={ClockIcon}
          loading={busy}
          onPress={leave(false)}
          testID="profile-private-pending"
        />
      );
    case 'approved':
    case 'approved-no-keys':
    case 'renewing':
      return (
        <Button
          label={status === 'renewing' ? copy.access.renewing : copy.access.approved}
          accessibilityLabel={`${copy.access.approved} of ${name}. ${copy.access.leave}`}
          variant="outline"
          size="sm"
          icon={status === 'renewing' ? ArrowPathIcon : CheckIcon}
          loading={busy}
          onPress={leave(true)}
          testID="profile-private-approved"
        />
      );
    case 'revoked':
      return (
        <View className="flex-row items-center gap-2" testID="profile-private-revoked">
          <Text variant="subhead" tone="secondary">
            {copy.access.revoked}
          </Text>
          <Button label={copy.access.requestAgain} variant="outline" size="sm" loading={busy} onPress={request} testID="profile-private-request" />
        </View>
      );
    case 'none':
      return (
        <Button
          label={copy.access.request}
          accessibilityLabel={`${copy.access.request} to ${name}'s private posts`}
          variant="outline"
          size="sm"
          icon={LockClosedIcon}
          loading={busy}
          onPress={request}
          testID="profile-private-request"
        />
      );
    case 'self':
      return null;
  }
}

/** Web's "Private Feed" badge, for a viewer who doesn't follow them yet. */
function PrivateFeedBadge({ name }: { name: string }) {
  const c = useColors();
  return (
    <View
      accessible
      accessibilityLabel={copy.access.badgeLabel(name)}
      className="flex-row items-center gap-2"
      testID="profile-private-badge"
    >
      <View className={cn('flex-row items-center gap-1 rounded-full px-2 py-1', tw.bgMuted)}>
        <LockClosedIcon size={12} color={c.textSecondary} />
        <Text variant="captionStrong" tone="secondary" maxFontSizeMultiplier={1.5}>
          {copy.access.badge}
        </Text>
      </View>
      <Text variant="caption" tone="secondary" className="shrink">
        {copy.access.badgeHint}
      </Text>
    </View>
  );
}

/**
 * A profile's private-feed control (web `PrivateFeedAccessButton`), under
 * the Follow button, for a signed-in viewer looking at someone with a
 * private feed: Request access, Pending (tap to cancel), Private follower
 * (tap to leave), or Removed with Ask again. A viewer who doesn't follow
 * them and has no request or access sees only a Private feed badge, as on
 * web (they follow first); unfollowing keeps access, so Pending and
 * Private follower stay. Signed out, the badge alone, as on web. Nothing
 * when they have no private feed.
 */
export function PrivateFeedAccessButton({ ownerId, following, name }: { ownerId: string; following: boolean; name: string }) {
  const signedOut = useSessionStore((s) => s.status === 'signed-out');
  const { data } = usePrivateAccess(ownerId);
  const { data: exists } = usePrivateFeedExists(ownerId, signedOut);
  // A request or cancel still on its way shows as busy.
  const landing = useLandingIntent(accessKey(ownerId));
  if (signedOut) {
    return exists ? (
      <View className="mt-2 flex-row justify-end" testID="profile-private-access">
        <PrivateFeedBadge name={name} />
      </View>
    ) : null;
  }
  if (!data?.hasFeed || data.status === 'self') return null;
  return (
    <View className="mt-2 flex-row justify-end" testID="profile-private-access">
      {!following && (data.status === 'none' || data.status === 'revoked') ? (
        <PrivateFeedBadge name={name} />
      ) : (
        control(data.status, ownerId, name, landing !== undefined)
      )}
    </View>
  );
}
