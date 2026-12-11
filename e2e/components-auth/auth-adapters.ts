import type { PlatformAuthDependencies } from 'platform-auth'
import { createYapprPlatformAuthDependencies as createRealDependencies } from '../../lib/auth/platform-auth-adapters'

/**
 * The app's real dependencies (session store, secret store, App Connect key
 * ring hooks), minus the background work a sign-in starts: post-login sync
 * and balance polling would read the chain.
 */
export function createYapprPlatformAuthDependencies(): PlatformAuthDependencies {
  const deps = createRealDependencies()
  return { ...deps, features: { ...deps.features, postLoginTasks: false, balanceRefresh: false } }
}
