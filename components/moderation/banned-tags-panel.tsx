'use client'

import { useCallback, useEffect, useState } from 'react'
import toast from 'react-hot-toast'
import { HashtagIcon, LockOpenIcon, NoSymbolIcon } from '@heroicons/react/24/outline'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { useAuth } from '@/contexts/auth-context'
import { logger } from '@/lib/logger'
import { cashtagDisplayToStorage, getTagDisplayText, hashtagDisplayToStorage } from '@/lib/post-helpers'
import { listBannedTagPages, type BannedTag } from '@/lib/services/banned-tag-service'
import { moderationServiceFor, tagBanProblem, type ModerationResult } from '@/lib/services/moderation-service'
import { CharterReasonPicker, type SeatedReasonsState } from './charter-reason-picker'

/** What a moderator typed as a tag (`#Dash`, `dash`, `$DASH`), in storage form. */
function typedTagToStorage(typed: string): string {
  const tag = typed.trim()
  return tag.startsWith('$') ? cashtagDisplayToStorage(tag) : hashtagDisplayToStorage(tag)
}

/**
 * The social team's table of banned tags (social v21, docs/SOCIAL_V21.md): ban
 * a tag with a public reason, see the bans in force, lift one. A new post
 * naming a banned tag is refused by the contract; posts written before the ban
 * keep it. Once a team is seated, lifting a ban and banning a tag again change
 * a document's fields, so they cite one of its charter's reasons (41203
 * otherwise). The first ban of a tag is the member's own document and cites
 * none, but which of the two a ban is, is known only once the table is read
 * under the write, so the panel asks for the charter reason either way.
 */
export function BannedTagsPanel({ seatedReasons }: { seatedReasons: SeatedReasonsState }) {
  const { user } = useAuth()
  const service = moderationServiceFor('social')
  const [banned, setBanned] = useState<BannedTag[]>([])
  const [more, setMore] = useState(false)
  /** How many pages of the table the list holds: "Show more" adds one, and a refresh reads them all again. */
  const [pages, setPages] = useState(1)
  const [failed, setFailed] = useState(false)
  const [tag, setTag] = useState('')
  const [reason, setReason] = useState('')
  const [reasonDocumentId, setReasonDocumentId] = useState('')
  const [busy, setBusy] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const listed = await listBannedTagPages(pages)
      setBanned(listed.banned)
      setMore(listed.more)
      setFailed(false)
    } catch (error) {
      logger.warn('Banned tags: could not read the table', error)
      setFailed(true)
    }
  }, [pages])

  useEffect(() => {
    refresh().catch(() => { /* reported inside */ })
  }, [refresh])

  /** The transition reason of a field change: the charter reason a seated team must cite, with the public text. */
  const cited = (text: string) => ({ text, ...(seatedReasons.required && reasonDocumentId ? { reasonDocumentId } : {}) })

  const settle = (result: ModerationResult, succeeded: string) => {
    setBusy(null)
    // The moderator closed the key sheet: nothing was signed.
    if (result.errorCode === 'CANCELLED') return
    if (result.errorCode === 'MAYBE_APPLIED') toast(result.error ?? 'This may have been applied. Check again before retrying.', { duration: 8000 })
    else if (!result.success) toast.error(result.error || 'Action failed')
    else {
      toast.success(succeeded)
      setReasonDocumentId('')
    }
    refresh().catch(() => { /* reported inside */ })
  }

  /** False, with the reason said, while a seated team's charter reason is still unread or unchosen. */
  const charterReady = () => {
    if (seatedReasons.loading || seatedReasons.failed) {
      toast.error(seatedReasons.failed ? 'Could not read the elected team\'s charter; reload and try again' : 'Still reading the elected team\'s charter')
      return false
    }
    if (seatedReasons.required && !reasonDocumentId) {
      toast.error('Choose the charter reason this action is taken on')
      return false
    }
    return true
  }

  const ban = async () => {
    if (!user || busy) return
    const stored = typedTagToStorage(tag)
    const why = reason.trim()
    const problem = tagBanProblem(stored, why)
    if (problem) {
      toast.error(problem)
      return
    }
    if (!charterReady()) return
    setBusy('ban')
    const result = await service.banTag(user.identityId, stored, why, cited(why))
    if (result.success) {
      setTag('')
      setReason('')
    }
    settle(result, `${getTagDisplayText(stored)} is banned from new posts`)
  }

  const lift = async (row: BannedTag) => {
    if (!user || busy || !charterReady()) return
    setBusy(row.tag)
    settle(await service.liftTagBan(user.identityId, row.tag, cited(reason.trim() || 'Ban lifted')), `${getTagDisplayText(row.tag)} can be used again`)
  }

  if (!service.canBanTags()) return null

  return (
    <Card data-testid="banned-tags-panel">
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><HashtagIcon className="h-5 w-5" /> Banned tags</CardTitle>
        <CardDescription>
          A new post naming a banned tag is refused by the network. Posts written before the ban keep the tag, and so do their likes:
          remove those from the post itself. The ban, its reason and who placed it are public.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="banned-tag-name" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Tag</label>
            <input id="banned-tag-name" type="text" value={tag} maxLength={70} placeholder="#spam" onChange={(e) => setTag(e.target.value)}
              className="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-neutral-800 text-sm focus:outline-none focus:ring-2 focus:ring-yappr-500" />
          </div>
          <div>
            <label htmlFor="banned-tag-reason" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Reason (public, recorded on-chain)</label>
            <input id="banned-tag-reason" type="text" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)}
              className="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-neutral-800 text-sm focus:outline-none focus:ring-2 focus:ring-yappr-500" />
          </div>
        </div>
        <CharterReasonPicker id="banned-tag-charter-reason" state={seatedReasons} value={reasonDocumentId} onChange={setReasonDocumentId} />
        <Button variant="destructive" disabled={busy !== null || !tag.trim()} onClick={() => { ban().catch(() => { /* reported inside */ }) }} className="gap-2">
          <NoSymbolIcon className="h-4 w-4" /> {busy === 'ban' ? 'Banning…' : 'Ban tag'}
        </Button>

        {failed ? (
          <p role="alert" className="text-sm text-red-500">Could not read the banned tags. Try again.</p>
        ) : banned.length === 0 ? (
          <p className="text-sm text-gray-500 dark:text-gray-400">No tag is banned.</p>
        ) : (
          <ul className="divide-y divide-gray-200 dark:divide-gray-800 text-sm">
            {banned.map((row) => (
              <li key={row.id} className="flex items-center justify-between gap-3 py-2">
                <span className="min-w-0 break-words">
                  <span className="font-semibold">{getTagDisplayText(row.tag)}</span>
                  {row.reason ? `: ${row.reason}` : ''}
                  {row.moderatedAt ? ` (${new Date(row.moderatedAt).toLocaleDateString()})` : ''}
                </span>
                <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => { lift(row).catch(() => { /* reported inside */ }) }} className="shrink-0 gap-2">
                  <LockOpenIcon className="h-4 w-4" /> {busy === row.tag ? 'Lifting…' : 'Lift'}
                </Button>
              </li>
            ))}
          </ul>
        )}
        {more && !failed && (
          <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => setPages((shown) => shown + 1)}>
            Show more banned tags
          </Button>
        )}
      </CardContent>
    </Card>
  )
}
