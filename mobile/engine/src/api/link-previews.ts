import { isSafeMediaUrl } from '@/lib/media/remote-media'
import { canFetchPreview } from '@/lib/link-preview/fetch'
import { getLinkPreview } from '@/lib/link-preview/preview'
import { shouldSkipPreview } from '@/lib/link-preview/urls'
import { RpcError } from '../protocol/envelope'

/**
 * A link's preview card (PRD FEED-12, PD-9): an image, the site, a title and
 * a description, or a YouTube video's id for its thumbnail. Every field is
 * the linked page's own claim, so the host treats them as untrusted text.
 */
export interface LinkPreviewDTO {
  url: string
  siteName?: string
  title?: string
  description?: string
  image?: string
  youtubeVideoId?: string
}

export interface LinkPreviewOptions {
  /**
   * False: answer from the link alone and contact nothing, as for an author
   * whose media the viewer holds back (SAFE-07). A link only its page could
   * describe then has no card. Default true.
   */
  network?: boolean
}

const MAX_URL = 2048
const MAX_TITLE = 300
const MAX_DESCRIPTION = 500
const YOUTUBE_ID = /^[A-Za-z0-9_-]{6,32}$/

const text = (value: string | undefined, max: number): string | undefined => {
  const trimmed = value?.replace(/\s+/g, ' ').trim()
  return trimmed ? trimmed.slice(0, max) : undefined
}

const loadableImage = (value: string | undefined): string | undefined =>
  value && value.length <= MAX_URL && /^(https|ipfs):\/\//i.test(value) && isSafeMediaUrl(value) ? value : undefined

/** Only fields with something in them; `null` when nothing worth a card is left (UX_SPEC §2.4.7). */
function toDTO(url: string, data: Awaited<ReturnType<typeof getLinkPreview>>): LinkPreviewDTO | null {
  const youtubeVideoId = data.youtubeVideoId && YOUTUBE_ID.test(data.youtubeVideoId) ? data.youtubeVideoId : undefined
  const image = youtubeVideoId ? undefined : loadableImage(data.isDirectImage ? data.url : data.image)
  const title = text(data.title, MAX_TITLE)
  if (!youtubeVideoId && !image && !title) return null
  const dto: LinkPreviewDTO = { url }
  const siteName = text(data.siteName, MAX_TITLE)
  const description = text(data.description, MAX_DESCRIPTION)
  if (siteName) dto.siteName = siteName
  if (title) dto.title = title
  if (description) dto.description = description
  if (image) dto.image = image
  if (youtubeVideoId) dto.youtubeVideoId = youtubeVideoId
  return dto
}

export const linkPreviews = {
  /**
   * The card for a post's first link, built by lib's previewer: YouTube,
   * image and ordinary links from the URL alone; only IPFS and a short list
   * of image hosts are fetched (lib/link-preview/fetch). Never rejects for a
   * link that fails: no metadata, an error or a timeout is `null`, no card.
   */
  async get(url: string, options: LinkPreviewOptions = {}): Promise<LinkPreviewDTO | null> {
    if (typeof url !== 'string' || url.length === 0 || url.length > MAX_URL) throw new RpcError('Invalid link', 'BAD_REQUEST')
    if (shouldSkipPreview(url) || !isSafeMediaUrl(url)) return null
    if (options.network === false && canFetchPreview(url)) return null
    try {
      return toDTO(url, await getLinkPreview(url))
    } catch {
      return null
    }
  },
}
