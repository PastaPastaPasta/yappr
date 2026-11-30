'use client'

import { useEffect, useRef, useState } from 'react'
import { logger } from '@/lib/logger'
import { PAYMENT_PENDING_ERROR } from '@/lib/error-utils'
import { YAPPR_CONTRACT_ID } from '@/lib/constants'
import { cancelWalletRequests, holdWalletRequest, type VoidOutcome } from '@/lib/services/identity-nonce'
import { forgetWalletRequests, reviewEarlierRequests } from '@/lib/services/wallet-receipts'
import type { WalletPayment } from '@/lib/services/wallet-payment-outcome'
import { Button } from '@/components/ui/button'

export const REQUEST_CANCELLED_NOTICE = 'Your earlier request was cancelled. You can pay now.'
export const REQUEST_EXPIRED_NOTICE = 'Your earlier request can no longer be used, and it didn’t go through. You can pay now.'
const EARLIER_PAID_NOTICE = 'Your earlier payment request went through. Check your balance before paying again.'
const NO_LONGER_OPEN_NOTICE = 'Your earlier payment request is no longer open, and it may have gone through. Check your balance before paying again.'
const UNKNOWN_MESSAGE = 'Your earlier payment request may have gone through. Check again in a moment.'
const OPEN_MESSAGE = 'That request couldn’t be cancelled right now. Try again in a moment.'

/**
 * Shown where a payment was held back by a wallet request started earlier
 * (#777): cancelling spends that request's nonce, so a wallet that scanned it
 * can no longer pay it, and only then may another payment go out. Every
 * earlier request is then read from its receipt (#950,
 * `lib/services/wallet-receipts.ts`): `onShownPaid` runs when the one this
 * modal showed (`shown`) paid; otherwise `onCancelled` runs, with the notice
 * to show, once none of them can pay any more and whether each paid is known.
 * A paid one is forgotten only as its notice goes up.
 */
export function OpenPaymentRequest({ identityId, shown, onCancelled, onShownPaid }: {
  identityId: string
  shown: WalletPayment | null
  onCancelled: (notice: string) => void
  onShownPaid: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  // Whether one earlier request is spent and whether it paid can't be read yet: "Check again" reads it again.
  const [checking, setChecking] = useState(false)
  // Every request this notice has reviewed: one whose receipt goes meanwhile (another tab showed its outcome) is
  // read again here, never taken as cancelled.
  const reviewed = useRef<bigint[]>(shown ? [shown.nonce] : [])
  const mounted = useRef(true)
  useEffect(() => () => { mounted.current = false }, [])

  const forget = (nonces: bigint[]) => {
    reviewed.current = reviewed.current.filter(nonce => !nonces.includes(nonce))
    forgetWalletRequests(identityId, YAPPR_CONTRACT_ID, nonces).catch(error => logger.warn('Could not forget settled wallet requests:', error))
  }

  const review = async (cancelled: VoidOutcome | null) => {
    const { paid, maybe, live, unknown } = await reviewEarlierRequests(identityId, YAPPR_CONTRACT_ID, reviewed.current, shown ?? undefined)
    // Anything this read did not return it proved unpaid; the rest stays under review.
    reviewed.current = [...paid, ...maybe, ...live, ...unknown]
    // One message at a time, and only what it says is forgotten: a "may have gone through" waits its own turn.
    const told = paid.length > 0 ? paid : maybe
    const notice = paid.length > 0 ? EARLIER_PAID_NOTICE : NO_LONGER_OPEN_NOTICE
    if (!mounted.current) return
    // The success screen says nothing about other requests that paid: they stay to be shown next time.
    if (shown && paid.includes(shown.nonce)) return onShownPaid()
    if (live.length > 0 || cancelled === 'open') {
      setChecking(false)
      if (told.length > 0) forget(told)
      setMessage(told.length > 0 ? `${notice} ${OPEN_MESSAGE}` : OPEN_MESSAGE)
      return
    }
    if (unknown.length > 0) {
      setChecking(true)
      setMessage(UNKNOWN_MESSAGE)
      return
    }
    if (told.length > 0) {
      forget(told)
      return onCancelled(notice)
    }
    onCancelled(cancelled === 'unknown' ? NO_LONGER_OPEN_NOTICE : REQUEST_CANCELLED_NOTICE)
  }

  const run = (step: () => Promise<void>) => {
    setBusy(true)
    setMessage(null)
    step()
      .catch(error => {
        logger.error('Could not settle the earlier payment request:', error)
        if (mounted.current) setMessage(checking ? UNKNOWN_MESSAGE : OPEN_MESSAGE)
      })
      .finally(() => {
        if (mounted.current) setBusy(false)
      })
  }

  const cancel = () => run(async () => {
    // This modal's own request is reserved again first when it lost its reservation, so the cancel voids it too.
    if (shown) await holdWalletRequest(identityId, YAPPR_CONTRACT_ID, shown.nonce)
    const { outcome, spent, cancelled } = await cancelWalletRequests(identityId, YAPPR_CONTRACT_ID)
    // One taken before the no-op is read whatever becomes of its receipt meanwhile; one the no-op took never paid.
    reviewed.current = [...new Set([...reviewed.current, ...spent])].filter(nonce => !cancelled.includes(nonce))
    await review(outcome)
  })

  const checkAgain = () => run(() => review(null))

  return (
    <div className="space-y-2">
      <p className="text-red-500 text-sm">{message ?? PAYMENT_PENDING_ERROR}</p>
      {checking ? (
        <Button variant="outline" size="sm" onClick={checkAgain} disabled={busy}>
          {busy ? 'Checking…' : 'Check again'}
        </Button>
      ) : (
        <Button variant="outline" size="sm" onClick={cancel} disabled={busy}>
          {busy ? 'Cancelling…' : 'Cancel earlier request'}
        </Button>
      )}
    </div>
  )
}
