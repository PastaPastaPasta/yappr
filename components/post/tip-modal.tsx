'use client'

import { filterPaymentUris } from '@/lib/utils/payment-uri'
import { logger } from '@/lib/logger';
import { EARLIER_PAYMENT_NOTICES, EarlierPaymentNoticeError, HELD_PAYMENT_ERRORS, PAYMENT_PENDING_ERROR } from '@/lib/error-utils';
import toast from 'react-hot-toast'
import { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { Modal, ModalTitle } from '@/components/ui/modal'
import { XMarkIcon, CurrencyDollarIcon, QrCodeIcon, WalletIcon, BookmarkIcon, SparklesIcon } from '@heroicons/react/24/outline'
import { CheckCircleIcon, ExclamationCircleIcon } from '@heroicons/react/24/solid'
import { buildYapprStateTransitionUri } from 'platform-auth'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { KeyExchangeQR } from '@/components/auth/key-exchange-qr'
import { useTipModal } from '@/hooks/use-tip-modal'
import { useAuth } from '@/contexts/auth-context'
import { tipService, MIN_TIP_CREDITS } from '@/lib/services/tip-service'
import { tipHistoryService } from '@/lib/services/tip-history-service'
import { tokenService } from '@/lib/services/token-service'
import { buildUnsignedYappTipTransition } from '@/lib/services/token-transfer-builder'
import { identityService } from '@/lib/services/identity-service'
import { MIN_YAPP_TIP, YAPPR_CONTRACT_ID, getConfiguredNetwork } from '@/lib/constants'
import { holdWalletRequest } from '@/lib/services/identity-nonce'
import { forgetWalletRequests } from '@/lib/services/wallet-receipts'
import { walletPaymentOutcome, type TransferPayment } from '@/lib/services/wallet-payment-outcome'
import { OpenPaymentRequest, REQUEST_EXPIRED_NOTICE } from '@/components/token/open-payment-request'
import { TIP_MESSAGE_MAX_LENGTH, type TipTargetKind } from '@/lib/tip-note'
import { targetKindOf, yappIsLocked } from '@/lib/contract-topology'
import { creditTipsEnabled } from '@/lib/feature-flags'
import { PaymentSchemeIcon, getPaymentLabel, truncateAddress, PAYMENT_SCHEME_LABELS } from '@/components/ui/payment-icons'
import { PaymentQRCodeDialog } from '@/components/ui/payment-qr-dialog'
import { hasRealProfile } from '@/components/post/post-author-line'
import type { ParsedPaymentUri } from '@/lib/types'
import {
  getTransferKey,
  hasTransferKey,
  storeTransferKey,
} from '@/lib/secure-storage'

// Preset tip amounts in DASH (credits tab) and whole YAPP (YAPP tab).
const PRESET_AMOUNTS = [0.001, 0.005, 0.01, 0.05]
const YAPP_PRESETS = [1, 5, 25, 100]

// How long the dash-st: QR stays valid before the flow gives up waiting for
// the wallet. Matches the buy-YAPP flow's window.
const WALLET_SIGN_TIMEOUT_MS = 300000
const UNRESOLVED_TIP = "Your wallet request can no longer be used, and we couldn't read yet whether it went through."

type ModalState =
  | 'input'
  | 'confirming'
  | 'needKey'
  | 'walletSign'
  | 'processing'
  | 'confirming-landed'
  | 'success'
  | 'save-prompt'
  | 'unconfirmed'
  | 'error'
type PaymentTab = 'yapp' | 'credits' | 'crypto'
type KeySource = 'prefilled' | 'manual' | null

/**
 * The tab the modal opens on: YAPP, the provable path, wherever YAPP can move.
 * Where it is locked (v10 onwards, and always where it is not transferable,
 * v15: `yappIsLocked()` reads `yappIsTransferable()`) there is no YAPP tab at
 * all; tips are credit tips, unless the build leaves those out too
 * (`creditTipsEnabled()`), and then only the recipient's own payment
 * addresses remain.
 */
function defaultTab(): PaymentTab {
  if (!yappIsLocked()) return 'yapp'
  return creditTipsEnabled() ? 'credits' : 'crypto'
}

/** The tip flow's primary-action styling, on every step that has one. */
const AMBER_BUTTON = 'flex-1 bg-amber-500 hover:bg-amber-600 text-white'
const AMBER_BUTTON_WIDE = 'w-full bg-amber-500 hover:bg-amber-600 text-white'

// Only these steps retitle the modal; every other one is still "Send Tip".
const MODAL_TITLES: Partial<Record<ModalState, string>> = {
  success: 'Tip Sent!',
  error: 'Transfer Failed',
}

interface AmountPresetsProps {
  presets: number[]
  /** Unit shown on each chip, e.g. "YAPP" or "DASH". */
  unit: string
  /** The amount currently in the input, as typed. */
  value: string
  onSelect: (preset: string) => void
}

/** The row of quick-pick amount chips, shared by the YAPP and DASH tabs. */
function AmountPresets({ presets, unit, value, onSelect }: AmountPresetsProps) {
  return (
    <div className="flex gap-2 overflow-x-auto">
      {presets.map((preset) => (
        <button
          key={preset}
          onClick={() => onSelect(preset.toString())}
          className={`px-2.5 py-1.5 rounded-full text-xs font-medium transition-colors whitespace-nowrap ${
            value === preset.toString()
              ? 'bg-amber-500 text-white'
              : 'bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700'
          }`}
        >
          {preset} {unit}
        </button>
      ))}
    </div>
  )
}

export function TipModal() {
  const { isOpen, post, recipient, close } = useTipModal()
  const { user, refreshBalance } = useAuth()

  // Derive recipient info from either post.author or direct recipient
  const recipientInfo = useMemo(() => {
    if (post) {
      return {
        id: post.author.id,
        displayName: hasRealProfile(post.author.displayName, post.author.id) ? post.author.displayName : undefined,
        username: post.author.username,
      }
    }
    if (recipient) {
      return recipient
    }
    return null
  }, [post, recipient])

  // What the tip's public note names, so the proof can be found again. Only a
  // post/reply tip has one; a profile tip transfers YAPP with no target.
  const tipTarget = useMemo<{ kind: TipTargetKind; id: string } | undefined>(
    () => (post ? { kind: targetKindOf(post), id: post.id } : undefined),
    [post]
  )

  const [amount, setAmount] = useState('')
  const [yappAmount, setYappAmount] = useState('1')
  const [tipMessage, setTipMessage] = useState('')
  const [transferKey, setTransferKey] = useState('')
  const [state, setState] = useState<ModalState>('input')
  const [error, setError] = useState<string | null>(null)
  // An earlier wallet request was cancelled or settled in this session: said once, until the next payment starts.
  const [notice, setNotice] = useState<string | null>(null)
  const [balance, setBalance] = useState<number | null>(null)
  const [loadingBalance, setLoadingBalance] = useState(false)
  const [yappBalance, setYappBalance] = useState<bigint | null>(null)
  // Whether this browser holds a CRITICAL key for the tipper. Token
  // transitions need one; without it the tip has to go out to the wallet.
  const [canSignLocally, setCanSignLocally] = useState<boolean | null>(null)

  // Payment URI support
  // `null` while the recipient's addresses are still loading.
  const [paymentUris, setPaymentUris] = useState<ParsedPaymentUri[] | null>(null)
  const [paymentUrisFailed, setPaymentUrisFailed] = useState(false)
  const [activeTab, setActiveTab] = useState<PaymentTab>(defaultTab)
  const [selectedQrPayment, setSelectedQrPayment] = useState<ParsedPaymentUri | null>(null)
  const [showQrDialog, setShowQrDialog] = useState(false)

  // Remote wallet signing (dash-st: QR): the unsigned transfer URI, whether the
  // silent wait ran out, and the moment the QR went up — the tip is detected by
  // its own `transfer` document appearing on chain after that moment.
  const [walletUri, setWalletUri] = useState<string | null>(null)
  const [walletExpired, setWalletExpired] = useState(false)
  // The QR this modal session built, shown again by "Check again" while it may still execute. The tip is
  // detected by the token-history record its nonce leaves (#950).
  const shownRequestRef = useRef<{ ownerId: string; key: string; uri: string; payment: TransferPayment } | null>(null)

  // An account switch ends the modal session: the QR and any wallet work in flight belong to the old identity.
  const sessionIdentity = user?.identityId
  const identityRef = useRef(sessionIdentity)
  useEffect(() => {
    if (identityRef.current === sessionIdentity) return
    identityRef.current = sessionIdentity
    close()
  }, [sessionIdentity, close])
  const walletSessionRef = useRef(0)

  // Transfer key persistence (credits tab only)
  const [keySource, setKeySource] = useState<KeySource>(null)
  const usedTransferKeyRef = useRef<string | null>(null)

  // Fetch user balances when modal opens
  useEffect(() => {
    if (isOpen && user) {
      setLoadingBalance(true)
      const identityId = user.identityId
      void Promise.all([
        identityService.getBalance(identityId).then(b => setBalance(b.confirmed)).catch(() => setBalance(null)),
        yappIsLocked()
          ? Promise.resolve()
          : tokenService.getBalance(identityId).then(setYappBalance).catch(() => setYappBalance(null)),
      ]).finally(() => setLoadingBalance(false))
    }
  }, [isOpen, user])

  // Fetch recipient's payment URIs when modal opens
  useEffect(() => {
    if (!isOpen || !recipientInfo) return
    // A reopen for another recipient must not show this one's late answer.
    let cancelled = false
    setPaymentUrisFailed(false)
    import('@/lib/services/unified-profile-service')
      .then(({ unifiedProfileService }) => unifiedProfileService.getPaymentUris(recipientInfo.id))
      .then((uris) => {
        if (!cancelled) setPaymentUris(filterPaymentUris(uris))
      })
      .catch((error) => {
        logger.warn('Tip: could not load payment addresses', error)
        if (cancelled) return
        setPaymentUris([])
        setPaymentUrisFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [isOpen, recipientInfo])

  // Check for stored transfer key when modal opens
  useEffect(() => {
    if (isOpen && user) {
      const storedKey = getTransferKey(user.identityId)
      if (storedKey) {
        setTransferKey(storedKey)
        setKeySource('prefilled')
      } else {
        setKeySource(null)
      }
    }
  }, [isOpen, user])

  // Reset state when modal closes
  useEffect(() => {
    if (!isOpen) {
      setAmount('')
      setYappAmount('1')
      setTipMessage('')
      setTransferKey('')
      setState('input')
      setError(null)
      setActiveTab(defaultTab())
      setPaymentUris(null)
      setPaymentUrisFailed(false)
      setSelectedQrPayment(null)
      setShowQrDialog(false)
      setKeySource(null)
      setWalletUri(null)
      setWalletExpired(false)
      setYappBalance(null)
      setCanSignLocally(null)
      shownRequestRef.current = null
      setNotice(null)
      walletSessionRef.current++
      usedTransferKeyRef.current = null
    }
  }, [isOpen])

  const yappAmountBig = /^\d+$/.test(yappAmount) ? BigInt(yappAmount) : BigInt(0)
  // The text that rides along in the tip note, normalised once: the note that
  // gets signed and the match used to find it again must never disagree.
  const noteMessage = tipMessage.trim() || undefined

  const handleAmountChange = (value: string) => {
    // Only allow valid decimal numbers with up to 8 decimal places
    if (/^\d*\.?\d{0,8}$/.test(value) || value === '') {
      setAmount(value)
      setError(null)
    }
  }

  const handleYappAmountChange = (value: string) => {
    if (/^\d*$/.test(value)) {
      setYappAmount(value)
      setError(null)
    }
  }

  const handleTransferKeyChange = (value: string) => {
    setTransferKey(value)
    // If user types anything different from the prefilled key, mark as manual
    if (keySource === 'prefilled' && user) {
      const storedKey = getTransferKey(user.identityId)
      if (value !== storedKey) {
        setKeySource('manual')
      }
    } else if (value && keySource === null) {
      setKeySource('manual')
    }
  }

  const handleContinue = () => {
    if (activeTab === 'yapp') {
      if (yappAmountBig < MIN_YAPP_TIP) {
        setError(`Minimum tip is ${MIN_YAPP_TIP.toString()} YAPP`)
        return
      }
      if (yappBalance !== null && yappAmountBig > yappBalance) {
        setError('Not enough YAPP for this tip')
        return
      }
      // Probed here rather than on open: it costs an identity fetch, and a user
      // who only wanted the DASH or crypto tab should never pay for it.
      if (user && canSignLocally === null) {
        tokenService.canSignTokenTransitions(user.identityId)
          .then(setCanSignLocally)
          .catch(() => setCanSignLocally(false))
      }
      setState('confirming')
      setError(null)
      return
    }

    const dashAmount = parseFloat(amount)
    if (isNaN(dashAmount) || dashAmount <= 0) {
      setError('Please enter a valid amount')
      return
    }

    const credits = tipService.dashToCredits(dashAmount)
    if (credits < MIN_TIP_CREDITS) {
      setError(`Minimum tip is ${tipService.formatDash(tipService.creditsToDash(MIN_TIP_CREDITS))}`)
      return
    }

    if (balance !== null && credits > balance) {
      setError('Insufficient balance')
      return
    }

    if (!transferKey.trim()) {
      setError('Please enter your transfer key')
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

  // Shared tail of both YAPP paths: refresh balances, drop the cached tip
  // pages so the new proof can show up, and land on the success screen.
  const finishYappTip = useCallback(() => {
    forgetShownRequest()
    shownRequestRef.current = null
    if (user) tokenService.getBalance(user.identityId).then(setYappBalance).catch(() => {})
    // The transfer also burned a little DASH in fees, so the credit balance the
    // auth context caches is stale too.
    refreshBalance().catch(err => logger.error('Failed to refresh balance:', err))
    tipHistoryService.clearCache()
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('yapp-balance-changed'))
    setState('success')
  }, [user, refreshBalance, forgetShownRequest])

  // A QR this session showed can no longer execute and whether it paid can't be read yet: nothing else is
  // built or signed until "Check again" settles it.
  const showUnresolved = useCallback(() => {
    walletSessionRef.current++
    setWalletUri(null)
    setWalletExpired(false)
    setError(UNRESOLVED_TIP)
    setState('unconfirmed')
  }, [])

  // The QR this session showed can never pay, and didn't: the next tip builds a new one.
  const showExpired = useCallback(() => {
    walletSessionRef.current++
    forgetShownRequest()
    shownRequestRef.current = null
    setWalletUri(null)
    setWalletExpired(false)
    setError(null)
    setNotice(REQUEST_EXPIRED_NOTICE)
    setState(canSignLocally ? 'confirming' : 'needKey')
  }, [canSignLocally, forgetShownRequest])

  const handleSendYappTip = async () => {
    if (!user || !recipientInfo) return
    noticeRef.current = null
    // This session showed a QR: it is shown again while it can execute, or its tip is looked up.
    if (shownRequestRef.current) {
      startWalletSign()
      return
    }
    setState('processing')
    setNotice(null)
    setError(null)
    const session = walletSessionRef.current
    const result = await tipService.sendYappTipLocal(
      user.identityId,
      recipientInfo.id,
      yappAmountBig,
      tipTarget,
      noteMessage
    )
    // The modal closed (an account switch, a sign-out elsewhere) while it ran: its answer belongs to that session.
    if (walletSessionRef.current !== session) return

    if (result.errorCode === 'CANCELLED') {
      // The user closed the key sheet; nothing was sent. The key screen offers the wallet instead.
      setState('needKey')
      return
    }

    if (result.errorCode === 'NEEDS_CRITICAL_KEY') {
      setError("That key can't approve this. Use your wallet instead.")
      setState('needKey')
      return
    }

    if (result.success) {
      finishYappTip()
    } else if (result.errorCode === 'UNCONFIRMED') {
      // Broadcast went out, the proof has not shown up yet. Never offer a plain
      // retry here — a second press would move the money twice.
      setError(result.error ?? null)
      setState('unconfirmed')
    } else {
      setState('error')
      if (result.heldNonces) noticeRef.current = { owner: user.identityId, nonces: result.heldNonces }
      setError(result.error || 'Tip failed')
    }
  }

  /**
   * Re-ask the chain whether a tip we could not confirm has landed.
   *
   * Deliberately no time floor, unlike the wallet path's own match: if the
   * chain's clock ran behind ours the tip is real but sits before the moment
   * we sent it, and a floor would hide it.
   */
  const recheckTip = useCallback(async () => {
    if (!user || !recipientInfo) return null
    const match = tipService.tipMatch(recipientInfo.id, yappAmountBig, tipTarget, noteMessage)
    return tipService.confirmYappTip(user.identityId, match)
  }, [user, recipientInfo, yappAmountBig, tipTarget, noteMessage])

  /**
   * Ask the chain first, act second. Both "check again" buttons go through
   * here, so neither the "couldn't confirm" screen nor the expired QR — which
   * the user could scan into a SECOND transfer — offers a fresh send before
   * the first one has been ruled out. `onStillMissing` runs only when no proof
   * turned up, and neither runs once the modal session that asked has ended
   * (closed, or the account switched).
   */
  const checkTipLanded = (onStillMissing: () => void) => {
    const session = walletSessionRef.current
    setState('confirming-landed')
    recheckTip()
      .then(result => {
        if (walletSessionRef.current !== session) return
        if (result?.success) {
          finishYappTip()
          return
        }
        setError(result?.error ?? null)
        onStillMissing()
      })
      .catch(err => {
        if (walletSessionRef.current !== session) return
        logger.error('Tip re-check failed:', err)
        onStillMissing()
      })
  }

  // Leave the dash-st: QR screen. Bumping the generation counter discards any
  // in-flight build so a late resolve can't put a stale QR back on screen.
  const exitWalletSign = useCallback((message: string | null) => {
    walletSessionRef.current++
    setWalletUri(null)
    setWalletExpired(false)
    setError(message)
    setState(canSignLocally ? 'confirming' : 'needKey')
  }, [canSignLocally])

  /**
   * Build the unsigned transfer and show it as a dash-st: QR for a remote
   * wallet to sign with its CRITICAL key and broadcast — the same channel
   * buying YAPP and registering keys use.
   */
  const handleWalletSign = async () => {
    if (!user || !recipientInfo) return
    noticeRef.current = null
    const invalid = tipService.validateYappTip(user.identityId, recipientInfo.id, yappAmountBig)
    if (invalid) {
      setState('input')
      setError(invalid.error ?? 'Invalid tip')
      return
    }
    const session = ++walletSessionRef.current
    setNotice(null)
    setState('walletSign')
    setError(null)
    setWalletUri(null)
    setWalletExpired(false)
    const key = JSON.stringify([recipientInfo.id, yappAmountBig.toString(), tipTarget ?? null, noteMessage ?? null])
    try {
      // This session's QR is shown again for the same tip while it may still execute, and holds any other
      // back. Once it can't, its nonce says whether it paid: until that is read, nothing else is built.
      const shown = shownRequestRef.current?.ownerId === user.identityId ? shownRequestRef.current : null
      if (shown) {
        const hold = await holdWalletRequest(user.identityId, YAPPR_CONTRACT_ID, shown.payment.nonce)
        if (walletSessionRef.current !== session) return
        if (hold === 'gone') {
          setState('confirming-landed')
          const outcome = await walletPaymentOutcome(user.identityId, shown.payment)
          if (walletSessionRef.current !== session) return
          if (outcome === 'paid') finishYappTip()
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
      const request = await buildUnsignedYappTipTransition(
        user.identityId,
        recipientInfo.id,
        yappAmountBig,
        tipService.tipNoteFor(tipTarget, noteMessage)
      )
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
      logger.error('Failed to build wallet tip request:', err)
      if (err instanceof EarlierPaymentNoticeError) noticeRef.current = { owner: user.identityId, nonces: err.nonces }
      exitWalletSign(err instanceof Error && HELD_PAYMENT_ERRORS.includes(err.message) ? err.message : 'Could not prepare the wallet signing request — please try again')
    }
  }

  const startWalletSign = () => {
    handleWalletSign().catch(err => logger.error('Failed to start wallet signing:', err))
  }

  // While the QR is up, look its nonce up until the wallet's tip lands (the
  // `transfer` record its nonce leaves appears, the proof the UI will render)
  // or the nonce goes to something else (the request can never pay). The wait
  // has a silent budget; when it runs out the QR gives way to a "check again"
  // prompt, never a countdown.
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
          finishYappTip()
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
  }, [state, walletUri, user, finishYappTip, showExpired])

  const handleSendTip = async () => {
    if (!user || !recipientInfo) return

    setState('processing')

    setNotice(null)

    const dashAmount = parseFloat(amount)
    const credits = tipService.dashToCredits(dashAmount)

    if (keySource === 'manual') {
      usedTransferKeyRef.current = transferKey
    }

    const result = await tipService.sendTip(user.identityId, recipientInfo.id, credits, transferKey)

    // Clear sensitive data from input immediately
    setTransferKey('')

    if (result.success) {
      // Refresh balance display and persist to auth context
      identityService.getBalance(user.identityId)
        .then(b => setBalance(b.confirmed))
        .catch(() => {})
      // Update global balance in auth context (persists to localStorage)
      refreshBalance().catch(err => logger.error('Failed to refresh balance:', err))

      // If key was manually entered and not already saved, offer to save
      if (keySource === 'manual' && usedTransferKeyRef.current && !hasTransferKey(user.identityId)) {
        setState('save-prompt')
      } else {
        setState('success')
      }
    } else if (result.errorCode === 'UNCONFIRMED') {
      // Sent, but the chain has not shown it yet: never a retry screen, or a
      // second press moves the credits twice.
      usedTransferKeyRef.current = null
      setError(result.error ?? null)
      setState('unconfirmed')
    } else {
      usedTransferKeyRef.current = null
      setState('error')
      setError(result.error || 'Transfer failed')
    }
  }

  const handleClose = () => {
    if (state === 'processing') return // Don't allow closing during processing
    // Clear sensitive data
    setTransferKey('')
    close()
  }

  // The request this session showed can't pay any more: the next tip builds a new one.
  const paymentRequestCancelled = useCallback((message: string) => {
    shownRequestRef.current = null
    setError(null)
    setNotice(message)
    setState(current => (current === 'error' ? 'confirming' : current))
  }, [])

  const errorNotice = error === PAYMENT_PENDING_ERROR && user
    ? (
      <OpenPaymentRequest
        identityId={user.identityId}
        shown={shownRequestRef.current?.payment ?? null}
        onCancelled={paymentRequestCancelled}
        onShownPaid={finishYappTip}
      />
    )
    : error
      ? <p className="text-red-500 text-sm">{error}</p>
      : notice && <p className="text-green-600 dark:text-green-500 text-sm">{notice}</p>

  // Handle saving the transfer key for future use
  const handleSaveKey = async () => {
    if (!user || !usedTransferKeyRef.current) {
      setState('success')
      return
    }

    try {
      storeTransferKey(user.identityId, usedTransferKeyRef.current)
    } catch (err) {
      // The tip went through: only the key was not saved, so this is no transfer failure to retry.
      logger.error('Failed to store transfer key:', err)
      toast.error('Your tip was sent, but this browser couldn\'t save your transfer key.')
    }
    usedTransferKeyRef.current = null
    setState('success')
  }

  const handleSkipSave = () => {
    usedTransferKeyRef.current = null
    setState('success')
  }

  const handleCloseQrDialog = () => {
    setShowQrDialog(false)
    setSelectedQrPayment(null)
  }

  if (!recipientInfo) return null

  const isYapp = activeTab === 'yapp'
  const yappTips = !yappIsLocked()
  const creditTips = creditTipsEnabled()
  const hasPaymentUris = paymentUris !== null && paymentUris.length > 0
  const tabCount = [yappTips, creditTips, hasPaymentUris].filter(Boolean).length
  const dashAmount = parseFloat(amount) || 0
  const recipientName = recipientInfo.displayName || recipientInfo.username?.replace(/\.dash$/, '') || 'this user'
  const amountLabel = isYapp ? `${yappAmountBig.toString()} YAPP` : `${dashAmount} DASH`

  // The confirm step's primary action: which tab is open, and for YAPP whether
  // this browser can sign a token transition at all or has to ask the wallet.
  function confirmAction() {
    if (isYapp && canSignLocally === null) {
      return <Button disabled className="flex-1 bg-amber-500 text-white">Checking your keys…</Button>
    }
    if (isYapp && !canSignLocally) {
      return <Button onClick={startWalletSign} className={AMBER_BUTTON}>Sign with wallet</Button>
    }
    return (
      <Button onClick={isYapp ? handleSendYappTip : handleSendTip} className={AMBER_BUTTON}>
        Confirm &amp; Send
      </Button>
    )
  }

  const selectTab = (tab: PaymentTab) => () => {
    setActiveTab(tab)
    setError(null)
  }

  const tabClass = (tab: PaymentTab) =>
    `flex-1 flex items-center justify-center gap-2 px-3 py-2 rounded-md text-sm font-medium transition-colors ${
      activeTab === tab
        ? 'bg-white dark:bg-neutral-700 text-amber-600 dark:text-amber-400 shadow-sm'
        : 'text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-200'
    }`

  return (
    <>
    <Modal open={isOpen} onOpenChange={handleClose} className="w-[420px] max-w-[90vw]">
                <ModalTitle className="mb-4">
                  <CurrencyDollarIcon className="h-6 w-6 text-amber-500" />
                  {MODAL_TITLES[state] ?? 'Send Tip'}
                </ModalTitle>

                <Dialog.Description className="sr-only">
                  Send a tip to {recipientName}
                </Dialog.Description>

                <button
                  onClick={handleClose}
                  aria-label="Close tip modal"
                  className="absolute top-4 right-4 p-2 hover:bg-gray-100 dark:hover:bg-gray-800 rounded-full transition-colors"
                  disabled={state === 'processing'}
                >
                  <XMarkIcon className="h-5 w-5" />
                </button>

                {/* Input State */}
                {state === 'input' && (
                  <div className="space-y-4">
                    <p className="text-gray-600 dark:text-gray-400">
                      Send a tip to <span className="font-semibold text-gray-900 dark:text-white">{recipientName}</span>
                    </p>

                    {tabCount > 1 && (
                    <div className="flex rounded-lg bg-gray-100 dark:bg-neutral-800 p-1">
                      {yappTips && (
                        <button type="button" onClick={selectTab('yapp')} className={tabClass('yapp')}>
                          <SparklesIcon className="w-4 h-4" />
                          YAPP
                        </button>
                      )}
                      {creditTips && (
                        <button type="button" onClick={selectTab('credits')} className={tabClass('credits')}>
                          <CurrencyDollarIcon className="w-4 h-4" />
                          DASH
                        </button>
                      )}
                      {hasPaymentUris && (
                        <button type="button" onClick={selectTab('crypto')} className={tabClass('crypto')}>
                          <WalletIcon className="w-4 h-4" />
                          Other
                          <span className="ml-1 px-1.5 py-0.5 text-xs rounded-full bg-gray-200 dark:bg-neutral-600">
                            {paymentUris.length}
                          </span>
                        </button>
                      )}
                    </div>
                    )}

                    {/* YAPP Tab Content — the provable path */}
                    {activeTab === 'yapp' && (
                      <div className="space-y-4">
                        <div className="text-sm text-gray-500">
                          {loadingBalance ? (
                            'Loading balance...'
                          ) : yappBalance !== null ? (
                            <>Your YAPP: <span className="font-medium">{yappBalance.toString()}</span></>
                          ) : (
                            'Could not load YAPP balance'
                          )}
                        </div>

                        <div>
                          <label htmlFor="tip-yapp-amount" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                            Amount (YAPP)
                          </label>
                          <input
                            id="tip-yapp-amount"
                            type="text"
                            inputMode="numeric"
                            value={yappAmount}
                            onChange={(e) => handleYappAmountChange(e.target.value)}
                            placeholder="1"
                            className="w-full px-4 py-3 rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-neutral-800 text-lg font-mono focus:outline-none focus:ring-2 focus:ring-amber-500 focus:border-transparent"
                          />
                        </div>

                        <AmountPresets
                          presets={YAPP_PRESETS}
                          unit="YAPP"
                          value={yappAmount}
                          onSelect={(preset) => { setYappAmount(preset); setError(null) }}
                        />

                        <div>
                          <label htmlFor="tip-yapp-message" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                            Message (optional)
                          </label>
                          <textarea
                            id="tip-yapp-message"
                            value={tipMessage}
                            onChange={(e) => setTipMessage(e.target.value)}
                            placeholder="Add a note with your tip..."
                            maxLength={TIP_MESSAGE_MAX_LENGTH}
                            rows={2}
                            className="w-full px-4 py-2 rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-neutral-800 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-amber-500 focus:border-transparent"
                          />
                          <p className="mt-1 text-xs text-gray-500 text-right">
                            {tipMessage.length}/{TIP_MESSAGE_MAX_LENGTH}
                          </p>
                        </div>

                        <p className="text-xs text-gray-500">
                          {post
                            ? 'The transfer, the amount and this note are signed by you and recorded on Dash Platform, so the tip on this post can be verified by anyone.'
                            : 'The transfer and the amount are signed by you and recorded on Dash Platform.'}
                        </p>

                        {error && <p className="text-red-500 text-sm">{error}</p>}

                        <Button
                          onClick={handleContinue}
                          className={AMBER_BUTTON_WIDE}
                          disabled={yappAmountBig <= BigInt(0) || loadingBalance}
                        >
                          Continue
                        </Button>
                      </div>
                    )}

                    {/* Credits Tab Content */}
                    {activeTab === 'credits' && (
                      <div className="space-y-4">
                        {/* Balance display */}
                        <div className="text-sm text-gray-500">
                          {loadingBalance ? (
                            'Loading balance...'
                          ) : balance !== null ? (
                            <>Your balance: <span className="font-medium">{tipService.formatDash(tipService.creditsToDash(balance))}</span></>
                          ) : (
                            'Could not load balance'
                          )}
                        </div>

                        {/* Amount input */}
                        <div>
                          <label htmlFor="tip-dash-amount" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                            Amount (DASH)
                          </label>
                          <input
                            id="tip-dash-amount"
                            type="text"
                            inputMode="decimal"
                            value={amount}
                            onChange={(e) => handleAmountChange(e.target.value)}
                            placeholder="0.001"
                            className="w-full px-4 py-3 rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-neutral-800 text-lg font-mono placeholder:text-gray-400 dark:placeholder:text-gray-600 focus:outline-none focus:ring-2 focus:ring-amber-500 focus:border-transparent"
                          />
                        </div>

                        <AmountPresets
                          presets={PRESET_AMOUNTS}
                          unit="DASH"
                          value={amount}
                          onSelect={(preset) => { setAmount(preset); setError(null) }}
                        />

                        {/* Transfer key input */}
                        <div>
                          <label htmlFor="tip-transfer-key" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                            Transfer Private Key (WIF)
                          </label>
                          <div className="relative">
                            <input
                              id="tip-transfer-key"
                              type="password"
                              value={transferKey}
                              onChange={(e) => handleTransferKeyChange(e.target.value)}
                              placeholder="Enter your transfer private key"
                              autoComplete="off"
                              autoCorrect="off"
                              autoCapitalize="off"
                              spellCheck={false}
                              className="w-full px-4 py-3 rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-neutral-800 font-mono text-sm focus:outline-none focus:ring-2 focus:ring-amber-500 focus:border-transparent"
                            />
                            {keySource === 'prefilled' && (
                              <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-400 px-2 py-0.5 rounded-full">
                                Saved
                              </span>
                            )}
                          </div>
                          <p className="mt-1 text-xs text-gray-500">
                            {keySource === 'prefilled'
                              ? 'Using your saved transfer key.'
                              : 'Your key is cleared after the transaction unless you choose to save it.'}
                          </p>
                        </div>

                        <p className="text-xs text-gray-500">
                          A DASH credit transfer leaves nothing readable on chain, so Yappr cannot show this tip on the
                          post.{yappTips && ' Tip in YAPP if you want it to be verifiable.'}
                        </p>

                        {/* Error message */}
                        {error && (
                          <p className="text-red-500 text-sm">{error}</p>
                        )}

                        {/* Continue button */}
                        <Button
                          onClick={handleContinue}
                          className={AMBER_BUTTON_WIDE}
                          disabled={!amount || !transferKey}
                        >
                          Continue
                        </Button>
                      </div>
                    )}

                    {/* Other Crypto Tab Content */}
                    {activeTab === 'crypto' && paymentUris === null && (
                      <div className="flex justify-center py-6">
                        <Spinner size="sm" className="border-amber-500" />
                      </div>
                    )}

                    {activeTab === 'crypto' && paymentUris?.length === 0 && (
                      <div className="py-6 text-center" data-testid="tip-no-addresses">
                        <WalletIcon className="mx-auto mb-3 h-10 w-10 text-gray-300 dark:text-gray-600" aria-hidden="true" />
                        <p className="text-sm text-gray-600 dark:text-gray-400">
                          {paymentUrisFailed
                            ? `Couldn't load ${recipientName}'s tip options. Close this and try again.`
                            : `${recipientName} hasn't added a way to receive tips yet.`}
                        </p>
                      </div>
                    )}

                    {activeTab === 'crypto' && hasPaymentUris && (
                      <div className="space-y-3">
                        <p className="text-sm text-gray-500">
                          Send a tip directly to {recipientName}&apos;s wallet. Click an address to see the QR code.
                        </p>

                        {/* Grid of crypto options */}
                        <div className="grid gap-2">
                          {paymentUris.map((paymentUri, idx) => {
                            const label = PAYMENT_SCHEME_LABELS[paymentUri.scheme.toLowerCase()] || getPaymentLabel(paymentUri.uri)
                            return (
                              <button
                                key={idx}
                                type="button"
                                onClick={() => { setSelectedQrPayment(paymentUri); setShowQrDialog(true) }}
                                className="w-full p-3 rounded-lg border border-gray-200 dark:border-gray-700 hover:border-amber-400 dark:hover:border-amber-500 hover:bg-amber-50 dark:hover:bg-amber-900/10 text-left transition-all group"
                              >
                                <div className="flex items-center gap-3">
                                  <PaymentSchemeIcon scheme={paymentUri.scheme} size="lg" />
                                  <div className="flex-1 min-w-0">
                                    <span className="font-medium text-gray-900 dark:text-gray-100">{label}</span>
                                    <p className="text-xs text-gray-500 font-mono truncate">
                                      {truncateAddress(paymentUri.uri, 24)}
                                    </p>
                                  </div>
                                  <div className="flex items-center gap-1 text-gray-400 group-hover:text-amber-500 transition-colors">
                                    <QrCodeIcon className="w-5 h-5" />
                                  </div>
                                </div>
                              </button>
                            )
                          })}
                        </div>

                        <p className="text-xs text-gray-500 text-center pt-2">
                          Tips sent via external wallets are not tracked on Yappr
                        </p>
                      </div>
                    )}
                  </div>
                )}

                {/* Confirming State */}
                {state === 'confirming' && (
                  <div className="space-y-4">
                    <div className="bg-gray-50 dark:bg-neutral-800 rounded-lg p-4 space-y-2">
                      <div className="flex justify-between">
                        <span className="text-gray-600 dark:text-gray-400">Amount</span>
                        <span className="font-bold text-lg">{amountLabel}</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-gray-600 dark:text-gray-400">To</span>
                        <span className="font-medium">{recipientName}</span>
                      </div>
                      {isYapp && tipMessage.trim() && (
                        <div className="pt-2 border-t border-gray-200 dark:border-gray-700">
                          <span className="text-gray-600 dark:text-gray-400 text-sm">Message:</span>
                          <p className="text-sm mt-1">{tipMessage}</p>
                        </div>
                      )}
                    </div>

                    <p className="text-sm text-gray-500 text-center">
                      This action cannot be undone.
                    </p>

                    {errorNotice}

                    <div className="flex gap-3">
                      <Button
                        onClick={() => { setState('input'); setError(null) }}
                        variant="outline"
                        className="flex-1"
                      >
                        Back
                      </Button>
                      {confirmAction()}
                    </div>

                    {isYapp && canSignLocally && (
                      <button
                        type="button"
                        onClick={startWalletSign}
                        className="w-full text-xs text-gray-500 hover:text-gray-900 dark:hover:text-gray-100 transition-colors"
                      >
                        Sign with my wallet instead
                      </button>
                    )}

                    {/* The login key here can't move tokens, so without this the
                        wallet QR is the only way forward. Sending opens the
                        key sheet, which asks for the highest-security key. */}
                    {isYapp && canSignLocally === false && (
                      <button
                        type="button"
                        onClick={handleSendYappTip}
                        className="w-full text-xs text-gray-500 hover:text-gray-900 dark:hover:text-gray-100 transition-colors"
                      >
                        Use your highest-security key instead
                      </button>
                    )}
                  </div>
                )}

                {/* Needs a CRITICAL key — token transitions can't be signed with a HIGH login key */}
                {state === 'needKey' && (
                  <div className="space-y-4">
                    <p className="text-sm text-gray-600 dark:text-gray-400">
                      Sending YAPP needs your account&apos;s{' '}
                      <span className="font-medium text-gray-900 dark:text-gray-100">highest-security</span> key. Your sign-in
                      key can post but not send tokens, so approve this tip in the Dash wallet that holds it.
                    </p>
                    <div className="flex justify-between text-sm bg-gray-50 dark:bg-neutral-800 rounded-lg px-3 py-2">
                      <span className="text-gray-600 dark:text-gray-400">Tipping {recipientName}</span>
                      <span className="font-medium">{amountLabel}</span>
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
                      <Button onClick={startWalletSign} className="flex-1">
                        Approve in wallet
                      </Button>
                    </div>
                    <div className="border-t border-gray-200 dark:border-gray-700 pt-3">
                      <Button onClick={handleSendYappTip} variant="outline" className="w-full">
                        Use your highest-security key instead
                      </Button>
                    </div>
                  </div>
                )}

                {/* Remote wallet signing */}
                {state === 'walletSign' && (
                  <div className="space-y-4">
                    <div className="flex justify-between text-sm bg-gray-50 dark:bg-neutral-800 rounded-lg px-3 py-2">
                      <span className="text-gray-600 dark:text-gray-400">Tipping {recipientName}</span>
                      <span className="font-medium">{amountLabel}</span>
                    </div>
                    {walletUri ? (
                      <>
                        <KeyExchangeQR uri={walletUri} size={200} />
                        <div className="flex items-center justify-center gap-2 text-sm text-gray-500">
                          <Spinner size="sm" className="border-amber-500" />
                          Waiting for the wallet to sign &amp; broadcast…
                        </div>
                      </>
                    ) : walletExpired ? (
                      <div className="py-6 text-center space-y-4">
                        <p className="font-medium text-gray-900 dark:text-white">Haven&apos;t seen the tip land yet</p>
                        <p className="text-sm text-gray-600 dark:text-gray-400">
                          If your wallet already broadcast it, your balance will update shortly. Otherwise check again
                          to show the request again.
                        </p>
                        <Button onClick={startWalletSign} className="w-full">
                          Check again
                        </Button>
                      </div>
                    ) : (
                      <div className="py-8 text-center space-y-4">
                        <Spinner size="lg" className="mx-auto border-amber-500" />
                        <p className="text-gray-600 dark:text-gray-400">Preparing signing request…</p>
                      </div>
                    )}
                    <Button onClick={() => exitWalletSign(null)} variant="outline" className="w-full">
                      Back
                    </Button>
                  </div>
                )}

                {/* Processing State */}
                {state === 'processing' && (
                  <div className="py-8 text-center space-y-4">
                    <Spinner size="lg" className="mx-auto border-amber-500" />
                    <p className="text-gray-600 dark:text-gray-400">Sending tip...</p>
                    <p className="text-xs text-gray-500">Please wait, this may take a moment.</p>
                  </div>
                )}

                {/* Asking the chain whether an unconfirmed tip landed */}
                {state === 'confirming-landed' && (
                  <div className="py-8 text-center space-y-4">
                    <Spinner size="lg" className="mx-auto border-amber-500" />
                    <p className="text-gray-600 dark:text-gray-400">Checking whether your tip landed…</p>
                    <p className="text-xs text-gray-500">Reading the transfer record from Dash Platform.</p>
                  </div>
                )}

                {/* Broadcast went out, no proof yet — deliberately NOT a retry screen */}
                {state === 'unconfirmed' && (
                  <div className="py-4 text-center space-y-4">
                    <ExclamationCircleIcon className="h-16 w-16 text-amber-500 mx-auto" />
                    <div className="space-y-2">
                      <p className="text-lg font-medium">Couldn&apos;t confirm your tip</p>
                      <p className="text-sm text-gray-600 dark:text-gray-400">{error}</p>
                      <p className="text-xs text-gray-500">
                        Your wallet or this browser may already have sent {amountLabel}. Sending again could transfer it
                        a second time, so check first.
                      </p>
                    </div>
                    <div className="flex gap-3">
                      <Button onClick={close} variant="outline" className="flex-1">
                        Close
                      </Button>
                      {/* A credit tip leaves no record to look up: the balance is the user's check. */}
                      {isYapp && (
                        <Button onClick={() => (shownRequestRef.current ? startWalletSign() : checkTipLanded(() => setState('unconfirmed')))} className="flex-1">
                          Check again
                        </Button>
                      )}
                    </div>
                  </div>
                )}

                {/* Save Prompt State - offer to save manually entered key */}
                {state === 'save-prompt' && (
                  <div className="py-4 space-y-4">
                    <div className="text-center">
                      <CheckCircleIcon className="h-12 w-12 text-green-500 mx-auto mb-2" />
                      <p className="text-lg font-medium">Tip sent successfully!</p>
                      <p className="text-gray-600 dark:text-gray-400">
                        You sent {dashAmount} DASH to {recipientName}
                      </p>
                    </div>

                    <div className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700 rounded-lg p-4">
                      <div className="flex items-start gap-3">
                        <BookmarkIcon className="h-5 w-5 text-amber-600 dark:text-amber-400 flex-shrink-0 mt-0.5" />
                        <div className="flex-1">
                          <p className="font-medium text-amber-800 dark:text-amber-300">
                            Save transfer key for future tips?
                          </p>
                          <p className="text-sm text-amber-700 dark:text-amber-400 mt-1">
                            Your transfer key will be securely stored so you won&apos;t need to enter it again.
                          </p>
                        </div>
                      </div>
                    </div>

                    <div className="flex gap-3">
                      <Button
                        onClick={handleSkipSave}
                        variant="outline"
                        className="flex-1"
                      >
                        No thanks
                      </Button>
                      <Button
                        onClick={handleSaveKey}
                        className={AMBER_BUTTON}
                      >
                        Save key
                      </Button>
                    </div>
                  </div>
                )}

                {/* Success State */}
                {state === 'success' && (
                  <div className="py-4 text-center space-y-4">
                    <CheckCircleIcon className="h-16 w-16 text-green-500 mx-auto" />
                    <div>
                      <p className="text-lg font-medium">Tip sent successfully!</p>
                      <p className="text-gray-600 dark:text-gray-400">
                        You sent {amountLabel} to {recipientName}
                      </p>
                    </div>
                    {isYapp ? (
                      <p className="text-sm text-gray-500">
                        Recorded on Dash Platform — reload the post to see the proof.
                      </p>
                    ) : (
                      balance !== null && (
                        <p className="text-sm text-gray-500">
                          New balance: {tipService.formatDash(tipService.creditsToDash(balance))}
                        </p>
                      )
                    )}
                    <Button onClick={close} className="w-full">
                      Done
                    </Button>
                  </div>
                )}

                {/* Error State */}
                {state === 'error' && (
                  <div className="py-4 text-center space-y-4">
                    <ExclamationCircleIcon className="h-16 w-16 text-red-500 mx-auto" />
                    <div>
                      <p className="text-lg font-medium">Transfer Failed</p>
                      {errorNotice}
                    </div>
                    <div className="flex gap-3">
                      <Button onClick={close} variant="outline" className="flex-1">
                        Close
                      </Button>
                      <Button onClick={() => { setState('input'); setError(null) }} className="flex-1">
                        Try Again
                      </Button>
                    </div>
                  </div>
                )}
    </Modal>

    {/* QR Code Dialog - opens on top of the tip modal */}
    <PaymentQRCodeDialog
      isOpen={showQrDialog}
      onClose={handleCloseQrDialog}
      paymentUri={selectedQrPayment}
      recipientName={recipientName}
      watchForTransaction={true}
      onDone={handleCloseQrDialog}
    />
  </>
  )
}
