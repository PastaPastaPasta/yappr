'use client'

import { logger } from '@/lib/logger'
import { EARLIER_PAYMENT_NOTICES, EarlierPaymentNoticeError, HELD_PAYMENT_ERRORS, PAYMENT_PENDING_ERROR } from '@/lib/error-utils'
import { useState, useEffect, useRef, useCallback } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { Modal, ModalTitle } from '@/components/ui/modal'
import { XMarkIcon, SparklesIcon } from '@heroicons/react/24/outline'
import { CheckCircleIcon, ExclamationCircleIcon } from '@heroicons/react/24/solid'
import { buildYapprStateTransitionUri } from 'platform-auth'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { KeyExchangeQR } from '@/components/auth/key-exchange-qr'
import { useBuyYappModal } from '@/hooks/use-buy-yapp-modal'
import { useAuth } from '@/contexts/auth-context'
import { tokenService, MIN_YAPP_PURCHASE } from '@/lib/services/token-service'
import { buildUnsignedDirectPurchaseTransition } from '@/lib/services/token-purchase-builder'
import { identityService } from '@/lib/services/identity-service'
import { tipService, CREDITS_PER_DASH as CREDITS_PER_DASH_NUM } from '@/lib/services/tip-service'
import { YAPP_TOKEN_COSTS, YAPPR_CONTRACT_ID, getConfiguredNetwork } from '@/lib/constants'
import { holdWalletRequest } from '@/lib/services/identity-nonce'
import { forgetWalletRequests } from '@/lib/services/wallet-receipts'
import { walletPaymentOutcome, type PurchasePayment } from '@/lib/services/wallet-payment-outcome'
import { OpenPaymentRequest, REQUEST_EXPIRED_NOTICE } from '@/components/token/open-payment-request'
import { repostsAreQuotes } from '@/lib/contract-topology'

// Preset purchase amounts in whole YAPP (must be >= the on-chain minimum of 100).
const PRESETS = [100, 500, 1000, 5000]

/** "≈ 10 posts, 33 replies, or 100 likes" for a given YAPP amount. */
function formatCoverage(amount: bigint): string {
  const posts = amount / BigInt(YAPP_TOKEN_COSTS.post)
  const replies = amount / BigInt(YAPP_TOKEN_COSTS.reply)
  const likes = amount / BigInt(YAPP_TOKEN_COSTS.like)
  return `≈ ${posts.toString()} posts, ${replies.toString()} replies, or ${likes.toString()} likes`
}

const CREDITS_PER_DASH = BigInt(CREDITS_PER_DASH_NUM) // 1 DASH = 1e11 platform credits

/** BigInt-safe credits → "X.XXXX DASH" (or "N credits" for sub-0.0001 DASH). */
function formatCreditsAsDash(credits: bigint): string {
  const whole = credits / CREDITS_PER_DASH
  const frac = ((credits % CREDITS_PER_DASH) * BigInt(10000)) / CREDITS_PER_DASH
  if (whole === BigInt(0) && frac === BigInt(0)) return `${credits.toString()} credits`
  return `${whole.toString()}.${frac.toString().padStart(4, '0')} DASH`
}

type ModalState = 'input' | 'confirming' | 'needKey' | 'walletSign' | 'processing' | 'success' | 'unconfirmed' | 'error'

const MODAL_TITLES: Record<ModalState, string> = {
  input: 'Buy YAPP',
  confirming: 'Buy YAPP',
  needKey: 'Authorize Purchase',
  walletSign: 'Authorize Purchase',
  processing: 'Buy YAPP',
  success: 'YAPP Purchased!',
  unconfirmed: 'Purchase Not Confirmed',
  error: 'Purchase Failed',
}

// How long the dash-st: QR stays valid before the flow gives up waiting for
// the wallet (matches the key-registration flow's 5-minute window).
const WALLET_SIGN_TIMEOUT_MS = 300000

const UNRESOLVED_PURCHASE = "Your wallet request can no longer be used, and we couldn't read yet whether it went through."

export function BuyYappModal() {
  const { isOpen, reason, signing, close } = useBuyYappModal()
  // Opened for a wallet-login user: skip local signing (their login key is
  // HIGH and can't spend) and the highest-security-key screen, and go straight
  // to the dash-st: QR the wallet that just logged them in can approve.
  const preferWallet = signing === 'wallet'
  const { user, refreshBalance } = useAuth()

  const [amount, setAmount] = useState('100')
  const [state, setState] = useState<ModalState>('input')
  const [error, setError] = useState<string | null>(null)
  // An earlier wallet request was cancelled or settled in this session: said once, until the next payment starts.
  const [notice, setNotice] = useState<string | null>(null)
  const [yappBalance, setYappBalance] = useState<bigint | null>(null)
  const [creditBalance, setCreditBalance] = useState<number | null>(null)
  const [pricePerToken, setPricePerToken] = useState<bigint | null>(null)
  const [loading, setLoading] = useState(false)
  const [showCosts, setShowCosts] = useState(false)
  // Remote wallet signing (dash-st: QR): the unsigned purchase URI, and
  // whether the silent wait for it has run out. The purchase is detected by
  // the token-history record its nonce leaves (#950).
  const [walletUri, setWalletUri] = useState<string | null>(null)
  const [walletExpired, setWalletExpired] = useState(false)
  // The QR this modal session built, shown again by "Check again" while it may still execute.
  const shownRequestRef = useRef<{ ownerId: string; key: string; uri: string; payment: PurchasePayment } | null>(null)

  // An account switch ends the modal session: the QR and any wallet work in flight belong to the old identity.
  const sessionIdentity = user?.identityId
  const identityRef = useRef(sessionIdentity)
  useEffect(() => {
    if (identityRef.current === sessionIdentity) return
    identityRef.current = sessionIdentity
    close()
  }, [sessionIdentity, close])
  // Generation counter guarding handleWalletSign's async steps: bumped on every
  // start/back/close so a superseded invocation can't overwrite a fresh QR or
  // baseline after its awaits resolve.
  const walletSessionRef = useRef(0)

  useEffect(() => {
    if (isOpen && user) {
      setLoading(true)
      void Promise.all([
        tokenService.getBalance(user.identityId).then(setYappBalance).catch(() => setYappBalance(null)),
        identityService.getBalance(user.identityId).then(b => setCreditBalance(b.confirmed)).catch(() => setCreditBalance(null)),
        tokenService.getPricePerToken().then(setPricePerToken).catch(() => setPricePerToken(null)),
      ]).finally(() => setLoading(false))
    }
  }, [isOpen, user])

  useEffect(() => {
    if (!isOpen) {
      setAmount('100')
      setState('input')
      setError(null)
      setShowCosts(false)
      setWalletUri(null)
      setWalletExpired(false)
      shownRequestRef.current = null
      setNotice(null)
      walletSessionRef.current++
    }
  }, [isOpen])

  // Keep token/credit values as BigInt end-to-end so the signed amount and cap
  // can never diverge from what the UI showed.
  const amountBig = /^\d+$/.test(amount) ? BigInt(amount) : BigInt(0)
  const costCredits = pricePerToken !== null ? pricePerToken * amountBig : null
  const costDashLabel = costCredits !== null ? formatCreditsAsDash(costCredits) : '—'

  const handleAmountChange = (value: string) => {
    if (/^\d*$/.test(value)) {
      setAmount(value)
      setError(null)
    }
  }

  const handleContinue = () => {
    if (amountBig < MIN_YAPP_PURCHASE) {
      setError(`Minimum purchase is ${MIN_YAPP_PURCHASE} YAPP`)
      return
    }
    if (costCredits === null) {
      setError('Price unavailable right now — please try again')
      return
    }
    if (creditBalance !== null && costCredits > BigInt(Math.floor(creditBalance))) {
      setError('Not enough DASH credits for this purchase')
      return
    }
    setState('confirming')
    setError(null)
  }

  // The earlier requests the notice a payment attempt raised is about, and the account it started for.
  const noticeRef = useRef<{ owner: string; nonces: bigint[] } | null>(null)
  // Once that notice is on screen for its own account, exactly those requests stop holding payments back.
  const identityId = user?.identityId
  useEffect(() => {
    const notice = noticeRef.current
    if (!isOpen || !error || !EARLIER_PAYMENT_NOTICES.includes(error) || !identityId || notice?.owner !== identityId) return
    noticeRef.current = null
    forgetWalletRequests(identityId, YAPPR_CONTRACT_ID, notice.nonces).catch(err => logger.warn('Could not record a payment notice as seen:', err))
  }, [isOpen, error, identityId])

  // A shown request whose outcome this modal is about to show: a later payment no longer needs to read it.
  const forgetShownRequest = useCallback(() => {
    const shown = shownRequestRef.current
    if (!shown) return
    forgetWalletRequests(shown.ownerId, YAPPR_CONTRACT_ID, [shown.payment.nonce])
      .catch(err => logger.warn('Could not forget a settled wallet request:', err))
  }, [])

  // Shared tail of both purchase paths (local signing and remote wallet
  // signing): refresh the credit balance, tell other YAPP balance views (e.g.
  // the sidebar dropdown) to refresh, and show the success screen.
  const finishPurchase = useCallback(() => {
    forgetShownRequest()
    shownRequestRef.current = null
    refreshBalance().catch(err => logger.error('Failed to refresh balance:', err))
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('yapp-balance-changed'))
    setState('success')
  }, [refreshBalance, forgetShownRequest])

  // A QR this session showed can no longer execute and whether it paid can't be read yet: nothing else is
  // built or signed until "Check again" settles it.
  const showUnresolved = useCallback(() => {
    walletSessionRef.current++
    setWalletUri(null)
    setWalletExpired(false)
    setError(UNRESOLVED_PURCHASE)
    setState('unconfirmed')
  }, [])

  // The QR this session showed paid.
  const shownRequestPaid = useCallback((payment: PurchasePayment) => {
    setAmount(payment.amount.toString())
    if (user) tokenService.getBalance(user.identityId).then(setYappBalance).catch(() => {})
    finishPurchase()
  }, [user, finishPurchase])

  // The QR this session showed can never pay, and didn't: the next purchase builds a new one.
  const showExpired = useCallback(() => {
    walletSessionRef.current++
    forgetShownRequest()
    shownRequestRef.current = null
    setWalletUri(null)
    setWalletExpired(false)
    setError(null)
    setNotice(REQUEST_EXPIRED_NOTICE)
    setState(preferWallet ? 'confirming' : 'needKey')
  }, [preferWallet, forgetShownRequest])

  const handleBuy = async () => {
    if (!user || costCredits === null) return
    noticeRef.current = null
    // This session showed a QR: it is shown again while it can execute, or its purchase is looked up.
    if (shownRequestRef.current) {
      startWalletSign()
      return
    }
    setState('processing')
    setNotice(null)
    setError(null)
    // Cap the spend at the exact cost the user just confirmed. If the on-chain
    // price rose since, the transition is rejected rather than silently overspending.
    const session = walletSessionRef.current
    const result = await tokenService.buyYapp(user.identityId, amountBig, costCredits)
    // The modal closed (an account switch, a sign-out elsewhere) while it ran: its answer belongs to that session.
    if (walletSessionRef.current !== session) return
    if (result.success) {
      tokenService.getBalance(user.identityId).then(setYappBalance).catch(() => {})
      finishPurchase()
    } else if (result.errorCode === 'CANCELLED') {
      // The user closed the key sheet; nothing was sent. The key screen offers the wallet instead.
      setState('needKey')
    } else if (result.errorCode === 'NEEDS_CRITICAL_KEY') {
      // Purchases must be signed with the CRITICAL key and none is usable here.
      setError("That key can't approve this. Use your wallet instead.")
      setState('needKey')
    } else {
      // Sent, but not confirmed: no "Try Again", which could buy twice.
      setState(result.errorCode === 'UNCONFIRMED' ? 'unconfirmed' : 'error')
      if (result.heldNonces) noticeRef.current = { owner: user.identityId, nonces: result.heldNonces }
      setError(result.error || 'Purchase failed')
    }
  }

  // Leave the dash-st: QR screen, optionally with a message. Falls back to
  // the key screen — or, for a wallet-login user who has no key to offer,
  // back to the confirmation so they can retry in the wallet. Bumping
  // the generation counter discards any in-flight build so a late resolve
  // can't put a stale QR back on screen.
  const exitWalletSign = useCallback((message: string | null) => {
    walletSessionRef.current++
    setWalletUri(null)
    setWalletExpired(false)
    setError(message)
    setState(preferWallet ? 'confirming' : 'needKey')
  }, [preferWallet])

  /**
   * Alternative to signing with the CRITICAL key here: build the unsigned purchase
   * transition and show it as a dash-st: QR for a remote wallet (e.g. Dash Evo
   * Tool) to sign and broadcast — the same channel key registration uses.
   */
  const handleWalletSign = async () => {
    if (!user || costCredits === null) return
    noticeRef.current = null
    const session = ++walletSessionRef.current
    setNotice(null)
    setState('walletSign')
    setError(null)
    setWalletUri(null)
    setWalletExpired(false)
    const key = `${amountBig}:${costCredits}`
    try {
      // This session's QR is shown again for the same purchase while it may still execute, and holds any
      // other back. Once it can't, its nonce says whether it paid: until that is read, nothing else is built.
      const shown = shownRequestRef.current?.ownerId === user.identityId ? shownRequestRef.current : null
      if (shown) {
        const hold = await holdWalletRequest(user.identityId, YAPPR_CONTRACT_ID, shown.payment.nonce)
        if (walletSessionRef.current !== session) return
        if (hold === 'gone') {
          const outcome = await walletPaymentOutcome(user.identityId, shown.payment)
          if (walletSessionRef.current !== session) return
          if (outcome === 'paid') shownRequestPaid(shown.payment)
          else if (outcome === 'not-paid') showExpired()
          else showUnresolved()
          return
        }
        if (hold === 'held' || shown.key !== key) {
          exitWalletSign(PAYMENT_PENDING_ERROR)
          return
        }
        setWalletUri(shown.uri)
        return
      }
      const request = await buildUnsignedDirectPurchaseTransition(user.identityId, amountBig, costCredits)
      // Abandoned before its QR went up: no wallet has it, so free its nonce.
      if (walletSessionRef.current !== session) {
        await request.discard()
        return
      }
      const uri = buildYapprStateTransitionUri(request.bytes, getConfiguredNetwork())
      shownRequestRef.current = { ownerId: user.identityId, key, uri, payment: request.payment }
      setWalletUri(uri)
    } catch (err) {
      if (walletSessionRef.current !== session) return
      logger.error('Failed to build wallet signing request:', err)
      if (err instanceof EarlierPaymentNoticeError) noticeRef.current = { owner: user.identityId, nonces: err.nonces }
      exitWalletSign(err instanceof Error && HELD_PAYMENT_ERRORS.includes(err.message) ? err.message : 'Could not prepare the wallet signing request — please try again')
    }
  }

  const startWalletSign = () => {
    handleWalletSign().catch(err => logger.error('Failed to start wallet signing:', err))
  }

  // While the dash-st: QR is up, look its nonce up until the wallet's purchase
  // lands (its token-history record appears) or the nonce goes to something
  // else (the request can never pay). The wait has a silent budget; when it
  // runs out the QR gives way to a "check again" prompt rather than a visible
  // countdown.
  useEffect(() => {
    const shown = shownRequestRef.current
    if (state !== 'walletSign' || !walletUri || !user || !shown) return
    const identityId = user.identityId

    const budget = setTimeout(() => {
      setWalletUri(null)
      setWalletExpired(true)
    }, WALLET_SIGN_TIMEOUT_MS)

    let finished = false
    let reading = false
    const poll = setInterval(() => {
      if (reading) return
      reading = true
      walletPaymentOutcome(identityId, shown.payment).then(outcome => {
        if (finished) return
        if (outcome === 'paid') {
          finished = true
          shownRequestPaid(shown.payment)
        } else if (outcome === 'not-paid') {
          finished = true
          showExpired()
        }
      }).catch(() => {
        // Transient read failures — keep polling.
      }).finally(() => { reading = false })
    }, 5000)

    return () => {
      finished = true
      clearTimeout(budget)
      clearInterval(poll)
    }
  }, [state, walletUri, user, shownRequestPaid, showExpired])

  const handleClose = () => {
    if (state === 'processing') return
    close()
  }

  // The request this session showed can't pay any more: the next purchase builds a new one.
  const paymentRequestCancelled = useCallback((message: string) => {
    shownRequestRef.current = null
    setError(null)
    setNotice(message)
    setState(current => (current === 'error' ? 'confirming' : current))
  }, [])

  const shownPayment = shownRequestRef.current?.payment ?? null
  const errorNotice = error === PAYMENT_PENDING_ERROR && user
    ? (
      <OpenPaymentRequest
        identityId={user.identityId}
        shown={shownPayment}
        onCancelled={paymentRequestCancelled}
        onShownPaid={() => { if (shownPayment) shownRequestPaid(shownPayment) }}
      />
    )
    : error
      ? <p className="text-red-500 text-sm">{error}</p>
      : notice && <p className="text-green-600 dark:text-green-500 text-sm">{notice}</p>

  return (
    <Modal open={isOpen} onOpenChange={handleClose} className="w-[420px] max-w-[90vw]">
                    <ModalTitle className="mb-4">
                      <SparklesIcon className="h-6 w-6 text-yappr-500" />
                      {MODAL_TITLES[state]}
                    </ModalTitle>
                    <Dialog.Description className="sr-only">
                      Buy YAPP tokens to post, comment, and like on Yappr.
                    </Dialog.Description>

                    <button
                      onClick={handleClose}
                      aria-label="Close Buy YAPP modal"
                      className="absolute top-4 right-4 p-2 hover:bg-gray-100 dark:hover:bg-gray-800 rounded-full transition-colors"
                      disabled={state === 'processing'}
                    >
                      <XMarkIcon className="h-5 w-5" />
                    </button>

                    {state === 'input' && (
                      <div className="space-y-4">
                        {reason && (
                          <p className="text-sm bg-yappr-500/10 text-yappr-500 rounded-lg px-3 py-2">{reason}</p>
                        )}
                        <p className="text-gray-600 dark:text-gray-400 text-sm">
                          YAPP powers posting, comments, and likes. Buy in bundles of {MIN_YAPP_PURCHASE.toString()}+ — the upfront stake keeps spam out.{' '}
                          <button
                            onClick={() => setShowCosts(v => !v)}
                            className="text-yappr-500 hover:underline font-medium"
                            aria-expanded={showCosts}
                          >
                            {showCosts ? 'Hide action costs' : 'See action costs'}
                          </button>
                        </p>

                        {showCosts && (
                          <div className="text-sm bg-gray-50 dark:bg-neutral-800 rounded-lg px-3 py-2 space-y-1">
                            <div className="flex justify-between">
                              <span className="text-gray-600 dark:text-gray-400">Post</span>
                              <span className="font-medium">{YAPP_TOKEN_COSTS.post} YAPP</span>
                            </div>
                            <div className="flex justify-between">
                              <span className="text-gray-600 dark:text-gray-400">Reply</span>
                              <span className="font-medium">{YAPP_TOKEN_COSTS.reply} YAPP</span>
                            </div>
                            <div className="flex justify-between">
                              <span className="text-gray-600 dark:text-gray-400">Like</span>
                              <span className="font-medium">{YAPP_TOKEN_COSTS.like} YAPP</span>
                            </div>
                            <div className="flex justify-between">
                              <span className="text-gray-600 dark:text-gray-400">Repost</span>
                              {/* v10: a repost is a (content-less quote) post, priced as one. */}
                              <span className="font-medium">{repostsAreQuotes() ? YAPP_TOKEN_COSTS.post : YAPP_TOKEN_COSTS.repost} YAPP</span>
                            </div>
                            <p className="text-xs text-gray-500 pt-1">
                              Costs are fixed in the contract and can&apos;t change under you. Following, bookmarking, and browsing are free.
                            </p>
                          </div>
                        )}

                        <div className="text-sm text-gray-500 space-y-0.5">
                          <div>Your YAPP: <span className="font-medium">{loading ? '…' : yappBalance !== null ? yappBalance.toString() : '—'}</span></div>
                          <div>Your credits: <span className="font-medium">{loading ? '…' : creditBalance !== null ? tipService.formatDash(tipService.creditsToDash(creditBalance)) : '—'}</span></div>
                        </div>

                        <div>
                          <label htmlFor="buy-yapp-amount" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Amount (YAPP)</label>
                          <input
                            id="buy-yapp-amount"
                            type="text"
                            inputMode="numeric"
                            value={amount}
                            onChange={(e) => handleAmountChange(e.target.value)}
                            placeholder="100"
                            className="w-full px-4 py-3 rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-neutral-800 text-lg font-mono focus:outline-none focus:ring-2 focus:ring-yappr-500 focus:border-transparent"
                          />
                        </div>

                        <div className="flex gap-2 overflow-x-auto">
                          {PRESETS.map((preset) => (
                            <button
                              key={preset}
                              onClick={() => { setAmount(preset.toString()); setError(null) }}
                              className={`px-2.5 py-1.5 rounded-full text-xs font-medium transition-colors whitespace-nowrap ${
                                amount === preset.toString()
                                  ? 'bg-yappr-500 text-white'
                                  : 'bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700'
                              }`}
                            >
                              {preset}
                            </button>
                          ))}
                        </div>

                        <div className="text-sm bg-gray-50 dark:bg-neutral-800 rounded-lg px-3 py-2 space-y-1">
                          <div className="flex justify-between">
                            <span className="text-gray-600 dark:text-gray-400">Cost</span>
                            <span className="font-medium">{costDashLabel}</span>
                          </div>
                          {amountBig > BigInt(0) && (
                            <p className="text-xs text-gray-500">{formatCoverage(amountBig)}</p>
                          )}
                        </div>

                        {error && <p className="text-red-500 text-sm">{error}</p>}

                        <Button onClick={handleContinue} className="w-full" disabled={amountBig <= BigInt(0) || loading}>
                          Continue
                        </Button>
                      </div>
                    )}

                    {state === 'confirming' && (
                      <div className="space-y-4">
                        <div className="bg-gray-50 dark:bg-neutral-800 rounded-lg p-4 space-y-2">
                          <div className="flex justify-between">
                            <span className="text-gray-600 dark:text-gray-400">Buying</span>
                            <span className="font-bold text-lg">{amountBig.toString()} YAPP</span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-gray-600 dark:text-gray-400">Cost</span>
                            <span className="font-medium">{costDashLabel}</span>
                          </div>
                          <p className="text-xs text-gray-500">{formatCoverage(amountBig)}</p>
                        </div>
                        {errorNotice}
                        <div className="flex gap-3">
                          <Button onClick={() => { setState('input'); setError(null) }} variant="outline" className="flex-1">Back</Button>
                          {preferWallet ? (
                            <Button
                              onClick={startWalletSign}
                              className="flex-1"
                            >
                              Approve in wallet
                            </Button>
                          ) : (
                            <Button onClick={handleBuy} className="flex-1">Confirm &amp; Buy</Button>
                          )}
                        </div>
                        {preferWallet && (
                          <p className="text-xs text-gray-500 text-center">
                            You&apos;ll approve this purchase in the Dash wallet you just logged in with — no key ever touches this browser.
                          </p>
                        )}
                      </div>
                    )}

                    {state === 'needKey' && (
                      <div className="space-y-4">
                        <p className="text-sm text-gray-600 dark:text-gray-400">
                          Buying YAPP spends DASH credits, which needs your account&apos;s{' '}
                          <span className="font-medium text-gray-900 dark:text-gray-100">highest-security</span> key.
                          Your sign-in key can post but not spend, so approve this purchase in the Dash wallet
                          that holds it.
                        </p>
                        <div className="flex justify-between text-sm bg-gray-50 dark:bg-neutral-800 rounded-lg px-3 py-2">
                          <span className="text-gray-600 dark:text-gray-400">Buying {amountBig.toString()} YAPP</span>
                          <span className="font-medium">{costDashLabel}</span>
                        </div>
                        {errorNotice}
                        <div className="flex gap-3">
                          <Button
                            onClick={() => { setState('confirming'); setError(null) }}
                            variant="outline"
                            className="flex-1"
                          >
                            Back
                          </Button>
                          <Button
                            onClick={startWalletSign}
                            className="flex-1"
                          >
                            Approve in wallet
                          </Button>
                        </div>
                        <div className="border-t border-gray-200 dark:border-gray-700 pt-3">
                          <Button onClick={handleBuy} variant="outline" className="w-full">
                            Use your highest-security key instead
                          </Button>
                        </div>
                      </div>
                    )}

                    {state === 'walletSign' && (
                      <div className="space-y-4">
                        <div className="flex justify-between text-sm bg-gray-50 dark:bg-neutral-800 rounded-lg px-3 py-2">
                          <span className="text-gray-600 dark:text-gray-400">Buying {amountBig.toString()} YAPP</span>
                          <span className="font-medium">{costDashLabel}</span>
                        </div>
                        {walletUri ? (
                          <>
                            <KeyExchangeQR uri={walletUri} size={200} />
                            <div className="flex items-center justify-center gap-2 text-sm text-gray-500">
                              <Spinner size="sm" className="border-yappr-500" />
                              Waiting for the wallet to sign &amp; broadcast…
                            </div>
                          </>
                        ) : walletExpired ? (
                          <div className="py-6 text-center space-y-4">
                            <p className="font-medium text-gray-900 dark:text-white">Haven&apos;t seen the purchase land yet</p>
                            <p className="text-sm text-gray-600 dark:text-gray-400">
                              If your wallet already broadcast it, your balance will update shortly. Otherwise check again to show the request again.
                            </p>
                            <Button
                              onClick={startWalletSign}
                              className="w-full"
                            >
                              Check again
                            </Button>
                          </div>
                        ) : (
                          <div className="py-8 text-center space-y-4">
                            <Spinner size="lg" className="mx-auto border-yappr-500" />
                            <p className="text-gray-600 dark:text-gray-400">Preparing signing request…</p>
                          </div>
                        )}
                        <Button
                          onClick={() => exitWalletSign(null)}
                          variant="outline"
                          className="w-full"
                        >
                          Back
                        </Button>
                      </div>
                    )}

                    {state === 'processing' && (
                      <div className="py-8 text-center space-y-4">
                        <Spinner size="lg" className="mx-auto border-yappr-500" />
                        <p className="text-gray-600 dark:text-gray-400">Purchasing YAPP…</p>
                        <p className="text-xs text-gray-500">Please wait, this may take a moment.</p>
                      </div>
                    )}

                    {state === 'success' && (
                      <div className="py-4 text-center space-y-4">
                        <CheckCircleIcon className="h-16 w-16 text-green-500 mx-auto" />
                        <div>
                          <p className="text-lg font-medium">Purchased {amountBig.toString()} YAPP</p>
                          {yappBalance !== null && (
                            <p className="text-gray-600 dark:text-gray-400">New balance: {yappBalance.toString()} YAPP</p>
                          )}
                        </div>
                        <Button onClick={close} className="w-full">Done</Button>
                      </div>
                    )}

                    {state === 'unconfirmed' && (
                      <div className="py-4 text-center space-y-4">
                        <ExclamationCircleIcon className="h-16 w-16 text-amber-500 mx-auto" />
                        <div className="space-y-2">
                          <p className="text-lg font-medium">Couldn&apos;t confirm your purchase</p>
                          <p className="text-sm text-gray-600 dark:text-gray-400">{error}</p>
                          <p className="text-xs text-gray-500">Check your YAPP balance before buying again.</p>
                        </div>
                        <div className="flex gap-3">
                          <Button onClick={close} variant="outline" className="flex-1">Close</Button>
                          {/* A wallet request is looked up by its nonce; a local purchase leaves the balance as the check. */}
                          {shownRequestRef.current && <Button onClick={startWalletSign} className="flex-1">Check again</Button>}
                        </div>
                      </div>
                    )}

                    {state === 'error' && (
                      <div className="py-4 text-center space-y-4">
                        <ExclamationCircleIcon className="h-16 w-16 text-red-500 mx-auto" />
                        <div>
                          <p className="text-lg font-medium">Purchase Failed</p>
                          {errorNotice}
                        </div>
                        <div className="flex gap-3">
                          <Button onClick={close} variant="outline" className="flex-1">Close</Button>
                          <Button onClick={() => setState('input')} className="flex-1">Try Again</Button>
                        </div>
                      </div>
                    )}
    </Modal>
  )
}
