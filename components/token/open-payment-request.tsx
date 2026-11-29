'use client'

import { useEffect, useRef, useState } from 'react'
import { logger } from '@/lib/logger'
import { PAYMENT_PENDING_ERROR } from '@/lib/error-utils'
import { YAPPR_CONTRACT_ID } from '@/lib/constants'
import { cancelWalletRequests, type VoidOutcome } from '@/lib/services/identity-nonce'
import { Button } from '@/components/ui/button'

const OUTCOME_MESSAGES: Record<Exclude<VoidOutcome, 'cancelled'>, string> = {
  executed: 'Your earlier payment request was used before it could be cancelled. Check your balance before paying again.',
  unknown: 'Your earlier payment request may have gone through. Check your balance before paying again.',
  open: 'That request couldn’t be cancelled right now. Try again in a moment.',
}

/**
 * Shown where a payment was held back by a wallet request started earlier
 * (#777): cancelling spends that request's nonce, so a wallet that scanned it
 * can no longer pay it, and only then may another payment go out.
 * `onCancelled` runs once nothing of it can pay.
 */
export function OpenPaymentRequest({ identityId, onCancelled }: { identityId: string; onCancelled: () => void }) {
  const [cancelling, setCancelling] = useState(false)
  const [outcome, setOutcome] = useState<Exclude<VoidOutcome, 'cancelled'> | null>(null)
  const mounted = useRef(true)
  useEffect(() => () => { mounted.current = false }, [])

  const cancel = () => {
    setCancelling(true)
    setOutcome(null)
    cancelWalletRequests(identityId, YAPPR_CONTRACT_ID)
      .then(result => {
        if (!mounted.current) return
        if (result === 'cancelled') onCancelled()
        else setOutcome(result)
      })
      .catch(error => {
        logger.error('Could not cancel the earlier payment request:', error)
        if (mounted.current) setOutcome('open')
      })
      .finally(() => {
        if (mounted.current) setCancelling(false)
      })
  }

  return (
    <div className="space-y-2">
      <p className="text-red-500 text-sm">{outcome ? OUTCOME_MESSAGES[outcome] : PAYMENT_PENDING_ERROR}</p>
      {(outcome === null || outcome === 'open') && (
        <Button variant="outline" size="sm" onClick={cancel} disabled={cancelling}>
          {cancelling ? 'Cancelling…' : 'Cancel earlier request'}
        </Button>
      )}
    </div>
  )
}
