'use client'

import { useEffect, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { ClipboardIcon, CheckIcon, ArrowTopRightOnSquareIcon } from '@heroicons/react/24/outline'
import { buttonVariants } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/** The most bytes a QR code holds at error correction L (version 40); a longer link is offered without one. */
const QR_MAX_BYTES = 2953

const DASHPAY_DESKTOP_URL = 'https://github.com/PastaPastaPasta/dashpay-desktop/releases/latest'

interface KeyExchangeQRProps {
  /** The dashpay://connect, dashpay://sign, dash-key: or dash-st: URI to display */
  uri: string
  /** Maximum size of the QR code in pixels (default: 272); shrinks cleanly inside narrow viewports. */
  size?: number
}

function instructions(desktopOnly: boolean, scannable: boolean, isTouchDevice: boolean): string {
  if (desktopOnly) {
    return isTouchDevice
      ? 'Send the link to your computer, then in DashPay Desktop choose File, Open URI and paste it.'
      : 'Open it in DashPay Desktop on this computer, or copy the link and paste it there under File, Open URI.'
  }
  if (!scannable) return 'This request is too large for a QR code. Open it in a wallet on this device, or copy the link into your wallet.'
  return isTouchDevice
    ? 'Open in a wallet on this device, or scan with a wallet on another device'
    : 'Open your wallet on this computer, or scan with your phone'
}

function nothingOpenedHint(desktopOnly: boolean, isTouchDevice: boolean): string {
  if (desktopOnly) {
    return isTouchDevice
      ? 'Nothing opened? This needs DashPay Desktop on a computer.'
      : 'Nothing opened? Check that DashPay Desktop is installed on this computer, or paste the link into it.'
  }
  return isTouchDevice
    ? 'Nothing opened? No wallet app on this device handles Dash links. Scan the QR code with a wallet on another device, or copy the link into your wallet.'
    : 'Nothing opened? No wallet on this computer handles Dash links. Scan the QR code with your phone, or copy the link into your wallet.'
}

/**
 * QR code component for key exchange URI.
 *
 * Displays a dashpay://connect, dashpay://sign, dash-key: or dash-st: URI as a QR code that can be scanned by a
 * wallet app, and offers an "Open in wallet app" deep link into whichever
 * wallet is registered for the URI scheme on this device. The deep link
 * matters on desktop too: Dash Evo Tool runs on the same machine as the
 * browser, so scanning is a detour. Browsers give no signal when no handler is
 * registered, so a fallback hint appears once the link has been clicked.
 * Copy-to-clipboard is the manual fallback. The QR code, the deep link and
 * Copy link always show together, on every device: a desktop may run a wallet
 * app, and a phone may sign in through a wallet on another phone.
 *
 * Only DashPay Desktop takes dashpay://sign (the DashPay iOS and Android apps
 * refuse it as needing a newer wallet), from a clicked link or File ▸ Open URI,
 * so that request says so and never points at a phone.
 *
 * Deliberately shows no countdown: the request's lifetime is an internal
 * polling budget, and surfacing it made users wonder what happens at zero.
 * Callers render their own "check again" state when the request expires.
 */
export function KeyExchangeQR({ uri, size = 272 }: KeyExchangeQRProps) {
  const desktopOnly = uri.startsWith('dashpay://sign')
  const scannable = new TextEncoder().encode(uri).length <= QR_MAX_BYTES
  const [copied, setCopied] = useState(false)
  const [isTouchDevice, setIsTouchDevice] = useState<boolean | null>(null)
  const [launchAttempted, setLaunchAttempted] = useState(false)

  // Coarse-pointer detection has to run client-side; the static export renders
  // the desktop copy until hydration.
  useEffect(() => {
    setIsTouchDevice(window.matchMedia('(pointer: coarse)').matches)
  }, [])

  // A new request (retry, or expiry-driven regeneration) starts a fresh attempt
  useEffect(() => {
    setLaunchAttempted(false)
  }, [uri])

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(uri)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      // Clipboard API unavailable (e.g. non-HTTPS) — no success indicator shown
    }
  }

  return (
    <div className="w-full flex flex-col items-center gap-4">
      {desktopOnly && (
        <div data-testid="key-exchange-desktop-only" className="w-full rounded-lg bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-900/20 dark:text-amber-200">
          Only DashPay Desktop can approve this for now. The DashPay apps for iPhone and Android don&apos;t support it yet.{' '}
          <a href={DASHPAY_DESKTOP_URL} target="_blank" rel="noopener noreferrer" className="font-semibold underline underline-offset-2">
            Get DashPay Desktop
            <span className="sr-only"> (opens in new tab)</span>
          </a>
        </div>
      )}

      {/* Deep link into a wallet registered for the scheme on this device */}
      <a
        href={uri}
        data-testid="key-exchange-open-link"
        onClick={() => setLaunchAttempted(true)}
        className={cn(buttonVariants({ size: 'lg' }), 'w-full gap-2')}
      >
        <ArrowTopRightOnSquareIcon className="w-5 h-5" />
        Open in wallet app
      </a>

      {/* QR tile */}
      {scannable && (
        <div
          className="w-full p-4 bg-white rounded-2xl ring-1 ring-gray-200 dark:ring-neutral-700 shadow-sm"
          style={{ maxWidth: `calc(${size}px + 2rem)` }}
        >
          <QRCodeSVG
            value={uri}
            title="QR code to scan with your Dash wallet"
            size={size}
            level="L"
            includeMargin={false}
            fgColor="#000000"
            bgColor="#FFFFFF"
            className="block w-full h-auto"
          />
        </div>
      )}

      {/* Instructions */}
      <p data-testid="key-exchange-instructions" className="text-sm text-center text-gray-600 dark:text-gray-400 max-w-xs">
        {instructions(desktopOnly, scannable, isTouchDevice === true)}
      </p>

      <button
        type="button"
        onClick={handleCopy}
        className="flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-full text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 hover:bg-gray-100 dark:hover:bg-neutral-800 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-yappr-500"
      >
        {copied ? (
          <>
            <CheckIcon className="w-4 h-4 text-green-500" />
            <span className="text-green-600 dark:text-green-400">Copied</span>
          </>
        ) : (
          <>
            <ClipboardIcon className="w-4 h-4" />
            <span>Copy link</span>
          </>
        )}
      </button>

      {/* DashPay Desktop opens dashpay://connect but takes dash-key: only when pasted into App Connect */}
      {isTouchDevice === false && uri.startsWith('dash-key:') && (
        <p data-testid="key-exchange-desktop-paste-hint" className="text-xs text-center text-gray-500 dark:text-gray-400 max-w-xs">
          Using DashPay Desktop? Copy the link and paste it into App Connect.
        </p>
      )}

      {/* Browsers stay silent when no app handles the scheme, so say what to do */}
      {launchAttempted && (
        <p className="text-xs text-center text-gray-500 dark:text-gray-400 max-w-xs">
          {nothingOpenedHint(desktopOnly, isTouchDevice === true)}
        </p>
      )}
    </div>
  )
}
