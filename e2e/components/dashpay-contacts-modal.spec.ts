import { expect, test } from '@playwright/test'

test('shows a spinner icon while following a contact without shifting button dimensions', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 960 })
  await page.goto('/dashpay-contacts-modal.html')
  const dialog = page.getByRole('dialog', { name: 'Dash Pay Contacts' })
  await expect(dialog.getByText('Bob Chen')).toBeVisible()

  const bobButton = dialog.getByRole('button', { name: 'Follow', exact: true }).nth(1)
  const beforeBox = await bobButton.boundingBox()
  expect(beforeBox).not.toBeNull()

  await bobButton.click()

  const loadingButton = dialog.getByRole('button', { name: 'Following', exact: true })
  await expect(loadingButton).toBeDisabled()
  await expect(loadingButton).toHaveAttribute('aria-busy', 'true')
  await expect(loadingButton.locator('svg.animate-spin')).toBeVisible()
  await expect(loadingButton).not.toContainText('...')

  const afterBox = await loadingButton.boundingBox()
  expect(afterBox).not.toBeNull()
  expect(afterBox!.width).toBeCloseTo(beforeBox!.width, 1)
  expect(afterBox!.height).toBeCloseTo(beforeBox!.height, 1)

  await page.evaluate(() => window.contactsTest.resolveNext())
  await expect(dialog.getByText('Bob Chen')).toHaveCount(0)
})

test('shows matching spinner icons in row and footer during Follow All', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 960 })
  await page.goto('/dashpay-contacts-modal.html')
  const dialog = page.getByRole('dialog', { name: 'Dash Pay Contacts' })
  await expect(dialog.getByText('Alice Rivera')).toBeVisible()

  await dialog.getByRole('button', { name: 'Follow All (2)' }).click()

  const rowLoadingButton = dialog.getByRole('button', { name: 'Following', exact: true })
  const footerLoadingButton = dialog.getByRole('button', { name: 'Following...' })
  await expect(rowLoadingButton).toHaveAttribute('aria-busy', 'true')
  await expect(footerLoadingButton).toHaveAttribute('aria-busy', 'true')
  await expect(rowLoadingButton.locator('svg.animate-spin')).toBeVisible()
  await expect(footerLoadingButton.locator('svg.animate-spin')).toBeVisible()
  await expect(rowLoadingButton).not.toContainText('...')
})
