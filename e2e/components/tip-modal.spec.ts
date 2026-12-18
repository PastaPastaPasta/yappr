import { test, expect, type Page } from '@playwright/test'

const KEY = 'cPZh2T7cT8M2iDyiSG1H9vmS5ySZu1Pp9WvKJ1iWUB2CTsnNmZn3'

async function continueWithDash(page: Page) {
  await page.goto('/?fixture=tip')
  await page.getByLabel('Amount (DASH)').fill('0.005')
  await page.getByLabel('Transfer Private Key (WIF)').fill(KEY)
  await page.getByRole('button', { name: 'Continue' }).click()
}

test('tips in DASH or to the recipient\'s own addresses, with no YAPP anywhere', async ({ page }) => {
  await page.goto('/?fixture=tip')
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('button', { name: 'DASH', exact: true })).toBeVisible()
  await expect(dialog.getByRole('button', { name: /Other/ })).toBeVisible()
  await expect(dialog.getByLabel('Amount (DASH)')).toBeVisible()
  await expect(dialog).not.toContainText(/YAPP/)
})

test('sends a credit tip once it is confirmed', async ({ page }) => {
  await continueWithDash(page)
  await expect(page.getByText('0.005 DASH')).toBeVisible()
  await page.getByRole('button', { name: 'Confirm & Send' }).click()
  await expect(page.getByText('Tip sent successfully!')).toBeVisible()
  expect(await page.evaluate(() => window.tipTest.state.sends)).toBe(1)
})

test('never offers to send again when the tip may have gone through', async ({ page }) => {
  await page.goto('/?fixture=tip')
  await page.evaluate(() => { window.tipTest.state.answer = { success: false, errorCode: 'UNCONFIRMED', error: 'Check your balance before sending another.' } })
  await page.getByLabel('Amount (DASH)').fill('0.005')
  await page.getByLabel('Transfer Private Key (WIF)').fill(KEY)
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByRole('button', { name: 'Confirm & Send' }).click()
  await expect(page.getByText("Couldn't confirm your tip")).toBeVisible()
  await expect(page.getByRole('button', { name: 'Close', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /Try Again|Confirm|Check again/ })).toHaveCount(0)
})
