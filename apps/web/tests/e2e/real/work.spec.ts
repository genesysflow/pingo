import { test, expect, type Locator, type Page } from '@playwright/test';
import { signup, createSpace, invite, accept, send } from './helpers';

async function dragTo(page: Page, card: Locator, column: Locator) {
  const from = (await card.boundingBox())!;
  const to = (await column.boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 10, from.y + from.height / 2 + 10, { steps: 3 });
  await page.mouse.move(to.x + to.width / 2, to.y + 60, { steps: 12 });
  await page.mouse.up();
}

test('boards and tasks on the real server: create, drag, task from a message, chip, comment, My work', async ({
  browser,
}) => {
  const contexts = await Promise.all([browser.newContext(), browser.newContext()]);
  const [alice, bob] = await Promise.all(contexts.map((context) => context.newPage()));
  const errors: string[] = [];
  for (const page of [alice, bob]) page.on('pageerror', (error) => errors.push(error.message));
  try {
    await signup(alice, 'WorkAlice');
    await signup(bob, 'WorkBob');
    await createSpace(alice);
    await accept(bob, await invite(alice));

    // A board homed in #general: three default columns, quick add, drag with undo.
    await alice.getByRole('tab', { name: 'Board' }).click();
    await alice.getByRole('button', { name: 'Create a board' }).click();
    const board = alice.getByRole('region', { name: 'Board', exact: true });
    await expect(alice.getByRole('textbox', { name: 'Board name' })).toHaveValue('general');
    const todo = board.getByRole('region', { name: 'To do' }),
      doing = board.getByRole('region', { name: 'In progress' });
    await todo.getByRole('button', { name: 'Add task' }).click();
    await alice.keyboard.type('Draft the launch post');
    await alice.keyboard.press('Enter');
    await alice.keyboard.press('Escape');
    const card = board.getByRole('button', { name: /^[A-Z0-9]+-1 Draft the launch post/ });
    await expect(todo.getByRole('button', { name: /-1 Draft/ })).toBeVisible();
    await dragTo(alice, card, doing);
    await expect(doing.getByRole('button', { name: /-1 Draft/ })).toBeVisible();
    await alice.reload();
    await expect(doing.getByRole('button', { name: /-1 Draft/ })).toBeVisible();

    // Bob sees the same board live, through the room's Board tab.
    await bob.getByRole('tab', { name: 'Board' }).click();
    await expect(
      bob.getByRole('region', { name: 'In progress' }).getByRole('button', { name: /-1 Draft/ }),
    ).toBeVisible();

    // Create a task from Bob's message: it lands on #general's board and the message shows a chip.
    await bob.getByRole('tab', { name: 'Chat' }).click();
    await send(bob, 'We should add screenshots. The old ones are stale.');
    const message = alice.getByRole('article').filter({ hasText: 'We should add screenshots' });
    await alice.getByRole('tab', { name: 'Chat' }).click();
    await message.hover();
    await message.getByRole('button', { name: 'Create task', exact: true }).click();
    const panel = alice.getByRole('complementary', { name: /^Task [A-Z0-9]+-2$/ });
    await expect(panel.getByRole('textbox', { name: 'Task title' })).toHaveValue(
      'We should add screenshots.',
    );
    await expect(message.locator('.work-chip')).toContainText('-2');
    await expect(
      bob.getByRole('article').filter({ hasText: 'We should add screenshots' }).locator('.work-chip'),
    ).toContainText('We should add screenshots.');

    // Assign Bob and comment: the comment reaches Bob's inbox, and the task shows in his My work.
    await panel.getByRole('combobox', { name: 'Assignee' }).selectOption({ label: 'WorkBob' });
    await panel.getByRole('button', { name: 'Write a comment…' }).click();
    const comment = panel.getByRole('textbox', { name: /discussion$/ });
    await expect(comment).toBeFocused();
    await comment.fill('Can you take this one?');
    await comment.press('Enter');
    await expect(panel.getByRole('article').filter({ hasText: 'Can you take this one?' })).toBeVisible();
    // The sidebar badge counts it before Bob even looks.
    await expect(bob.getByRole('button', { name: 'My work' })).toHaveAccessibleDescription('1 open task');
    await bob.getByRole('button', { name: 'My work' }).click();
    await expect(bob.getByRole('button', { name: /-2 We should add screenshots/ })).toBeVisible();
    await bob.getByRole('button', { name: 'Inbox', exact: true }).first().click();
    await expect(bob.locator('.inbox-card').filter({ hasText: 'Can you take this one?' })).toBeVisible();
    // Being assigned is a notice of its own, beside the comment, and the badge counts both.
    const assigned = bob.locator('.inbox-card.notice').filter({ hasText: 'WorkAlice assigned you' });
    await expect(assigned).toContainText('We should add screenshots.');
    await expect(bob.getByRole('tab', { name: /^All/ })).toContainText('2');
    await bob.getByRole('tab', { name: 'Work' }).click();
    await assigned.getByRole('button', { name: 'Done' }).click();
    await expect(assigned).toHaveCount(0);
    await bob.getByRole('tab', { name: /^All/ }).click();
    await bob
      .locator('.inbox-card')
      .filter({ hasText: 'Can you take this one?' })
      .getByRole('button', { name: 'Open task' })
      .click();
    await expect(
      bob.getByRole('complementary', { name: /^Task [A-Z0-9]+-2$/ }).getByRole('article'),
    ).toContainText('Can you take this one?');
    // Seeing the comment in the peek clears it from the inbox, as reading a thread does.
    await expect(bob.getByRole('button', { name: 'Inbox', exact: true }).locator('.count')).toHaveCount(0);
    // `/task` and `#` against the real search; a link chip opens the peek.
    await alice.getByRole('button', { name: 'Close task' }).click();
    const input = alice.getByRole('textbox', { name: 'Message general', exact: true });
    await input.fill('/task Ship the screenshots');
    await input.press('Enter');
    await expect(
      alice
        .getByRole('article')
        .filter({ hasText: /^.*Created [A-Z0-9]+-3/ })
        .locator('.work-chip'),
    ).toContainText('Ship the screenshots');
    await input.fill('Before that, #screen');
    await expect(alice.getByRole('listbox', { name: 'Suggestions' })).toContainText(
      'We should add screenshots.',
    );
    await alice.getByRole('option', { name: /We should add screenshots/ }).click();
    await input.press('Enter');
    const linked = alice.getByRole('article').filter({ hasText: 'Before that' });
    await expect(linked.locator('.work-chip')).toContainText('We should add screenshots.');

    // Work URLs have no room in them: a reload stays on the board, My work, or the task.
    const space = new URL(alice.url()).pathname.split('/')[2];
    const key = (await linked.locator('.work-chip-key').textContent())!.trim();
    await alice
      .getByRole('navigation', { name: 'Boards' })
      .getByRole('button', { name: /general/ })
      .click();
    await expect(alice).toHaveURL(new RegExp(`/s/${space}/b/`));
    await alice.reload();
    await expect(alice.getByRole('region', { name: 'Board', exact: true })).toBeVisible();
    await expect(alice).toHaveURL(new RegExp(`/s/${space}/b/`));
    await alice.goto(`/s/${space}/my-work`);
    await expect(alice.getByRole('heading', { name: 'My work', level: 1 })).toBeVisible();
    await expect(alice).toHaveURL(new RegExp(`/s/${space}/my-work$`));
    await alice.goto(`/s/${space}/t/${key}`);
    await expect(
      alice.getByRole('complementary', { name: `Task ${key}` }).getByRole('textbox', { name: 'Task title' }),
    ).toHaveValue('We should add screenshots.');
    await expect(alice).toHaveURL(new RegExp(`/t/${key}$`));

    // The palette finds tasks; Members shows what someone is working on (tasks in a doing column).
    await alice.getByRole('button', { name: 'Close task' }).click();
    await alice.keyboard.press('Control+k');
    await alice.getByRole('combobox').fill('launch post');
    await alice.getByRole('option', { name: /-1 Draft the launch post/ }).click();
    const first = alice.getByRole('complementary', { name: /^Task [A-Z0-9]+-1$/ });
    await first.getByRole('combobox', { name: 'Assignee' }).selectOption({ label: 'WorkAlice' });
    await alice.getByRole('button', { name: 'Close task' }).click();
    await bob.getByRole('button', { name: 'Show members' }).click();
    await bob.getByRole('button', { name: 'What WorkAlice is working on' }).click();
    await expect(bob.getByRole('group', { name: 'WorkAlice is working on' })).toContainText(
      'Draft the launch post',
    );
    expect(errors).toEqual([]);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
});
