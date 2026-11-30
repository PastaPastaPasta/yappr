import type { AppConnectCarriers } from '@/lib/app-connect/carrier'

/**
 * The app emits the DIP's `dashpay://connect` alone on every network, whatever
 * the web build's `NEXT_PUBLIC_APP_CONNECT_CARRIER` offers: the transitional
 * `dash-key:` carrier stays a web testnet fallback.
 */
export const APP_CONNECT_CARRIERS: AppConnectCarriers = ['dashpay']
