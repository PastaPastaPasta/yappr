'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import { cryptoPriceService } from '@/lib/services/crypto-price-service'

export interface UseCryptoPriceResult {
  cryptoAmount: number | null
  cryptoPrice: number | null
  priceSources: string[]
  isLoading: boolean
  error: string | null
  refetch: () => void
}

/** The inputs a quote answers: an amount quoted for other inputs is never shown for these. */
export function cryptoQuoteKey(
  fiatAmount: number | undefined | null,
  fiatCurrency: string | undefined | null,
  scheme: string | undefined | null
): string {
  return `${fiatAmount ?? ''}|${(fiatCurrency ?? '').toUpperCase()}|${(scheme ?? '').toLowerCase()}`
}

/**
 * Hook to convert fiat amount to crypto using averaged prices from multiple APIs
 *
 * @param fiatAmount - The amount in fiat currency (e.g., 25.99)
 * @param fiatCurrency - The fiat currency code (e.g., 'USD')
 * @param scheme - The crypto payment scheme (e.g., 'dash:', 'bitcoin:')
 */
export function useCryptoPrice(
  fiatAmount: number | undefined | null,
  fiatCurrency: string | undefined | null,
  scheme: string | undefined | null
): UseCryptoPriceResult {
  const [cryptoAmount, setCryptoAmount] = useState<number | null>(null)
  // The inputs the stored amount and price were quoted for. Until a quote for the
  // current inputs lands, none is returned: switching from one coin to another
  // must never put the previous coin's amount into the new coin's QR code.
  const [quotedFor, setQuotedFor] = useState<string | null>(null)
  const inputKey = cryptoQuoteKey(fiatAmount, fiatCurrency, scheme)
  const [cryptoPrice, setCryptoPrice] = useState<number | null>(null)
  const [priceSources, setPriceSources] = useState<string[]>([])
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fetchTrigger, setFetchTrigger] = useState(0)
  // A ref, not state: the effect reads it once per run and it must not itself re-run the effect.
  const skipCacheRef = useRef(false)

  const refetch = useCallback(() => {
    skipCacheRef.current = true
    setFetchTrigger((prev) => prev + 1)
  }, [])

  useEffect(() => {
    // Read once per run; a refetch requested while inputs were invalid must not carry over.
    const skipCache = skipCacheRef.current
    skipCacheRef.current = false

    // Reset state if inputs are invalid
    if (!fiatAmount || !fiatCurrency || !scheme || fiatAmount <= 0) {
      setCryptoAmount(null)
      setCryptoPrice(null)
      setPriceSources([])
      setError(null)
      setIsLoading(false)
      return
    }

    // Check if scheme is supported
    if (!cryptoPriceService.isSchemeSupported(scheme)) {
      setCryptoAmount(null)
      setCryptoPrice(null)
      setPriceSources([])
      setError('Unsupported cryptocurrency')
      setIsLoading(false)
      return
    }

    let cancelled = false

    const fetchPrice = async () => {
      setIsLoading(true)
      setError(null)

      try {
        const result = await cryptoPriceService.convertToCrypto(fiatAmount, fiatCurrency, scheme, skipCache)

        if (cancelled) return

        if (result) {
          setCryptoAmount(result.cryptoAmount)
          setQuotedFor(cryptoQuoteKey(fiatAmount, fiatCurrency, scheme))
          setCryptoPrice(result.price)
          setPriceSources(result.sources)
          setError(null)
        } else {
          setCryptoAmount(null)
          setCryptoPrice(null)
          setPriceSources([])
          setError('Price unavailable')
        }
      } catch (err) {
        if (cancelled) return
        setCryptoAmount(null)
        setCryptoPrice(null)
        setPriceSources([])
        setError(err instanceof Error ? err.message : 'Failed to fetch price')
      } finally {
        if (!cancelled) setIsLoading(false)
      }
    }

    fetchPrice().catch(() => {
      // Error already handled in try/catch
    })

    return () => {
      cancelled = true
    }
  }, [fiatAmount, fiatCurrency, scheme, fetchTrigger])

  const current = quotedFor === inputKey
  return {
    cryptoAmount: current ? cryptoAmount : null,
    cryptoPrice: current ? cryptoPrice : null,
    priceSources: current ? priceSources : [],
    isLoading,
    error,
    refetch,
  }
}
