import { imageSourceFor } from '@/lib/media/remote-media'
import { fitsText, type TextLimits } from '@/lib/text-limits'

/** What is wrong with a typed image address, or null when Yappr can show it and its field can hold it. */
export function imageAddressError(address: string, limits: TextLimits): string | null {
  const { kind } = imageSourceFor(address)
  if (kind !== 'proxied' && kind !== 'ipfs') return 'Enter a link that starts with https://'
  if (!fitsText(address, limits)) return 'This link is too long. Use a shorter one, or upload the image.'
  return null
}
