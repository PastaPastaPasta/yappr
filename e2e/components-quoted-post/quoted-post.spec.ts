import { expect, test } from '@playwright/test'

test('a quote fetched before a refresh forgot its target is never rendered after the forget', async ({ page }) => {
  await page.goto('/quoted-post.html')
  const state = page.getByTestId('state')
  await expect(state).toHaveText('quote:before the refresh')

  await page.getByRole('button', { name: 'Refresh' }).click()
  await expect(state).toHaveText('loading')
  await page.getByRole('button', { name: 'Answer gone' }).click()
  await expect(state).toHaveText('unavailable', { timeout: 5_000 })

  const renders = await page.evaluate(() => (window as unknown as { quoteRenders: string[] }).quoteRenders)
  const afterRefresh = renders.slice(renders.indexOf('refresh') + 1)
  expect(afterRefresh.length).toBeGreaterThan(0)
  expect(afterRefresh).not.toContain('quote:before the refresh')
})
