import { test, expect, type Page } from '@playwright/test';
import { signup, createSpace, invite, accept } from './helpers';

test('dependencies and subtasks on the real server: blocked live for both, unblocked in the inbox', async ({
  browser,
}) => {
  const contexts = await Promise.all([browser.newContext(), browser.newContext()]);
  const [alice, bob] = await Promise.all(contexts.map((context) => context.newPage()));
  const errors: string[] = [];
  for (const page of [alice, bob]) page.on('pageerror', (error) => errors.push(error.message));
  try {
    await signup(alice, 'DepsAlice');
    await signup(bob, 'DepsBob');
    await createSpace(alice);
    await accept(bob, await invite(alice));
    await alice.getByRole('tab', { name: 'Board' }).click();
    await alice.getByRole('button', { name: 'Create a board' }).click();
    const card = (page: Page, title: string) =>
      page
        .getByRole('region', { name: 'Board', exact: true })
        .getByRole('button', { name: new RegExp(`^[A-Z0-9]+-\\d+ ${title}`) });
    const todo = alice.getByRole('region', { name: 'To do' });
    await todo.getByRole('button', { name: 'Add task' }).click();
    for (const title of ['Ship it', 'Build it']) {
      await alice.keyboard.type(title);
      await alice.keyboard.press('Enter');
      await expect(card(alice, title)).toBeVisible();
    }
    await alice.keyboard.press('Escape');
    await bob.getByRole('tab', { name: 'Board' }).click();

    // Bob's task waits for another one; the badge shows for both.
    await card(alice, 'Ship it').click();
    const panel = alice.getByRole('complementary', { name: /^Task / });
    await panel.getByRole('combobox', { name: 'Assignee', exact: true }).selectOption({ label: 'DepsBob' });
    await panel.getByRole('button', { name: 'Add a task this one waits for' }).click();
    await panel.getByRole('combobox', { name: 'Add a task this one waits for' }).fill('build');
    await panel.getByRole('option', { name: /Build it/ }).click();
    await expect(panel.getByRole('list', { name: 'Blocked by' })).toContainText('Build it');
    await expect(card(alice, 'Ship it')).toContainText('Blocked');
    await expect(card(bob, 'Ship it')).toContainText('Blocked');

    // Subtasks land on the board and count on the parent.
    await panel.getByRole('button', { name: 'Add a subtask' }).click();
    const add = panel.getByRole('textbox', { name: 'New subtask' });
    await expect(add).toBeFocused();
    await add.fill('Write the notes');
    await add.press('Enter');
    await expect(card(bob, 'Ship it')).toContainText('0/1');
    await expect(card(bob, 'Write the notes')).toContainText('↳');

    // The other way round is refused, in words.
    await panel.getByRole('button', { name: /Build it/ }).click();
    await expect(panel.getByRole('textbox', { name: 'Task title' })).toHaveValue('Build it');
    await expect(panel.getByRole('list', { name: 'Blocks' })).toContainText('Ship it');
    await panel.getByRole('button', { name: 'Add a task this one waits for' }).click();
    await panel.getByRole('combobox', { name: 'Add a task this one waits for' }).fill('ship');
    await panel.getByRole('option', { name: /Ship it/ }).click();
    await expect(panel.getByRole('alert')).toContainText('waiting for each other');

    // Closing it frees Bob's task, and tells Bob.
    await panel.getByRole('combobox', { name: 'Status' }).selectOption({ label: 'Done' });
    await expect(card(bob, 'Ship it')).not.toContainText('Blocked');
    await bob.getByRole('button', { name: 'Inbox', exact: true }).first().click();
    const news = bob.locator('.inbox-card.notice').filter({ hasText: 'is no longer blocked' });
    await expect(news).toContainText('Ship it');
    await news.getByRole('button', { name: 'Open task' }).click();
    await expect(bob.getByRole('textbox', { name: 'Task title' })).toHaveValue('Ship it');
    expect(errors).toEqual([]);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
});
