import { expect, test } from '@playwright/test'
import { appUrl } from '../fixtures/app'

test.use({ viewport: { width: 390, height: 844 } })

test('the mobile landing page holds its layout while its reads land', async ({ page }) => {
  await page.goto(appUrl('/'))
  const heading = page.getByRole('heading', { name: /^Welcome to/ })
  await expect(heading).toBeVisible()
  const firstTop = (await heading.boundingBox())?.y

  // Below the hero sits the launch panel while posting waits for moderators,
  // else the counts and posts: Top creators settles to its chips or its empty
  // line, in the same footprint.
  const launch = page.getByTestId('launch-panel')
  const creators = page.getByRole('region', { name: 'Top creators' })
  await expect(launch.or(creators)).toBeVisible({ timeout: 60_000 })
  if (await launch.count() === 0) {
    await expect(creators.locator('[aria-hidden="true"] .animate-pulse')).toHaveCount(0, { timeout: 60_000 })
  }

  // No banner stands above the hero here (the panel says it), so nothing moved it.
  await expect(page.getByTestId('election-banner')).toHaveCount(0)
  expect((await heading.boundingBox())?.y).toBe(firstTop)
})
