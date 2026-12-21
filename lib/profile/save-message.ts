import { categorizeError } from '@/lib/error-utils'
import { ListLimitError } from '@/lib/typed-array-codecs'

/**
 * What to tell someone whose profile save failed. The profile's own refusals
 * (a length, a closed part of the profile, an image that could not be read)
 * and a session that cannot sign already say what to do; anything else is
 * put in words for `action` ("save your avatar").
 */
export function profileSaveMessage(error: unknown, action: string): string {
  if (error instanceof ListLimitError) return error.message
  if (error instanceof Error && error.name === 'SigningUnavailableError') return error.message
  return categorizeError(error, action)
}
