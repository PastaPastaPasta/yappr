/**
 * Crypto Price Service
 * Fetches cryptocurrency prices from multiple APIs (CoinGecko + CryptoCompare),
 * averages them for accuracy, and caches results.
 */

import { TtlMap } from '@/lib/caches/ttl-map'

// Scheme to API identifier mapping
const SCHEME_TO_IDS: Record<string, { coingecko: string; cryptocompare: string }> = {
  'dash:': { coingecko: 'dash', cryptocompare: 'DASH' },
  'tdash:': { coingecko: 'dash', cryptocompare: 'DASH' },
  'bitcoin:': { coingecko: 'bitcoin', cryptocompare: 'BTC' },
  'litecoin:': { coingecko: 'litecoin', cryptocompare: 'LTC' },
  'ethereum:': { coingecko: 'ethereum', cryptocompare: 'ETH' },
  'monero:': { coingecko: 'monero', cryptocompare: 'XMR' },
  'dogecoin:': { coingecko: 'dogecoin', cryptocompare: 'DOGE' },
  'bitcoincash:': { coingecko: 'bitcoin-cash', cryptocompare: 'BCH' },
  'zcash:': { coingecko: 'zcash', cryptocompare: 'ZEC' },
  'stellar:': { coingecko: 'stellar', cryptocompare: 'XLM' },
  'ripple:': { coingecko: 'ripple', cryptocompare: 'XRP' },
  'solana:': { coingecko: 'solana', cryptocompare: 'SOL' },
  'cardano:': { coingecko: 'cardano', cryptocompare: 'ADA' },
  'polkadot:': { coingecko: 'polkadot', cryptocompare: 'DOT' },
  'tron:': { coingecko: 'tron', cryptocompare: 'TRX' },
  'lightning:': { coingecko: 'bitcoin', cryptocompare: 'BTC' },
  'nano:': { coingecko: 'nano', cryptocompare: 'XNO' },
}

// Cache duration in milliseconds (60 seconds)
const CACHE_DURATION = 60 * 1000

export interface PriceResult {
  price: number
  sources: string[]
  timestamp: number
}

export interface ConversionResult {
  cryptoAmount: number
  price: number
  sources: string[]
}

class CryptoPriceService {
  private cache = new TtlMap<string, PriceResult>(CACHE_DURATION)

  /**
   * Normalize scheme to lowercase with trailing colon
   */
  private normalizeScheme(scheme: string): string {
    const normalized = scheme.toLowerCase()
    return normalized.endsWith(':') ? normalized : `${normalized}:`
  }

  /**
   * Get cache key for a scheme/currency pair
   */
  private getCacheKey(scheme: string, fiatCurrency: string): string {
    return `${this.normalizeScheme(scheme)}_${fiatCurrency.toUpperCase()}`
  }

  /**
   * Fetch price from CoinGecko API
   */
  private async fetchCoinGecko(scheme: string, fiatCurrency: string): Promise<number | null> {
    const ids = SCHEME_TO_IDS[this.normalizeScheme(scheme)]
    if (!ids) return null

    try {
      const url = `https://api.coingecko.com/api/v3/simple/price?ids=${ids.coingecko}&vs_currencies=${fiatCurrency.toLowerCase()}`
      const response = await fetch(url, {
        headers: { Accept: 'application/json' },
      })

      if (!response.ok) return null

      const data = await response.json()
      const price = data?.[ids.coingecko]?.[fiatCurrency.toLowerCase()]
      return typeof price === 'number' ? price : null
    } catch {
      return null
    }
  }

  /**
   * Fetch price from CryptoCompare API
   */
  private async fetchCryptoCompare(scheme: string, fiatCurrency: string): Promise<number | null> {
    const ids = SCHEME_TO_IDS[this.normalizeScheme(scheme)]
    if (!ids) return null

    try {
      const url = `https://min-api.cryptocompare.com/data/price?fsym=${ids.cryptocompare}&tsyms=${fiatCurrency.toUpperCase()}`
      const response = await fetch(url, {
        headers: { Accept: 'application/json' },
      })

      if (!response.ok) return null

      const data = await response.json()
      const price = data?.[fiatCurrency.toUpperCase()]
      return typeof price === 'number' ? price : null
    } catch {
      return null
    }
  }

  /**
   * Get averaged price from multiple sources
   * @param skipCache - If true, bypass the cache and fetch fresh prices
   */
  async getPrice(scheme: string, fiatCurrency: string, skipCache = false): Promise<PriceResult | null> {
    const symbol = SCHEME_TO_IDS[this.normalizeScheme(scheme)]?.cryptocompare
    if (symbol && symbol === fiatCurrency.toUpperCase()) {
      return { price: 1, sources: [], timestamp: Date.now() }
    }

    const cacheKey = this.getCacheKey(scheme, fiatCurrency)

    // Check cache first (unless skipCache is true)
    if (!skipCache) {
      const cached = this.cache.get(cacheKey)
      if (cached) return cached
    }

    // Fetch from both APIs in parallel
    const [geckoPrice, comparePrice] = await Promise.allSettled([
      this.fetchCoinGecko(scheme, fiatCurrency),
      this.fetchCryptoCompare(scheme, fiatCurrency),
    ])

    const prices: number[] = []
    const sources: string[] = []

    if (geckoPrice.status === 'fulfilled' && geckoPrice.value !== null) {
      prices.push(geckoPrice.value)
      sources.push('CoinGecko')
    }
    if (comparePrice.status === 'fulfilled' && comparePrice.value !== null) {
      prices.push(comparePrice.value)
      sources.push('CryptoCompare')
    }

    if (prices.length === 0) {
      return null
    }

    // Average the prices
    const avgPrice = prices.reduce((a, b) => a + b, 0) / prices.length
    const result: PriceResult = {
      price: avgPrice,
      sources,
      timestamp: Date.now(),
    }

    // Cache the result
    this.cache.set(cacheKey, result)

    return result
  }

  /**
   * Convert fiat amount to crypto
   * @param skipCache - If true, bypass the cache and fetch fresh prices
   */
  async convertToCrypto(
    fiatAmount: number,
    fiatCurrency: string,
    scheme: string,
    skipCache = false
  ): Promise<ConversionResult | null> {
    const priceResult = await this.getPrice(scheme, fiatCurrency, skipCache)
    if (!priceResult || priceResult.price <= 0) {
      return null
    }

    return {
      cryptoAmount: fiatAmount / priceResult.price,
      price: priceResult.price,
      sources: priceResult.sources,
    }
  }

  /**
   * Check if a scheme is supported for price lookups
   */
  isSchemeSupported(scheme: string): boolean {
    return this.normalizeScheme(scheme) in SCHEME_TO_IDS
  }

  /**
   * Clear the price cache
   */
  clearCache(): void {
    this.cache.clear()
  }
}

// Export singleton instance
export const cryptoPriceService = new CryptoPriceService()
