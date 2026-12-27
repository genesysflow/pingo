// Dependencies, subtasks, several assignees and due dates in demo mode. The seed has FW-10 waiting for FW-1 and
// FW-9, and FW-7 (done) and FW-13 as subtasks of FW-1, all on the Design board.
import { expect, test, type Page } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  page.on('pageerror', (e) => {
    throw e;
  });
  await page.addInitScript(() => {
    localStorage.setItem('pingo-theme', 'light');
    localStorage.setItem('pingo-sound-checked', '1');
  });
  await page.goto('/s/fieldwork/b/b-design');
});
const card = (page: Page, key: string) =>
  page
    .getByRole('region', { name: 'Board', exact: true })
    .getByRole('button', { name: new RegExp(`^${key} `) });
const panel = (page: Page, key: string) => page.getByRole('complementary', { name: `Task ${key}` });

test('a card shows it is blocked until the tasks it waits for close', async ({ page }) => {
  await expect(card(page, 'FW-10')).toContainText('Blocked');
  // Moving it on is allowed, and says so.
  await card(page, 'FW-10').focus();
  await page.keyboard.press('Alt+ArrowRight');
  await expect(page.getByRole('status').filter({ hasText: 'still waiting for 2 open tasks' })).toBeVisible();
  await page.getByRole('button', { name: 'Undo', exact: true }).click();

  await card(page, 'FW-10').click();
  const demo = panel(page, 'FW-10');
  const waits = demo.getByRole('list', { name: 'Blocked by' });
  await expect(waits.getByRole('listitem')).toHaveCount(2);
  await expect(demo.getByText('2 open')).toBeVisible();
  // Follow a blocker, close it, come back through its "Blocks".
  await waits.getByRole('button', { name: /^FW-9/ }).click();
  await panel(page, 'FW-9').getByRole('combobox', { name: 'Status' }).selectOption({ label: 'Done' });
  await panel(page, 'FW-9')
    .getByRole('list', { name: 'Blocks' })
    .getByRole('button', { name: /^FW-10/ })
    .click();
  await expect(demo.getByText('1 open')).toBeVisible();
  // Dropping the other one clears the card.
  await waits.getByRole('listitem').filter({ hasText: 'FW-1' }).first().hover();
  await waits.getByRole('button', { name: 'Remove FW-1', exact: true }).click();
  await expect(card(page, 'FW-10')).not.toContainText('Blocked');
  await expect(demo.getByRole('region', { name: 'Activity' })).toContainText('stopped it waiting for');
});

test('adding a dependency from either side, by keyboard, and refusing a loop', async ({ page }) => {
  await card(page, 'FW-2').click();
  const chair = panel(page, 'FW-2');
  await chair.getByRole('button', { name: 'Add a task this one waits for' }).click();
  const find = chair.getByRole('combobox', { name: 'Add a task this one waits for' });
  await expect(find).toBeFocused();
  await find.fill('soft');
  // Itself and nothing unrelated; arrows and Enter pick.
  await expect(chair.getByRole('option', { name: /FW-1 / })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(chair.getByRole('list', { name: 'Blocked by' })).toContainText('Softer palette');
  await expect(card(page, 'FW-2')).toContainText('Blocked');
  await expect(chair.getByRole('region', { name: 'Activity' })).toContainText('made it wait for FW-1');

  // The palette can't wait for it in turn.
  await chair.getByRole('button', { name: 'Add a task that waits for this one' }).click();
  await chair.getByRole('combobox', { name: 'Add a task that waits for this one' }).fill('FW-1');
  await chair.getByRole('option', { name: /^FW-1 / }).click();
  await expect(chair.getByRole('alert')).toContainText('waiting for each other');
  // But another one can. Escape closes the picker, not the peek.
  await chair.getByRole('button', { name: 'Add a task that waits for this one' }).click();
  await chair.getByRole('combobox', { name: 'Add a task that waits for this one' }).fill('FW-11');
  await chair.getByRole('option', { name: /^FW-11 / }).click();
  await expect(card(page, 'FW-11')).toContainText('Blocked');
  await chair.getByRole('button', { name: 'Add a task that waits for this one' }).click();
  await page.keyboard.press('Escape');
  await expect(chair.getByRole('combobox', { name: 'Add a task that waits for this one' })).toHaveCount(0);
  await expect(chair).toBeVisible();
});

test('subtasks: progress on the parent, add in a row, and the way back up', async ({ page }) => {
  await expect(card(page, 'FW-1')).toContainText('1/2');
  await expect(card(page, 'FW-13')).toContainText('↳ FW-1');
  await card(page, 'FW-1').click();
  const palette = panel(page, 'FW-1');
  const add = palette.getByRole('textbox', { name: 'New subtask' });
  await add.fill('Try it on the inbox');
  await add.press('Enter');
  await add.fill('And on search');
  await add.press('Enter');
  const list = palette.getByRole('region', { name: 'Subtasks' });
  await expect(list.getByRole('listitem')).toHaveCount(4);
  await expect(card(page, 'FW-1')).toContainText('1/4');
  await list.getByRole('button', { name: /And on search/ }).click();
  const child = page.getByRole('complementary', { name: /^Task FW-/ });
  await expect(child.getByRole('textbox', { name: 'Task title' })).toHaveValue('And on search');
  await child.getByRole('combobox', { name: 'Status' }).selectOption({ label: 'Done' });
  await expect(card(page, 'FW-1')).toContainText('2/4');
  await child.getByRole('button', { name: /^Subtask of FW-1 / }).click();
  await expect(palette).toBeVisible();
});

test('several assignees, and due dates on cards', async ({ page }) => {
  await card(page, 'FW-2').click();
  const chair = panel(page, 'FW-2');
  await chair.getByRole('combobox', { name: 'Add another assignee' }).selectOption({ label: 'Sofia Reyes' });
  await expect(chair.getByRole('button', { name: 'Unassign Sofia Reyes' })).toBeVisible();
  await expect(card(page, 'FW-2').locator('.people').locator('> *')).toHaveCount(2);
  await chair.getByRole('button', { name: 'Unassign Sofia Reyes' }).click();
  await expect(card(page, 'FW-2').locator('.people').locator('> *')).toHaveCount(1);

  const day = (offset: number) => {
    const d = new Date(Date.now() + offset * 86_400_000);
    return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
  };
  const due = chair.getByRole('textbox', { name: 'Due date' }).or(chair.getByLabel('Due date'));
  await due.fill(day(-2));
  await expect(card(page, 'FW-2').getByTitle('Overdue')).toBeVisible();
  await due.fill(day(3));
  await expect(card(page, 'FW-2').getByTitle('Due', { exact: true })).toBeVisible();
});
