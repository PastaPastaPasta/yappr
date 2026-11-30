/**
 * Whether a wallet on this device takes the sign-in link: `dashpay://connect`
 * on App Connect builds, `dash-key:` for the legacy key exchange.
 */
import { Linking } from 'react-native';

export type WalletCarrier = 'dash-key' | 'dashpay';

/**
 * What `Linking.canOpenURL` is asked, per carrier (iOS answers only for schemes
 * in LSApplicationQueriesSchemes, Android only for <queries>: both list
 * `dashpay` and `dash-key`, plugins/wallet-schemes).
 */
export const WALLET_PROBE_URLS: Record<WalletCarrier, string> = {
  dashpay: 'dashpay://connect',
  'dash-key': 'dash-key:yappr',
};

/** Whether an app on this device handles each carrier's scheme; a scheme that cannot be asked about counts as no. */
export async function installedCarriers(): Promise<Partial<Record<WalletCarrier, boolean>>> {
  const carriers = Object.keys(WALLET_PROBE_URLS) as WalletCarrier[];
  const answers = await Promise.allSettled(carriers.map((carrier) => Linking.canOpenURL(WALLET_PROBE_URLS[carrier])));
  return Object.fromEntries(carriers.map((carrier, i) => [carrier, answers[i].status === 'fulfilled' && answers[i].value]));
}

/**
 * Whether a wallet on this device can take this build's sign-in: it handles one
 * of the carriers the engine says the sign-in emits (`walletCarriers`: the
 * `dashpay` for App Connect, or `dash-key` for the legacy key exchange).
 */
export function walletHandlesSignIn(
  installed: Partial<Record<WalletCarrier, boolean>>,
  carriers: readonly WalletCarrier[],
): boolean {
  return carriers.some((carrier) => installed[carrier] === true);
}
