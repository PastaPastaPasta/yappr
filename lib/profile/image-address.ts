import { imageSourceFor } from '@/lib/media/remote-media'
import { fitsText, type TextLimits } from '@/lib/text-limits'

/** What is wrong with a typed image address, or null when Yappr can show it and its field can hold it. */
export function imageAddressError(address: string, limits: TextLimits): string | null {
  if (!fitsText(address, limits)) return 'This link is too long. Use a shorter one, or upload the image.'
  // An http:// IPFS gateway can be shown, but the profile takes only https:// and ipfs://.
  if (!/^(https|ipfs):\/\/./i.test(address)) return 'Enter a link that starts with https://'
  const { kind } = imageSourceFor(address)
  return kind === 'proxied' || kind === 'ipfs' ? null : 'Yappr can\'t show this link. Try another one.'
}
