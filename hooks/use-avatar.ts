'use client'

import { logger } from '@/lib/logger';
import { useState, useEffect, useCallback, useRef } from 'react'
import type { DiceBearStyle, UpdateUnifiedProfileData } from '@/lib/services/unified-profile-service'
import { AvatarUnreadableError, profileExtensionSource, type AvatarTarget } from '@/lib/profile/v10-profile'
import { profileSaveMessage } from '@/lib/profile/save-message'

export interface AvatarSettings {
  style: DiceBearStyle
  seed: string
  avatarUrl: string
}

/** How a save ended; `unreadable` when the image could not be read for the Dash profile. */
export type AvatarSaveOutcome = { ok: true } | { ok: false; message: string; unreadable: boolean }

export interface UseAvatarSettingsResult {
  settings: AvatarSettings | null
  /** Whether the current avatar is a custom image (IPFS/URL) vs generated */
  isCustomImage: boolean
  /** The custom image URL if avatar is a custom image */
  customImageUrl: string | null
  /**
   * On a profile kept in two places (the Dash profile and the Yappr profile):
   * the Dash profile's picture, and the avatar chosen for Yappr alone, which
   * Yappr shows in its place. Null on other builds and until it is read.
   */
  sources: { dash: string | null; yappr: string | null } | null
  loading: boolean
  saving: boolean
  error: string | null
  /** Save a generated DiceBear avatar (for Yappr alone where the Dash profile holds the picture) */
  save: (style: DiceBearStyle, seed: string) => Promise<AvatarSaveOutcome>
  /** Save a custom image URL (ipfs:// or https://): to the Dash profile, or with `yappr` for Yappr alone */
  saveCustomUrl: (url: string, target?: AvatarTarget) => Promise<AvatarSaveOutcome>
  /** Drop the avatar chosen for Yappr alone, so Yappr shows the Dash profile's picture again */
  showDashPicture: () => Promise<AvatarSaveOutcome>
  refresh: () => void
}

/**
 * Hook to manage avatar settings (for customization UI)
 * Note: In the unified profile, avatar is stored in the profile document itself.
 * This hook provides settings management for the avatar customization UI.
 */
export function useAvatarSettings(userId: string): UseAvatarSettingsResult {
  const [settings, setSettings] = useState<AvatarSettings | null>(null)
  const [isCustomImage, setIsCustomImage] = useState(false)
  const [customImageUrl, setCustomImageUrl] = useState<string | null>(null)
  const [sources, setSources] = useState<UseAvatarSettingsResult['sources']>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Bumped per load so a slow response for a previous user cannot overwrite a newer one.
  const requestRef = useRef(0)

  const loadSettings = useCallback(async () => {
    const request = ++requestRef.current
    if (!userId) {
      setLoading(false)
      return
    }

    setLoading(true)
    setError(null)

    try {
      const { unifiedProfileService, DEFAULT_AVATAR_STYLE } = await import('@/lib/services/unified-profile-service')

      // Load the stored value; getProfile().avatar is already rendered for display.
      const [avatar, avatarSources] = await Promise.all([
        unifiedProfileService.getStoredAvatar(userId),
        unifiedProfileService.getAvatarSources(userId).catch((sourcesError: unknown) => {
          logger.warn('useAvatarSettings: could not read where the avatar comes from:', sourcesError)
          return null
        }),
      ])
      if (request !== requestRef.current) return
      setSources(avatarSources)

      if (avatar) {
        // Parse the avatar field to extract settings
        // Could be JSON {"style":"bottts","seed":"xyz"} or a URI (ipfs://, https://, data:)
        try {
          // Check if it's a custom image URL (ipfs://, https://, http://)
          const isCustom = avatar.startsWith('ipfs://') ||
                          avatar.startsWith('https://') ||
                          avatar.startsWith('http://')

          if (isCustom) {
            // Custom image URL - not a generated avatar
            setIsCustomImage(true)
            setCustomImageUrl(avatar)
            // Still set default settings in case user switches back to generated
            setSettings({
              style: DEFAULT_AVATAR_STYLE,
              seed: userId,
              avatarUrl: unifiedProfileService.getDefaultAvatarUrl(userId),
            })
          } else if (avatar.startsWith('{')) {
            // JSON format for DiceBear settings
            const parsed = JSON.parse(avatar)
            setIsCustomImage(false)
            setCustomImageUrl(null)
            setSettings({
              style: parsed.style || DEFAULT_AVATAR_STYLE,
              seed: parsed.seed || userId,
              avatarUrl: unifiedProfileService.getAvatarUrlFromConfig({
                style: parsed.style || DEFAULT_AVATAR_STYLE,
                seed: parsed.seed || userId,
              }),
            })
          } else {
            // Direct URI - extract seed from DiceBear URL if possible
            const seedMatch = avatar.match(/seed=([^&]+)/)
            const styleMatch = avatar.match(/\/7\.x\/([^/]+)\//)
            setIsCustomImage(false)
            setCustomImageUrl(null)
            setSettings({
              style: (styleMatch?.[1] as DiceBearStyle) || DEFAULT_AVATAR_STYLE,
              seed: seedMatch ? decodeURIComponent(seedMatch[1]) : userId,
              avatarUrl: avatar,
            })
          }
        } catch {
          // Fallback to default settings
          setIsCustomImage(false)
          setCustomImageUrl(null)
          setSettings({
            style: DEFAULT_AVATAR_STYLE,
            seed: userId,
            avatarUrl: unifiedProfileService.getDefaultAvatarUrl(userId),
          })
        }
      } else {
        // No avatar set, use defaults
        setIsCustomImage(false)
        setCustomImageUrl(null)
        setSettings({
          style: DEFAULT_AVATAR_STYLE,
          seed: userId,
          avatarUrl: unifiedProfileService.getDefaultAvatarUrl(userId),
        })
      }
    } catch (err) {
      if (request !== requestRef.current) return
      logger.error('useAvatarSettings: Error loading settings:', err)
      setError('Failed to load avatar settings')
    } finally {
      if (request === requestRef.current) setLoading(false)
    }
  }, [userId])

  useEffect(() => {
    loadSettings().catch((error) => logger.error('useAvatarSettings: load failed:', error))
  }, [loadSettings])

  const write = useCallback(async (update: UpdateUnifiedProfileData): Promise<AvatarSaveOutcome> => {
    if (!userId) return { ok: false, message: 'Sign in to change your avatar.', unreadable: false }

    setSaving(true)
    setError(null)

    try {
      const { unifiedProfileService } = await import('@/lib/services/unified-profile-service')
      await unifiedProfileService.updateProfile(userId, update)
      await loadSettings()
      return { ok: true }
    } catch (err) {
      logger.error('useAvatarSettings: Error saving:', err)
      const message = profileSaveMessage(err, 'save your avatar')
      setError(message)
      return { ok: false, message, unreadable: err instanceof AvatarUnreadableError }
    } finally {
      setSaving(false)
    }
  }, [userId, loadSettings])

  const save = useCallback(async (style: DiceBearStyle, seed: string): Promise<AvatarSaveOutcome> => {
    const { unifiedProfileService } = await import('@/lib/services/unified-profile-service')
    // A generated avatar is Yappr's own: where the Dash profile holds the picture, that picture stays.
    return write({ avatar: unifiedProfileService.encodeAvatarData(seed, style), ...(profileExtensionSource() ? { avatarTarget: 'yappr' as const } : {}) })
  }, [write])

  const saveCustomUrl = useCallback((url: string, target: AvatarTarget = 'dash'): Promise<AvatarSaveOutcome> => {
    return write({ avatar: url, ...(profileExtensionSource() ? { avatarTarget: target } : {}) })
  }, [write])

  const showDashPicture = useCallback((): Promise<AvatarSaveOutcome> => write({ avatar: '', avatarTarget: 'yappr' }), [write])

  const refresh = useCallback(() => {
    loadSettings().catch((error) => logger.error('useAvatarSettings: refresh failed:', error))
  }, [loadSettings])

  return { settings, isCustomImage, customImageUrl, sources, loading, saving, error, save, saveCustomUrl, showDashPicture, refresh }
}
