'use client'

import { useEffect, useRef, useState } from 'react'
import { logger } from '@/lib/logger'
import { PAYMENT_PENDING_ERROR } from '@/lib/error-utils'
import { YAPPR_CONTRACT_ID } from '@/lib/constants'
import { cancelWalletRequests, forgetWalletRequest, holdWalletRequest } from '@/lib/services/identity-nonce'
import { earlierRequestOutcome, walletPaymentOutcome, type WalletPayment, type WalletPaymentOutcome } from '@/lib/services/wallet-payment-outcome'
import { Button } from '@/components/ui/button'

export const REQUEST_CANCELLED_NOTICE = 'Your earlier request was cancelled. You can pay now.'
export const REQUEST_EXPIRED_NOTICE = 'Your earlier request can no longer be used, and it didn’t go through. You can pay now.'
const EARLIER_PAID_NOTICE = 'Your earlier payment request went through. Check your balance before paying again.'
const NO_LONGER_OPEN_NOTICE = 'Your earlier payment request is no longer open, and it may have gone through. Check your balance before paying again.'
const UNKNOWN_MESSAGE = 'Your earlier payment request may have gone through. Check again in a moment.'
const OPEN_MESSAGE = 'That request couldn’t be cancelled right now. Try again in a moment.'

/**
 * Every nonce a cancel found taken, per identity, for as long as this tab
 * lives: the request it belonged to is no longer stored, so no later cancel
 * reports it again, and it must be looked up before any payment is offered,
 * however often this notice is closed and shown again. A nonce leaves only
 * once it is proved paid or not.
 */
const takenNonces = new Map<string, bigint[]>()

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
  const resolve = async () => {
    const taken = takenNonces.get(identityId) ?? []
    const nonces = shown && !taken.includes(shown.nonce) ? [...taken, shown.nonce] : taken
    if (nonces.length === 0) return onCancelled(NO_LONGER_OPEN_NOTICE)
    const outcomes: WalletPaymentOutcome[] = []
    const paid: bigint[] = []
    for (const nonce of nonces) {
      const own = shown?.nonce === nonce
      const outcome = own && shown ? await walletPaymentOutcome(identityId, shown) : await earlierRequestOutcome(identityId, nonce)
      if (outcome === 'not-paid') forget([nonce])
      if (outcome === 'paid') paid.push(nonce)
      if (!mounted.current) return
      if (own && outcome === 'paid') {
        // The success screen says nothing about other requests that paid: they stay to be shown next time.
        forget([nonce])
        return onShownPaid()
      }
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
    // A paid one is forgotten only as its notice goes up, so a lookup the user never saw is done again.
    forget(paid)
    onCancelled(paid.length > 0 ? EARLIER_PAID_NOTICE : REQUEST_CANCELLED_NOTICE)
  }

  const forget = (settled: bigint[]) => {
    takenNonces.set(identityId, (takenNonces.get(identityId) ?? []).filter(nonce => !settled.includes(nonce)))
    // A payment no longer needs to read them either.
    for (const nonce of settled) {
      forgetWalletRequest(identityId, YAPPR_CONTRACT_ID, nonce).catch(error => logger.warn('Could not forget a settled wallet request:', error))
    }
  }

  // Looks the given taken nonces up now: those that never paid are forgotten, and those that paid are returned,
  // to be forgotten once that is shown.
  const paidAmong = async (nonces: bigint[]) => {
    const paid: bigint[] = []
    for (const nonce of nonces) {
      const outcome = await earlierRequestOutcome(identityId, nonce)
      if (outcome === 'not-paid') forget([nonce])
      if (outcome === 'paid') paid.push(nonce)
    }
    return paid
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
    // Remembered before anything else: the requests are no longer stored, whether or not this notice is still up.
    const known = takenNonces.get(identityId) ?? []
    const taken = [...known, ...result.spent.filter(nonce => !known.includes(nonce))]
    takenNonces.set(identityId, taken)
    if (!mounted.current) return
    if (result.outcome === 'open') {
      // This modal's own request is matched against its own payment first, taken or not: one that paid succeeds.
      if (shown && await walletPaymentOutcome(identityId, shown) === 'paid') {
        if (!mounted.current) return
        forget([shown.nonce])
        return onShownPaid()
      }
      const paid = await paidAmong(result.spent.filter(nonce => nonce !== shown?.nonce))
      if (!mounted.current) return
      forget(paid)
      setMessage(paid.length > 0 ? `${EARLIER_PAID_NOTICE} ${OPEN_MESSAGE}` : OPEN_MESSAGE)
    }
    else if (result.outcome === 'unknown' && taken.length === 0 && !shown) onCancelled(NO_LONGER_OPEN_NOTICE)
    else if (result.outcome === 'cancelled' && taken.length === 0 && !shown) onCancelled(REQUEST_CANCELLED_NOTICE)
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
