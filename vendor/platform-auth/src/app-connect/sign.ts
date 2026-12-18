import bs58 from 'bs58'
import type { YapprKeyExchangeNetworkName } from '../core/types'
import { YAPPR_NETWORK_IDS } from '../key-exchange/yappr-protocol'
import {
  APP_CONNECT_REQUEST_VERSION,
  AppConnectRequestError,
  base64urlDecode,
  base64urlEncode,
  checkCallbackUrl,
  parseQuery,
  readCallback,
  readVersionAndNetwork,
} from './request'

/**
 * `dashpay://sign` (docs/APP_CONNECT_PROFILE.md, DIP dashpay/dips#181): one
 * unsigned state transition for the wallet to sign with a key it picks, and
 * broadcast.
 *
 *   uri = dashpay://sign?v=2&n=<m|t|d>&exp=<unix seconds>&st=<base64url(transition)>[&app=<base58 id>][&cb=<https URL>]
 *
 * There is no response document: the app polls Platform for the
 * transition's effect until `exp` plus a few minutes.
 */

/** Platform's largest state transition, the most `st` may decode to. */
export const SIGN_MAX_TRANSITION_BYTES = 20_480
/** The longest URI a wallet's in-app scanner takes (and so the longest a QR code may carry). */
export const SIGN_MAX_SCANNED_URI_BYTES = 8 * 1024
/** The longest URI a wallet takes when the OS delivers it (a tapped link). */
export const SIGN_MAX_LINKED_URI_BYTES = 28 * 1024
/** How far ahead `exp` may be: an hour, plus 2 minutes of clock skew. */
export const SIGN_MAX_EXPIRY_AHEAD_SECONDS = 3600 + 120
const MAX_EXP_DIGITS = 11
const MAX_ID_CHARS = 45

const encoder = new TextEncoder()

function invalid(message: string): never {
  throw new AppConnectRequestError('invalid', message)
}

export interface SignRequest {
  /** The serialized state transition, its own signature empty. */
  transition: Uint8Array
  network: YapprKeyExchangeNetworkName
  /** Unix seconds after which the wallet refuses it. */
  expiresAt: number
  /** The app's contract id, shown as "Requested by". */
  appId?: string
  callbackUrl?: string
}

function checkId(id: string): void {
  let bytes: Uint8Array
  try {
    bytes = bs58.decode(id)
  } catch {
    invalid('app id is not base58')
  }
  if (id.length > MAX_ID_CHARS || bytes.length !== 32) invalid('app id is not a 32-byte id')
}

/**
 * The `dashpay://sign` URI for `request`. Throws {@link AppConnectRequestError}
 * when the transition is empty or too large, or the URI is longer than any
 * wallet takes. Whether a QR code can carry it: {@link signUriScannable}.
 */
export function buildSignUri(request: SignRequest): string {
  const { transition, network, expiresAt, appId, callbackUrl } = request
  if (transition.length === 0 || transition.length > SIGN_MAX_TRANSITION_BYTES) invalid('transition is empty or too large')
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0 || String(expiresAt).length > MAX_EXP_DIGITS) invalid('exp is not a time')
  let uri = `dashpay://sign?v=${APP_CONNECT_REQUEST_VERSION}&n=${YAPPR_NETWORK_IDS[network]}&exp=${expiresAt}&st=${base64urlEncode(transition)}`
  if (appId !== undefined) {
    checkId(appId)
    uri += `&app=${appId}`
  }
  if (callbackUrl !== undefined) {
    checkCallbackUrl(callbackUrl)
    uri += `&cb=${encodeURIComponent(callbackUrl)}`
  }
  if (encoder.encode(uri).length > SIGN_MAX_LINKED_URI_BYTES) invalid('URI is too long')
  return uri
}

/** Whether a wallet's in-app scanner takes `uri` (a longer one works only as a link). */
export function signUriScannable(uri: string): boolean {
  return encoder.encode(uri).length <= SIGN_MAX_SCANNED_URI_BYTES
}

export interface ParsedSignUri {
  transition: Uint8Array
  network: YapprKeyExchangeNetworkName
  expiresAt: number
  appId?: string
  callbackUrl?: string
}

/** The wallet's `exp` rule at `now` (Unix seconds): `stale` when it has passed or is more than an hour and 2 minutes ahead. */
export function checkSignExpiry(expiresAt: number, now: number): 'stale' | null {
  return expiresAt <= now || expiresAt - now > SIGN_MAX_EXPIRY_AHEAD_SECONDS ? 'stale' : null
}

/**
 * Parses a `dashpay://sign` URI as a wallet does: the format only, so neither
 * the transition is decoded nor `exp` checked ({@link checkSignExpiry}).
 */
export function parseSignUri(uri: string): ParsedSignUri {
  if (encoder.encode(uri).length > SIGN_MAX_LINKED_URI_BYTES) invalid('URI is too long')
  if (uri.includes('#')) invalid('URI has a fragment')
  const match = /^dashpay:\/\/([^/?#]*)\/?(?:\?([\s\S]*))?$/i.exec(uri)
  if (!match || match[1].toLowerCase() !== 'sign') invalid('not a dashpay://sign URI')
  const query = match[2]
  if (query === undefined) invalid('URI has no query')
  const params = parseQuery(query, ['v', 'n', 'exp', 'st', 'app', 'cb'])
  const network = readVersionAndNetwork(params)
  const exp = params.get('exp')
  if (exp === null || !/^\d{1,11}$/.test(exp)) invalid('exp is missing or malformed')
  const expiresAt = Number(exp)
  const st = params.get('st')
  if (st === null) invalid('URI has no transition')
  const transition = base64urlDecode(st)
  if (transition.length === 0 || transition.length > SIGN_MAX_TRANSITION_BYTES) invalid('transition is empty or too large')
  const appId = params.get('app') ?? undefined
  if (appId !== undefined) checkId(appId)
  return { transition, network, expiresAt, appId, callbackUrl: readCallback(params) }
}
