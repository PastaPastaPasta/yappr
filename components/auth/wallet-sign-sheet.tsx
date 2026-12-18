'use client'

import { useEffect, useState, useSyncExternalStore } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { DevicePhoneMobileIcon } from '@heroicons/react/24/outline'
import { Modal, ModalTitle } from '@/components/ui/modal'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { KeyExchangeQR } from '@/components/auth/key-exchange-qr'
import { sessionIsLive } from '@/lib/auth/critical-key'
import {
  currentWalletSignRequest,
  settleWalletSignRequest,
  subscribeWalletSignRequests,
  type WalletSignRequest,
} from '@/lib/app-connect/wallet-sign'
import { logger } from '@/lib/logger'

const POLL_MS = 3_000
/** How long to watch before "No answer yet"; the request itself stays signable for longer. Never shown as a countdown. */
const WATCH_MS = 5 * 60_000
const SESSION_CHECK_MS = 250

/**
 * The one sheet that hands a write to the wallet (lib/app-connect/wallet-sign.ts):
 * the `dashpay://sign` link and its QR code, then a quiet wait while the
 * write's effect is polled for. "Enter a key instead" hands the action back
 * to the typed-key path; closing stops waiting (the wallet may still approve
 * the request until it expires, which the caller accounts for).
 */
export function WalletSignSheet() {
  const request = useSyncExternalStore(subscribeWalletSignRequests, currentWalletSignRequest, () => null)
  return request ? <WalletSignView key={request.id} request={request} /> : null
}

type View = { kind: 'building' } | { kind: 'waiting'; uri: string } | { kind: 'quiet'; uri: string } | { kind: 'failed' }

function WalletSignView({ request }: { request: WalletSignRequest }) {
  const { prompt, identityId, session } = request
  const [view, setView] = useState<View>({ kind: 'building' })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const started = Date.now()
    const poll = async () => {
      if (cancelled) return
      if (!sessionIsLive(identityId, session)) {
        settleWalletSignRequest(request, 'closed')
        return
      }
      try {
        const found = await prompt.check()
        if (cancelled) return
        if (found !== 'pending') {
          settleWalletSignRequest(request, found)
          return
        }
      } catch (error) {
        logger.debug('Wallet request: check failed, will retry:', error)
      }
      if (Date.now() - started > WATCH_MS) {
        setView((current) => (current.kind === 'waiting' ? { kind: 'quiet', uri: current.uri } : current))
        return
      }
      timer = setTimeout(() => { poll().catch(() => { /* reported inside */ }) }, POLL_MS)
    }
    setView({ kind: 'building' })
    prompt.uri()
      .then((uri) => {
        if (cancelled) return
        setView({ kind: 'waiting', uri })
        timer = setTimeout(() => { poll().catch(() => { /* reported inside */ }) }, POLL_MS)
      })
      .catch((error) => {
        logger.warn('Wallet request: could not build it:', error)
        if (!cancelled) setView({ kind: 'failed' })
      })
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [request, prompt, identityId, session, attempt])

  // A sign-out or a switch of account takes the request off screen at once, not at the next poll.
  useEffect(() => {
    const timer = setInterval(() => {
      if (!sessionIsLive(identityId, session)) settleWalletSignRequest(request, 'closed')
    }, SESSION_CHECK_MS)
    return () => clearInterval(timer)
  }, [request, identityId, session])

  const close = () => settleWalletSignRequest(request, 'closed')

  return (
    <Modal open onOpenChange={(open) => { if (!open) close() }} className="w-[420px] max-w-[90vw]">
      <ModalTitle>
        <DevicePhoneMobileIcon className="h-6 w-6 text-yappr-500" />
        {prompt.title}
      </ModalTitle>
      <Dialog.Description className="text-sm text-gray-600 dark:text-gray-400 mb-4" data-testid="wallet-sign-why">
        {prompt.why}
      </Dialog.Description>
      {view.kind === 'building' && (
        <div role="status" className="flex justify-center py-8"><Spinner size="lg" /></div>
      )}
      {view.kind === 'failed' && (
        <div className="flex flex-col items-center gap-4 py-4">
          <p role="alert" className="text-sm text-gray-600 dark:text-gray-400 text-center">
            The request for your wallet couldn&apos;t be prepared. Check your connection and try again.
          </p>
          <Button onClick={() => setAttempt((n) => n + 1)} className="w-full">Try again</Button>
        </div>
      )}
      {(view.kind === 'waiting' || view.kind === 'quiet') && (
        <>
          <KeyExchangeQR uri={view.uri} size={220} />
          {view.kind === 'waiting' ? (
            <p role="status" data-testid="wallet-sign-waiting" className="mt-4 flex items-center justify-center gap-2 text-sm text-gray-500 dark:text-gray-400">
              <Spinner size="xs" />
              Waiting for your wallet…
            </p>
          ) : (
            <div className="mt-4 flex flex-col items-center gap-3">
              <p className="text-sm text-gray-600 dark:text-gray-400 text-center">No answer from your wallet yet.</p>
              <Button data-testid="wallet-sign-check-again" onClick={() => setAttempt((n) => n + 1)} className="w-full">Check again</Button>
            </div>
          )}
        </>
      )}
      <div className="mt-4 flex flex-col gap-2">
        {prompt.fallback && (
          <Button variant="ghost" data-testid="wallet-sign-fallback" onClick={() => settleWalletSignRequest(request, 'fallback')} className="w-full text-sm">
            {prompt.fallback}
          </Button>
        )}
        <Button variant="outline" data-testid="wallet-sign-cancel" onClick={close} className="w-full">Cancel</Button>
      </div>
    </Modal>
  )
}
