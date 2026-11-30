'use client'

import { useEffect, useRef, useState } from 'react'
import { logger } from '@/lib/logger'
import { PAYMENT_PENDING_ERROR } from '@/lib/error-utils'
import { YAPPR_CONTRACT_ID } from '@/lib/constants'
import { cancelWalletRequests, holdWalletRequest } from '@/lib/services/identity-nonce'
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
  // Every nonce a cancel found taken, kept across cancels: the request it belonged to is no longer stored, so a
  // later cancel can't report it again, and it must be looked up before anything is offered.
  const taken = useRef<bigint[]>([])
  const mounted = useRef(true)
  useEffect(() => () => { mounted.current = false }, [])

  // The requests taken before the cancel, and this modal's own request whatever the cancel found: one whose
  // reservation was lost may still execute, and nothing may be offered beside it.
  const resolve = async () => {
    const nonces = shown && !taken.current.includes(shown.nonce) ? [...taken.current, shown.nonce] : taken.current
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
      setSpent(taken.current)
      setMessage(UNKNOWN_MESSAGE)
      return
    }
    if (outcomes.includes('paid')) onCancelled(EARLIER_PAID_NOTICE)
    else onCancelled(REQUEST_CANCELLED_NOTICE)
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
    // This modal's own request is reserved again first when it lost its reservation, so the cancel voids it too.
    if (shown) await holdWalletRequest(identityId, YAPPR_CONTRACT_ID, shown.nonce)
    const result = await cancelWalletRequests(identityId, YAPPR_CONTRACT_ID)
    if (!mounted.current) return
    taken.current = [...taken.current, ...result.spent.filter(nonce => !taken.current.includes(nonce))]
    if (result.outcome === 'open') setMessage(OPEN_MESSAGE)
    else if (result.outcome === 'unknown' && taken.current.length === 0 && !shown) onCancelled(NO_LONGER_OPEN_NOTICE)
    else if (result.outcome === 'cancelled' && taken.current.length === 0 && !shown) onCancelled(REQUEST_CANCELLED_NOTICE)
    else await resolve()
  })

  const checkAgain = () => run(resolve)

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
