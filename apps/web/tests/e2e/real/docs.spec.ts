import { test, expect, type Page } from '@playwright/test';
import { signup, createSpace, invite, accept } from './helpers';
import { outlineExport, tinyPng } from '../outline-fixture';

const prose = (page: Page) => page.getByRole('textbox', { name: 'Page content' });
const docsNav = (page: Page) => page.getByRole('navigation', { name: 'Docs' });

test('document block controls stay clickable when crossing the gutter', async ({ page }) => {
  await signup(page, 'BlockAlice');
  await createSpace(page);
  await page.getByRole('tab', { name: 'Docs' }).click();
  await page.locator('.docs-list').getByRole('button', { name: 'New page' }).click();
  const title = page.getByRole('textbox', { name: 'Page title' });
  await title.fill('Block controls');
  await title.press('Enter');
  await expect(prose(page)).toBeFocused();
  await page.keyboard.type('First block');

  async function clickControl(name: string) {
    const block = prose(page).getByText('First block', { exact: true });
    await block.hover({ position: { x: 10, y: 12 } });
    const button = page.getByRole('button', { name, exact: true });
    await expect(button).toBeVisible();
    const box = (await button.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 64 });
    await expect(button).toBeVisible();
    await page.mouse.down();
    await page.mouse.up();
  }

  await clickControl('Block menu');
  await expect(page.getByRole('menu', { name: 'Block options' })).toBeVisible();
  await page.keyboard.press('Escape');
  await clickControl('Add a block below');
  await expect(prose(page).locator('p')).toHaveText(['First block', '/']);
});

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

    // `@` mentions a member. Bob hears about it in Catch up once the page is saved, and it opens the page.
    await prose(alice).press('Control+End');
    await alice.keyboard.press('Enter');
    await alice.keyboard.type('Over to @Docs');
    await expect(alice.getByRole('listbox', { name: 'People' })).toBeVisible();
    await alice.getByRole('option', { name: /DocsBob/ }).click();
    await expect(prose(bob).locator('.mention-chip')).toHaveText('@DocsBob');
    await bob.getByRole('button', { name: 'Inbox', exact: true }).first().click();
    const mentioned = bob.locator('.inbox-card.notice').filter({ hasText: 'DocsAlice mentioned you in' });
    // Pages are saved at most every 10 s.
    await expect(mentioned).toContainText('Launch plan', { timeout: 25_000 });
    await mentioned.getByRole('button', { name: 'Open page' }).click();
    await expect(prose(bob)).toContainText('Over to @DocsBob');

    // A reload comes back with both edits.
    await alice.reload();
    await expect(prose(alice)).toContainText('Hello from Alice');
    await expect(prose(alice)).toContainText('Bob was here');
    await expect(alice.getByRole('textbox', { name: 'Page title' })).toHaveValue('Launch plan');
    // Her caret carries her name, though the editor may start before her profile loads.
    await expect(prose(bob).locator('.collaboration-carets__label')).toHaveText('DocsAlice');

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

    // The palette finds pages by title; Bob jumps there and back.
    await bob.keyboard.press('Control+k');
    await bob.getByRole('combobox').fill('Details');
    await bob.getByRole('option', { name: /Details/ }).click();
    await expect(bob.getByRole('textbox', { name: 'Page title' })).toHaveValue('Details');
    await bob
      .getByRole('navigation', { name: 'Breadcrumbs' })
      .getByRole('button', { name: /Launch plan/ })
      .click();
    await expect(bob.getByRole('textbox', { name: 'Page title' })).toHaveValue('Launch plan');

    // Deleting the page closes Bob's editor with the removed state.
    await alice.getByRole('button', { name: '✕ Delete page' }).click();
    await expect(bob.getByRole('heading', { name: 'This page was removed' })).toBeVisible();
    await expect(docsNav(bob).getByRole('button', { name: 'Launch plan', exact: true })).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
});

test('meeting notes from a real call: one page with attendees, and a link in the room that opens it in place', async ({
  browser,
}) => {
  const contexts = await Promise.all(
    [0, 1].map(() => browser.newContext({ permissions: ['microphone', 'camera'] })),
  );
  for (const context of contexts)
    await context.addInitScript(() => localStorage.setItem('pingo-sound-checked', 'true'));
  const [alice, bob] = await Promise.all(contexts.map((context) => context.newPage()));
  const errors: string[] = [];
  for (const page of [alice, bob]) page.on('pageerror', (error) => errors.push(error.message));
  try {
    await signup(alice, 'NotesAlice');
    await signup(bob, 'NotesBob');
    await createSpace(alice);
    await accept(bob, await invite(alice));

    await alice.getByRole('button', { name: /^(Start a call|Join call)$/ }).click();
    await expect(alice.locator('.stage-tile')).toHaveCount(1);
    await alice.getByRole('button', { name: 'Meeting notes' }).click();
    await expect(alice.getByRole('textbox', { name: 'Page title' })).toHaveValue(/^Meeting notes · /);
    // The template is applied by the creating client after its first sync, so it reaches the server.
    await expect(prose(alice)).toContainText('Attendees: NotesAlice');

    // Bob follows the link in #general without reloading the app, and gets the template from the server.
    const notes = bob.getByRole('article').filter({ hasText: 'Started meeting notes' });
    await bob.evaluate(() => ((window as unknown as { stayed: boolean }).stayed = true));
    await expect(notes.locator('.work-chip.page')).toContainText('Meeting notes');
    await notes.getByRole('link', { name: /^Meeting notes · / }).click();
    await expect(bob.getByRole('textbox', { name: 'Page title' })).toHaveValue(/^Meeting notes · /);
    await expect(prose(bob)).toContainText('Attendees: NotesAlice');
    await expect(prose(bob)).toContainText('Action items');
    expect(await bob.evaluate(() => (window as unknown as { stayed?: boolean }).stayed)).toBe(true);

    // The call's button opens the same page again rather than a second one.
    await alice
      .getByRole('region', { name: 'Call controls' })
      .getByRole('button', { name: 'Meeting notes' })
      .click();
    await expect(docsNav(alice).getByRole('button', { name: /^Meeting notes/ })).toHaveCount(1);
    await expect(docsNav(bob).getByRole('button', { name: /^Meeting notes/ })).toHaveCount(1);
    expect(errors).toEqual([]);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
});

test('a checklist becomes real tasks and a board lives inside a page, on the real server', async ({
  browser,
}) => {
  const context = await browser.newContext();
  const alice = await context.newPage();
  const errors: string[] = [];
  alice.on('pageerror', (error) => errors.push(error.message));
  try {
    await signup(alice, 'EmbedAlice');
    await createSpace(alice);
    await alice.getByRole('tab', { name: 'Board' }).click();
    await alice.getByRole('button', { name: 'Create a board' }).click();
    await expect(alice.getByRole('textbox', { name: 'Board name' })).toHaveValue('general');

    await alice.getByRole('tab', { name: 'Docs' }).click();
    await alice.locator('.docs-list').getByRole('button', { name: 'New page' }).click();
    const title = alice.getByRole('textbox', { name: 'Page title' });
    await title.fill('Plan');
    await title.press('Enter');
    await expect(prose(alice)).toBeFocused();
    await alice.keyboard.type('/todo');
    await alice.keyboard.press('Enter');
    await alice.keyboard.type('Ship boards');
    await alice.keyboard.press('Enter');
    await alice.keyboard.type('Ship docs');
    const list = prose(alice).locator('ul[data-type="taskList"]');
    await list.hover();
    await alice.getByRole('button', { name: 'Block menu' }).click();
    await alice
      .getByRole('menu', { name: 'Block options' })
      .getByRole('menuitem', { name: 'Convert items to tasks' })
      .click();
    const chips = list.locator('.task-chip');
    await expect(chips).toHaveCount(2);
    await expect(chips.first()).toContainText('Ship boards');

    // The room's board embedded below, with the new tasks on it.
    await prose(alice).press('Control+End');
    await alice.keyboard.press('Enter');
    await alice.keyboard.type('/general');
    await alice.keyboard.press('Enter');
    const embed = alice.getByRole('region', { name: 'Board general' });
    await expect(embed.getByRole('button', { name: /-1 Ship boards/ })).toBeVisible();
    await expect(embed.getByRole('button', { name: /-2 Ship docs/ })).toBeVisible();

    // Both survive a reload, from the server's copy.
    await alice.reload();
    await expect(prose(alice).locator('ul[data-type="taskList"] .task-chip')).toHaveCount(2);
    await expect(alice.getByRole('region', { name: 'Board general' })).toBeVisible();

    // `[[` in the composer links the page, and the message carries its chip.
    await alice.getByRole('tab', { name: 'Chat' }).click();
    const input = alice.getByRole('textbox', { name: 'Message general', exact: true });
    await input.fill('Agenda in [[pla');
    await expect(alice.getByRole('listbox', { name: 'Suggestions' })).toContainText('Plan');
    await input.press('Enter');
    await expect(input).toHaveValue(/^Agenda in \[Plan\]\(\/s\/\w+\/p\/\w+\) $/);
    await input.press('Enter');
    const sent = alice.getByRole('article').filter({ hasText: 'Agenda in Plan' });
    await expect(sent.locator('.work-chip.page')).toContainText('Plan');
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test('an Outline export comes in as a page tree with its content, on the real server', async ({
  browser,
}) => {
  const context = await browser.newContext();
  const alice = await context.newPage();
  const errors: string[] = [];
  alice.on('pageerror', (error) => errors.push(error.message));
  try {
    await signup(alice, 'OutlineAlice');
    await createSpace(alice);
    await alice.getByRole('button', { name: 'Import from Outline' }).click();
    const dialog = alice.getByRole('dialog', { name: 'Import from Outline' });
    await dialog
      .getByLabel('Outline export')
      .setInputFiles({ name: 'outline-export.zip', mimeType: 'application/zip', buffer: outlineExport() });
    await expect(dialog.getByRole('status')).toContainText('4 pages from 1 collection');
    await expect(dialog.getByRole('status')).toContainText('2 images and files (1 KB) come along');
    await dialog.getByRole('button', { name: 'Import 4 pages' }).click();
    await expect(dialog.getByRole('status')).toContainText('4 pages imported');
    await expect(dialog.getByRole('status')).toContainText('2 images and files uploaded');
    await dialog.getByRole('button', { name: 'Open the imported pages' }).click();
    await expect(alice.getByRole('textbox', { name: 'Page title' })).toHaveValue('Imported from Outline');
    await expect(prose(alice)).toContainText('Imported from Outline on');

    // The tree keeps Outline's nesting and order.
    await docsNav(alice).getByRole('button', { name: 'Expand Engineering' }).click();
    await docsNav(alice).getByRole('button', { name: 'Expand Architecture' }).click();
    await expect(docsNav(alice).locator('.conversation-name')).toHaveText([
      'Imported from Outline',
      'Engineering',
      'Architecture',
      'Storage',
      'Onboarding',
    ]);

    // Content arrives in the editor's own blocks.
    await docsNav(alice)
      .locator('.conversation-name', { hasText: /^Architecture$/ })
      .click();
    await expect(prose(alice).getByRole('heading', { name: 'Overview' })).toBeVisible();
    const items = prose(alice).locator('ul[data-type="taskList"] li');
    await expect(items).toHaveCount(2);
    await expect(items.first()).toHaveAttribute('data-checked', 'true');
    await expect(prose(alice).locator('.callout')).toContainText('Mind the migrations');
    // The link to another document became that page's chip: it opens the page, which lists the source as a
    // backlink.
    await prose(alice).locator('.page-chip', { hasText: 'Onboarding' }).click();
    await expect(alice.getByRole('textbox', { name: 'Page title' })).toHaveValue('Onboarding');
    await expect(prose(alice)).toContainText('Welcome aboard.');
    await alice
      .getByLabel('Linked from')
      .getByRole('button', { name: /Architecture/ })
      .click();
    await expect(alice.getByRole('textbox', { name: 'Page title' })).toHaveValue('Architecture');

    // It's stored, not just shown: a reload brings it back, and search finds the body text.
    await alice.reload();
    await expect(prose(alice)).toContainText('Write the quokka spec');
    await alice.keyboard.press('Control+k');
    await alice.getByRole('combobox').fill('quokka');
    await alice.getByRole('option', { name: /Architecture/ }).click();
    await expect(alice.getByRole('textbox', { name: 'Page title' })).toHaveValue('Architecture');

    // The export's image and attachment were uploaded to this server and come back from it after a reload.
    await docsNav(alice).getByRole('button', { name: 'Expand Architecture' }).click();
    await docsNav(alice)
      .locator('.conversation-name', { hasText: /^Storage$/ })
      .click();
    await alice.reload();
    const img = prose(alice).locator('figure.page-image img');
    await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth)).toBe(2);
    await expect(img).toHaveAttribute('src', /\/api\/storage\//);
    await expect(img).toHaveAttribute('alt', 'Bucket layout');
    const card = prose(alice).locator('.page-file');
    await expect(card).toContainText('limits.txt');
    const href = await card.getByRole('link', { name: 'Download limits.txt' }).getAttribute('href');
    expect(await (await alice.request.get(href!)).text()).toBe('max 5\n');
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test('images and files in a page: uploaded from the slash menu, seen by another editor, kept on reload', async ({
  browser,
}) => {
  const contexts = await Promise.all([browser.newContext(), browser.newContext()]);
  const [alice, bob] = await Promise.all(contexts.map((context) => context.newPage()));
  const errors: string[] = [];
  for (const page of [alice, bob]) page.on('pageerror', (error) => errors.push(error.message));
  const loaded = (img: ReturnType<Page['locator']>) =>
    expect.poll(() => img.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth)).toBe(2);
  try {
    await signup(alice, 'FilesAlice');
    await signup(bob, 'FilesBob');
    await createSpace(alice);
    await accept(bob, await invite(alice));
    await alice.getByRole('tab', { name: 'Docs' }).click();
    await alice.locator('.docs-list').getByRole('button', { name: 'New page' }).click();
    const title = alice.getByRole('textbox', { name: 'Page title' });
    await title.fill('Design review');
    await title.press('Enter');
    await expect(prose(alice)).toBeFocused();
    await alice.keyboard.type('Mockups below.');
    await alice.keyboard.press('Enter');

    // `/image` asks for a file; the image joins the page once it's stored.
    await alice.keyboard.type('/image');
    let chooser = alice.waitForEvent('filechooser');
    await alice.keyboard.press('Enter');
    await (await chooser).setFiles({ name: 'mockup.png', mimeType: 'image/png', buffer: tinyPng });
    const img = prose(alice).locator('figure.page-image img');
    await loaded(img);
    await expect(img).toHaveAttribute('src', /\/api\/storage\/\w+$/);

    // `/file` makes a card with a download link.
    await prose(alice).press('Control+End');
    await alice.keyboard.press('Enter');
    await alice.keyboard.type('/file');
    chooser = alice.waitForEvent('filechooser');
    await alice.keyboard.press('Enter');
    await (
      await chooser
    ).setFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
    const card = prose(alice).locator('.page-file');
    await expect(card).toContainText('notes.txt');
    await expect(card).toContainText('1 KB');
    const download = card.getByRole('link', { name: 'Download notes.txt' });
    await expect(download).toHaveAttribute('download', 'notes.txt');
    const response = await alice.request.get((await download.getAttribute('href'))!);
    expect(await response.text()).toBe('hello');

    // Bob sees both live, then after a reload from the stored page.
    await bob.getByRole('tab', { name: 'Docs' }).click();
    await bob
      .locator('.docs-list')
      .getByRole('button', { name: /Design review/ })
      .click();
    await loaded(prose(bob).locator('figure.page-image img'));
    await expect(prose(bob).locator('.page-file')).toContainText('notes.txt');
    // With Alice gone and Bob reloading, the hub saves and lets go: what comes back is the stored page.
    await alice.close();
    await bob.reload();
    await loaded(prose(bob).locator('figure.page-image img'));
    await expect(prose(bob).locator('.page-file')).toContainText('notes.txt');
    expect(errors).toEqual([]);
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
  }
});

test('a task description on the real server: co-edited live, kept on reload, a mention opens the task', async ({
  browser,
}) => {
  const contexts = await Promise.all([browser.newContext(), browser.newContext()]);
  const [alice, bob] = await Promise.all(contexts.map((context) => context.newPage()));
  const errors: string[] = [];
  for (const page of [alice, bob]) page.on('pageerror', (error) => errors.push(error.message));
  try {
    await signup(alice, 'DescAlice');
    await signup(bob, 'DescBob');
    await createSpace(alice);
    await accept(bob, await invite(alice));

    await alice.getByRole('tab', { name: 'Board' }).click();
    await alice.getByRole('button', { name: 'Create a board' }).click();
    const board = alice.getByRole('region', { name: 'Board', exact: true });
    await board.getByRole('region', { name: 'To do' }).getByRole('button', { name: 'Add task' }).click();
    await alice.keyboard.type('Write the launch post');
    await alice.keyboard.press('Enter');
    await alice.keyboard.press('Escape');
    await board.getByRole('button', { name: /-1 Write the launch post/ }).click();
    const panel = (page: Page) => page.getByRole('complementary', { name: /^Task [A-Z0-9]+-1$/ });
    const desc = (page: Page) => panel(page).getByRole('region', { name: 'Description' });
    await desc(alice).getByRole('button', { name: 'Add a description…' }).click();
    await expect(prose(alice)).toBeFocused();
    await alice.keyboard.type('Draft by Friday');

    // Bob opens the same task and sees the text live; his edit reaches Alice.
    await bob.getByRole('tab', { name: 'Board' }).click();
    await bob
      .getByRole('region', { name: 'Board', exact: true })
      .getByRole('button', { name: /-1 Write the launch post/ })
      .click();
    await expect(prose(bob)).toContainText('Draft by Friday');
    await prose(bob).click();
    await bob.keyboard.press('Control+End');
    await bob.keyboard.press('Enter');
    await bob.keyboard.type('Screenshots from Bob');
    await expect(prose(alice)).toContainText('Screenshots from Bob');

    // It isn't a page in the tree.
    await expect(docsNav(alice)).not.toContainText('Write the launch post');

    // Alice mentions Bob; his Catch up item opens the task, not a page.
    await prose(alice).press('Control+End');
    await alice.keyboard.press('Enter');
    await alice.keyboard.type('Over to @Desc');
    const people = alice.getByRole('listbox', { name: 'People' });
    await expect(people).toBeVisible();
    await people.getByRole('option', { name: /DescBob/ }).click();
    await expect(prose(bob).locator('.mention-chip')).toHaveText('@DescBob');
    await bob.getByRole('button', { name: 'Inbox', exact: true }).first().click();
    const mentioned = bob.locator('.inbox-card.notice').filter({ hasText: 'DescAlice mentioned you in' });
    // Pages are saved at most every 10 s.
    await expect(mentioned).toContainText('Write the launch post', { timeout: 25_000 });
    await mentioned.getByRole('button', { name: 'Open task' }).click();
    await expect(panel(bob)).toBeVisible();
    await expect(prose(bob)).toContainText('Over to @DescBob');

    // A reload comes back with both edits.
    await alice.reload();
    await board.getByRole('button', { name: /-1 Write the launch post/ }).click();
    await expect(prose(alice)).toContainText('Draft by Friday');
    await expect(prose(alice)).toContainText('Screenshots from Bob');
    expect(errors).toEqual([]);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
});

test('page discussion, saved filters and versions sync between editors', async ({ browser }) => {
  const alice = await browser.newPage(),
    bob = await browser.newPage();
  const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true });
  try {
    await signup(alice, 'ReviewAlice');
    await signup(bob, 'ReviewBob');
    await createSpace(alice);
    await accept(bob, await invite(alice));
    await alice.getByRole('tab', { name: 'Docs' }).click();
    await alice.locator('.docs-list').getByRole('button', { name: 'New page' }).click();
    const title = alice.getByRole('textbox', { name: 'Page title' });
    await title.fill('Quarterly roadmap');
    await title.press('Enter');
    await expect(prose(alice)).toBeFocused();
    await alice.keyboard.type('Discuss timelines');
    await alice.keyboard.press('Shift+Home');
    await button(alice, 'Comment on selection').click();
    await alice.getByRole('textbox', { name: 'Comment', exact: true }).fill('Check dates');
    await button(alice, 'Post comment').click();
    await expect(prose(alice).locator('.comment-anchor')).toBeVisible();
    await docsNav(bob).getByRole('button', { name: 'Quarterly roadmap', exact: true }).click();
    await expect(prose(bob).locator('.comment-anchor')).toContainText('Discuss timelines');
    await button(bob, 'Page comments').click();
    await button(bob, 'Reply').click();
    await bob.getByRole('textbox', { name: 'Comment', exact: true }).fill('Checked');
    await button(bob, 'Send reply').click();
    await expect(alice.locator('aside section')).toContainText('Checked');
    await button(alice, 'Resolve').click();
    await expect(prose(bob).locator('.comment-anchor')).toHaveCount(0);
    await button(alice, 'Close panel').click();
    await button(bob, 'Close panel').click();
    await prose(alice).press('Control+End');
    await alice.keyboard.press('Enter');
    await alice.keyboard.type('/table');
    await alice.keyboard.press('Enter');
    const cells = prose(alice).locator('td');
    await cells.nth(0).click();
    await alice.keyboard.type('Now');
    await cells.nth(3).click();
    await alice.keyboard.type('Later');
    await expect(prose(bob)).toContainText('Later');
    await button(alice, 'More ▾').click();
    await alice.getByLabel('Filter column').selectOption({ label: 'Later' });
    await expect(prose(alice).locator('tr:visible')).toHaveCount(2);
    await expect(prose(bob).locator('tr:visible')).toHaveCount(3);
    await button(alice, 'Save for everyone').click();
    await expect(prose(bob).locator('tr:visible')).toHaveCount(2);
    await button(alice, 'Page options').click();
    await button(alice, 'Version history').click();
    await button(alice, 'Save version now').click();
    await expect(alice.locator('aside .version').first()).toContainText('Quarterly roadmap');
    await bob.reload();
    await expect(prose(bob).locator('tr:visible')).toHaveCount(2);
    await button(bob, 'Page options').click();
    await button(bob, 'Version history').click();
    await bob.locator('aside .version').first().click();
    await expect(bob.locator('aside pre')).toContainText('Discuss timelines');
  } finally {
    await alice.close();
    await bob.close();
  }
});
