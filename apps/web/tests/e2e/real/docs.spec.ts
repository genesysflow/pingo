import { test, expect, type Page } from '@playwright/test';
import { signup, createSpace, invite, accept } from './helpers';

const prose = (page: Page) => page.getByRole('textbox', { name: 'Page content' });
const docsNav = (page: Page) => page.getByRole('navigation', { name: 'Docs' });

test('docs on the real server: two live editors, reload, subpage link, delete reaches the other side', async ({
  browser,
}) => {
  const contexts = await Promise.all([browser.newContext(), browser.newContext()]);
  const [alice, bob] = await Promise.all(contexts.map((context) => context.newPage()));
  const errors: string[] = [];
  for (const page of [alice, bob]) page.on('pageerror', (error) => errors.push(error.message));
  try {
    await signup(alice, 'DocsAlice');
    await signup(bob, 'DocsBob');
    await createSpace(alice);
    await accept(bob, await invite(alice));

    // Alice starts a page in #general's Docs tab; the title saves and Enter moves into the body.
    await alice.getByRole('tab', { name: 'Docs' }).click();
    await alice.locator('.docs-list').getByRole('button', { name: 'New page' }).click();
    const title = alice.getByRole('textbox', { name: 'Page title' });
    await expect(title).toBeFocused();
    await title.fill('Launch plan');
    await title.press('Enter');
    await expect(prose(alice)).toBeFocused();
    await alice.keyboard.type('Hello from Alice');

    // Bob finds it in the room's Docs tab and the sidebar tree, and sees her text live.
    await bob.getByRole('tab', { name: 'Docs' }).click();
    await expect(docsNav(bob).getByRole('button', { name: 'Launch plan', exact: true })).toBeVisible();
    await bob
      .locator('.docs-list')
      .getByRole('button', { name: /Launch plan/ })
      .click();
    await expect(prose(bob)).toContainText('Hello from Alice');
    await prose(bob).click();
    await bob.keyboard.press('Control+End');
    await bob.keyboard.press('Enter');
    await bob.keyboard.type('Bob was here');
    await expect(prose(alice)).toContainText('Bob was here');

    // A reload comes back with both edits.
    await alice.reload();
    await expect(prose(alice)).toContainText('Hello from Alice');
    await expect(prose(alice)).toContainText('Bob was here');
    await expect(alice.getByRole('textbox', { name: 'Page title' })).toHaveValue('Launch plan');

    // A subpage from the tree opens on its own and shows up as a link in its parent.
    await docsNav(alice).getByRole('button', { name: 'Add a page inside Launch plan' }).click();
    await expect(title).toBeFocused();
    await title.fill('Details');
    await title.press('Enter');
    await expect(docsNav(bob).getByRole('button', { name: 'Expand Launch plan' })).toBeVisible();
    await alice
      .getByRole('navigation', { name: 'Breadcrumbs' })
      .getByRole('button', { name: /Launch plan/ })
      .click();
    await expect(
      prose(alice).locator('.page-chip, [data-type="pageRef"]').filter({ hasText: 'Details' }),
    ).toBeVisible();
    await expect(prose(bob)).toContainText('Details');

    // Deleting the page closes Bob's editor with the removed state.
    await alice.getByRole('button', { name: '✕ Delete page' }).click();
    await expect(bob.getByRole('heading', { name: 'This page was removed' })).toBeVisible();
    await expect(docsNav(bob).getByRole('button', { name: 'Launch plan', exact: true })).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
});
