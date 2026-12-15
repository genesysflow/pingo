// W0 clickable prototype: the five journeys from docs/WORK_PLAN.md §8, end to end on the mock backend.
import { expect, test, type Locator, type Page } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('pingo-theme', 'light');
    localStorage.setItem('pingo-sound-checked', '1');
  });
});

async function dragTo(page: Page, card: Locator, column: Locator) {
  const from = (await card.boundingBox())!;
  const to = (await column.boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 10, from.y + from.height / 2 + 10, { steps: 3 });
  await page.mouse.move(to.x + to.width / 2, to.y + 60, { steps: 12 });
  await page.mouse.up();
}

test('five work journeys: message → task, drag, peek + comment, page embed, meeting notes', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'design-studio', exact: true })).toBeVisible();

  // 1. Message → task: one click, the title comes from the message, the message gets a chip back.
  const message = page.getByRole('article').filter({ hasText: 'The tiny interactions are everything' });
  await message.hover();
  await message.getByRole('button', { name: 'Create task', exact: true }).click();
  const panel = page.getByRole('complementary', { name: 'Task FW-14' });
  await expect(panel).toBeVisible();
  const title = panel.getByRole('textbox', { name: 'Task title' });
  await expect(title).toHaveValue('The tiny interactions are everything.');
  await expect(title).toBeFocused();
  await title.fill('Make calls feel like pulling up a chair');
  await title.press('Enter');
  await expect(message.locator('.work-chip')).toContainText('FW-14');
  await expect(message.locator('.work-chip')).toContainText('Make calls feel like pulling up a chair');
  await expect(panel.getByRole('region', { name: 'Referenced in' })).toContainText('in #design-studio');

  // 2. Board drag: the card lands in Doing, with an undo toast; undo puts it back.
  await page.getByRole('tab', { name: 'Board' }).click();
  const board = page.getByRole('region', { name: 'Board' });
  const todo = board.getByRole('region', { name: 'To do' }),
    doing = board.getByRole('region', { name: 'Doing' }),
    done = board.getByRole('region', { name: 'Done' });
  const card = board.getByRole('button', { name: /^FW-14 / });
  await expect(todo.getByRole('button', { name: /^FW-14 / })).toBeVisible();
  await dragTo(page, card, doing);
  await expect(doing.getByRole('button', { name: /^FW-14 / })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Moved FW-14 to Doing' })).toBeVisible();
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(todo.getByRole('button', { name: /^FW-14 / })).toBeVisible();
  await card.focus();
  await page.keyboard.press('Alt+ArrowRight');
  await expect(doing.getByRole('button', { name: /^FW-14 / })).toBeVisible();

  // 3. Peek and comment: the board stays put, comments are an ordinary Pingo room.
  await card.click();
  await expect(panel).toBeVisible();
  await expect(board).toBeVisible();
  const comment = panel.getByRole('textbox', { name: 'Message FW-14 discussion' });
  await comment.fill('Sofia, can you pair on this Friday?');
  await comment.press('Enter');
  await expect(panel.getByRole('article').filter({ hasText: 'can you pair on this Friday' })).toBeVisible();
  await expect(doing.getByRole('button', { name: /^FW-14 / })).toContainText('1');
  await panel.getByRole('combobox', { name: 'Assignee' }).selectOption('sofia');
  await panel.getByRole('button', { name: 'Close task' }).click();
  await expect(panel).toHaveCount(0);

  // 4. New page with a task embed: `#` opens the picker, the chip follows the board live.
  await page.getByRole('tab', { name: 'Docs' }).click();
  await page.getByRole('main').getByRole('button', { name: 'New page' }).click();
  const pageTitle = page.getByRole('textbox', { name: 'Page title' });
  await expect(pageTitle).toBeFocused();
  await pageTitle.fill('Call polish plan');
  await pageTitle.press('Enter');
  const prose = page.getByRole('textbox', { name: 'Page content' });
  await expect(prose).toBeFocused();
  await page.keyboard.type('First up ');
  await page.keyboard.type('#');
  const picker = page.getByRole('dialog', { name: 'Embed a task' });
  await expect(picker).toBeVisible();
  await page.keyboard.type('FW-14');
  await page.keyboard.press('Enter');
  const chip = prose.locator('.task-chip');
  await expect(chip).toContainText('FW-14');
  await expect(chip).toContainText('Doing');
  await expect(page.getByRole('complementary', { name: 'Page links' })).toContainText('FW-14');
  await expect(page.getByRole('navigation', { name: 'Docs' })).toContainText('Call polish plan');
  await page.getByRole('tab', { name: 'Board' }).click();
  await board.getByRole('button', { name: /^FW-14 / }).focus();
  await page.keyboard.press('Alt+ArrowRight');
  await page.keyboard.press('Alt+ArrowRight');
  await expect(done.getByRole('button', { name: /^FW-14 / })).toBeVisible();
  await page
    .getByRole('navigation', { name: 'Docs' })
    .getByRole('button', { name: 'Call polish plan' })
    .click();
  await expect(prose.locator('.task-chip')).toContainText('Done');
  await expect(prose).toContainText('First up');
  await prose.locator('.task-chip').click();
  await expect(panel.getByRole('region', { name: 'Referenced in' })).toContainText('Call polish plan');
  await panel.getByRole('button', { name: 'Close task' }).click();

  // 5. Meeting notes from a call: a dated page with attendees, and a chip in the room's chat.
  await page.getByRole('tab', { name: 'Chat' }).click();
  await page.locator('.room-call-banner').getByRole('button', { name: 'Join', exact: true }).click();
  await expect(page.locator('.stage-tile').first()).toBeVisible();
  await page.getByRole('button', { name: 'Meeting notes' }).click();
  await expect(pageTitle).toHaveValue(/^Meeting notes · /);
  await expect(prose).toContainText('Attendees: Alex Morgan, Maya Chen');
  await expect(page.getByRole('region', { name: 'Call controls' })).toBeVisible();
  await page.keyboard.press('Control+End');
  await page.getByRole('tab', { name: 'Chat' }).click();
  const notesMessage = page.getByRole('article').filter({ hasText: 'Started meeting notes' });
  await expect(notesMessage.locator('.work-chip')).toContainText('Meeting notes');
  await notesMessage.locator('.work-chip').click();
  await expect(pageTitle).toHaveValue(/^Meeting notes · /);
  // The pill's button reopens the same page instead of making a second one.
  await page
    .getByRole('region', { name: 'Call controls' })
    .getByRole('button', { name: 'Meeting notes' })
    .click();
  await expect(
    page.getByRole('navigation', { name: 'Docs' }).getByRole('button', { name: /notes/ }),
  ).toHaveCount(1);
  expect(errors).toEqual([]);
});

test('the room Board tab shows only that room, and Work shows the whole space', async ({ page }) => {
  await page.goto('/s/fieldwork/r/build/board');
  const board = page.getByRole('region', { name: 'Board' });
  await expect(board.getByRole('button', { name: /^FW-8 / })).toBeVisible();
  await expect(board.getByRole('button', { name: /^FW-1 / })).toHaveCount(0);
  await page.getByRole('button', { name: 'Work', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Work', exact: true })).toBeVisible();
  await expect(board.getByRole('button', { name: /^FW-1 / })).toBeVisible();
  await expect(board.getByRole('button', { name: /^FW-8 / })).toBeVisible();
  const backlog = board.getByRole('region', { name: 'Backlog' });
  await backlog.getByRole('button', { name: 'Add task' }).click();
  await page.keyboard.type('Write the hallway test script');
  await page.keyboard.press('Enter');
  await expect(backlog.getByRole('button', { name: /Write the hallway test script/ })).toBeVisible();
});
