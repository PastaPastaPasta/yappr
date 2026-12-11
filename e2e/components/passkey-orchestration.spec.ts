import { test, expect, type Page } from '@playwright/test'

/**
 * The passkey dialogs (components/auth/passkey-prompts.tsx) and Settings →
 * Passkeys against a scripted vault (passkey-mocks.ts): each test picks what
 * the vault answers and when, so failure orderings that a live run only hits
 * by chance happen on demand. The vault's own rules are covered in
 * lib/auth/passkey-vault.test.ts.
 */

async function mount(page: Page, settings: boolean, setUp: () => void = () => {}) {
  await page.goto('/?fixture=passkey-orchestration')
  await page.waitForFunction(() => window.mountPasskeyFixture !== undefined)
  await page.evaluate(setUp)
  await page.evaluate((withSettings) => window.mountPasskeyFixture?.({ settings: withSettings }), settings)
}

const calls = (page: Page, step: string) => page.evaluate((name) => window.passkeyMock.calls[name as keyof typeof window.passkeyMock.calls] ?? 0, step)
const release = (page: Page, name: string) => page.evaluate((gate) => window.passkeyMock.release(gate), name)
const offerDialog = (page: Page) => page.getByRole('dialog', { name: 'Sign in faster with a passkey' })
const addDialog = (page: Page) => page.getByRole('dialog', { name: 'Add a passkey' })
const reviewDialog = (page: Page) => page.getByRole('dialog', { name: 'Update your passkeys' })
const PENDING_COPY = 'Your passkey is still being saved.'

test.describe('the after-sign-in check, with a sign-out while it reads', () => {
  async function signInWhileReading(page: Page) {
    await mount(page, false, () => {
      window.passkeyMock.steps.listPasskeys = () => window.passkeyMock.wait('list').then(() => [])
    })
    await page.evaluate(() => window.notePasskeySignIn?.('key', 0))
    await expect.poll(() => calls(page, 'listPasskeys')).toBe(1)
  }

  test('offers a passkey once when nothing interrupts it', async ({ page }) => {
    await signInWhileReading(page)
    await release(page, 'list')
    await expect(offerDialog(page)).toBeVisible()
    expect(await page.evaluate(() => window.passkeyOfferMade?.())).toBe(true)
  })

  test('neither uses up the one-time offer nor opens a dialog once the user signed out', async ({ page }) => {
    await signInWhileReading(page)
    await page.evaluate(() => window.signOutAuthUser?.())
    await release(page, 'list')
    // Give the check every chance to finish before looking.
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 200)))
    await expect(page.getByRole('dialog')).toHaveCount(0)
    expect(await page.evaluate(() => window.passkeyOfferMade?.())).toBe(false)
  })

  test('neither uses up the offer nor opens a dialog once a sign-out started, before the user is gone', async ({ page }) => {
    await signInWhileReading(page)
    // The controller's epoch moves the moment a sign-out starts; React still shows the user.
    await page.evaluate(() => window.moveAuthEpoch?.())
    await release(page, 'list')
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 200)))
    await expect(page.getByRole('dialog')).toHaveCount(0)
    expect(await page.evaluate(() => window.passkeyOfferMade?.())).toBe(false)
  })
})

test.describe('an enrolment whose create went out unconfirmed', () => {
  test('stays pending after "Not now" and reopens with only "Check again", never a second create', async ({ page }) => {
    await mount(page, false, () => {
      const mock = window.passkeyMock
      // The entry was sent with no verdict yet: the vault keeps the enrolment as settling.
      mock.steps.finishPasskeyEnrolment = async (pending) => {
        mock.pending = pending
        throw new mock.PasskeyVaultError('pending')
      }
      mock.steps.checkPendingEnrolment = async () => 'waiting'
    })
    await page.evaluate(() => window.openPasskeyDialog?.('offer'))
    await page.getByTestId('passkey-add').click()
    await page.evaluate(() => window.releasePasskeySheet?.())
    await page.getByTestId('passkey-confirm').click()

    const offer = offerDialog(page)
    await expect(offer.getByText(PENDING_COPY)).toBeVisible()
    await expect(offer.getByRole('button', { name: 'Check again' })).toBeVisible()
    await expect(page.getByTestId('passkey-add')).toHaveCount(0)
    // Nothing made is dropped: its write may still land.
    expect(await calls(page, 'abandonPasskeyEnrolment')).toBe(0)

    await offer.getByRole('button', { name: 'Not now' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)

    await page.evaluate(() => window.openPasskeyDialog?.('enrol'))
    const reopened = addDialog(page)
    await expect(reopened.getByText(PENDING_COPY)).toBeVisible()
    await expect(page.getByTestId('passkey-add')).toHaveCount(0)
    await reopened.getByRole('button', { name: 'Check again' }).click()
    await expect.poll(() => calls(page, 'checkPendingEnrolment')).toBe(1)
    await expect(reopened.getByRole('button', { name: 'Check again' })).toBeEnabled()
    await expect(reopened.getByText(PENDING_COPY)).toBeVisible()

    expect(await calls(page, 'startPasskeyEnrolment')).toBe(1)
    expect(await calls(page, 'abandonPasskeyEnrolment')).toBe(0)
  })
})

test.describe('a pending enrolment', () => {
  test('restored with no confirmation from its passkey resumes confirmation-only', async ({ page }) => {
    await mount(page, false, () => {
      const mock = window.passkeyMock
      // Restored from this browser's storage after a reload: no PRF output, nothing vouched for.
      mock.pending = { identityId: 'component-test-identity', credentialId: new Uint8Array([7]), createPrf: null }
      mock.steps.checkPendingEnrolment = async () => 'confirm'
      mock.steps.confirmPendingEnrolment = async () => {
        mock.pending = null
        return 'saved'
      }
    })
    await page.evaluate(() => window.openPasskeyDialog?.('enrol'))
    const dialog = addDialog(page)
    await expect(dialog.getByRole('button', { name: 'Check again' })).toBeVisible()
    await expect(page.getByTestId('passkey-add')).toHaveCount(0)

    await dialog.getByRole('button', { name: 'Check again' }).click()
    await expect(dialog.getByText('To finish saving your passkey, confirm it once more.')).toBeVisible()
    await expect(page.getByTestId('passkey-add')).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Confirm', exact: true }).click()
    await expect(page.getByRole('dialog', { name: 'Passkey added' })).toBeVisible()

    expect(await calls(page, 'confirmPendingEnrolment')).toBe(1)
    expect(await calls(page, 'startPasskeyEnrolment')).toBe(0)
  })

  test('that landed and was then removed lets "Add a passkey" start fresh', async ({ page }) => {
    await mount(page, true, () => {
      const mock = window.passkeyMock
      let entries = [mock.entry('landed', { thisDevice: true })]
      mock.pending = { identityId: 'component-test-identity', credentialId: new Uint8Array([7]), createPrf: null }
      mock.steps.listPasskeys = async () => entries
      // A confirmed removal of its entry retires the enrolment in the vault.
      mock.steps.removePasskeys = async () => {
        entries = []
        mock.pending = null
        return { removed: 1, failed: 0 }
      }
    })
    const settings = page.getByTestId('passkey-settings')
    await expect(settings.getByTestId('passkey-row')).toHaveCount(1)

    // While it is pending, "Add a passkey" only resumes it.
    await page.getByTestId('passkey-settings-add').click()
    await expect(addDialog(page).getByText(PENDING_COPY)).toBeVisible()
    await expect(page.getByTestId('passkey-add')).toHaveCount(0)
    await addDialog(page).getByRole('button', { name: 'Not now' }).click()

    await settings.getByRole('button', { name: 'Remove', exact: true }).click()
    await page.getByTestId('passkey-remove-confirm').click()
    await expect(settings.getByText('You haven\'t added a passkey yet.')).toBeVisible()

    await page.getByTestId('passkey-settings-add').click()
    await expect(page.getByTestId('passkey-progress').getByRole('listitem')).toHaveText(['1Create your passkey', '2Confirm it to save your sign-in'])
    await page.getByTestId('passkey-add').click()
    await expect.poll(() => calls(page, 'startPasskeyEnrolment')).toBe(1)
  })
})

test.describe('Settings → Passkeys', () => {
  test('a listing that fails (say, a wallet key budget that could not be read) is not shown as healthy', async ({ page }) => {
    await mount(page, true, () => {
      window.passkeyMock.steps.listPasskeys = async () => {
        throw new window.passkeyMock.PasskeyVaultError('failed', 'a wallet key budget could not be read')
      }
    })
    const settings = page.getByTestId('passkey-settings')
    await expect(settings.getByText('Couldn\'t load your passkeys.')).toBeVisible()
    await expect(settings.getByRole('button', { name: 'Try again' })).toBeVisible()
    await expect(settings.getByTestId('passkey-row')).toHaveCount(0)
    await expect(settings.getByText('You haven\'t added a passkey yet.')).toHaveCount(0)
    await expect(page.getByTestId('passkey-settings-add')).toHaveCount(0)
  })

  test('keeps "Remove all" reachable when a flood of planted entries breaks the list after a cached result', async ({ page }) => {
    await mount(page, true, () => {
      const mock = window.passkeyMock
      let flooded = false
      mock.steps.listPasskeys = async () => {
        if (flooded) throw new Error('more than 1000 passkey entries')
        flooded = true
        return [mock.entry('mine', { thisDevice: true })]
      }
      mock.steps.removeAllPasskeys = async () => ({ removed: 1001, failed: 0 })
    })
    const settings = page.getByTestId('passkey-settings')
    await expect(settings.getByTestId('passkey-row')).toHaveCount(1)

    // Something changed the passkeys (a dialog, here or in another tab): Settings reads them again, and that read fails.
    await page.evaluate(() => window.passkeysChanged?.())
    await expect(settings.getByText('Couldn\'t load your passkeys.')).toBeVisible()

    await settings.getByRole('button', { name: 'Don\'t recognise a passkey? Remove all and start over' }).click()
    const review = reviewDialog(page)
    await expect(review.getByText('Your passkeys couldn\'t be loaded. Please try again later.')).toBeVisible()
    await review.getByRole('button', { name: 'Don\'t recognise one? Remove all and start over' }).click()
    await review.getByRole('button', { name: 'Remove all passkeys' }).click()
    await expect(review.getByText('Your passkeys were removed.')).toBeVisible()
    expect(await calls(page, 'removeAllPasskeys')).toBe(1)
  })

  test('keeps a confirmed removal hidden while the re-read still lists it', async ({ page }) => {
    await mount(page, true, () => {
      const mock = window.passkeyMock
      // A node behind keeps listing both, before and after the removal.
      mock.steps.listPasskeys = async () => [mock.entry('first', { name: 'Laptop' }), mock.entry('second', { name: 'Phone' })]
      mock.steps.removePasskeys = async () => ({ removed: 1, failed: 0 })
    })
    const rows = page.getByTestId('passkey-row')
    await expect(rows).toHaveCount(2)
    await rows.filter({ hasText: 'Laptop' }).getByRole('button', { name: 'Remove', exact: true }).click()
    await page.getByTestId('passkey-remove-confirm').click()
    await expect.poll(() => calls(page, 'listPasskeys')).toBeGreaterThanOrEqual(2)
    await expect(rows).toHaveCount(1)
    await expect(rows).toContainText('Phone')
  })

  test('says a removal failed when the vault could not confirm it', async ({ page }) => {
    await mount(page, true, () => {
      const mock = window.passkeyMock
      mock.steps.listPasskeys = async () => [mock.entry('only', { name: 'Laptop' })]
      // The re-read before deleting missed it (a node behind): not known gone.
      mock.steps.removePasskeys = async () => ({ removed: 0, failed: 1 })
    })
    await page.getByTestId('passkey-row').getByRole('button', { name: 'Remove', exact: true }).click()
    await page.getByTestId('passkey-remove-confirm').click()
    await expect(page.getByRole('alert')).toHaveText('This passkey couldn\'t be removed. Please try again.')
    await expect(page.getByTestId('passkey-row')).toHaveCount(1)
  })
})

test.describe('the update review', () => {
  test('reports a passkey its re-read missed as not updated and stays open', async ({ page }) => {
    await mount(page, false, () => {
      const mock = window.passkeyMock
      mock.steps.listPasskeys = async () => [
        mock.entry('first', { thisDevice: true, needsUpdate: true }),
        mock.entry('second', { thisDevice: true, needsUpdate: true }),
      ]
      mock.steps.updatePasskeys = async (_identityId, entryIds) => ({ updated: entryIds.length - 1, failed: 1 })
    })
    await page.evaluate(() => window.openPasskeyDialog?.('review'))
    const review = reviewDialog(page)
    await expect(page.getByTestId('passkey-update')).toHaveText('Update 2 passkeys')
    await page.getByTestId('passkey-update').click()
    await expect(review.getByRole('alert')).toHaveText('Some passkeys couldn\'t be updated. Please try again.')
    await expect(review).toBeVisible()
  })
})
