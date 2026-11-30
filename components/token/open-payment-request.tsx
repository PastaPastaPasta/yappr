'use client'

import { useEffect, useRef, useState } from 'react'
import { logger } from '@/lib/logger'
import { PAYMENT_PENDING_ERROR } from '@/lib/error-utils'
import { YAPPR_CONTRACT_ID } from '@/lib/constants'
import { cancelWalletRequests } from '@/lib/services/identity-nonce'
import { earlierRequestOutcome, walletPaymentOutcome, type WalletPayment, type WalletPaymentOutcome } from '@/lib/services/wallet-payment-outcome'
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
 * can no longer pay it, and only then may another payment go out. A request
 * whose nonce was taken before the cancel is looked up by that nonce (#950),
 * and so is the one this modal showed (`shown`): `onShownPaid` runs when that
 * one paid; otherwise `onCancelled` runs, with the notice to show, once none
 * of them can pay any more and whether each paid is known.
 */
export function OpenPaymentRequest({ identityId, shown, onCancelled, onShownPaid }: {
  identityId: string
  shown: WalletPayment | null
  onCancelled: (notice: string) => void
  onShownPaid: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  // Nonces whose requests were taken before the cancel and still need looking up.
  const [spent, setSpent] = useState<bigint[] | null>(null)
  const mounted = useRef(true)
  useEffect(() => () => { mounted.current = false }, [])

  // The requests taken before the cancel, and this modal's own request whatever the cancel found: one whose
  // reservation was lost may still execute, and nothing may be offered beside it.
  const resolve = async (taken: bigint[]) => {
    const nonces = shown && !taken.includes(shown.nonce) ? [...taken, shown.nonce] : taken
    if (nonces.length === 0) return onCancelled(NO_LONGER_OPEN_NOTICE)
    const outcomes: WalletPaymentOutcome[] = []
    for (const nonce of nonces) {
      const own = shown?.nonce === nonce
      const outcome = own && shown ? await walletPaymentOutcome(identityId, shown) : await earlierRequestOutcome(identityId, nonce)
      if (!mounted.current) return
      if (own && outcome === 'paid') return onShownPaid()
      if (own && outcome === 'open') {
        setSpent(null)
        setMessage(OPEN_MESSAGE)
        return
      }
      outcomes.push(outcome)
    }
    if (outcomes.some(outcome => outcome === 'open' || outcome === 'unknown')) {
      setSpent(taken)
      setMessage(UNKNOWN_MESSAGE)
      return
    }
    if (outcomes.includes('paid')) onCancelled(EARLIER_PAID_NOTICE)
    else onCancelled(taken.length === 0 && !shown ? NO_LONGER_OPEN_NOTICE : REQUEST_CANCELLED_NOTICE)
  }

  const run = (step: () => Promise<void>) => {
    setBusy(true)
    setMessage(null)
    step()
      .catch(error => {
        logger.error('Could not settle the earlier payment request:', error)
        if (mounted.current) setMessage(spent ? UNKNOWN_MESSAGE : OPEN_MESSAGE)
      })
      .finally(() => {
        if (mounted.current) setBusy(false)
      })
  }

  const cancel = () => run(async () => {
    const result = await cancelWalletRequests(identityId, YAPPR_CONTRACT_ID)
    if (!mounted.current) return
    if (result.outcome === 'open') setMessage(OPEN_MESSAGE)
    else if (result.outcome === 'cancelled' && !shown) onCancelled(REQUEST_CANCELLED_NOTICE)
    else await resolve(result.spent)
  })

  const checkAgain = () => run(() => resolve(spent ?? []))

  return (
    <div className="space-y-2">
      <p className="text-red-500 text-sm">{message ?? PAYMENT_PENDING_ERROR}</p>
      {spent ? (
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
