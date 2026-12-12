/**
 * Shared formatting utilities for the storefront
 */

/**
 * Get the number of decimal places for a currency
 */
export function getCurrencyDecimals(currency: string): number {
  if (currency === 'DASH' || currency === 'BTC') {
    return 8
  }
  return 2 // Fiat currencies use 2 decimal places
}

/**
 * Get the multiplier to convert display value to smallest unit
 * (e.g., dollars to cents, DASH to duffs/satoshis)
 */
export function getCurrencyMultiplier(currency: string): number {
  const decimals = getCurrencyDecimals(currency)
  return Math.pow(10, decimals)
}

/**
 * Get the step value for price inputs based on currency
 */
export function getCurrencyStep(currency: string): string {
  const decimals = getCurrencyDecimals(currency)
  return (1 / Math.pow(10, decimals)).toFixed(decimals)
}

/**
 * Convert a display price to smallest currency unit (cents/satoshis)
 */
export function toSmallestUnit(price: number, currency: string): number {
  return Math.round(price * getCurrencyMultiplier(currency))
}

/**
 * Convert from smallest currency unit to display price
 */
export function fromSmallestUnit(price: number, currency: string): number {
  return price / getCurrencyMultiplier(currency)
}

/**
 * Format a price in cents/satoshis to a display string
 */
export function formatPrice(price: number, currency: string = 'USD'): string {
  if (currency === 'DASH') {
    return `${(price / 100000000).toFixed(8)} DASH`
  }
  if (currency === 'BTC') {
    return `${(price / 100000000).toFixed(8)} BTC`
  }
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency
  }).format(price / 100)
}

/** One price, or the lowest to the highest when they differ. */
export function formatPriceRange({ min, max }: { min: number; max: number }, currency?: string): string {
  return min === max ? formatPrice(min, currency) : `${formatPrice(min, currency)} – ${formatPrice(max, currency)}`
}

/**
 * Format a date for display
 */
export function formatDate(date: Date | string): string {
  const d = typeof date === 'string' ? new Date(date) : date
  return d.toLocaleDateString()
}

/**
 * A length of time in seconds in its largest whole unit: "a day", "7 days",
 * "36 hours", "an hour", "90 seconds". `adjective` gives the hyphenated form
 * ("1-day window"). For a contract's windows, which are whole numbers of
 * seconds.
 */
export function formatDuration(seconds: number, { adjective = false }: { adjective?: boolean } = {}): string {
  const units: ReadonlyArray<readonly [string, number]> = [['day', 86_400], ['hour', 3_600], ['minute', 60]]
  const [unit, size] = units.find(([, length]) => seconds >= length && seconds % length === 0) ?? ['second', 1]
  const count = seconds / size
  if (adjective) return `${count}-${unit}`
  if (count === 1) return unit === 'hour' ? 'an hour' : `a ${unit}`
  return `${count} ${unit}s`
}

/**
 * Format an order ID for display (truncated)
 */
export function formatOrderId(id: string): string {
  return `${id.slice(0, 8)}...`
}

/**
 * Display decimals for crypto amounts by scheme
 */
const CRYPTO_DISPLAY_DECIMALS: Record<string, number> = {
  'bitcoin:': 8,
  'ethereum:': 6,
  'dash:': 8,
  'tdash:': 8,
  'litecoin:': 8,
  'dogecoin:': 2,
  'ripple:': 6,
  'stellar:': 2,
  'cardano:': 6,
  'solana:': 6,
  'monero:': 8,
  'bitcoincash:': 8,
  'zcash:': 8,
  'polkadot:': 4,
  'tron:': 6,
  'lightning:': 8,
  'nano:': 6,
}

/**
 * Crypto symbol by scheme
 */
const CRYPTO_SYMBOLS: Record<string, string> = {
  'bitcoin:': 'BTC',
  'ethereum:': 'ETH',
  'dash:': 'DASH',
  'tdash:': 'DASH',
  'litecoin:': 'LTC',
  'dogecoin:': 'DOGE',
  'ripple:': 'XRP',
  'stellar:': 'XLM',
  'cardano:': 'ADA',
  'solana:': 'SOL',
  'monero:': 'XMR',
  'bitcoincash:': 'BCH',
  'zcash:': 'ZEC',
  'polkadot:': 'DOT',
  'tron:': 'TRX',
  'lightning:': 'BTC',
  'nano:': 'XNO',
}

/**
 * Get the number of display decimals for a crypto scheme
 */
export function getCryptoDisplayDecimals(scheme: string): number {
  const normalized = scheme.toLowerCase().endsWith(':') ? scheme.toLowerCase() : `${scheme.toLowerCase()}:`
  return CRYPTO_DISPLAY_DECIMALS[normalized] ?? 8
}

/**
 * Get the symbol for a crypto scheme
 */
export function getCryptoSymbol(scheme: string): string {
  const normalized = scheme.toLowerCase().endsWith(':') ? scheme.toLowerCase() : `${scheme.toLowerCase()}:`
  return CRYPTO_SYMBOLS[normalized] ?? scheme.replace(':', '').toUpperCase()
}

/**
 * Format a crypto amount for display with appropriate decimals
 */
export function formatCryptoAmount(amount: number, scheme: string): string {
  const decimals = getCryptoDisplayDecimals(scheme)
  return amount.toFixed(decimals)
}
