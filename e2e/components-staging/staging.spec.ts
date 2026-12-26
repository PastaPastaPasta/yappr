import { expect, test, type Page } from '@playwright/test'

const POSTING_CLOSED = 'Posting opens when the first community moderators are elected.'
const LEADER = 'CcgaYFrJW44g1ANN9CzG37LnS76YxWnWa1iB4Qn98uYB'
const MEMBERS = ['31Q7gwikN11NcaTaeTDfLdeJVALajvKvAJxcnd8cACTM', 'EJ4ngg7CQ4ryovsw5Fwetprx9im1eno7GocBLiHoU8i', '8DteaK5n267ss12hdkMaEftwyWgoMBzvQRggTNDy4rPq']

// Offline: every chain read is a mock, so nothing may leave the page.
let externalRequests: string[] = []
test.beforeEach(async ({ page }) => {
  externalRequests = []
  await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, (route) => {
    externalRequests.push(route.request().url())
    return route.abort()
  })
})
test.afterEach(() => {
  expect(externalRequests).toEqual([])
})

type Results = Array<{ label: string; success: boolean; isContested: boolean }>

async function sendBatch(page: Page) {
  await page.goto('/dpns/register?fixture=dpns&next=%2Fsettings')
  await page.getByRole('button', { name: /^Register 1 Username/ }).click()
  await expect(page.getByRole('heading', { name: 'Registering Usernames' })).toBeVisible()
}

const settle = (page: Page, results: Results) =>
  page.evaluate((r) => window.fixture.settleRegistration(r), results).then((settled) => expect(settled).toBe(true))

test.describe('DPNS registration on the username detour', () => {
  test('a name that only joined its vote never becomes the username, and Continue goes on as Skip does', async ({ page }) => {
    await sendBatch(page)
    await settle(page, [{ label: 'contested-name', success: true, isContested: true }])
    await expect(page.getByText('Your name is waiting for the community vote.')).toBeVisible()
    await expect(page.getByText('Waiting for the community vote', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Continue', exact: true }).click()
    expect(await page.evaluate(() => window.fixture.pushed)).toEqual(['/settings'])
    expect(await page.evaluate(() => window.fixture.auth.granted())).toEqual([])
    expect(await page.evaluate(() => window.fixture.hasSkippedUsername('fixture-alice'))).toBe(true)
  })

  test('a contested name the sender already won is granted as the username', async ({ page }) => {
    await sendBatch(page)
    await settle(page, [{ label: 'contested-name', success: true, isContested: false }])
    await expect(page.getByText('Username registered successfully!')).toBeVisible()
    await expect(page.getByText('Waiting for the community vote', { exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: 'Continue', exact: true }).click()
    expect(await page.evaluate(() => window.fixture.pushed)).toEqual(['/settings'])
    expect(await page.evaluate(() => window.fixture.auth.granted())).toEqual([{ identityId: 'fixture-alice', name: 'contested-name' }])
    expect(await page.evaluate(() => window.fixture.hasSkippedUsername('fixture-alice'))).toBe(false)
  })

  const endings = [
    ['a sign-out', () => window.fixture.auth.signOut()],
    ['an account switch', () => window.fixture.auth.switchTo('fixture-bob')],
  ] as const
  const outcomes = [['joined its vote', true], ['was granted', false]] as const
  for (const [ending, end] of endings) {
    for (const [outcome, isContested] of outcomes) {
      test(`a name that ${outcome} after ${ending} records nothing for either session`, async ({ page }) => {
        await sendBatch(page)
        await page.evaluate(end)
        await settle(page, [{ label: 'contested-name', success: true, isContested }])
        // Nothing appears to wait on: give the late batch time to (wrongly) land before checking it didn't.
        await page.waitForTimeout(250)
        await expect(page.getByRole('heading', { name: 'Registering Usernames' })).toBeVisible()
        await expect(page.getByText(/waiting for the community vote|registered successfully/)).toHaveCount(0)
        expect(await page.evaluate(() => window.fixture.auth.granted())).toEqual([])
        expect(await page.evaluate(() => ['fixture-alice', 'fixture-bob'].map(window.fixture.hasSkippedUsername))).toEqual([false, false])
      })
    }
  }
})

/** The composer counts as open until its gate's read answers: wait for that answer to render. */
async function gateAnswered(page: Page) {
  await expect.poll(() => page.evaluate(() => window.fixture.gate.answers)).toBeGreaterThan(0)
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
}

test.describe('posting on social v20 under a notYetUsable interim', () => {
  test('with no team seated the composer stays closed with the posting-closed notice', async ({ page }) => {
    await page.goto('/?fixture=compose&seated=0')
    await gateAnswered(page)
    await page.getByTestId('compose-textarea').first().fill('Hello from the fixture')
    await expect(page.getByTestId('posting-closed')).toContainText(POSTING_CLOSED)
    await expect(page.getByTestId('compose-submit-btn')).toBeDisabled()
  })

  test('with a team seated the notice is gone and a signed-in user can post', async ({ page }) => {
    await page.goto('/?fixture=compose&seated=1')
    await gateAnswered(page)
    const submit = page.getByTestId('compose-submit-btn')
    await expect(submit).toBeDisabled()
    await page.getByTestId('compose-textarea').first().fill('Hello from the fixture')
    await expect(submit).toBeEnabled()
    await expect(page.getByTestId('posting-closed')).toHaveCount(0)
  })
})

test('the moderation-teams page shows the seated social team, its leader and members', async ({ page }) => {
  await page.goto('/moderation-teams?contract=social&seated=1')
  const seated = page.getByTestId('seated-team')
  await expect(seated).toBeVisible()
  await expect(seated.locator(`a[title="${LEADER}"]`)).toHaveCount(1)
  for (const member of MEMBERS) await expect(seated.locator(`a[title="${member}"]`)).toHaveCount(1)
  await expect(page.getByText('This contract has its moderation team.')).toBeVisible()
  await expect(page.getByRole('link', { name: /Start a team/ })).toHaveCount(0)
})

test('the moderation-teams page shows no seated team while none is seated', async ({ page }) => {
  await page.goto('/moderation-teams?contract=social&seated=0')
  await expect(page.getByTestId('election-overview')).toBeVisible()
  await expect(page.getByTestId('seated-team')).toHaveCount(0)
  await expect(page.getByRole('link', { name: /Start a team/ })).toBeVisible()
})

test('before applications open, the teams page counts down and says how to start a team', async ({ page }) => {
  await page.goto('/moderation-teams?contract=social&seated=0&opens=90000')
  const overview = page.getByTestId('election-overview')
  await expect(overview.getByText('Team applications open in')).toBeVisible()
  await expect(overview.getByTestId('launch-countdown')).toHaveAccessibleName(/^1 day, 0 hours and 59 minutes left$/)
  const steps = overview.getByTestId('launch-timeline').getByRole('listitem')
  await expect(steps).toHaveCount(4)
  await expect(steps.first()).toHaveAttribute('aria-current', 'step')
  await expect(steps.nth(2)).toContainText('If one does, masternodes vote')
  await expect(page.getByTestId('start-team-guide').getByRole('listitem')).toHaveCount(4)
  await expect(page.getByText('No team yet. Yours could be the first.')).toBeVisible()
})

test('once applications are open, the teams page drops the clock and keeps the guide', async ({ page }) => {
  await page.goto('/moderation-teams?contract=social&seated=0')
  await expect(page.getByText('Team applications are open')).toBeVisible()
  await expect(page.getByTestId('launch-countdown')).toHaveCount(0)
  await expect(page.getByTestId('start-team-guide')).toBeVisible()
})

test('with a team seated, the teams page shows no launch steps or guide', async ({ page }) => {
  await page.goto('/moderation-teams?contract=social&seated=1')
  await expect(page.getByTestId('seated-team')).toBeVisible()
  await expect(page.getByTestId('launch-timeline')).toHaveCount(0)
  await expect(page.getByTestId('start-team-guide')).toHaveCount(0)
})

test('the landing launch panel counts down to the launch and links to the teams page', async ({ page }) => {
  await page.goto('/?fixture=launch&seated=0&opens=90000')
  const panel = page.getByTestId('launch-panel')
  // Visitors are told when Yappr launches: the 7 day join window after the opening, 25 h away.
  await expect(panel.getByText('Yappr launches in as little as')).toBeVisible()
  await expect(panel.getByTestId('launch-countdown')).toHaveAccessibleName(/^8 days, 0 hours and 59 minutes left$/)
  await expect(panel.getByTestId('launch-dates')).toContainText(/Earliest.*Latest/s)
  await expect(panel.getByText(/Teams can apply from/)).toBeVisible()
  await expect(panel.getByTestId('launch-timeline').getByRole('listitem')).toHaveCount(4)
  await expect(panel.getByRole('link', { name: 'Start a moderation team' })).toHaveAttribute('href', /\/moderation-teams/)
})

// The avatar editor and the edit-profile dialog. The name, bio and picture are the Dash profile's;
// the rest is the Yappr profile, closed until a moderation team is seated (`seated=0`, mainnet at launch).
const PICTURE = 'https://images.example/me.png'
const saves = (page: Page) => page.evaluate(() => window.fixture.profileSaves)

/** Opens the avatar editor. Image previews go through the image proxy, which is answered here. */
async function openAvatarEditor(page: Page, query: string) {
  await page.route(/^https:\/\/wsrv\.nl\//, (route) => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>' }))
  await page.goto(`/?fixture=avatar&${query}`)
}

/** Pastes an address over the custom image, if there is one. */
async function pasteCustomImage(page: Page) {
  await page.getByRole('button', { name: 'Custom Image' }).click()
  await page.getByLabel('Image URL').fill(PICTURE)
}

test.describe('the avatar editor while the Yappr profile is closed', () => {
  test('saves a custom image to the Dash profile, and offers nothing that would fail', async ({ page }) => {
    await openAvatarEditor(page, 'seated=0')
    await pasteCustomImage(page)
    await expect(page.getByTestId('avatar-target-dash').getByRole('radio')).toBeChecked()
    await expect(page.getByTestId('avatar-target-dash')).toContainText('Dash wallets and other Dash apps show it')
    await expect(page.getByTestId('avatar-target-yappr').getByRole('radio')).toBeDisabled()
    await expect(page.getByTestId('avatar-target-yappr')).toContainText('Opens with posting.')
    await page.getByRole('button', { name: 'Save Avatar' }).click()
    await expect(page.getByText('Saved to your Dash profile', { exact: true })).toBeVisible()
    expect(await saves(page)).toEqual([{ avatar: PICTURE, avatarTarget: 'dash' }])
  })

  test('replaces a stored picture with a pasted address, saved with Enter', async ({ page }) => {
    await openAvatarEditor(page, 'seated=0&dash=1')
    await expect(page.getByLabel('Image URL')).not.toHaveValue('')
    await expect(page.getByRole('button', { name: 'Save Avatar' })).toBeDisabled()
    await pasteCustomImage(page)
    await expect(page.getByRole('img', { name: 'Preview' })).toHaveAttribute('src', new RegExp(encodeURIComponent(PICTURE)))
    await page.getByLabel('Image URL').fill(PICTURE.replace('https', 'HTTPS'))
    await page.getByLabel('Image URL').press('Enter')
    await expect(page.getByText('Saved to your Dash profile', { exact: true })).toBeVisible()
    expect(await saves(page)).toEqual([{ avatar: PICTURE, avatarTarget: 'dash' }])
  })

  test('says what is wrong with an address it cannot show, and does not save it', async ({ page }) => {
    await openAvatarEditor(page, 'seated=0')
    await page.getByRole('button', { name: 'Custom Image' }).click()
    const field = page.getByLabel('Image URL')
    await field.fill('http://images.example/me.png')
    await field.press('Enter')
    await expect(page.getByText('Enter a link that starts with https://')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Save Avatar' })).toBeDisabled()
    await field.fill(PICTURE)
    await expect(page.getByRole('button', { name: 'Save Avatar' })).toBeEnabled()
    expect(await saves(page)).toEqual([])
  })

  test('says generated avatars open with posting and does not save one', async ({ page }) => {
    await openAvatarEditor(page, 'seated=0&dash=1')
    await page.getByRole('button', { name: 'Generated' }).click()
    await expect(page.getByTestId('avatar-generated-closed')).toContainText('A custom image can be saved now')
    await expect(page.getByRole('button', { name: 'Save Avatar' })).toBeDisabled()
    expect(await saves(page)).toEqual([])
  })

  test('holds a Dash picture that would take off an avatar kept for Yappr alone', async ({ page }) => {
    await openAvatarEditor(page, 'seated=0&own=1')
    await pasteCustomImage(page)
    await expect(page.getByTestId('avatar-target-dash').getByRole('radio')).toBeDisabled()
    await expect(page.getByTestId('avatar-target-dash')).toContainText('Opens with posting.')
    await expect(page.getByRole('button', { name: 'Save Avatar' })).toBeDisabled()
    expect(await saves(page)).toEqual([])
  })

  test('says why an image the Dash profile cannot take was not saved, without pointing at a closed choice', async ({ page }) => {
    await openAvatarEditor(page, 'seated=0&unreadable=1')
    await pasteCustomImage(page)
    await page.getByRole('button', { name: 'Save Avatar' }).click()
    await expect(page.getByText("Yappr couldn't read this image from its host, so it can't be added to your Dash profile. Try an image from another host, or upload it.", { exact: true })).toBeVisible()
  })
})

test.describe('the avatar editor once the Yappr profile is open', () => {
  test('keeps a custom image only on Yappr when asked to', async ({ page }) => {
    await openAvatarEditor(page, 'seated=1&dash=1')
    await pasteCustomImage(page)
    await page.getByTestId('avatar-target-yappr').getByRole('radio').check()
    await page.getByRole('button', { name: 'Save Avatar' }).click()
    await expect(page.getByText('Avatar saved!')).toBeVisible()
    expect(await saves(page)).toEqual([{ avatar: PICTURE, avatarTarget: 'yappr' }])
  })

  test('says a stored picture is too long to keep only on Yappr, and does not save it', async ({ page }) => {
    await openAvatarEditor(page, 'seated=1&dash=long')
    await page.getByTestId('avatar-target-yappr').getByRole('radio').check()
    await expect(page.getByText('This link is too long.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Save Avatar' })).toBeDisabled()
    await page.getByTestId('avatar-target-dash').getByRole('radio').check()
    await expect(page.getByText('This link is too long.')).toHaveCount(0)
    expect(await saves(page)).toEqual([])
  })

  test('saves a generated avatar for Yappr alone and says the Dash profile keeps its picture', async ({ page }) => {
    await openAvatarEditor(page, 'seated=1&dash=1')
    await page.getByRole('button', { name: 'Generated' }).click()
    await expect(page.getByTestId('avatar-generated-note')).toHaveText('A generated avatar shows only on Yappr. Your Dash profile keeps the picture it has.')
    await page.getByRole('button', { name: 'Save Avatar' }).click()
    await expect(page.getByText('Avatar saved!')).toBeVisible()
    // The hook sends the recipe; the save writes it style first, which marks it as chosen for Yappr.
    expect(await saves(page)).toEqual([{ avatar: '{"seed":"fixture-alice","style":"thumbs"}', avatarTarget: 'yappr' }])
  })

  test('offers Only on Yappr for an image the Dash profile cannot take', async ({ page }) => {
    await openAvatarEditor(page, 'seated=1&unreadable=1')
    await pasteCustomImage(page)
    await page.getByRole('button', { name: 'Save Avatar' }).click()
    await expect(page.getByText('Or choose "Only on Yappr".')).toBeVisible()
    await page.getByTestId('avatar-target-yappr').getByRole('radio').check()
    await page.getByRole('button', { name: 'Save Avatar' }).click()
    await expect(page.getByText('Avatar saved!')).toBeVisible()
    expect((await saves(page)).map((save) => save.avatarTarget)).toEqual(['dash', 'yappr'])
  })

  test("goes back to the Dash profile's picture from an avatar chosen only for Yappr", async ({ page }) => {
    await openAvatarEditor(page, 'seated=1&dash=1&own=1')
    await expect(page.getByTestId('avatar-own-on-yappr')).toContainText('Your Dash profile has its own picture.')
    await page.getByRole('button', { name: 'Use my Dash profile picture' }).click()
    await expect(page.getByText('Now showing your Dash profile picture')).toBeVisible()
    expect(await saves(page)).toEqual([{ avatar: '', avatarTarget: 'yappr' }])
  })

  test('puts the place an image shows back on Reset, leaving nothing to save', async ({ page }) => {
    await openAvatarEditor(page, 'seated=1&dash=1&own=image')
    await page.getByRole('button', { name: 'Custom Image' }).click()
    await expect(page.getByTestId('avatar-target-yappr').getByRole('radio')).toBeChecked()
    await page.getByTestId('avatar-target-dash').getByRole('radio').check()
    await expect(page.getByRole('button', { name: 'Save Avatar' })).toBeEnabled()
    await page.getByRole('button', { name: 'Reset' }).click()
    await expect(page.getByTestId('avatar-target-yappr').getByRole('radio')).toBeChecked()
    await expect(page.getByRole('button', { name: 'Save Avatar' })).toBeDisabled()
    expect(await saves(page)).toEqual([])
  })
})

test.describe('the avatar editor before it knows whether the Yappr profile is open', () => {
  test('offers nothing that writes the Yappr profile, and keeps an image chosen for Yappr where it is', async ({ page }) => {
    await openAvatarEditor(page, 'seated=pending&dash=1&own=image')
    await page.getByRole('button', { name: 'Custom Image' }).click()
    await expect(page.getByTestId('avatar-target-yappr')).toContainText('Checking whether this is open…')
    await expect(page.getByTestId('avatar-target-yappr').getByRole('radio')).toBeDisabled()
    await expect(page.getByTestId('avatar-target-dash').getByRole('radio')).toBeDisabled()
    await expect(page.getByTestId('avatar-target-dash')).toContainText('Checking whether this is open…')
    await expect(page.getByRole('button', { name: 'Use my Dash profile picture' })).toBeDisabled()
    await pasteCustomImage(page)
    await expect(page.getByRole('button', { name: 'Save Avatar' })).toBeDisabled()
    await page.getByRole('button', { name: 'Generated' }).click()
    await expect(page.getByTestId('avatar-generated-checking')).toHaveText('Checking whether generated avatars are open…')
    await expect(page.getByRole('button', { name: 'Save Avatar' })).toBeDisabled()
    expect(await saves(page)).toEqual([])
  })
})

test.describe('the avatar editor when this sign-in cannot edit the Dash profile', () => {
  test('says why, keeps a new image only on Yappr, and offers no save for a picture it did not change', async ({ page }) => {
    await openAvatarEditor(page, 'seated=1&dash=1&dashkey=wallet')
    await page.getByRole('button', { name: 'Custom Image' }).click()
    await expect(page.getByTestId('avatar-target-dash')).toContainText("Yappr wasn't given access to your Dash profile. Sign in again and allow it to use this.")
    await expect(page.getByTestId('avatar-target-dash').getByRole('radio')).toBeDisabled()
    await expect(page.getByTestId('avatar-target-yappr').getByRole('radio')).toBeChecked()
    // The Dash profile's picture is on show and nothing was chosen: there is nothing to save.
    await expect(page.getByRole('button', { name: 'Save Avatar' })).toBeDisabled()
    await pasteCustomImage(page)
    await page.getByRole('button', { name: 'Save Avatar' }).click()
    await expect(page.getByText('Avatar saved!')).toBeVisible()
    expect(await saves(page)).toEqual([{ avatar: PICTURE, avatarTarget: 'yappr' }])
  })

  test('asks for a renewal when the access has run out, and promises nothing while the Yappr profile is closed too', async ({ page }) => {
    await openAvatarEditor(page, 'seated=0&dashkey=renew')
    await pasteCustomImage(page)
    await expect(page.getByTestId('avatar-target-dash')).toContainText('Renew Yappr in your Dash wallet to use this.')
    await expect(page.getByRole('button', { name: 'Save Avatar' })).toBeDisabled()
    await page.getByRole('button', { name: 'Generated' }).click()
    await expect(page.getByTestId('avatar-generated-closed')).toHaveText('Generated avatars open with posting.')
  })

  test('offers the Dash profile again once the access is renewed', async ({ page }) => {
    await openAvatarEditor(page, 'seated=0&dashkey=renew')
    await pasteCustomImage(page)
    await expect(page.getByTestId('avatar-target-dash').getByRole('radio')).toBeDisabled()
    await page.evaluate(() => {
      window.fixture.dashProfileSigning.answer = 'ok'
      window.dispatchEvent(new CustomEvent('yappr-app-connect-renewed'))
    })
    await expect(page.getByTestId('avatar-target-dash').getByRole('radio')).toBeChecked()
    await page.getByRole('button', { name: 'Save Avatar' }).click()
    await expect(page.getByText('Saved to your Dash profile', { exact: true })).toBeVisible()
    expect(await saves(page)).toEqual([{ avatar: PICTURE, avatarTarget: 'dash' }])
  })
})

test.describe('the edit-profile dialog', () => {
  test('while the Yappr profile is closed, saves the name and bio and holds the rest', async ({ page }) => {
    await page.goto('/?fixture=profile&seated=0')
    await expect(page.getByTestId('profile-dash-note')).toHaveText('Your name, bio and picture are your Dash profile. Dash wallets and other Dash apps show them too.')
    await expect(page.getByTestId('profile-yappr-closed')).toContainText('The rest of your profile opens with posting')
    for (const label of ['Pronouns', 'Location', 'Website']) await expect(page.getByLabel(label)).toBeDisabled()
    await expect(page.getByRole('switch')).toBeDisabled()
    await page.getByLabel('Name').fill('Alice B')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    expect(await page.evaluate(() => window.fixture.savedDrafts.map((draft) => draft.displayName))).toEqual(['Alice B'])

    await page.getByRole('button', { name: 'Change banner' }).click()
    await expect(page.getByTestId('banner-closed')).toHaveText('Banners open with posting. Your name, bio and picture can be changed now.')
  })

  test('once it is open, every field can be edited', async ({ page }) => {
    await page.goto('/?fixture=profile&seated=1')
    await expect(page.getByTestId('profile-dash-note')).toBeVisible()
    await expect(page.getByTestId('profile-yappr-closed')).toHaveCount(0)
    for (const label of ['Name', 'Bio', 'Pronouns', 'Location', 'Website']) await expect(page.getByLabel(label)).toBeEnabled()
  })
})
