'use client'

import { useState, useEffect, useId, useMemo } from 'react'
import { useAuth } from '@/contexts/auth-context'
import { useAvatarSettings } from '@/hooks/use-avatar'
import { invalidateAvatarImageCache } from '@/components/ui/avatar-image'
import {
  unifiedProfileService,
  DICEBEAR_STYLES,
  DICEBEAR_STYLE_LABELS,
  DEFAULT_AVATAR_STYLE,
  type DiceBearStyle,
} from '@/lib/services/unified-profile-service'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { avatarSeedMaxLength, isImageAvatar, profileBaseSource, profileExtensionSource, type AvatarTarget } from '@/lib/profile/v10-profile'
import { useModeratedTypeState } from '@/hooks/use-moderated-type-open'
import { APP_CONNECT_RENEWED_EVENT } from '@/hooks/use-renew-modal'
import { sessionSigning } from '@/lib/auth/signing-keys'
import { documentSigningRequest } from '@/lib/app-connect/signing-plan'
import { cn } from '@/lib/utils'
import { logger } from '@/lib/logger'
import { fieldLimits } from '@/lib/field-limits'
import { imageAddressError } from '@/lib/profile/image-address'
import { ProfileImageUpload } from '@/components/ui/profile-image-upload'
import { IpfsImage } from '@/components/ui/ipfs-image'
import { ArrowPathIcon, SparklesIcon, PhotoIcon } from '@heroicons/react/24/outline'
import Image from 'next/image'
import { Loader2 } from 'lucide-react'
import toast from 'react-hot-toast'

type AvatarSource = 'generated' | 'custom'

/** DashPay's own limit on a picture's address, which is longer than the Yappr profile's. */
const DASH_PICTURE_URL_LIMITS = { maxLength: 2048, maxBytes: 2048 }

/** How long typing in the address field rests before its image is loaded. */
const PREVIEW_DELAY_MS = 400

/** Why the Dash profile can't be edited from this sign-in, in the words shown under its choice. */
const DASH_PROFILE_UNAVAILABLE = {
  renew: 'Yappr\'s access to your Dash profile has run out. Renew Yappr in your Dash wallet to use this.',
  wallet: 'Yappr wasn\'t given access to your Dash profile. Sign in again and allow it to use this.',
  'signed-out': 'Sign in again to use this.',
} as const

/**
 * Why this session can't edit the Dash profile (a wallet can be asked for
 * that key and decline it, and the key runs out), or null when it can.
 * Null until it is known, and when it can't be told.
 */
function useDashProfileRefusal(identityId: string | undefined): string | null {
  const [refusal, setRefusal] = useState<{ identityId: string; reason: string } | null>(null)
  useEffect(() => {
    if (!identityId) return
    let live = true
    let latest = 0
    const { contractId, documentType } = profileBaseSource()
    const check = () => {
      const attempt = ++latest
      sessionSigning(identityId, documentSigningRequest(contractId, documentType))
        .then((answer) => { if (live && attempt === latest) setRefusal(answer === 'ok' ? null : { identityId, reason: DASH_PROFILE_UNAVAILABLE[answer] }) })
        .catch((error: unknown) => logger.warn('AvatarCustomization: could not tell whether the Dash profile can be edited:', error))
    }
    check()
    // A renewal in the wallet gives the session its keys again.
    window.addEventListener(APP_CONNECT_RENEWED_EVENT, check)
    return () => {
      live = false
      window.removeEventListener(APP_CONNECT_RENEWED_EVENT, check)
    }
  }, [identityId])
  return refusal && refusal.identityId === identityId ? refusal.reason : null
}

/** One choice of where a custom image shows. */
function TargetChoice({ value, selected, onSelect, title, detail, unavailable, disabled }: {
  value: AvatarTarget
  selected: boolean
  onSelect: (value: AvatarTarget) => void
  title: string
  detail: string
  /** Why it can't be chosen now; shown in place of `detail`. */
  unavailable?: string
  disabled: boolean
}) {
  const off = disabled || unavailable !== undefined
  return (
    <label
      data-testid={`avatar-target-${value}`}
      className={cn(
        'flex items-start gap-3 rounded-lg border p-3 text-sm',
        selected && !off ? 'border-yappr-500 bg-yappr-50 dark:bg-yappr-950/20' : 'border-gray-200 dark:border-gray-700',
        off ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
      )}
    >
      <input type="radio" name="avatar-target" value={value} checked={selected && !off} onChange={() => onSelect(value)} disabled={off} className="mt-0.5 h-4 w-4 accent-yappr-600" />
      <span className="min-w-0">
        <span className="block font-medium text-gray-900 dark:text-gray-100">{title}</span>
        <span className="block text-gray-600 dark:text-gray-400">{unavailable ?? detail}</span>
      </span>
    </label>
  )
}

interface AvatarCustomizationProps {
  onSave?: () => void
  compact?: boolean
}

export function AvatarCustomization({ onSave, compact = false }: AvatarCustomizationProps) {
  const { user } = useAuth()
  const { settings, isCustomImage, customImageUrl, sources, loading: loadingSettings, saving, save, saveCustomUrl, showDashPicture } = useAvatarSettings(user?.identityId || '')
  // The name, bio and picture live in the Dash profile, the rest in the Yappr profile; other builds keep one profile.
  const split = profileExtensionSource() !== null
  // The Yappr profile opens with posting; until then only the Dash profile can be changed.
  // Nothing that writes it is offered before a read says it is open.
  const yapprState = useModeratedTypeState('yapprProfile')
  const yapprOpen = yapprState === true
  const yapprUnavailable = yapprState === 'unknown' ? 'Checking whether this is open…' : 'Opens with posting.'
  const dashRefusal = useDashProfileRefusal(user?.identityId)
  const canEditDash = dashRefusal === null
  // Where the stored custom image is kept: an image chosen for Yappr alone, else the Dash profile.
  const storedTarget: AvatarTarget = sources?.yappr && isImageAvatar(sources.yappr) ? 'yappr' : 'dash'
  const [chosenTarget, setChosenTarget] = useState<AvatarTarget | null>(null)
  // A Dash picture takes off an avatar kept for Yappr alone, which writes the Yappr profile, so that waits for it to open too.
  const dashBlocked = Boolean(sources?.yappr) && yapprState !== true
  const available = (candidate: AvatarTarget) => (candidate === 'dash' ? canEditDash && !dashBlocked : yapprOpen)
  // A choice that becomes unavailable waits to be made again, and an image kept for Yappr stays there, rather than moving.
  const target: AvatarTarget = chosenTarget ?? (storedTarget === 'dash' && !available('dash') && yapprOpen ? 'yappr' : storedTarget)

  // Tab state - determine initial tab based on current avatar type
  const [avatarSource, setAvatarSource] = useState<AvatarSource>('generated')
  const [style, setStyle] = useState<DiceBearStyle>(DEFAULT_AVATAR_STYLE)
  const [seed, setSeed] = useState('')
  const [address, setAddress] = useState('')
  // An address still being typed is not called wrong; leaving the field or pressing Enter ends the typing.
  const [typingAddress, setTypingAddress] = useState(false)
  const [previewAddress, setPreviewAddress] = useState('')
  const addressId = useId()
  // Pictures are recognised by a lowercase scheme once stored.
  const customUrl = address.trim().replace(/^[a-z]+:/i, (scheme) => scheme.toLowerCase())
  const storedUrl = customImageUrl ?? ''
  // The user moved the stored image: its address has to fit its new place too.
  const movesImage = split && isCustomImage && chosenTarget !== null && chosenTarget !== storedTarget
  const addressError = customUrl && (customUrl !== storedUrl || movesImage)
    ? imageAddressError(customUrl, split && target === 'dash' ? DASH_PICTURE_URL_LIMITS : fieldLimits('social', 'yapprProfile', 'avatar'))
    : null
  const shownAddressError = typingAddress ? null : addressError
  const [hasChanges, setHasChanges] = useState(false)
  const [avatarsReady, setAvatarsReady] = useState(false)

  // Delay loading avatar images by 1 second to prevent rate limiting from page spam
  useEffect(() => {
    const timer = setTimeout(() => {
      setAvatarsReady(true)
    }, 1000)
    return () => clearTimeout(timer)
  }, [])

  // Load a typed address once typing rests, not at every key.
  useEffect(() => {
    const timer = setTimeout(() => setPreviewAddress(customUrl), PREVIEW_DELAY_MS)
    return () => clearTimeout(timer)
  }, [customUrl])

  // Initialize from settings and detect current avatar type
  useEffect(() => {
    if (isCustomImage && customImageUrl) {
      setAvatarSource('custom')
      setAddress(customImageUrl)
    } else {
      setAvatarSource('generated')
      setAddress('')
    }

    if (settings) {
      setStyle(settings.style)
      setSeed(settings.seed)
    } else if (user?.identityId) {
      // Default to user ID as seed
      setSeed(user.identityId)
    }
  }, [settings, user?.identityId, isCustomImage, customImageUrl])

  // Track changes
  useEffect(() => {
    if (avatarSource === 'custom') {
      // For custom images, check if the URL changed, or the user chose another place for it
      const isChanged = customUrl !== storedUrl || movesImage
      setHasChanges(isChanged)
    } else {
      // For generated avatars
      if (!settings) {
        // No saved settings, user ID is default
        const isChanged = style !== DEFAULT_AVATAR_STYLE || seed !== (user?.identityId || '')
        setHasChanges(isChanged)
      } else if (isCustomImage) {
        // Currently using custom image, switching to generated is a change
        setHasChanges(true)
      } else {
        const isChanged = style !== settings.style || seed !== settings.seed
        setHasChanges(isChanged)
      }
    }
  }, [style, seed, settings, user?.identityId, avatarSource, customUrl, storedUrl, isCustomImage, movesImage])

  // Preview URL
  const previewUrl = useMemo(() => {
    if (!seed) return ''
    return unifiedProfileService.getAvatarUrlFromConfig({ style, seed })
  }, [style, seed])

  const handleRandomize = () => {
    setSeed(unifiedProfileService.generateRandomSeed())
  }

  const handleSave = async () => {
    if (!user?.identityId) return

    const toDash = split && avatarSource === 'custom' && target === 'dash'
    const outcome = avatarSource === 'custom' && customUrl
      ? await saveCustomUrl(customUrl, target)
      : await save(style, seed)
    finish(outcome, toDash ? 'Saved to your Dash profile' : 'Avatar saved!')
  }

  const finish = (outcome: Awaited<ReturnType<typeof save>>, saved: string) => {
    if (!user?.identityId) return
    if (outcome.ok) {
      // Invalidate cache to refresh avatars across the app
      invalidateAvatarImageCache(user.identityId)
      setChosenTarget(null)
      toast.success(saved)
      onSave?.()
      return
    }
    // "Only on Yappr" is a way out only where it is open and the address fits there.
    const fitsYappr = customUrl.length <= (fieldLimits('social', 'yapprProfile', 'avatar').maxLength ?? Infinity)
    const message = outcome.unreadable && yapprOpen && fitsYappr ? `${outcome.message} Or choose "Only on Yappr".` : outcome.message
    toast.error(message, { duration: 8000 })
  }

  const handleUseDashPicture = async () => {
    finish(await showDashPicture(), 'Now showing your Dash profile picture')
  }

  const handleReset = () => {
    // Reset to the current saved state
    setChosenTarget(null)
    if (isCustomImage && customImageUrl) {
      setAvatarSource('custom')
      setAddress(customImageUrl)
    } else {
      setAvatarSource('generated')
      setAddress('')
      if (settings) {
        setStyle(settings.style)
        setSeed(settings.seed)
      } else if (user?.identityId) {
        setStyle(DEFAULT_AVATAR_STYLE)
        setSeed(user.identityId)
      }
    }
  }

  const handleCustomImageUpload = (ipfsUrl: string) => {
    // `address` is the one the upload started from; one typed since then is the newer choice.
    setAddress((current) => (current === address ? ipfsUrl : current))
  }

  const canSave = !saving && hasChanges && (avatarSource === 'generated'
    ? Boolean(seed) && (!split || yapprOpen)
    : Boolean(customUrl) && !addressError && (!split || available(target)))

  if (loadingSettings || !avatarsReady) {
    return (
      <div className="space-y-4">
        <h3 className="font-semibold">Avatar</h3>
        <div className="animate-pulse space-y-4">
          <div className="flex justify-center">
            <div className="w-24 h-24 rounded-full bg-gray-200 dark:bg-gray-800" />
          </div>
          <div className="h-4 bg-gray-200 dark:bg-gray-800 rounded w-1/2 mx-auto" />
          <div className={`grid ${compact ? 'grid-cols-7 gap-1' : 'grid-cols-4 sm:grid-cols-5 gap-2'}`}>
            {Array.from({ length: compact ? 28 : 8 }).map((_, i) => (
              <div key={i} className={`aspect-square rounded-lg bg-gray-200 dark:bg-gray-800 ${compact ? 'p-1' : ''}`} />
            ))}
          </div>
        </div>
      </div>
    )
  }

  // An ipfs:// address is only valid once it is whole, so it needs no wait.
  const showsCustomImage = customUrl && !addressError && (customUrl === previewAddress || customUrl === storedUrl || customUrl.startsWith('ipfs://'))

  return (
    <div className="space-y-6">
      <h3 className="font-semibold">Avatar</h3>

      {/* Source Tabs */}
      <div className="flex border-b border-gray-200 dark:border-gray-700">
        <button
          onClick={() => setAvatarSource('generated')}
          className={`flex-1 py-2 px-4 text-sm font-medium transition-colors relative ${
            avatarSource === 'generated'
              ? 'text-yappr-600 dark:text-yappr-400'
              : 'text-gray-500 hover:text-gray-700 dark:hover:text-gray-300'
          }`}
        >
          <span className="flex items-center justify-center gap-2">
            <SparklesIcon className="h-4 w-4" />
            Generated
          </span>
          {avatarSource === 'generated' && (
            <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-yappr-500" />
          )}
        </button>
        <button
          onClick={() => setAvatarSource('custom')}
          className={`flex-1 py-2 px-4 text-sm font-medium transition-colors relative ${
            avatarSource === 'custom'
              ? 'text-yappr-600 dark:text-yappr-400'
              : 'text-gray-500 hover:text-gray-700 dark:hover:text-gray-300'
          }`}
        >
          <span className="flex items-center justify-center gap-2">
            <PhotoIcon className="h-4 w-4" />
            Custom Image
          </span>
          {avatarSource === 'custom' && (
            <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-yappr-500" />
          )}
        </button>
      </div>

      {split && sources?.dash && sources.yappr && (
        <div data-testid="avatar-own-on-yappr" className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-lg border border-gray-200 p-3 text-sm text-gray-700 dark:border-gray-700 dark:text-gray-300">
          <span className="min-w-0 flex-1">Yappr is showing an avatar you chose only for Yappr. Your Dash profile has its own picture.</span>
          <Button variant="outline" size="sm" onClick={handleUseDashPicture} disabled={saving || !yapprOpen}>Use my Dash profile picture</Button>
        </div>
      )}

      {avatarSource === 'generated' ? (
        <>
          {split && (yapprState === 'unknown' ? (
            <p role="status" data-testid="avatar-generated-checking" className="text-sm text-gray-600 dark:text-gray-400">
              Checking whether generated avatars are open…
            </p>
          ) : yapprOpen ? (
            <p data-testid="avatar-generated-note" className="text-sm text-gray-600 dark:text-gray-400">
              A generated avatar shows only on Yappr. Your Dash profile keeps the picture it has.
            </p>
          ) : (
            <p role="status" data-testid="avatar-generated-closed" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
              Generated avatars open with posting.{canEditDash && ' A custom image can be saved now: it goes to your Dash profile.'}
            </p>
          ))}
          {/* Preview */}
          <div className="flex justify-center">
            <IpfsImage
              src={previewUrl}
              size="avatar"
              alt="Avatar preview"
              className="w-24 h-24 rounded-full border-4 border-gray-200 dark:border-gray-700"
              fallback={
                <div className="w-24 h-24 rounded-full bg-gray-200 dark:bg-gray-800 flex items-center justify-center">
                  <SparklesIcon className="w-8 h-8 text-gray-400" />
                </div>
              }
            />
          </div>

          {/* Style Selection */}
          <div>
            <label className="text-sm font-medium mb-2 block">Style</label>
            <div className={`grid ${compact ? 'grid-cols-7 gap-1' : 'grid-cols-4 sm:grid-cols-5 gap-2'}`}>
              {DICEBEAR_STYLES.map((s) => {
                const isSelected = style === s
                const stylePreviewUrl = unifiedProfileService.getAvatarUrlFromConfig({ style: s, seed: seed || 'preview' })

                return (
                  <button
                    key={s}
                    onClick={() => setStyle(s)}
                    className={`relative ${compact ? 'p-1' : 'p-2'} rounded-lg border-2 transition-all ${
                      isSelected
                        ? 'border-yappr-500 bg-yappr-50 dark:bg-yappr-950/20'
                        : 'border-gray-200 dark:border-gray-700 hover:border-gray-300 dark:hover:border-gray-600'
                    }`}
                    title={DICEBEAR_STYLE_LABELS[s]}
                  >
                    <Image
                      src={stylePreviewUrl}
                      alt={DICEBEAR_STYLE_LABELS[s]}
                      width={48}
                      height={48}
                      className="w-full aspect-square rounded"
                      unoptimized
                    />
                    {!compact && <p className="text-[10px] text-center mt-1 truncate">{DICEBEAR_STYLE_LABELS[s]}</p>}
                  </button>
                )
              })}
            </div>
          </div>

          {/* Seed Input */}
          <div>
            <label className="text-sm font-medium mb-2 block">Custom Seed</label>
            <div className="flex gap-2">
              <input
                type="text"
                value={seed}
                onChange={(e) => setSeed(e.target.value)}
                placeholder="Enter custom seed..."
                className="flex-1 px-3 py-2 border border-gray-300 dark:border-gray-700 rounded-lg bg-transparent focus:outline-none focus:ring-2 focus:ring-yappr-500"
                maxLength={avatarSeedMaxLength()}
              />
              <Button
                variant="outline"
                size="sm"
                onClick={handleRandomize}
                className="px-3"
                title="Generate random seed"
              >
                <ArrowPathIcon className="h-4 w-4" />
              </Button>
            </div>
            <p className="text-xs text-gray-500 mt-1">
              Change the seed to generate a unique avatar
            </p>
          </div>
        </>
      ) : (
        /* Custom Image Tab */
        <div className="space-y-4">
          <ProfileImageUpload
            currentUrl={showsCustomImage ? customUrl : undefined}
            onUpload={handleCustomImageUpload}
            onClear={() => setAddress('')}
            aspectRatio="square"
            maxSizeMB={2}
            label=""
            placeholder="Click to upload"
            previewClassName="mx-auto w-40"
            pasteUrl={false}
          />
          <div>
            <label htmlFor={addressId} className="mb-2 block text-sm font-medium">Image URL</label>
            <Input
              id={addressId}
              type="url"
              value={address}
              onChange={(e) => { setAddress(e.target.value); setTypingAddress(true) }}
              onBlur={() => setTypingAddress(false)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return
                e.preventDefault()
                setTypingAddress(false)
                if (!canSave) return
                handleSave().catch((error: unknown) => logger.error('AvatarCustomization: save failed:', error))
              }}
              placeholder="https://example.com/image.jpg"
              autoComplete="off"
              readOnly={saving}
              aria-invalid={shownAddressError !== null}
              aria-describedby={`${addressId}-hint`}
            />
            <p id={`${addressId}-hint`} aria-live="polite" className={cn('mt-1 text-xs', shownAddressError ? 'text-red-500' : 'text-gray-500')}>
              {shownAddressError ?? 'Paste a link to an image. Square images look best.'}
            </p>
          </div>
          {split && (
            <fieldset data-testid="avatar-target" className="space-y-2">
              <legend className="mb-2 text-sm font-medium">Where it shows</legend>
              <TargetChoice
                value="dash"
                selected={target === 'dash'}
                onSelect={setChosenTarget}
                title="Everywhere on Dash"
                detail="Saved to your Dash profile. Yappr, Dash wallets and other Dash apps show it."
                unavailable={dashRefusal ?? (dashBlocked ? yapprUnavailable : undefined)}
                disabled={saving}
              />
              <TargetChoice
                value="yappr"
                selected={target === 'yappr'}
                onSelect={setChosenTarget}
                title="Only on Yappr"
                detail="Your Dash profile keeps the picture it has."
                unavailable={yapprOpen ? undefined : yapprUnavailable}
                disabled={saving}
              />
            </fieldset>
          )}
        </div>
      )}

      {/* Action Buttons */}
      <div className="flex gap-2">
        {hasChanges && (
          <Button
            variant="outline"
            onClick={handleReset}
            disabled={saving}
            className="flex-1"
          >
            Reset
          </Button>
        )}
        <Button
          onClick={handleSave}
          disabled={!canSave}
          className="flex-1"
        >
          {saving ? (
            <>
              <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              Saving...
            </>
          ) : (
            'Save Avatar'
          )}
        </Button>
      </div>
    </div>
  )
}
