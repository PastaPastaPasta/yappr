/**
 * Touch-device layout of the wallet QR (KeyExchangeQR). A phone shows the QR
 * code, the "Open in wallet app" deep link and Copy link together, as a desktop
 * does: the user may be signing in through a wallet on another phone. A launch
 * attempt adds the "Nothing opened?" hint. Read-only: generating the request
 * writes nothing.
 */
import { expect, test } from '@playwright/test'
import { appUrl, isAppConnectBuild } from '../fixtures/app'

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

test('touch login shows the QR code, the wallet link and Copy link together', async ({ page }) => {
  test.skip(!isAppConnectBuild(), 'wallet sign-in is offered on App Connect builds only')
  await page.goto(appUrl('/login/'))

  const dialog = page.getByRole('dialog', { name: /Sign in to Yappr/ })
  await dialog.getByRole('button', { name: 'Sign in with Dash Wallet' }).click()
  const openWallet = dialog.getByRole('link', { name: 'Open in wallet app' })
  await expect(openWallet).toHaveAttribute('href', /^dashpay:\/\/connect\?/)
  await expect(dialog.getByText('Open in a wallet on this device')).toBeVisible()
  await expect(dialog.getByRole('img', { name: 'QR code to scan with your Dash wallet' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Copy link' })).toBeVisible()
  await expect(dialog.getByText(/Using DashPay Desktop\?/)).toHaveCount(0)

  // No wallet is registered for dashpay: in the test browser. Keep the page
  // from navigating to the custom scheme while the app still sees the click.
  await page.evaluate(() => {
    window.addEventListener(
      'click',
      (event) => {
        const target = event.target
        if (target instanceof Element && target.closest('a[href^="dashpay:"]')) {
          event.preventDefault()
        }
      },
      { capture: true },
    )
  })
  await openWallet.tap()

  await expect(dialog.getByText(/Nothing opened\?/)).toBeVisible()
  await expect(dialog.getByRole('img', { name: 'QR code to scan with your Dash wallet' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Copy link' })).toBeVisible()
})
