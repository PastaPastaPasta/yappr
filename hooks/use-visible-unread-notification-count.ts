import { getVisibleUnreadNotificationCount } from '@/lib/notification-preferences'
import { useSettingsStore } from '@/lib/store'
import { useNotificationStore } from '@/lib/stores/notification-store'
import { blogIsAvailable, storefrontIsAvailable } from '@/lib/constants'

/** Unread notification count for nav badges, excluding types the user has disabled. */
export function useVisibleUnreadNotificationCount(): number {
  const notificationSettings = useSettingsStore((s) => s.notificationSettings)
  const notifications = useNotificationStore((s) => s.notifications)
  const available = notifications.filter((notification) =>
    (blogIsAvailable() || (notification.type !== 'blogPost' && notification.type !== 'blogComment'))
    && (storefrontIsAvailable() || !['storeOrder', 'storeReview', 'itemReview', 'orderStatus'].includes(notification.type))
  )
  return getVisibleUnreadNotificationCount(available, notificationSettings)
}
