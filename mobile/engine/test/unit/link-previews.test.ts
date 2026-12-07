import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { linkPreviews } from '../../src/api/link-previews'
import { startWithSignal } from '../../src/rpc/call-signal'
import { linkPreviewDTO, validate } from '../../src/dto/validate'

const fetchMock = vi.fn<typeof fetch>()

const html = (body: string) =>
  new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('linkPreviews.get', () => {
  it('gives a YouTube link its video id from the URL alone', async () => {
    const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
    const preview = await linkPreviews.get(url, { network: true })
    expect(preview).toEqual({ url, siteName: 'YouTube', youtubeVideoId: 'dQw4w9WgXcQ' })
    expect(validate(linkPreviewDTO, preview)).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('shows a direct image link as its own image, without fetching it', async () => {
    const url = 'https://example.com/photos/cat.jpg'
    expect(await linkPreviews.get(url, { network: true })).toEqual({ url, siteName: 'example.com', image: url })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('has no card for an ordinary page, which is never contacted', async () => {
    expect(await linkPreviews.get('https://dash.org/news', { network: true })).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("reads an allow-listed host's page for its title, description and image", async () => {
    const url = 'https://i.imgur.com/gallery-one'
    fetchMock.mockResolvedValue(
      html(
        `<meta property="og:title" content="A   cat &amp; a dog"><meta property="og:description" content="Two friends">` +
          `<meta property="og:image" content="https://i.imgur.com/abc.png"><meta property="og:site_name" content="Imgur">`,
      ),
    )
    const preview = await linkPreviews.get(url, { network: true })
    expect(preview).toEqual({
      url,
      siteName: 'Imgur',
      title: 'A cat & a dog',
      description: 'Two friends',
      image: 'https://i.imgur.com/abc.png',
    })
    expect(validate(linkPreviewDTO, preview)).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('drops an image that is not a loadable https or ipfs URL, and caps long text', async () => {
    const url = 'https://i.imgur.com/gallery-two'
    fetchMock.mockResolvedValue(
      html(`<title>${'t'.repeat(400)}</title><meta property="og:image" content="http://i.imgur.com/plain.png">`),
    )
    const preview = await linkPreviews.get(url, { network: true })
    expect(preview?.image).toBeUndefined()
    expect(preview?.title).toHaveLength(300)
  })

  it('contacts nothing with the network off: a link only its page could describe comes back gated', async () => {
    const page = 'https://i.imgur.com/gallery-three'
    const gated = await linkPreviews.get(page, { network: false })
    expect(gated).toEqual({ url: page, gated: true })
    expect(validate(linkPreviewDTO, gated)).toEqual([])
    const ipfs = 'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
    expect(await linkPreviews.get(ipfs, { network: false })).toEqual({ url: ipfs, gated: true })
    expect(await linkPreviews.get('https://dash.org/news', { network: false })).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
    const video = 'https://youtu.be/dQw4w9WgXcQ'
    expect(await linkPreviews.get(video, { network: false })).toMatchObject({ youtubeVideoId: 'dQw4w9WgXcQ' })
    const image = 'https://i.imgur.com/cat.png'
    expect(await linkPreviews.get(image, { network: false })).toEqual({ url: image, siteName: 'i.imgur.com', image })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('asks again after a failed fetch rather than keeping the failure', async () => {
    const url = 'https://i.imgur.com/gallery-retry'
    fetchMock.mockRejectedValueOnce(new Error('offline'))
    expect(await linkPreviews.get(url, { network: true })).toBeNull()
    fetchMock.mockResolvedValueOnce(html('<meta property="og:title" content="Back online">'))
    expect(await linkPreviews.get(url, { network: true })).toMatchObject({ title: 'Back online' })
  })

  it('has no card when the fetch fails or the page has nothing to show', async () => {
    fetchMock.mockRejectedValueOnce(new Error('offline'))
    expect(await linkPreviews.get('https://i.imgur.com/gallery-four', { network: true })).toBeNull()
    fetchMock.mockResolvedValueOnce(new Response('', { status: 500, headers: { 'content-type': 'text/html' } }))
    expect(await linkPreviews.get('https://i.imgur.com/gallery-five', { network: true })).toBeNull()
    fetchMock.mockResolvedValueOnce(html('<p>no metadata</p>'))
    expect(await linkPreviews.get('https://i.imgur.com/gallery-six', { network: true })).toBeNull()
  })

  it('gives up on a fetch that outlasts its deadline', async () => {
    vi.useFakeTimers()
    try {
      fetchMock.mockReturnValueOnce(new Promise<Response>(() => undefined))
      const pending = linkPreviews.get('https://i.imgur.com/gallery-stalled', { network: true })
      await vi.advanceTimersByTimeAsync(20_000)
      expect(await pending).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  describe('a page read through IPFS gateways', () => {
    const ipfs = 'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
    /** A gateway that never answers, and fails as fetch does once its request is aborted. */
    const stalled = (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))),
      )
    const signalOf = (call: number) => fetchMock.mock.calls[call][1]?.signal

    it('tries no further gateway once the host abandons the call', async () => {
      fetchMock.mockImplementation(stalled)
      const call = new AbortController()
      const pending = startWithSignal(call.signal, () => linkPreviews.get(ipfs, { network: true }))
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
      call.abort()
      expect(await pending).toBeNull()
      expect(signalOf(0)?.aborted).toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('aborts the gateway in flight when the deadline passes, and tries no other', async () => {
      vi.useFakeTimers()
      try {
        fetchMock.mockImplementation(stalled)
        const pending = linkPreviews.get(ipfs, { network: true })
        await vi.advanceTimersByTimeAsync(19_999)
        const inFlight = fetchMock.mock.calls.length - 1
        expect(signalOf(inFlight)?.aborted).toBe(false)
        await vi.advanceTimersByTimeAsync(1)
        expect(signalOf(inFlight)?.aborted).toBe(true)
        expect(await pending).toBeNull()
        await vi.advanceTimersByTimeAsync(30_000)
        expect(fetchMock).toHaveBeenCalledTimes(inFlight + 1)
      } finally {
        vi.useRealTimers()
      }
    })
  })

  it('keeps whole characters when it caps long text', async () => {
    fetchMock.mockResolvedValueOnce(html(`<title>${'😀'.repeat(400)}</title>`))
    const preview = await linkPreviews.get('https://i.imgur.com/gallery-emoji', { network: true })
    expect(Array.from(preview?.title ?? '')).toHaveLength(300)
    expect(preview?.title).toBe('😀'.repeat(300))
  })

  it('reads no page unless asked to', async () => {
    expect(await linkPreviews.get('https://i.imgur.com/gallery-default')).toEqual({ url: 'https://i.imgur.com/gallery-default', gated: true })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('validates a gated answer as the link and the flag alone', () => {
    expect(validate(linkPreviewDTO, { url: 'ipfs://x', gated: true })).toEqual([])
    expect(validate(linkPreviewDTO, { url: 'ipfs://x', gated: true, title: 'Leaked' })).toEqual(['$.title: unexpected key'])
    expect(validate(linkPreviewDTO, { url: 'ipfs://x', gated: false })).not.toEqual([])
  })

  it('skips local hosts and refuses a missing link', async () => {
    expect(await linkPreviews.get('http://localhost:3000/a.png', { network: true })).toBeNull()
    await expect(linkPreviews.get('')).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })
})
