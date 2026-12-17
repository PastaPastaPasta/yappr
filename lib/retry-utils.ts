import { isImmutablePropertyChangedError, isPermanentProtocol14Error, isReferenceNotFoundError } from '@/lib/error-utils';
import { logger } from '@/lib/logger';
/**
 * Retry utility functions for handling network errors and transient failures
 */

export interface RetryOptions {
  maxAttempts?: number
  initialDelayMs?: number
  maxDelayMs?: number
  backoffMultiplier?: number
  retryCondition?: (error: unknown) => boolean
}

export interface RetryResult<T> {
  success: boolean
  data?: T
  error?: Error
  attempts: number
}

/**
 * Default retry condition - retries on network errors and temporary failures
 */
function defaultRetryCondition(error: unknown): boolean {
  if (!error) return false

  const errObj = error as { message?: string; toString?: () => string }
  const errorMessage = errObj.message?.toLowerCase() || ''
  const errorString = errObj.toString?.()?.toLowerCase() || ''
  
  // Network-related errors
  const networkErrors = [
    'network error',
    'network request failed',
    'fetch failed',
    'connection refused',
    'timeout',
    'etimedout',
    'enotfound',
    'econnreset',
    'econnrefused',
    'missing response message',
    'transport error',
    'grpc error'
  ]
  
  // Check if it's a retryable error
  return networkErrors.some(networkError => 
    errorMessage.includes(networkError) || errorString.includes(networkError)
  )
}

/**
 * Exponential backoff with jitter
 */
function calculateDelay(attempt: number, initialDelayMs: number, maxDelayMs: number, backoffMultiplier: number): number {
  const delay = Math.min(initialDelayMs * Math.pow(backoffMultiplier, attempt - 1), maxDelayMs)
  // Add jitter (±25% random variation)
  const jitter = delay * 0.25 * (Math.random() * 2 - 1)
  return Math.max(0, delay + jitter)
}

/**
 * Sleep utility
 */
export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Retry an async operation with exponential backoff
 */
export async function retryAsync<T>(
  operation: () => Promise<T>,
  options: RetryOptions = {}
): Promise<RetryResult<T>> {
  const {
    maxAttempts = 3,
    initialDelayMs = 1000,
    maxDelayMs = 10000,
    backoffMultiplier = 2,
    retryCondition = defaultRetryCondition
  } = options

  let lastError: Error | undefined
  
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      logger.debug(`Retry attempt ${attempt}/${maxAttempts}`)
      const result = await operation()
      logger.debug(`Operation succeeded on attempt ${attempt}`)
      
      return {
        success: true,
        data: result,
        attempts: attempt
      }
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
      logger.warn(`Attempt ${attempt} failed:`, lastError.message)
      
      // Don't retry if this is the last attempt or if error is not retryable
      if (attempt === maxAttempts || !retryCondition(lastError)) {
        logger.debug(attempt === maxAttempts ? 'Max attempts reached' : 'Error not retryable')
        break
      }
      
      // Calculate delay for next attempt
      const delay = calculateDelay(attempt, initialDelayMs, maxDelayMs, backoffMultiplier)
      logger.debug(`Waiting ${Math.round(delay)}ms before retry...`)
      await sleep(delay)
    }
  }
  
  return {
    success: false,
    error: lastError,
    attempts: maxAttempts
  }
}

/**
 * Specialized retry for post creation with Dash Platform specific error handling
 */
export async function retryPostCreation<T>(
  operation: () => Promise<T>,
  options: Partial<RetryOptions> = {}
): Promise<RetryResult<T>> {
  return retryAsync(operation, {
    maxAttempts: 3,
    initialDelayMs: 2000,
    maxDelayMs: 8000,
    backoffMultiplier: 2,
    retryCondition: (error) => {
      // A `refersTo` rejection is permanent: the referenced identity or document
      // does not exist and will not appear because we asked again. Bail before
      // the allowlists below, whose 'consensus error' entry would otherwise
      // burn three attempts on a write that can never succeed.
      if (isReferenceNotFoundError(error)) return false

      // Same reasoning for a frozen property (40128): the replacement itself is
      // wrong, so every attempt produces the identical rejection. Defensive —
      // 40128 is replace-only and this wraps creates — but the 'consensus
      // error' allowlist below is broad enough that it would retry one if a
      // replace ever reached here.
      if (isImmutablePropertyChangedError(error)) return false

      // The protocol-14 family (wrong derived id, moderation ban/suspension,
      // gas payer, action fee agreement, once-per-identity grant): every one is
      // refused identically on a rebuild, and several of them still render as
      // 'consensus error' text that the allowlist below would retry.
      if (isPermanentProtocol14Error(error)) return false

      // v21: the composer's own refusal of a banned tag (lib/services/banned-tag-service.ts).
      // Nothing was sent, and asking again reads the same ban; its message names the
      // tag, which may itself spell one of the words matched below ("#network").
      if (error instanceof Error && error.name === 'BannedTagsError') return false

      // defaultRetryCondition covers network/timeout errors. A timed-out WAIT never
      // reaches here: createDocument returns optimistic success (`confirmed: false`)
      // for it, so what is retried is a failure before or at broadcast. A retry
      // builds a fresh transition under a fresh nonce-derived id (protocol 14), so a
      // broadcast that landed but then failed the wait for another reason would be
      // written twice — createDocument no longer probes Platform by id before a
      // create, because the id does not exist before the nonce does.
      if (defaultRetryCondition(error)) return true

      const errorMessage = error instanceof Error ? error.message.toLowerCase() : ''

      // Dash Platform specific retryable errors
      const dashErrors = [
        'internal error',
        'temporarily unavailable',
        'service unavailable',
        'consensus error',
        'quorum not available'
      ]

      return dashErrors.some(dashError => errorMessage.includes(dashError))
    },
    ...options
  })
}
