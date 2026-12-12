import { expect, test } from '@playwright/test'
import { appUrl } from '../fixtures/app'

/**
 * A failed mentions read must say so and offer Retry, not pass for a user
 * nobody has mentioned. Only the transport changes: every document read fails
 * until the route is lifted, then Retry reads the real (empty) list.
 */

const documentReads = /\/org\.dash\.platform\.dapi\.v0\.Platform\/getDocuments/
const identityId = 'AUcoNeieq1VNiyAkQrrn4XE8rpaRT3gSUCQsy7E2SN7x'

test('a failed mentions read shows an error with Retry, and Retry loads the list', async ({ page }) => {
  await page.route(documentReads, (route) => route.abort())
  await page.goto(appUrl(`/mentions/?user=${identityId}`))

  const alert = page.getByRole('alert').filter({ hasText: 'Mentions could not be loaded' })
  await expect(alert).toBeVisible({ timeout: 90_000 })
  await expect(page.getByText('No mentions yet')).toHaveCount(0)
  await expect(page.getByText(/^\d[\d,]*\+? posts?$/)).toHaveCount(0)

  await page.unroute(documentReads)
  await alert.getByRole('button', { name: 'Retry' }).click()
  await expect(page.getByText('No mentions yet')).toBeVisible({ timeout: 90_000 })
  await expect(alert).toHaveCount(0)
})
