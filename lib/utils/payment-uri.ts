import type { ParsedPaymentUri } from '@/lib/types'
import bs58check from 'bs58check'
import { keyNetwork, type KeyNetwork } from '@/lib/constants'

/** Validate a Dash Base58Check address and ensure its network version matches. */
export function isValidDashAddress(address: string, network: 'mainnet' | 'testnet'): boolean {
  const value = address.trim()
  if (!value) return false

  try {
    const decoded = bs58check.decode(value)
    // Dash P2PKH/P2SH addresses are version byte + 20-byte hash.
    if (decoded.length !== 21) return false
    const version = decoded[0]
    const validVersions = network === 'mainnet' ? [76, 16] : [140, 19]
    return validVersions.includes(version)
  } catch {
    return false
  }
}

const BASE58 = '[1-9A-HJ-NP-Za-km-z]'
// Bech32 is all-lowercase or all-uppercase (QR codes use upper); mixing is not checked.
const BECH32 = '[02-9ac-hj-np-zAC-HJ-NP-Z]'
const bech32 = (hrps: string[], min: number, max?: number) =>
  `(${hrps.flatMap((hrp) => [hrp, hrp.toUpperCase()]).join('|')})1${BECH32}{${min},${max ?? ''}}`

/**
 * The rough shape of each non-Dash destination: alphabet, prefix and length,
 * mainnet and testnet forms. Enough to refuse typos and junk like
 * `bitcoin:notanaddress`; it does not verify checksums.
 */
const DESTINATION_SHAPES: Record<string, RegExp> = {
  // Legacy Base58 runs to 35 characters for testnet P2SH (`2…`).
  'bitcoin:': new RegExp(`^(${BASE58}{25,35}|${bech32(['bc', 'tb', 'bcrt'], 8, 87)})$`),
  'litecoin:': new RegExp(`^(${BASE58}{25,34}|${bech32(['ltc', 'tltc'], 8, 87)})$`),
  'dogecoin:': new RegExp(`^${BASE58}{25,34}$`),
  'bitcoincash:': new RegExp(`^(${BASE58}{25,34}|[qpQP]${BECH32}{41})$`),
  'zcash:': new RegExp(`^(t[1-3m]${BASE58}{33}|${bech32(['zs', 'u', 'ztestsapling', 'utest'], 40)})$`),
  // EIP-681: optional pay- prefix, an address or ENS name, chain id and function.
  'ethereum:': /^(pay-)?(0x[0-9a-fA-F]{40}|[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)*\.eth)(@\d+)?(\/\w+)?$/,
  'monero:': new RegExp(`^(${BASE58}{95}|${BASE58}{106})$`),
  'solana:': new RegExp(`^${BASE58}{32,44}$`),
  'tron:': new RegExp(`^T${BASE58}{33}$`),
  'polkadot:': new RegExp(`^${BASE58}{46,48}$`),
  'ripple:': new RegExp(`^(r${BASE58}{24,34}|[XT]${BASE58}{46})$`),
  // A public key, a muxed account, or a federation address (name*domain).
  'stellar:': /^(G[A-Z2-7]{55}|M[A-Z2-7]{68}|[^*\s]+\*[^*\s]+\.[^*\s]+)$/,
  'cardano:': new RegExp(`^(${bech32(['addr', 'addr_test'], 50)}|${BASE58}{50,130})$`),
  // A BOLT11 invoice or LNURL, or a Lightning address (user@domain).
  'lightning:': /^((ln|LN)[a-zA-Z0-9]{10,}|[^\s@]+@[^\s@]+\.[^\s@]+)$/,
  // nano_ (or the legacy xrb_) prefix, then 60 characters of Nano's base32: a
  // 52-character public key that starts with 1 or 3 and an 8-character checksum.
  'nano:': /^(nano|xrb)_[13][13456789abcdefghijkmnopqrstuwxyz]{59}$/,
}

/**
 * Whether `address` is a valid destination for `scheme`. `dash:` is the scheme
 * Dash Core and the Dash wallets use on every network, so it takes an address
 * of this build's network (`network`, testnet's prefixes on a devnet) and never
 * the other one. `tdash:` always takes a testnet address.
 */
export function isValidPaymentAddress(scheme: string, address: string, network: KeyNetwork = keyNetwork()): boolean {
  const normalizedScheme = scheme.toLowerCase()
  // A custom payment URI may include optional amount, label, or message fields.
  // Validate its destination without changing or discarding the query parameters.
  let destination = address.split('?', 1)[0].trim()
  // Nano's integration guide asks for `nano://` deep links; the address follows the `//`.
  if (normalizedScheme === 'nano:') destination = destination.replace(/^\/\//, '')
  if (normalizedScheme === 'dash:') return isValidDashAddress(destination, network)
  if (normalizedScheme === 'tdash:') return isValidDashAddress(destination, 'testnet')
  const shape = DESTINATION_SHAPES[normalizedScheme]
  return shape ? shape.test(destination) : false
}


/** The complete set of wallet protocols supported by Yappr. Never infer this from stored metadata. */
export const APPROVED_PAYMENT_SCHEMES = [
  'dash:', 'tdash:', 'bitcoin:', 'litecoin:', 'ethereum:', 'monero:',
  'dogecoin:', 'bitcoincash:', 'zcash:', 'stellar:', 'ripple:', 'solana:',
  'cardano:', 'polkadot:', 'tron:', 'lightning:', 'nano:',
] as const

const PAYMENT_LABELS: Record<typeof APPROVED_PAYMENT_SCHEMES[number], string> = {
  'dash:': 'Dash', 'tdash:': 'tDash', 'bitcoin:': 'Bitcoin', 'litecoin:': 'Litecoin',
  'ethereum:': 'Ethereum', 'monero:': 'Monero', 'dogecoin:': 'Dogecoin',
  'bitcoincash:': 'Bitcoin Cash', 'zcash:': 'Zcash', 'stellar:': 'Stellar',
  'ripple:': 'XRP', 'solana:': 'Solana', 'cardano:': 'Cardano',
  'polkadot:': 'Polkadot', 'tron:': 'Tron', 'lightning:': 'Lightning',
  'nano:': 'Nano',
}

/**
 * True for a query parameter whose name is `amount` once percent-decoded
 * (`amount`, `AMOUNT`, `%61mount`), the way a wallet reads it. A name that
 * does not decode is compared as written.
 */
export function isAmountParam(param: string): boolean {
  const key = param.split('=')[0]
  let name = key
  try {
    name = decodeURIComponent(key.replace(/\+/g, ' '))
  } catch {
    // Malformed escapes: compare the name as written.
  }
  return name.trim().toLowerCase() === 'amount'
}

/**
 * A decimal coin amount in raw, Nano's smallest unit (1 XNO = 10^30 raw), as an
 * integer string. Works on the decimal text so no digit is lost to floating point.
 */
export function nanoToRaw(amount: string): string {
  const match = /^(\d+)(?:\.(\d{0,30}))?$/.exec(amount.trim())
  if (!match) throw new Error(`Not a Nano amount: ${amount}`)
  return (match[1] + (match[2] ?? '').padEnd(30, '0')).replace(/^0+(?=\d)/, '')
}

/**
 * The payment URI asking for `amount` coins. BIP-21 style URIs take `amount=` in
 * coins; a `nano:` URI takes it in raw, so 0.5 XNO is `amount=` 5 followed by 29 zeros.
 * An `amount=` the stored URI already carries is dropped first (its other
 * parameters are kept), so a wallet never reads two amounts or a stale one.
 */
export function paymentUriWithAmount(uri: string, scheme: string, amount: number | null): string {
  if (!amount || !Number.isFinite(amount) || amount <= 0) return uri
  const [base, query = ''] = uri.split('?', 2)
  const params = query.split('&').filter(param => param && !isAmountParam(param))
  const coins = amount.toFixed(8)
  const value = scheme.toLowerCase() === 'nano:' ? nanoToRaw(coins) : coins
  return `${base}?${[...params, `amount=${value}`].join('&')}`
}

/** `uri` with every `amount=` parameter removed; its other parameters are kept. */
export function paymentUriWithoutAmount(uri: string): string {
  const [base, query = ''] = uri.split('?', 2)
  const params = query.split('&').filter(param => param && !isAmountParam(param))
  return params.length ? `${base}?${params.join('&')}` : base
}

/**
 * The URI checkout asks the buyer's wallet to pay: exactly one `amount=`, derived
 * from the order total's quote (`amount`). While no quote for the current order
 * exists (still loading, or the price lookup failed) it carries no amount at all,
 * so a preset amount the seller saved in the URI is never requested instead.
 */
export function checkoutPaymentUri(uri: string, scheme: string, amount: number | null): string {
  if (amount && Number.isFinite(amount) && amount > 0) {
    try {
      return paymentUriWithAmount(uri, scheme, amount)
    } catch {
      // An amount that cannot be written exactly is no quote.
    }
  }
  return paymentUriWithoutAmount(uri)
}

/** Validate an untrusted URI (or stored record) and rebuild all display metadata. */
export function parsePaymentUri(value: unknown, network: KeyNetwork = keyNetwork()): ParsedPaymentUri | null {
  const input = typeof value === 'string' ? value
    : value && typeof value === 'object' && 'uri' in value ? value.uri : null
  if (typeof input !== 'string') return null
  const uri = input.trim()
  // Reject controls, spaces, fragments and invalid percent escapes rather than allowing
  // browsers/wallets to repair an ambiguous URI differently at each sink.
  if (!uri || /[\s\u0000-\u001f\u007f#]/u.test(uri) || /%(?![0-9a-f]{2})/i.test(uri)) return null
  const match = /^([a-z][a-z0-9+.-]*:)(.+)$/i.exec(uri)
  if (!match) return null
  // `xrb:` is Nano's legacy scheme and `nano://` its deep-link form: both are
  // stored and shown as the colon-only `nano:` URI, query parameters kept.
  const scheme = match[1].toLowerCase() === 'xrb:' ? 'nano:' : match[1].toLowerCase()
  const rest = scheme === 'nano:' ? match[2].replace(/^\/\//, '') : match[2]
  const supported = APPROVED_PAYMENT_SCHEMES.find(candidate => candidate === scheme)
  if (!supported || !isValidPaymentAddress(supported, rest, network)) return null
  return { scheme: supported, uri: supported + rest, label: PAYMENT_LABELS[supported] }
}

/** Store JSON, profile lists and cached parsed records all cross the same read boundary. */
export function filterPaymentUris(value: unknown): ParsedPaymentUri[] {
  let list: unknown = value
  if (typeof list === 'string') {
    try { list = JSON.parse(list) } catch { return [] }
  }
  if (!Array.isArray(list)) return []
  return list.map((entry) => parsePaymentUri(entry)).filter((uri): uri is ParsedPaymentUri => uri !== null)
}

/** A stored payment list (JSON text or an array) as its raw entries. */
function storedEntries(stored: unknown): unknown[] {
  if (Array.isArray(stored)) return stored
  if (typeof stored !== 'string') return []
  try {
    const list: unknown = JSON.parse(stored)
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

/**
 * The stored entries this build hides only because their Dash address belongs
 * to the other network (a `dash:` mainnet address on a testnet build, or the
 * reverse). They are valid, just not here, so no save may drop them.
 */
export function otherNetworkPaymentEntries(stored: unknown, network: KeyNetwork = keyNetwork()): unknown[] {
  const other: KeyNetwork = network === 'mainnet' ? 'testnet' : 'mainnet'
  return storedEntries(stored).filter((entry) => parsePaymentUri(entry, network) === null && parsePaymentUri(entry, other) !== null)
}

/**
 * `next` (what the user saved) plus the stored entries hidden here for being
 * another network's, unless `next` already names their URI. The user never saw
 * them, so leaving them out of an edit is not removing them.
 */
export function keepOtherNetworkPaymentEntries<T>(next: readonly T[], stored: unknown, network: KeyNetwork = keyNetwork()): Array<T | unknown> {
  const uriOf = (entry: unknown) => parsePaymentUri(entry, network)?.uri
    ?? parsePaymentUri(entry, network === 'mainnet' ? 'testnet' : 'mainnet')?.uri
  const named = new Set(next.map(uriOf).filter((uri): uri is string => uri !== undefined))
  const kept = otherNetworkPaymentEntries(stored, network).filter((entry) => {
    const uri = uriOf(entry)
    if (uri === undefined || named.has(uri)) return false
    named.add(uri)
    return true
  })
  return [...next, ...kept]
}

/** For a list of URI strings (profile tips): `next` plus the stored URIs this build hides. */
export function keepStoredOtherNetworkUris(next: readonly string[], stored: unknown, network: KeyNetwork = keyNetwork()): string[] {
  const storedUris = storedEntries(stored).filter((entry): entry is string => typeof entry === 'string')
  return keepOtherNetworkPaymentEntries(next, storedUris, network).filter((entry): entry is string => typeof entry === 'string')
}
