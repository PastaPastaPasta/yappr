/**
 * The real write path: a bot identity from the e2e pool signs actual state
 * transitions against the dedicated test contracts on Dash testnet
 * (`NEXT_PUBLIC_YAPPR_CONTRACT_ID` / `NEXT_PUBLIC_YAPPR_PROFILE_CONTRACT_ID` in
 * `.env.testing`). Nothing is mocked and nothing touches the production
 * contracts.
 *
 * Ordering matters — later steps operate on the post the earlier ones created —
 * so the whole file runs serially and aborts the rest on the first failure.
 *
 * Assertion strategy: assert optimistically right after each action (the app
 * updates the UI as soon as the transition is broadcast, because DAPI's
 * confirmation wait times out routinely), and use reloading polls for anything
 * that has to come back out of a chain query.
 */
import { appUrl, openBuildDetails } from '../fixtures/app'
import { expect, hasSeedPhrase, NO_SEED_REASON, test } from '../fixtures/auth'
import { expectedSocialContractId, expectedTopology } from '../fixtures/contracts'
import { reloadUntilVisible } from '../fixtures/eventual'
import { uniqueTag } from '../fixtures/run-tag'

test.describe.configure({ mode: 'serial' })

test.describe('post lifecycle on the real testnet', () => {
  test.skip(!hasSeedPhrase, NO_SEED_REASON)

  let runTag = ''
  let postContent = ''
  let replyContent = ''
  let postId = ''

  test('the build under test targets the test contracts', async ({ page }) => {
    const [expected, topology] = await Promise.all([expectedSocialContractId(), expectedTopology()])
    expect(expected, 'the env file must define NEXT_PUBLIC_YAPPR_CONTRACT_ID').not.toBe('')

    // Build details print the contract id and the interaction topology the bundle was
    // compiled with. A plain `npm run build` would print the production contract
    // here, and every write below would land on it — so this gates the whole
    // serial group. The topology assertion catches the other half of the same
    // mistake: a client compiled for the wrong contract SHAPE queries doctypes
    // and fields that do not exist on the contract it is pointed at.
    await openBuildDetails(page)
    await expect(page.getByText(expected, { exact: true })).toBeVisible()
    await expect(page.getByTestId('build-topology')).toHaveText(topology)
  })

  test('the seeded session is restored', async ({ page }) => {
    await page.goto(appUrl('/feed/'))

    await expect(page.getByTestId('user-menu-trigger')).toBeVisible()
    await expect(page.getByTestId('open-compose-btn')).toBeVisible()
    // Every write action calls requireAuth(), which opens this modal when the
    // session did not survive — its absence is the real proof of login.
    await expect(page.locator('#loginIdentityInput')).toHaveCount(0)
  })

  test('the bot identity has a profile', async ({ page, bot }) => {
    // Budget: the 90s page load, the 90s save wait and the 5x15s reloading
    // read-back poll below, with headroom — a test-level timeout firing mid-poll
    // would report a misleading failure and cost a full serial-group retry.
    test.setTimeout(300_000)

    // A profile is optional, so the owner edits one into existence on their own
    // page. Idempotent: create on the first ever run, pass on every later one.
    const profileUrl = appUrl(`/user/?id=${bot.identityId}`)
    const name = `yappr-e2e-${bot.index}`
    await page.goto(profileUrl)

    const heading = page.getByTestId('profile-display-name')
    await expect(heading).toBeVisible({ timeout: 90_000 })
    if ((await heading.getAttribute('data-profile-missing')) !== null) {
      await page.getByRole('button', { name: 'Edit profile', exact: true }).click()
      await page.getByLabel('Name', { exact: true }).fill(name)
      await page.getByRole('button', { name: 'Save', exact: true }).click()
      await expect(page.getByText('Profile updated!')).toBeVisible({ timeout: 90_000 })

      await reloadUntilVisible(page, profileUrl, (p) => p.getByTestId('profile-display-name').filter({ hasText: name }))
    }

    await expect(page.getByTestId('profile-display-name')).not.toHaveAttribute('data-profile-missing')
  })

  test('a post carrying the run tag is composed', async ({ page, bot }) => {
    // Budget: the 120s broadcast wait below plus navigation and the feed assertion.
    test.setTimeout(180_000)

    runTag = uniqueTag(bot.index)
    postContent = `${runTag} automated end-to-end post`

    await page.goto(appUrl('/feed/'))
    await page.getByTestId('open-compose-btn').click()

    const dialog = page.getByRole('dialog', { name: 'Create a new post' })
    await expect(dialog).toBeVisible()
    await dialog.getByTestId('compose-textarea').first().fill(postContent)
    await dialog.getByTestId('compose-submit-btn').click()

    // The modal only closes once the transition was broadcast successfully; on
    // failure or timeout it stays open with a retry affordance.
    await expect(dialog).toBeHidden({ timeout: 120_000 })

    // The app prepends the new post to the feed via a `post-created` event.
    await expect(page.getByTestId('feed-post-list').getByText(runTag)).toBeVisible()
  })

  test('the post is readable back from the chain', async ({ page, bot }) => {
    // Budget: up to 5 reload attempts of 15s each, plus the navigations between them.
    test.setTimeout(180_000)

    const card = await reloadUntilVisible(
      page,
      appUrl(`/user?id=${bot.identityId}`),
      (p) => p.locator('[data-testid^="post-card-"]').filter({ hasText: runTag })
    )

    const testId = await card.getAttribute('data-testid')
    postId = (testId ?? '').replace('post-card-', '')
    expect(postId, 'the post card should expose the document id').not.toBe('')

    await expect(card.getByTestId(`reply-btn-${postId}`)).toHaveAccessibleName('Reply, 0 replies')
    await expect(card.getByTestId(`repost-menu-btn-${postId}`)).toHaveAccessibleName('Repost or quote, 0 reposts')
    await expect(card.getByTestId(`like-btn-${postId}`)).toHaveAccessibleName('Like, 0 likes')
    await expect(card.getByRole('button', { name: 'Tip', exact: true })).toBeDisabled()
    await expect(card.getByRole('button', { name: 'Share', exact: true })).toBeVisible()
    await expect(card.getByTestId(`bookmark-btn-${postId}`)).toHaveAccessibleName('Bookmark')
    await expect(card.getByTestId(`bookmark-btn-${postId}`)).toHaveAttribute('aria-pressed', 'false')

    await card.getByTestId(`repost-menu-btn-${postId}`).focus()
    await expect(page.getByRole('tooltip', { name: 'Repost or quote', exact: true })).toBeVisible()

    const options = card.getByTestId(`more-btn-${postId}`)
    await expect(options).toHaveAccessibleName('Post options')
    await options.focus()
    await expect(page.getByRole('tooltip', { name: 'Post options', exact: true })).toBeVisible()
    await options.press('Enter')
    await expect(options).toHaveAttribute('aria-expanded', 'true')
    await expect(page.getByRole('menuitem', { name: 'View post engagements', exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(options).toHaveAttribute('aria-expanded', 'false')
    await expect(options).toBeFocused()
  })

  test('the post can be liked and unliked', async ({ page }) => {
    // Budget: 60s to load the post plus two 60s write settles, with headroom.
    test.setTimeout(240_000)

    await page.goto(appUrl(`/post?id=${postId}`))

    const likeButton = page.getByTestId(`like-btn-${postId}`)
    await expect(likeButton).toBeVisible({ timeout: 60_000 })
    await expect(likeButton).toHaveAttribute('aria-pressed', 'false')

    await likeButton.click()
    // Optimistic toggle, then the button re-enables when the write settles.
    await expect(likeButton).toHaveAttribute('aria-pressed', 'true')
    await expect(likeButton).toHaveAccessibleName('Like, 1 like')
    await expect(likeButton).toBeEnabled({ timeout: 60_000 })
    await expect(likeButton).toHaveAttribute('aria-pressed', 'true')

    await likeButton.click()
    await expect(likeButton).toHaveAttribute('aria-pressed', 'false')
    await expect(likeButton).toBeEnabled({ timeout: 60_000 })
    await expect(likeButton).toHaveAttribute('aria-pressed', 'false')
  })

  test('a reply to the post renders with its resolved parent author', async ({ page, bot }) => {
    // Budget: 60s to load the post, a 120s broadcast wait, then up to 5x15s of
    // reloading read-back polls.
    test.setTimeout(360_000)

    replyContent = `${runTag} automated end-to-end reply`

    await page.goto(appUrl(`/post?id=${postId}`))
    await expect(page.getByTestId(`post-card-${postId}`)).toBeVisible({ timeout: 60_000 })
    const parentAuthor = page.getByTestId(`post-card-${postId}`)
      .locator(`a.font-semibold[href*="id=${bot.identityId}"]`)
    await expect(parentAuthor).toBeVisible()
    // The pool identities have DPNS names, so a resolved author is neither
    // placeholder. The DPNS label can give way to a profile name later, so
    // compare against the placeholders rather than an early snapshot.
    const placeholders = ['Unknown User', `User ${bot.identityId.slice(-6)}`]
    for (const placeholder of placeholders) await expect(parentAuthor).not.toHaveText(placeholder)

    await page.getByRole('button', { name: 'Post your reply' }).click()

    const dialog = page.getByRole('dialog', { name: 'Reply to post' })
    await expect(dialog).toBeVisible()
    await dialog.getByTestId('compose-textarea').first().fill(replyContent)
    await dialog.getByTestId('compose-submit-btn').click()
    await expect(dialog).toBeHidden({ timeout: 120_000 })

    const replyCard = await reloadUntilVisible(page, appUrl(`/post?id=${postId}`), (p) =>
      p.locator('[data-testid^="post-card-"]').filter({ hasText: replyContent })
    )
    const replyId = (await replyCard.getAttribute('data-testid'))?.replace('post-card-', '')
    expect(replyId).toBeTruthy()

    // A direct reply-detail load must keep the root's resolved profile, just
    // like opening the root itself. The old chain path discarded enrichment.
    await page.goto(appUrl(`/post?id=${replyId}`))
    const replyParentAuthor = page.getByTestId(`post-card-${postId}`)
      .locator(`a.font-semibold[href*="id=${bot.identityId}"]`)
    await expect(replyParentAuthor).toBeVisible({ timeout: 60_000 })
    for (const placeholder of placeholders) await expect(replyParentAuthor).not.toHaveText(placeholder)
  })
})
