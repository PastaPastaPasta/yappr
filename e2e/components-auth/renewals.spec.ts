import { test, expect, type Page } from '@playwright/test'

const IDENTITY_ID = '29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2'

const state = (page: Page) => page.evaluate(() => window.authHarness.state())
const renewDialog = (page: Page) => page.getByRole('dialog', { name: 'Renew in your wallet' })

async function openRenewAndApprove(page: Page): Promise<void> {
  await page.evaluate(() => window.authHarness.openRenew())
  await expect(renewDialog(page)).toBeVisible()
  await renewDialog(page).getByTestId('wallet-approve').click()
}

async function closeRenew(page: Page): Promise<void> {
  await page.keyboard.press('Escape')
  await expect(renewDialog(page)).toBeHidden()
}

/**
 * #773: two renewals from a dialog closed and reopened, both still being
 * stored when the wallet's revoke of the old keys is found. Returns the
 * signed-in grant's key id.
 */
async function overlapRenewalsThenRevoke(page: Page): Promise<number | null> {
  const signedInKey = (await state(page)).activeKeyId
  await page.evaluate(() => window.authHarness.holdSaves(true))

  await openRenewAndApprove(page)
  await expect.poll(async () => (await state(page)).heldSaves).toBe(1)
  await closeRenew(page)
  expect(await state(page)).toMatchObject({ renewing: IDENTITY_ID, renewed: 0 })

  // The second grant queues behind the first, which is still being stored.
  await openRenewAndApprove(page)
  await closeRenew(page)
  expect(await state(page)).toMatchObject({ renewing: IDENTITY_ID, renewed: 0, heldSaves: 1 })

  // The wallet disabled the old keys before either grant landed: the revoke is held, not a sign-out.
  await page.evaluate(() => window.authHarness.revoke())
  expect(await state(page)).toMatchObject({
    user: IDENTITY_ID,
    renewing: IDENTITY_ID,
    signedOutByWallet: true,
    activeKeyId: null,
    signedOutEver: false,
  })
  return signedInKey
}

/** The last renewal lands: the hold is released and the held revoke finds the new grant in force. */
async function landLastRenewal(page: Page, renewed: number): Promise<number | null> {
  await expect.poll(async () => (await state(page)).heldSaves).toBe(1)
  await page.evaluate(() => window.authHarness.releaseSave())
  await expect.poll(async () => (await state(page)).renewing).toBeNull()
  const settled = await state(page)
  expect(settled).toMatchObject({
    user: IDENTITY_ID,
    renewed,
    signedOutByWallet: false,
    signedOutEver: false,
    heldSaves: 0,
  })
  expect(settled.storedKeyId).toBe(settled.activeKeyId)
  await expect(page.getByRole('dialog', { name: 'Signed out from DashPay' })).toBeHidden()
  return settled.activeKeyId
}

let external: string[] = []

test.beforeEach(async ({ page }) => {
  external = []
  page.on('request', (request) => {
    if (!request.url().startsWith('http://127.0.0.1:')) external.push(request.url())
  })
  await page.route(/^(?!http:\/\/127\.0\.0\.1:)/, (route) => route.abort())
  await page.goto('/')
  await expect(page.getByTestId('harness-ready')).toBeVisible()
  await page.evaluate(() => window.authHarness.signIn())
  await expect.poll(async () => (await state(page)).user).toBe(IDENTITY_ID)
})

test.afterEach(() => {
  expect(external).toEqual([])
})

test('a held revoke waits for the last overlapping renewal and then stands down', async ({ page }) => {
  const signedInKey = await overlapRenewalsThenRevoke(page)

  // The first renewal lands while the second is still pending.
  await page.evaluate(() => window.authHarness.releaseSave())
  await expect.poll(async () => (await state(page)).renewed).toBe(1)
  const afterFirst = await state(page)
  expect(afterFirst).toMatchObject({
    user: IDENTITY_ID,
    renewing: IDENTITY_ID,
    // Still held: the second renewal is under way.
    signedOutByWallet: true,
    signedOutEver: false,
  })
  expect(afterFirst.activeKeyId).not.toBeNull()
  expect(afterFirst.activeKeyId).not.toBe(signedInKey)

  const lastKey = await landLastRenewal(page, 2)
  expect(lastKey).toBeGreaterThan(afterFirst.activeKeyId ?? Number.POSITIVE_INFINITY)
  expect(await page.evaluate(() => window.renewalErrors)).toEqual([])
})

test('a failed first renewal keeps the revoke held for the one still pending', async ({ page }) => {
  await overlapRenewalsThenRevoke(page)

  // No grant is in force now: settling the revoke here would sign the user out.
  await page.evaluate(() => window.authHarness.failSave())
  await expect.poll(async () => page.evaluate(() => window.renewalErrors)).toEqual(['The key ring write failed'])
  expect(await state(page)).toMatchObject({
    user: IDENTITY_ID,
    renewing: IDENTITY_ID,
    signedOutByWallet: true,
    activeKeyId: null,
    renewed: 0,
    signedOutEver: false,
  })

  await landLastRenewal(page, 1)
})

test('a held revoke signs out once every overlapping renewal has failed', async ({ page }) => {
  await overlapRenewalsThenRevoke(page)

  await page.evaluate(() => window.authHarness.failSave())
  await expect.poll(async () => page.evaluate(() => window.renewalErrors)).toHaveLength(1)
  expect(await state(page)).toMatchObject({ user: IDENTITY_ID, renewing: IDENTITY_ID, signedOutEver: false })

  await expect.poll(async () => (await state(page)).heldSaves).toBe(1)
  await page.evaluate(() => window.authHarness.failSave())
  await expect.poll(async () => (await state(page)).user).toBeNull()
  expect(await state(page)).toMatchObject({
    renewing: null,
    signedOutByWallet: true,
    activeKeyId: null,
    storedKeyId: null,
    renewed: 0,
    signedOutEver: true,
  })
  expect(await page.evaluate(() => window.renewalErrors)).toEqual(['The key ring write failed', 'The key ring write failed'])
  await expect(page.getByRole('dialog', { name: 'Signed out from DashPay' })).toBeVisible()
})
