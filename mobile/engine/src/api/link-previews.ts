import { isSafeMediaUrl } from '@/lib/media/remote-media'
import { canFetchPreview, fetchPreviewContent, isImageContentType } from '@/lib/link-preview/fetch'
import { parseHtmlForPreview } from '@/lib/link-preview/parse-html'
import type { LinkPreviewData } from '@/lib/link-preview/types'
import { extractYouTubeVideoId, isDirectImageUrl, shouldSkipPreview } from '@/lib/link-preview/urls'
import { RpcError } from '../protocol/envelope'
import { callSignal } from '../rpc/call-signal'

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
  /**
   * Asked without the network for a link only its page could describe:
   * nothing was fetched, and the host offers the media gate in the card's
   * place. The other optional fields are absent.
   */
  gated?: true
}

export interface LinkPreviewOptions {
  /**
   * True: read the page of an IPFS or allow-listed link. Otherwise (the
   * default) answer from the link alone and contact nothing, as for an
   * author whose media the viewer holds back (SAFE-07); a link only its page
   * could describe is then `{ url, gated: true }`.
   */
  network?: boolean
}

const MAX_URL = 2048
const MAX_TITLE = 300
const MAX_DESCRIPTION = 500
const YOUTUBE_ID = /^[A-Za-z0-9_-]{6,32}$/
/** Inside the host's 30 s read deadline, whichever gateways lib tries. */
const FETCH_DEADLINE_MS = 20_000

const text = (value: string | undefined, max: number): string | undefined => {
  const trimmed = value?.replace(/\s+/g, ' ').trim()
  return trimmed ? Array.from(trimmed).slice(0, max).join('') : undefined
}

const loadableImage = (value: string | undefined): string | undefined =>
  value && value.length <= MAX_URL && /^(https|ipfs):\/\//i.test(value) && isSafeMediaUrl(value) ? value : undefined

/** Only fields with something in them; `null` when nothing worth a card is left (UX_SPEC §2.4.7). */
function toDTO(url: string, data: LinkPreviewData): LinkPreviewDTO | null {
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

const hostOf = (url: string): string | undefined => {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return undefined
  }
}

/** The page read, aborted when the host abandons the call or the deadline passes: no further gateway is tried. */
async function fetchWithin(url: string, callSignal: AbortSignal) {
  const controller = new AbortController()
  const abort = () => controller.abort()
  callSignal.addEventListener('abort', abort, { once: true })
  if (callSignal.aborted) abort()
  const timer = setTimeout(abort, FETCH_DEADLINE_MS)
  try {
    return await fetchPreviewContent(url, { signal: controller.signal })
  } finally {
    clearTimeout(timer)
    callSignal.removeEventListener('abort', abort)
  }
}

/**
 * lib/link-preview/preview's steps without its page-lifetime cache: the host
 * caches answers, and a failed fetch must not stick for the engine's life.
 */
async function buildPreview(url: string, signal: AbortSignal): Promise<LinkPreviewData | null> {
  if (isDirectImageUrl(url)) return { url, siteName: hostOf(url), isDirectImage: true }
  const videoId = extractYouTubeVideoId(url)
  if (videoId) return { url, siteName: 'YouTube', youtubeVideoId: videoId }
  if (!canFetchPreview(url)) return null
  const { content, contentType, resolvedUrl } = await fetchWithin(url, signal)
  const loadableUrl = resolvedUrl || url
  if (isImageContentType(contentType)) return { url: loadableUrl, siteName: hostOf(loadableUrl), isDirectImage: true }
  return parseHtmlForPreview(content, loadableUrl)
}

export const linkPreviews = {
  /**
   * The card for a post's first link, built with lib's previewer: YouTube,
   * image and ordinary links from the URL alone; only IPFS and a short list
   * of image hosts are fetched (lib/link-preview/fetch). Never rejects for a
   * link that fails: no metadata, an error, a timeout or an abandoned call is `null`, no card.
   */
  async get(url: string, options: LinkPreviewOptions = {}): Promise<LinkPreviewDTO | null> {
    const signal = callSignal()
    if (typeof url !== 'string' || url.length === 0 || url.length > MAX_URL) throw new RpcError('Invalid link', 'BAD_REQUEST')
    if (shouldSkipPreview(url) || !isSafeMediaUrl(url)) return null
    if (options.network !== true && !isDirectImageUrl(url) && !extractYouTubeVideoId(url) && canFetchPreview(url)) {
      return { url, gated: true }
    }
    try {
      const data = await buildPreview(url, signal)
      return data ? toDTO(url, data) : null
    } catch {
      return null
    }
  },
}
