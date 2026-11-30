import { test, expect, type Page } from '@playwright/test'

/**
 * Wallet payment QRs (#929, #950): a QR this modal session showed is shown again while it
 * can execute. Once it can't, its nonce says whether it paid: paid finishes the payment,
 * never paid offers a fresh request, and until that is read nothing else is built or signed.
 */
const POLL_MS = 5_000
const QR_BUDGET_MS = 300_000

type Outcome = 'paid' | 'not-paid' | 'open' | 'unknown'
const paymentState = (page: Page) => page.evaluate(() => {
  const { builds, localPayments } = window.paymentTest.state
  return { builds: builds.map(build => build.ownerId), localPayments }
})
const setTest = (page: Page, values: {
  balance?: number
  hold?: 'live' | 'held' | 'gone'
  outcome?: Outcome
  earlierOutcome?: Outcome
  cancelOutcome?: 'cancelled' | 'executed' | 'unknown' | 'open'
  cancelSpent?: number[]
}) => page.evaluate(({ balance, hold, outcome, earlierOutcome, cancelOutcome, cancelSpent }) => {
  const state = window.paymentTest.state
  if (balance !== undefined) state.balance = BigInt(balance)
  if (hold !== undefined) state.hold = hold
  if (outcome !== undefined) state.outcome = outcome
  if (earlierOutcome !== undefined) state.earlierOutcome = earlierOutcome
  if (cancelOutcome !== undefined) state.cancelOutcome = cancelOutcome
  if (cancelSpent !== undefined) state.cancelSpent = cancelSpent.map(nonce => BigInt(nonce))
}, values)
/** Lets answers already released reach the screen without moving the faked clock past a poll. */
const settle = async (page: Page) => {
  await page.clock.runFor(1)
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve(undefined))))
}
const waitingForWallet = (page: Page) => page.getByText('Waiting for the wallet to sign', { exact: false })
const EXPIRED_NOTICE = 'Your earlier request can no longer be used, and it didn’t go through. You can pay now.'

async function showPurchaseQr(page: Page) {
  await page.clock.install()
  await page.goto('/?fixture=buy-yapp')
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByRole('button', { name: 'Approve in wallet' }).click()
  await expect(waitingForWallet(page)).toBeVisible()
}

test.describe('buy YAPP with a wallet', () => {
  test('detects the purchase from its nonce, not from the balance, after showing its QR again', async ({ page }) => {
    await showPurchaseQr(page)
    await page.clock.runFor(QR_BUDGET_MS)
    await expect(page.getByText("Haven't seen the purchase land yet")).toBeVisible()
    await page.getByRole('button', { name: 'Check again' }).click()
    await expect(waitingForWallet(page)).toBeVisible()
    // Another purchase raising the balance proves nothing about this request.
    await setTest(page, { balance: 1100 })
    await page.clock.runFor(POLL_MS)
    await expect(waitingForWallet(page)).toBeVisible()
    await setTest(page, { outcome: 'paid' })
    await page.clock.runFor(POLL_MS)
    await expect(page.getByText('Purchased 100 YAPP')).toBeVisible()
    expect((await paymentState(page)).builds).toHaveLength(1)
  })

  test('reports the purchase once its QR can no longer execute and its nonce shows it paid', async ({ page }) => {
    await showPurchaseQr(page)
    await page.clock.runFor(QR_BUDGET_MS)
    await setTest(page, { hold: 'gone', outcome: 'paid' })
    await page.getByRole('button', { name: 'Check again' }).click()
    await expect(page.getByText('Purchased 100 YAPP')).toBeVisible()
    expect((await paymentState(page)).builds).toHaveLength(1)
  })

  test('offers a fresh request once its nonce proves the QR never paid and never can', async ({ page }) => {
    await showPurchaseQr(page)
    await page.clock.runFor(QR_BUDGET_MS)
    await setTest(page, { hold: 'gone', outcome: 'not-paid' })
    await page.getByRole('button', { name: 'Check again' }).click()
    await expect(page.getByText(EXPIRED_NOTICE)).toBeVisible()
    expect((await paymentState(page)).builds).toHaveLength(1)
    await setTest(page, { hold: 'live', outcome: 'open' })
    await page.getByRole('button', { name: 'Approve in wallet' }).click()
    await expect(waitingForWallet(page)).toBeVisible()
    expect((await paymentState(page)).builds).toHaveLength(2)
  })

  test('ends a QR that is up as soon as its nonce goes to something else', async ({ page }) => {
    await showPurchaseQr(page)
    await setTest(page, { outcome: 'not-paid' })
    await page.clock.runFor(POLL_MS)
    await expect(page.getByText(EXPIRED_NOTICE)).toBeVisible()
    await expect(waitingForWallet(page)).toHaveCount(0)
  })

  test('builds nothing while whether its QR paid cannot be read, and checks again on request', async ({ page }) => {
    await showPurchaseQr(page)
    await page.clock.runFor(QR_BUDGET_MS)
    await setTest(page, { hold: 'gone', outcome: 'unknown' })
    await page.getByRole('button', { name: 'Check again' }).click()
    await expect(page.getByText("Couldn't confirm your purchase")).toBeVisible()
    expect((await paymentState(page)).builds).toHaveLength(1)
    await setTest(page, { outcome: 'paid' })
    await page.getByRole('button', { name: 'Check again' }).click()
    await expect(page.getByText('Purchased 100 YAPP')).toBeVisible()
    expect((await paymentState(page)).builds).toHaveLength(1)
  })

  test('shows its QR again, rather than another, while that QR is held back by another open request', async ({ page }) => {
    await showPurchaseQr(page)
    await page.clock.runFor(QR_BUDGET_MS)
    await setTest(page, { hold: 'held' })
    await page.getByRole('button', { name: 'Check again' }).click()
    await expect(page.getByText('A payment request you started earlier is still open')).toBeVisible()
    expect((await paymentState(page)).builds).toHaveLength(1)
  })

  test('ignores a lookup that answers after its QR screen was left', async ({ page }) => {
    await showPurchaseQr(page)
    await page.evaluate(() => window.paymentTest.holdNextOutcome())
    await page.clock.runFor(POLL_MS)
    await page.getByRole('button', { name: 'Back' }).click()
    await expect(page.getByRole('button', { name: 'Approve in wallet' })).toBeVisible()
    await page.evaluate(() => window.paymentTest.releaseOutcome('paid'))
    await settle(page)
    await expect(page.getByText('Purchased 100 YAPP')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Approve in wallet' })).toBeVisible()
  })

  for (const hold of ['live', 'gone'] as const) {
    test(`signs nothing locally after showing a QR this session, ${hold === 'live' ? 'showing that QR again' : 'once it can no longer execute'}`, async ({ page }) => {
      await page.clock.install()
      await page.goto('/?fixture=buy-yapp&signing=local')
      await page.getByRole('button', { name: 'Continue' }).click()
      await page.getByRole('button', { name: 'Confirm & Buy' }).click()
      await page.getByRole('button', { name: 'Approve in wallet' }).click()
      await expect(waitingForWallet(page)).toBeVisible()
      await page.getByRole('button', { name: 'Back' }).click()
      await setTest(page, { hold, outcome: hold === 'live' ? 'open' : 'unknown' })
      await page.getByRole('button', { name: 'Use your highest-security key instead' }).click()
      await expect(hold === 'live' ? waitingForWallet(page) : page.getByText("Couldn't confirm your purchase")).toBeVisible()
      expect(await paymentState(page)).toEqual({ builds: ['component-test-identity'], localPayments: 1 })
    })
  }

  test('reports the purchase its QR made, not an amount entered since', async ({ page }) => {
    await showPurchaseQr(page)
    await page.getByRole('button', { name: 'Back' }).click()
    await page.getByRole('button', { name: 'Back' }).click()
    await page.getByRole('button', { name: '500', exact: true }).click()
    await page.getByRole('button', { name: 'Continue' }).click()
    await setTest(page, { hold: 'gone', outcome: 'paid' })
    await page.getByRole('button', { name: 'Approve in wallet' }).click()
    await expect(page.getByText('Purchased 100 YAPP')).toBeVisible()
    expect((await paymentState(page)).builds).toHaveLength(1)
  })
})

test.describe('an earlier wallet request that paid after its QR closed (#950)', () => {
  test('is reported instead of building a new request, which the next attempt then builds', async ({ page }) => {
    await page.clock.install()
    await page.goto('/?fixture=buy-yapp')
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.evaluate(() => { window.paymentTest.state.earlierPaid = true })
    await page.getByRole('button', { name: 'Approve in wallet' }).click()
    await expect(page.getByText('Your earlier payment request went through. Check your balance before paying again.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Cancel earlier request' })).toHaveCount(0)
    expect((await paymentState(page)).builds).toHaveLength(0)
    await page.getByRole('button', { name: 'Approve in wallet' }).click()
    await expect(waitingForWallet(page)).toBeVisible()
    expect((await paymentState(page)).builds).toHaveLength(1)
    expect(await page.evaluate(() => window.paymentTest.state.acknowledged)).toBe(1)
  })

  test('is reported again when the modal closed before the report was shown', async ({ page }) => {
    await page.clock.install()
    await page.goto('/?fixture=buy-yapp')
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.evaluate(() => { window.paymentTest.state.earlierPaid = true; window.paymentTest.holdNextBuild() })
    await page.getByRole('button', { name: 'Approve in wallet' }).click()
    await expect(page.getByText('Preparing signing request')).toBeVisible()
    await page.getByRole('button', { name: 'Back' }).click()
    await page.evaluate(() => window.paymentTest.releaseBuild())
    await settle(page)
    await expect(page.getByText('went through')).toHaveCount(0)
    expect(await page.evaluate(() => window.paymentTest.state.acknowledged)).toBe(0)
    await page.getByRole('button', { name: 'Approve in wallet' }).click()
    await expect(page.getByText('Your earlier payment request went through. Check your balance before paying again.')).toBeVisible()
    expect((await paymentState(page)).builds).toHaveLength(0)
  })

  test('is not acknowledged for an account switched to while a local purchase was being checked', async ({ page }) => {
    await page.clock.install()
    await page.goto('/?fixture=buy-yapp&signing=local')
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.evaluate(() => window.paymentTest.holdNextBuy())
    await page.getByRole('button', { name: 'Confirm & Buy' }).click()
    await expect(page.getByText('Purchasing YAPP')).toBeVisible()
    await page.evaluate(() => window.switchAuthUser?.('component-test-other-identity'))
    await expect(page.getByText('Purchasing YAPP')).toHaveCount(0)
    await page.evaluate(() => window.paymentTest.releaseBuy('Your earlier payment request went through. Check your balance before paying again.'))
    await settle(page)
    await page.evaluate(() => window.openBuyYappModal?.())
    await expect(page.getByRole('button', { name: 'Continue' })).toBeVisible()
    await expect(page.getByText('went through')).toHaveCount(0)
    expect(await page.evaluate(() => window.paymentTest.state.acknowledged)).toBe(0)
  })

  for (const outcome of ['paid', 'not-paid'] as const) {
    test(`is forgotten once this modal shows its QR ${outcome === 'paid' ? 'paid' : 'can never pay'}`, async ({ page }) => {
      await showPurchaseQr(page)
      await setTest(page, { outcome })
      await page.clock.runFor(POLL_MS)
      await expect(outcome === 'paid' ? page.getByText('Purchased 100 YAPP') : page.getByText(EXPIRED_NOTICE)).toBeVisible()
      expect(await page.evaluate(() => window.paymentTest.state.forgotten.map(String))).toEqual(['101'])
    })
  }

  test('is reported by the tip modal too', async ({ page }) => {
    await page.clock.install()
    await page.goto('/?fixture=tip')
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.evaluate(() => { window.paymentTest.state.earlierPaid = true })
    await page.getByRole('button', { name: 'Sign with wallet' }).click()
    await expect(page.getByText('Your earlier payment request went through. Check your balance before paying again.')).toBeVisible()
    expect((await paymentState(page)).builds).toHaveLength(0)
  })
})

test.describe('a wallet purchase request left open (#777, #950)', () => {
  /** A QR shown for 100 YAPP, then left; a purchase of 500 is held back by it. */
  async function heldBehindEarlierRequest(page: Page) {
    await showPurchaseQr(page)
    await page.getByRole('button', { name: 'Back' }).click()
    await page.getByRole('button', { name: 'Back' }).click()
    await page.getByRole('button', { name: '500', exact: true }).click()
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByRole('button', { name: 'Approve in wallet' }).click()
    await expect(page.getByText('A payment request you started earlier is still open')).toBeVisible()
  }
  const cancelEarlier = (page: Page) => page.getByRole('button', { name: 'Cancel earlier request' }).click()

  test('builds a new request once the earlier one is cancelled', async ({ page }) => {
    await heldBehindEarlierRequest(page)
    await cancelEarlier(page)
    await expect(page.getByText('A payment request you started earlier is still open')).toHaveCount(0)
    await expect(page.getByText('Your earlier request was cancelled. You can pay now.')).toBeVisible()
    // The request its no-op took is not read again.
    expect(await page.evaluate(() => window.paymentTest.state.lastReviewed.map(String))).toEqual([])
    await setTest(page, { hold: 'live' })
    await page.getByRole('button', { name: 'Approve in wallet' }).click()
    await expect(waitingForWallet(page)).toBeVisible()
    expect((await paymentState(page)).builds).toHaveLength(2)
  })

  for (const cancelOutcome of ['executed', 'unknown'] as const) {
    test(`reports the purchase this modal showed when its nonce was used before the cancel and shows it paid (${cancelOutcome})`, async ({ page }) => {
      await heldBehindEarlierRequest(page)
      await setTest(page, { cancelOutcome, outcome: 'paid' })
      await cancelEarlier(page)
      await expect(page.getByText('Purchased 100 YAPP')).toBeVisible()
      expect((await paymentState(page)).builds).toHaveLength(1)
    })
  }

  test('lets a new purchase go once the request used before the cancel is proved never to have paid', async ({ page }) => {
    await heldBehindEarlierRequest(page)
    await setTest(page, { cancelOutcome: 'executed', outcome: 'not-paid' })
    await cancelEarlier(page)
    await expect(page.getByText('Your earlier request was cancelled. You can pay now.')).toBeVisible()
    await setTest(page, { hold: 'live' })
    await page.getByRole('button', { name: 'Approve in wallet' }).click()
    await expect(waitingForWallet(page)).toBeVisible()
    expect((await paymentState(page)).builds).toHaveLength(2)
  })

  test('checks again, building nothing, while whether the earlier request paid cannot be read', async ({ page }) => {
    await heldBehindEarlierRequest(page)
    await setTest(page, { cancelOutcome: 'unknown', outcome: 'unknown' })
    await cancelEarlier(page)
    await expect(page.getByText('Your earlier payment request may have gone through. Check again in a moment.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Cancel earlier request' })).toHaveCount(0)
    expect((await paymentState(page)).builds).toHaveLength(1)
    await setTest(page, { outcome: 'paid' })
    await page.getByRole('button', { name: 'Check again' }).click()
    await expect(page.getByText('Purchased 100 YAPP')).toBeVisible()
    expect((await paymentState(page)).builds).toHaveLength(1)
  })

  test('says a request another modal showed went through, by its nonce, before letting a new purchase go', async ({ page }) => {
    await heldBehindEarlierRequest(page)
    await setTest(page, { cancelOutcome: 'executed', cancelSpent: [55], earlierOutcome: 'paid', outcome: 'not-paid' })
    await cancelEarlier(page)
    await expect(page.getByText('Your earlier payment request went through. Check your balance before paying again.')).toBeVisible()
  })

  test('looks the request this modal showed up when no request is stored any more', async ({ page }) => {
    await heldBehindEarlierRequest(page)
    await setTest(page, { cancelOutcome: 'unknown', cancelSpent: [], outcome: 'paid' })
    await cancelEarlier(page)
    await expect(page.getByText('Purchased 100 YAPP')).toBeVisible()
  })

  test('never offers a new purchase while the request this modal showed can still execute, whatever the cancel found', async ({ page }) => {
    await heldBehindEarlierRequest(page)
    // Another modal's request was used; this modal's own QR, its reservation lost, still works.
    await setTest(page, { cancelOutcome: 'executed', cancelSpent: [55], earlierOutcome: 'not-paid', outcome: 'open' })
    await cancelEarlier(page)
    await expect(page.getByText('couldn’t be cancelled right now')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Cancel earlier request' })).toBeEnabled()
    await expect(page.getByText('You can pay now')).toHaveCount(0)
    expect((await paymentState(page)).builds).toHaveLength(1)
  })

  test('cancels the request this modal showed along with the open one it was held behind', async ({ page }) => {
    await showPurchaseQr(page)
    await page.clock.runFor(QR_BUDGET_MS)
    await setTest(page, { hold: 'held' })
    await page.getByRole('button', { name: 'Check again' }).click()
    await expect(page.getByText('A payment request you started earlier is still open')).toBeVisible()
    await cancelEarlier(page)
    await expect(page.getByText('Your earlier request was cancelled. You can pay now.')).toBeVisible()
    expect(await page.evaluate(() => window.paymentTest.state.outcomeReads)).toBeGreaterThan(0)
    expect((await paymentState(page)).builds).toHaveLength(1)
  })

  test('still looks up a request a cancel found used after the notice was closed and shown again', async ({ page }) => {
    await heldBehindEarlierRequest(page)
    await setTest(page, { cancelOutcome: 'open', cancelSpent: [55], earlierOutcome: 'unknown' })
    await cancelEarlier(page)
    await expect(page.getByText('couldn’t be cancelled right now')).toBeVisible()
    await page.getByRole('button', { name: 'Back' }).click()
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByRole('button', { name: 'Approve in wallet' }).click()
    await expect(page.getByText('A payment request you started earlier is still open')).toBeVisible()
    await setTest(page, { cancelOutcome: 'cancelled', cancelSpent: [], earlierOutcome: 'paid' })
    await cancelEarlier(page)
    await expect(page.getByText('Your earlier payment request went through. Check your balance before paying again.')).toBeVisible()
    await expect(page.getByText('You can pay now')).toHaveCount(0)
  })

  test('looks a used request up again when the modal closed before its result was shown', async ({ page }) => {
    await heldBehindEarlierRequest(page)
    await setTest(page, { cancelOutcome: 'open', cancelSpent: [55] })
    await page.evaluate(() => window.paymentTest.holdNextOutcome())
    await cancelEarlier(page)
    await page.getByRole('button', { name: 'Close Buy YAPP modal' }).click()
    // Past the closing animation, which keeps the notice mounted.
    await page.clock.runFor(1_000)
    await expect(page.getByText('A payment request you started earlier is still open')).toHaveCount(0)
    await page.evaluate(() => window.paymentTest.releaseOutcome('paid'))
    await settle(page)
    // A new modal session is held back by the request still open; its cancel ends that one.
    await setTest(page, { cancelOutcome: 'cancelled', cancelSpent: [], earlierOutcome: 'paid' })
    await page.evaluate(() => { window.paymentTest.state.buildHeld = true })
    await page.evaluate(() => window.openBuyYappModal?.())
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByRole('button', { name: 'Approve in wallet' }).click()
    await expect(page.getByText('A payment request you started earlier is still open')).toBeVisible()
    await cancelEarlier(page)
    await expect(page.getByText('Your earlier payment request went through. Check your balance before paying again.')).toBeVisible()
    await expect(page.getByText('You can pay now')).toHaveCount(0)
  })

  for (const spent of [[101], []]) {
    test(`reports the purchase this modal showed as paid while another request stays open (${spent.length ? 'found used by the cancel' : 'spent before it'})`, async ({ page }) => {
      await heldBehindEarlierRequest(page)
      await setTest(page, { cancelOutcome: 'open', cancelSpent: spent, outcome: 'paid', earlierOutcome: 'unknown' })
      await cancelEarlier(page)
      await expect(page.getByText('Purchased 100 YAPP')).toBeVisible()
    })
  }

  test('says at once that a request a cancel found used went through, while another stays open', async ({ page }) => {
    await heldBehindEarlierRequest(page)
    await setTest(page, { cancelOutcome: 'open', cancelSpent: [55], earlierOutcome: 'paid' })
    await cancelEarlier(page)
    await expect(page.getByText('Your earlier payment request went through. Check your balance before paying again. That request couldn’t be cancelled right now.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Cancel earlier request' })).toBeEnabled()
  })

  test('reads a request under review again when another tab dropped its receipt, never saying it was cancelled', async ({ page }) => {
    await heldBehindEarlierRequest(page)
    await setTest(page, { cancelOutcome: 'executed', cancelSpent: [55], earlierOutcome: 'unknown', outcome: 'not-paid' })
    await cancelEarlier(page)
    await expect(page.getByText('Your earlier payment request may have gone through. Check again in a moment.')).toBeVisible()
    // Another tab shows request 55 paid and forgets its receipt.
    await page.evaluate(() => { window.paymentTest.state.taken = [] })
    await setTest(page, { earlierOutcome: 'paid' })
    await page.getByRole('button', { name: 'Check again' }).click()
    await expect(page.getByText('Your earlier payment request went through. Check your balance before paying again.')).toBeVisible()
    await expect(page.getByText('You can pay now')).toHaveCount(0)
  })

  test('reads a request the cancel found taken even when another tab drops its receipt first', async ({ page }) => {
    await heldBehindEarlierRequest(page)
    // The wallet takes 55 before the no-op; another tab shows it paid and forgets it before this review.
    await setTest(page, { cancelOutcome: 'executed', cancelSpent: [55], earlierOutcome: 'paid', outcome: 'not-paid' })
    await page.evaluate(() => { window.paymentTest.state.dropTakenOnCancel = true })
    await cancelEarlier(page)
    await expect(page.getByText('Your earlier payment request went through. Check your balance before paying again.')).toBeVisible()
    await expect(page.getByText('You can pay now')).toHaveCount(0)
  })

  test('offers to cancel again while the earlier request is still open', async ({ page }) => {
    await heldBehindEarlierRequest(page)
    await setTest(page, { cancelOutcome: 'open' })
    await cancelEarlier(page)
    await expect(page.getByText('couldn’t be cancelled right now')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Cancel earlier request' })).toBeEnabled()
    expect((await paymentState(page)).builds).toHaveLength(1)
  })
})

async function showTipQr(page: Page) {
  await page.clock.install()
  await page.goto('/?fixture=tip')
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByRole('button', { name: 'Sign with wallet' }).click()
  await expect(waitingForWallet(page)).toBeVisible()
  await page.clock.runFor(QR_BUDGET_MS)
  await expect(page.getByText("Haven't seen the tip land yet")).toBeVisible()
}

test.describe('tip YAPP with a wallet', () => {
  test('builds nothing for the old account when it switches while the tip is being looked up', async ({ page }) => {
    await showTipQr(page)
    await setTest(page, { hold: 'gone' })
    await page.evaluate(() => window.paymentTest.holdNextOutcome())
    await page.getByRole('button', { name: 'Check again' }).click()
    await expect(page.getByText('Checking whether your tip landed')).toBeVisible()
    await page.evaluate(() => window.switchAuthUser?.('component-test-other-identity'))
    await expect(page.getByText('Checking whether your tip landed')).toHaveCount(0)
    await page.evaluate(() => window.openTipModal?.())
    await expect(page.getByRole('button', { name: 'Continue' })).toBeVisible()
    await page.evaluate(() => window.paymentTest.releaseOutcome('not-paid'))
    await settle(page)
    await expect(page.getByRole('button', { name: 'Continue' })).toBeVisible()
    await expect(waitingForWallet(page)).toHaveCount(0)
    expect((await paymentState(page)).builds).toEqual(['component-test-identity'])
  })

  test('looks the tip up before saying it could not confirm it, when the wallet flow is started again after Back', async ({ page }) => {
    await page.clock.install()
    await page.goto('/?fixture=tip')
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByRole('button', { name: 'Sign with wallet' }).click()
    await expect(waitingForWallet(page)).toBeVisible()
    await page.getByRole('button', { name: 'Back' }).click()
    await setTest(page, { hold: 'gone' })
    await page.evaluate(() => window.paymentTest.holdNextOutcome())
    await page.getByRole('button', { name: 'Approve in wallet' }).click()
    await expect(page.getByText('Checking whether your tip landed')).toBeVisible()
    await page.evaluate(() => window.paymentTest.releaseOutcome('unknown'))
    await expect(page.getByText("Couldn't confirm your tip")).toBeVisible()
    expect((await paymentState(page)).builds).toHaveLength(1)
  })

  test('builds no second request while whether its QR paid cannot be read, and checks its nonce again on request', async ({ page }) => {
    await showTipQr(page)
    await setTest(page, { hold: 'gone', outcome: 'unknown' })
    await page.getByRole('button', { name: 'Check again' }).click()
    await expect(page.getByText("Couldn't confirm your tip")).toBeVisible()
    expect((await paymentState(page)).builds).toHaveLength(1)
    await setTest(page, { outcome: 'paid' })
    await page.getByRole('button', { name: 'Check again' }).click()
    await expect(page.getByText('Tip sent successfully!')).toBeVisible()
    expect((await paymentState(page)).builds).toHaveLength(1)
  })

  test('offers a fresh request once its nonce proves the QR never paid and never can', async ({ page }) => {
    await showTipQr(page)
    await setTest(page, { hold: 'gone', outcome: 'not-paid' })
    await page.getByRole('button', { name: 'Check again' }).click()
    await expect(page.getByText(EXPIRED_NOTICE)).toBeVisible()
    expect((await paymentState(page)).builds).toHaveLength(1)
    await setTest(page, { hold: 'live', outcome: 'open' })
    await page.getByRole('button', { name: 'Approve in wallet' }).click()
    await expect(waitingForWallet(page)).toBeVisible()
    expect((await paymentState(page)).builds).toHaveLength(2)
  })

  test('detects the tip from its nonce while its QR is up', async ({ page }) => {
    await page.clock.install()
    await page.goto('/?fixture=tip')
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByRole('button', { name: 'Sign with wallet' }).click()
    await expect(waitingForWallet(page)).toBeVisible()
    await setTest(page, { outcome: 'paid' })
    await page.clock.runFor(POLL_MS)
    await expect(page.getByText('Tip sent successfully!')).toBeVisible()
  })
})

test.describe('a wallet tip request left open (#777)', () => {
  test('builds a new request for a changed tip once the earlier one is cancelled', async ({ page }) => {
    await page.clock.install()
    await page.goto('/?fixture=tip')
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByRole('button', { name: 'Sign with wallet' }).click()
    await expect(waitingForWallet(page)).toBeVisible()
    // From the QR to the key screen, the confirmation, then the amount.
    for (let step = 0; step < 3; step++) await page.getByRole('button', { name: 'Back' }).click()
    await page.getByPlaceholder('1', { exact: true }).fill('5')
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByRole('button', { name: 'Sign with wallet' }).click()
    await expect(page.getByText('A payment request you started earlier is still open')).toBeVisible()
    await page.getByRole('button', { name: 'Cancel earlier request' }).click()
    await expect(page.getByText('A payment request you started earlier is still open')).toHaveCount(0)
    await expect(page.getByText('Your earlier request was cancelled. You can pay now.')).toBeVisible()
    await setTest(page, { hold: 'live' })
    await page.getByRole('button', { name: 'Approve in wallet' }).click()
    await expect(waitingForWallet(page)).toBeVisible()
    expect((await paymentState(page)).builds).toHaveLength(2)
    expect(await page.evaluate(() => window.paymentTest.state.cancels)).toBe(1)
  })
})
