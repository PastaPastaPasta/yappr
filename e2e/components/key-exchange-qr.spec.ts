import { expect, test } from '@playwright/test'

const qrLocator = (page: import('@playwright/test').Page) =>
  page.getByRole('img', { name: 'QR code to scan with your Dash wallet' })

test('442-byte App Connect URI renders Version 14 (73x73) at 272px with a >=4-module quiet zone on desktop', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/key-exchange-qr.html?mode=login')

  const svg = qrLocator(page)
  await expect(svg).toBeVisible()
  await expect(svg).toHaveAttribute('viewBox', '0 0 73 73')

  const metrics = await svg.evaluate((el) => {
    const svgRect = el.getBoundingClientRect()
    const tile = el.parentElement
    const tileRect = tile?.getBoundingClientRect()
    const dialog = el.closest('[role="dialog"]')
    return {
      width: Math.round(svgRect.width),
      height: Math.round(svgRect.height),
      padLeft: tileRect ? Math.round(svgRect.left - tileRect.left) : 0,
      padRight: tileRect ? Math.round(tileRect.right - svgRect.right) : 0,
      padTop: tileRect ? Math.round(svgRect.top - tileRect.top) : 0,
      padBottom: tileRect ? Math.round(tileRect.bottom - svgRect.bottom) : 0,
      dialogOverflowX: dialog ? dialog.scrollWidth > dialog.clientWidth : true,
    }
  })

  expect(metrics.width).toBe(272)
  expect(metrics.height).toBe(272)
  // Quiet zone must be >= 4 modules (4 * 272 / 73 ≈ 14.9px); p-4 gives 16px on every side.
  expect(metrics.padLeft).toBeGreaterThanOrEqual(15)
  expect(metrics.padRight).toBeGreaterThanOrEqual(15)
  expect(metrics.padTop).toBeGreaterThanOrEqual(15)
  expect(metrics.padBottom).toBeGreaterThanOrEqual(15)
  expect(metrics.dialogOverflowX).toBe(false)
})

test('scales down cleanly without horizontal overflow on narrow mobile viewports', async ({ page }) => {
  const cases = [
    { width: 390, minQrWidth: 250 },
    { width: 360, minQrWidth: 220 },
    { width: 320, minQrWidth: 185 },
  ]
  for (const mode of ['login', 'sheet'] as const) {
    for (const theme of ['light', 'dark'] as const) {
      for (const { width, minQrWidth } of cases) {
        await page.setViewportSize({ width, height: 667 })
        await page.goto(`/key-exchange-qr.html?mode=${mode}${theme === 'dark' ? '&dark' : ''}`)

        const svg = qrLocator(page)
        await expect(svg).toBeVisible()

        const metrics = await svg.evaluate((el) => {
          const svgRect = el.getBoundingClientRect()
          const tileRect = el.parentElement?.getBoundingClientRect()
          const dialog = el.closest('[role="dialog"]')
          const dialogRect = dialog?.getBoundingClientRect()
          return {
            svgWidth: svgRect.width,
            svgHeight: svgRect.height,
            tileLeft: tileRect?.left ?? 0,
            tileRight: tileRect?.right ?? 0,
            dialogLeft: dialogRect?.left ?? 0,
            dialogRight: dialogRect?.right ?? 0,
            dialogOverflowX: dialog ? dialog.scrollWidth > dialog.clientWidth : true,
            docOverflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          }
        })

        expect(Math.abs(metrics.svgWidth - metrics.svgHeight)).toBeLessThanOrEqual(1)
        expect(metrics.svgWidth).toBeGreaterThanOrEqual(minQrWidth)
        expect(metrics.svgWidth).toBeLessThanOrEqual(272.5)
        expect(metrics.tileLeft).toBeGreaterThanOrEqual(metrics.dialogLeft)
        expect(metrics.tileRight).toBeLessThanOrEqual(metrics.dialogRight + 0.5)
        expect(metrics.dialogOverflowX).toBe(false)
        expect(metrics.docOverflowX).toBe(false)
      }
    }
  }
})

test('honors the level-L byte limit (2953 renders, 2954 falls back without QR)', async ({ page }) => {
  await page.goto('/key-exchange-qr.html?bytes=2953')
  await expect(qrLocator(page)).toBeVisible()

  await page.goto('/key-exchange-qr.html?bytes=2954')
  await expect(qrLocator(page)).toHaveCount(0)
  await expect(page.getByTestId('key-exchange-instructions')).toContainText('too large for a QR code')
})

test('a dashpay://sign request names DashPay Desktop as the only wallet for it, with a download link', async ({ page }) => {
  await page.goto('/key-exchange-qr.html?sign')
  const notice = page.getByTestId('key-exchange-desktop-only')
  await expect(notice).toContainText('Only DashPay Desktop can approve this for now.')
  await expect(notice.getByRole('link', { name: /^Get DashPay Desktop/ }))
    .toHaveAttribute('href', 'https://github.com/PastaPastaPasta/dashpay-desktop/releases/latest')
  await expect(page.getByTestId('key-exchange-instructions')).toContainText('Open it in DashPay Desktop on this computer')
  await expect(page.getByText(/scan with your phone/i)).toHaveCount(0)

  await page.getByTestId('key-exchange-open-link').evaluate((link) => {
    link.addEventListener('click', (event) => event.preventDefault())
    if (link instanceof HTMLElement) link.click()
  })
  await expect(page.getByText(/^Nothing opened\? Check that DashPay Desktop is installed/)).toBeVisible()
})

test('a sign-in request does not mention DashPay Desktop as the only wallet', async ({ page }) => {
  await page.goto('/key-exchange-qr.html')
  await expect(qrLocator(page)).toBeVisible()
  await expect(page.getByTestId('key-exchange-desktop-only')).toHaveCount(0)
})

test.describe('on a phone', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 320, height: 667 } })

  test('a dashpay://sign request sends the user to their computer and fits the screen', async ({ page }) => {
    await page.goto('/key-exchange-qr.html?sign')
    await expect(page.getByTestId('key-exchange-desktop-only')).toBeVisible()
    await expect(page.getByTestId('key-exchange-instructions')).toContainText('Send the link to your computer')
    const overflow = await page.getByRole('dialog').evaluate((dialog) => dialog.scrollWidth > dialog.clientWidth)
    expect(overflow).toBe(false)
  })
})
