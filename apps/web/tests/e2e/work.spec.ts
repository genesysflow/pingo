// Work journeys, multiple boards and Notion-style docs, end to end on the mock
// backend. Boards and tasks go through the same API calls as the real server; docs are the W0 prototype.
import { expect, test, type Locator, type Page } from '@playwright/test';
import { strToU8, zipSync } from 'fflate';
import { outlineExport, tinyPng } from './outline-fixture';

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
const docsNav = (page: Page) => page.getByRole('navigation', { name: 'Docs' });
const prose = (page: Page) => page.getByRole('textbox', { name: 'Page content' });
/** Opens the block menu for a block by hovering it, as a mouse user would. */
async function blockMenu(page: Page, block: Locator) {
  await block.hover();
  await page.getByRole('button', { name: 'Block menu' }).click();
  return page.getByRole('menu', { name: 'Block options' });
}

test('five work journeys: message → task, drag, peek + comment, page embed, meeting notes', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'design-studio', exact: true })).toBeVisible();

  // 1. Message → task: lands on the room's board, the message gets a chip back.
  const message = page.getByRole('article').filter({ hasText: 'The tiny interactions are everything' });
  await message.hover();
  await message.getByRole('button', { name: 'Create task', exact: true }).click();
  const panel = page.getByRole('complementary', { name: 'Task FW-17' });
  await expect(panel).toBeVisible();
  const title = panel.getByRole('textbox', { name: 'Task title' });
  await expect(title).toHaveValue('The tiny interactions are everything.');
  await expect(title).toBeFocused();
  await expect(panel.getByRole('combobox', { name: 'Board' })).toHaveValue('b-design');
  await title.fill('Make calls feel like pulling up a chair');
  await title.press('Enter');
  await expect(message.locator('.work-chip')).toContainText('FW-17');
  await expect(message.locator('.work-chip')).toContainText('Make calls feel like pulling up a chair');
  await expect(panel.getByRole('region', { name: 'Referenced in' })).toContainText('in #design-studio');

  // 2. Board drag: the card lands in Doing, with an undo toast; undo puts it back.
  await page.getByRole('tab', { name: 'Board' }).click();
  await expect(page.getByRole('tab', { name: '🎨 Design' })).toHaveAttribute('aria-selected', 'true');
  const board = page.getByRole('region', { name: 'Board', exact: true });
  const todo = board.getByRole('region', { name: 'To do' }),
    doing = board.getByRole('region', { name: 'Doing' }),
    done = board.getByRole('region', { name: 'Done' });
  const card = board.getByRole('button', { name: /^FW-17 / });
  await expect(todo.getByRole('button', { name: /^FW-17 / })).toBeVisible();
  await dragTo(page, card, doing);
  await expect(doing.getByRole('button', { name: /^FW-17 / })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Moved FW-17 to Doing' })).toBeVisible();
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(todo.getByRole('button', { name: /^FW-17 / })).toBeVisible();
  await card.focus();
  await page.keyboard.press('Alt+ArrowRight');
  await expect(doing.getByRole('button', { name: /^FW-17 / })).toBeVisible();

  // 3. Peek and comment: the board stays put, comments are an ordinary Pingo room.
  await card.click();
  await expect(panel).toBeVisible();
  await expect(board).toBeVisible();
  await panel.getByRole('button', { name: 'Write a comment…' }).click();
  const comment = panel.getByRole('textbox', { name: 'Message FW-17 discussion' });
  await expect(comment).toBeFocused();
  await comment.fill('Sofia, can you pair on this Friday?');
  await comment.press('Enter');
  await expect(panel.getByRole('article').filter({ hasText: 'can you pair on this Friday' })).toBeVisible();
  await expect(doing.getByRole('button', { name: /^FW-17 / })).toContainText('1');
  await panel.getByRole('combobox', { name: 'Assignee' }).selectOption('sofia');
  await panel.getByRole('button', { name: 'Close task' }).click();
  await expect(panel).toHaveCount(0);

  // 4. New page with a task embed: `#` opens the task menu in place, the chip follows the board live.
  await page.getByRole('tab', { name: 'Docs' }).click();
  await page.getByRole('main').getByRole('button', { name: 'New page' }).click();
  const pageTitle = page.getByRole('textbox', { name: 'Page title' });
  await expect(pageTitle).toBeFocused();
  await pageTitle.fill('Call polish plan');
  await pageTitle.press('Enter');
  await expect(prose(page)).toBeFocused();
  await page.keyboard.type('First up #FW-17');
  await expect(page.getByRole('listbox', { name: 'Tasks' })).toBeVisible();
  await page.keyboard.press('Enter');
  const chip = prose(page).locator('.task-chip');
  await expect(chip).toContainText('FW-17');
  await expect(chip).toContainText('Doing');
  await expect(docsNav(page).getByRole('button', { name: 'Call polish plan', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Board' }).click();
  await board.getByRole('button', { name: /^FW-17 / }).focus();
  await page.keyboard.press('Alt+ArrowRight');
  await page.keyboard.press('Alt+ArrowRight');
  await expect(done.getByRole('button', { name: /^FW-17 / })).toBeVisible();
  await docsNav(page).getByRole('button', { name: 'Call polish plan', exact: true }).click();
  await expect(prose(page).locator('.task-chip')).toContainText('Done');
  await expect(prose(page)).toContainText('First up');
  await prose(page).locator('.task-chip').click();
  await expect(panel.getByRole('region', { name: 'Referenced in' })).toContainText('Call polish plan');
  await panel.getByRole('button', { name: 'Close task' }).click();

  // 5. Meeting notes from a call: a dated page with attendees, and a link in the room's chat that opens it
  //    in place.
  await page.getByRole('tab', { name: 'Chat' }).click();
  await page.locator('.room-call-banner').getByRole('button', { name: 'Join', exact: true }).click();
  await expect(page.locator('.stage-tile').first()).toBeVisible();
  await page.getByRole('button', { name: 'Meeting notes' }).click();
  await expect(pageTitle).toHaveValue(/^Meeting notes · /);
  await expect(prose(page)).toContainText('Attendees: Alex Morgan, Maya Chen');
  await expect(page.getByRole('region', { name: 'Call controls' })).toBeVisible();
  await page.getByRole('tab', { name: 'Chat' }).click();
  const notesMessage = page.getByRole('article').filter({ hasText: 'Started meeting notes' });
  // The message carries a page chip too; the chip opens the page.
  await notesMessage.locator('.work-chip.page').click();
  await expect(pageTitle).toHaveValue(/^Meeting notes · /);
  // The pill's button reopens the same page instead of making a second one.
  await page
    .getByRole('region', { name: 'Call controls' })
    .getByRole('button', { name: 'Meeting notes' })
    .click();
  await expect(docsNav(page).getByRole('button', { name: /^Meeting notes/ })).toHaveCount(1);
  expect(errors).toEqual([]);
});

test('multiple boards: create, rename columns, home a board in a room, move tasks between boards', async ({
  page,
}) => {
  await page.goto('/s/fieldwork/r/build/board');
  const board = page.getByRole('region', { name: 'Board', exact: true });
  await expect(page.getByRole('textbox', { name: 'Board name' })).toHaveValue('Releases');
  await expect(board.getByRole('button', { name: /^FW-8 / })).toBeVisible();
  await expect(board.getByRole('button', { name: /^FW-1 / })).toHaveCount(0);

  // A new board from the sidebar: name it, shape its columns, add a card.
  await page.getByRole('button', { name: 'New board', exact: true }).click();
  const name = page.getByRole('textbox', { name: 'Board name' });
  await expect(name).toBeFocused();
  await name.fill('Launch plan');
  await name.press('Enter');
  await expect(page.getByRole('navigation', { name: 'Boards' })).toContainText('Launch plan');
  await board.getByRole('button', { name: 'In progress', exact: true }).click();
  await page.getByRole('textbox', { name: 'Column name' }).fill('Building');
  await page.keyboard.press('Enter');
  await expect(board.getByRole('region', { name: 'Building' })).toBeVisible();
  await board.getByRole('button', { name: 'Add column' }).click();
  await page.keyboard.type('Blocked');
  await page.keyboard.press('Enter');
  await expect(board.getByRole('region', { name: 'Blocked' })).toBeVisible();
  await board.getByRole('button', { name: 'Remove column Blocked' }).click();
  await expect(board.getByRole('region', { name: 'Blocked' })).toHaveCount(0);
  const todo = board.getByRole('region', { name: 'To do' });
  await todo.getByRole('button', { name: 'Add task' }).click();
  await page.keyboard.type('Write the launch post');
  await page.keyboard.press('Enter');
  await expect(todo.getByRole('button', { name: /^FW-17 Write the launch post/ })).toBeVisible();

  // Home it in #design-studio: the room's Board tab now switches between two boards.
  await page.getByRole('combobox', { name: 'Home room' }).selectOption({ label: '#design-studio' });
  await page.getByRole('button', { name: 'design-studio', exact: true }).click();
  await page.getByRole('tab', { name: 'Board' }).click();
  const switcher = page.getByRole('tablist', { name: 'Boards in this room' });
  await expect(switcher.getByRole('tab')).toHaveText(['🎨 Design', '📋 Launch plan']);
  await switcher.getByRole('tab', { name: '📋 Launch plan' }).click();
  await expect(board.getByRole('button', { name: /^FW-17 / })).toBeVisible();

  // Move the task to another board from its panel; the key stays the same.
  await board.getByRole('button', { name: /^FW-17 / }).click();
  await page.getByRole('combobox', { name: 'Board' }).selectOption('b-design');
  await expect(board.getByRole('button', { name: /^FW-17 / })).toHaveCount(0);
  await switcher.getByRole('tab', { name: '🎨 Design' }).click();
  await expect(
    board.getByRole('region', { name: 'To do' }).getByRole('button', { name: /^FW-17 / }),
  ).toBeVisible();
});

test('Notion-style docs: slash menu, toggles, block menu, task conversion, board embed, subpages, links', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/s/fieldwork/b/b-roadmap');
  await page.getByRole('button', { name: 'New page', exact: true }).click();
  await page.getByRole('textbox', { name: 'Page title' }).fill('Spec');
  await page.keyboard.press('Enter');
  const p = prose(page);
  await expect(p).toBeFocused();

  // `/` opens the block menu in place; the typed text filters it.
  await page.keyboard.type('/');
  await expect(page.getByRole('listbox', { name: 'Blocks' })).toBeVisible();
  await page.keyboard.type('h1');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Goals');
  await expect(p.locator('h1')).toHaveText('Goals');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/todo');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Ship boards');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Ship docs');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/toggle');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Open questions');
  await expect(p.locator('[data-type="details"] summary')).toHaveText('Open questions');

  // The block handle's menu turns a checklist into real tasks, kept as live chips.
  const menu = await blockMenu(page, p.locator('ul[data-type="taskList"]'));
  await menu.getByRole('menuitem', { name: 'Convert items to tasks' }).click();
  await expect(p.locator('ul[data-type="taskList"] .task-chip')).toHaveCount(2);
  await expect(p.locator('ul[data-type="taskList"] .task-chip').first()).toContainText('Ship boards');
  // …and moves blocks: the heading goes below the list.
  const moved = await blockMenu(page, p.locator('h1'));
  await moved.getByRole('menuitem', { name: 'Move down' }).click();
  await expect(p.locator('> *').nth(1)).toHaveText('Goals');

  // A live board inside the page.
  await p.locator('[data-type="details"] summary').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/roadmap');
  await page.keyboard.press('Enter');
  const embed = page.getByRole('region', { name: 'Board Roadmap' });
  await expect(embed).toBeVisible();
  await expect(embed.getByRole('button', { name: /^FW-14 / })).toBeVisible();

  // `[[` links another page, and that page lists this one under "Linked from".
  await page.keyboard.type('See [[Team');
  await expect(page.getByRole('listbox', { name: 'Pages' })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(p.locator('.page-chip')).toContainText('Team handbook');

  // `/page` makes a subpage and opens it; breadcrumbs and the tree show where it lives.
  await page.keyboard.type('/page');
  await page.keyboard.press('Enter');
  const childTitle = page.getByRole('textbox', { name: 'Page title' });
  await expect(childTitle).toHaveValue('');
  await childTitle.fill('Edge cases');
  const crumbs = page.getByRole('navigation', { name: 'Breadcrumbs' });
  await expect(crumbs).toContainText('Spec');
  await expect(docsNav(page).getByRole('button', { name: 'Edge cases', exact: true })).toBeVisible();
  await crumbs.getByRole('button', { name: /Spec/ }).click();
  await expect(p.locator('.page-chip').filter({ hasText: 'Edge cases' })).toBeVisible();
  await docsNav(page).getByRole('button', { name: 'Team handbook', exact: true }).click();
  await expect(page.getByLabel('Linked from')).toContainText('Spec');

  // A subpage from the tree shows up as a link block in its parent.
  await docsNav(page).getByRole('button', { name: 'Add a page inside Team handbook' }).click();
  await page.getByRole('textbox', { name: 'Page title' }).fill('Onboarding');
  await docsNav(page).getByRole('button', { name: 'Team handbook', exact: true }).click();
  await expect(p.locator('.page-chip').filter({ hasText: 'Onboarding' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('`#` and `# `: the task menu opens anywhere, headings and plain `#` still work', async ({ page }) => {
  await page.goto('/s/fieldwork/r/design/docs');
  await page.getByRole('main').getByRole('button', { name: 'New page' }).click();
  await page.getByRole('textbox', { name: 'Page title' }).fill('Hash checks');
  await page.keyboard.press('Enter');
  const p = prose(page);
  await expect(p).toBeFocused();
  await page.keyboard.type('#FW-2');
  await page.keyboard.press('Enter');
  await expect(p.locator('.task-chip')).toContainText('FW-2');
  await page.keyboard.press('Enter');
  await page.keyboard.type('# Goals');
  await expect(p.locator('h1')).toHaveText('Goals');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Issue #42');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox', { name: 'Tasks' })).toHaveCount(0);
  await page.keyboard.type(' is fixed');
  await expect(p).toContainText('Issue #42 is fixed');
  // A bare `#` then Enter is just a new line.
  await page.keyboard.press('Enter');
  await page.keyboard.type('Tag #');
  await page.keyboard.press('Enter');
  await page.keyboard.type('next line');
  // (The editor keeps a trailing empty paragraph, so look up the lines by text.)
  await expect(p.locator('p').filter({ hasText: 'Tag #' })).toHaveText('Tag #');
  await expect(p.locator('p').filter({ hasText: 'next line' })).toHaveText('next line');
  await expect(page.getByRole('listbox', { name: 'Tasks' })).toHaveCount(0);
});

test('meeting notes action items take `#`, Hop in starts a call on a task, Ctrl+Z undoes a move', async ({
  page,
}) => {
  await page.goto('/');
  await page.locator('.room-call-banner').getByRole('button', { name: 'Join', exact: true }).click();
  await page.getByRole('button', { name: 'Meeting notes' }).click();
  const p = prose(page);
  await p.locator('ul[data-type="taskList"] p').last().click();
  await page.keyboard.type('#FW-10');
  await page.keyboard.press('Enter');
  await expect(p.locator('ul[data-type="taskList"] .task-chip')).toContainText('FW-10');

  // Hop in while already in the room's call moves the call to the task's discussion.
  await page.getByRole('tab', { name: 'Board' }).click();
  const board = page.getByRole('region', { name: 'Board', exact: true });
  await board.getByRole('button', { name: /^FW-10 / }).click();
  await page.getByRole('button', { name: /Hop in/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: /^FW-10 · / })).toBeVisible();
  await page.getByRole('button', { name: 'Minimize call', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Call controls' })).toContainText('FW-10');
  await expect(board).toBeVisible();

  const card = board.getByRole('button', { name: /^FW-10 / });
  await card.focus();
  await page.keyboard.press('Alt+ArrowRight');
  await expect(
    board.getByRole('region', { name: 'Doing' }).getByRole('button', { name: /^FW-10 / }),
  ).toBeVisible();
  await page.keyboard.press('Control+z');
  await expect(
    board.getByRole('region', { name: 'To do' }).getByRole('button', { name: /^FW-10 / }),
  ).toBeVisible();
});

test('a reload resets the prototype to its seed (hallway testers start fresh)', async ({ page }) => {
  await page.goto('/s/fieldwork/b/b-roadmap');
  const later = page.getByRole('region', { name: 'Later' });
  await later.getByRole('button', { name: 'Add task' }).click();
  await page.keyboard.type('Temporary task');
  await page.keyboard.press('Enter');
  await expect(later.getByRole('button', { name: /^FW-17 Temporary task/ })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('region', { name: 'Board', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^FW-17 / })).toHaveCount(0);
});

test('`/task` creates a task from the composer, `#` links one, and link clicks open the peek', async ({
  page,
}) => {
  await page.goto('/');
  const input = page.getByRole('textbox', { name: 'Message design-studio' });
  await input.fill('/task Write the changelog');
  await input.press('Enter');
  const created = page.getByRole('article').filter({ hasText: 'Created FW-17' });
  await expect(created.locator('.work-chip')).toContainText('Write the changelog');
  await expect(created.locator('.work-chip')).toContainText('To do');

  await input.fill('Blocked on #FW-1');
  await expect(page.getByRole('listbox', { name: 'Suggestions' })).toContainText('FW-1 Softer palette');
  await input.press('Enter');
  await expect(input).toHaveValue('Blocked on [FW-1](/s/fieldwork/t/FW-1) ');
  await input.press('Enter');
  const linked = page.getByRole('article').filter({ hasText: 'Blocked on' });
  await expect(linked.locator('.work-chip')).toContainText('Softer palette for empty states');
  await linked.getByRole('link', { name: 'FW-1' }).click();
  await expect(page.getByRole('complementary', { name: 'Task FW-1' })).toBeVisible();
  await expect(page).not.toHaveURL(/\/t\/FW-1/);
  await page.keyboard.press('Escape');

  // `[[` links a page, spaces and all, and the message gets a page chip.
  await input.fill('See [[release check');
  await expect(page.getByRole('listbox', { name: 'Suggestions' })).toContainText('Release checklist');
  await input.press('Enter');
  await expect(input).toHaveValue('See [Release checklist](/s/fieldwork/p/p-release) ');
  await input.press('Enter');
  const seen = page.getByRole('article').filter({ hasText: 'See Release checklist' });
  await expect(seen.locator('.work-chip.page')).toContainText('Release checklist');

  // A shared task URL opens the same peek.
  await page.goto('/s/fieldwork/t/FW-3');
  await expect(
    page.getByRole('complementary', { name: 'Task FW-3' }).getByRole('textbox', { name: 'Task title' }),
  ).toHaveValue('Connection indicator copy: Great, OK, Poor');
});

test('multi-select: Ctrl-click or `x`, then move, prioritise or archive together, with one undo', async ({
  page,
}) => {
  await page.goto('/s/fieldwork/b/b-design');
  const board = page.getByRole('region', { name: 'Board', exact: true });
  const col = (name: string) => board.getByRole('region', { name, exact: true });
  const card = (key: string) => board.getByRole('button', { name: new RegExp(`^${key} `) });
  await expect(col('Doing').getByRole('button', { name: /^FW-1 / })).toBeVisible();
  await card('FW-1').click({ modifiers: ['Control'] });
  await card('FW-6').click({ modifiers: ['Shift'] });
  await expect(page.getByRole('complementary', { name: /^Task / })).toHaveCount(0);
  const bar = page.getByRole('toolbar', { name: 'Selected tasks' });
  await expect(bar).toContainText('2 selected');
  await bar.getByRole('combobox', { name: 'Move selected to' }).selectOption({ label: 'Done' });
  await expect(col('Done').getByRole('button', { name: /^FW-(1|6) / })).toHaveCount(2);
  await expect(bar).toHaveCount(0);
  await page.getByRole('status').getByRole('button', { name: 'Undo' }).click();
  await expect(col('Doing').getByRole('button', { name: /^FW-(1|6) / })).toHaveCount(2);

  // Keyboard: `x` selects the focused card; archive both, then undo brings them back.
  await card('FW-2').focus();
  await page.keyboard.press('x');
  await card('FW-10').focus();
  await page.keyboard.press('x');
  await expect(card('FW-10')).toHaveAccessibleName(/, selected$/);
  await bar.getByRole('combobox', { name: 'Set priority of selected' }).selectOption('urgent');
  await expect(card('FW-2')).toContainText('Urgent');
  await expect(card('FW-10')).toContainText('Urgent');
  await card('FW-2').click({ modifiers: ['Control'] });
  await card('FW-10').click({ modifiers: ['Control'] });
  await bar.getByRole('button', { name: 'Archive' }).click();
  await expect(card('FW-2')).toHaveCount(0);
  await expect(card('FW-10')).toHaveCount(0);
  await page.keyboard.press('Control+z');
  await expect(card('FW-2')).toBeVisible();
  await expect(card('FW-10')).toBeVisible();
});

test('views: saved tabs, List layout grouped and filtered, save and remove a view', async ({ page }) => {
  await page.goto('/s/fieldwork/b/b-design');
  const board = page.getByRole('region', { name: 'Board', exact: true });
  const tabs = page.getByRole('tablist', { name: 'Views' });
  await expect(board.getByRole('button', { name: /^FW-1 / })).toBeVisible();
  // A shared "My tasks" view keeps the board layout and shows only the viewer's cards.
  await tabs.getByRole('tab', { name: 'My tasks' }).click();
  await expect(board.getByRole('button', { name: /^FW-10 / })).toBeVisible();
  await expect(board.getByRole('button', { name: /^FW-1 / })).toHaveCount(0);
  // A personal list grouped by assignee, high priority and up.
  await tabs.getByRole('tab', { name: 'Urgent list' }).click();
  await expect(
    board.getByRole('region', { name: 'Maya Chen' }).getByRole('button', { name: /^FW-2 / }),
  ).toBeVisible();
  await expect(board.getByRole('button', { name: /^FW-1 / })).toHaveCount(0);

  // From "All tasks": List, filter by assignee, change a status inline, save it as a view.
  await tabs.getByRole('tab', { name: 'All tasks' }).click();
  await page.getByRole('group', { name: 'Layout' }).getByRole('button', { name: 'List' }).click();
  await page.getByRole('combobox', { name: 'Filter by assignee' }).selectOption({ label: 'Sofia Reyes' });
  await expect(board.getByRole('button', { name: /^FW-(1|9) / })).toHaveCount(2);
  await expect(board.getByRole('button', { name: /^FW-2 / })).toHaveCount(0);
  await board.getByRole('combobox', { name: 'Status of FW-1' }).selectOption({ label: 'Done' });
  await expect(page.getByRole('status')).toContainText('Moved FW-1 to Done');
  await expect(
    board.getByRole('region', { name: 'Done' }).getByRole('button', { name: /^FW-1 / }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Save as view' }).click();
  await page.getByRole('textbox', { name: 'View name' }).fill("Sofia's");
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(tabs.getByRole('tab', { name: "Sofia's" })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('button', { name: 'Save as view' })).toHaveCount(0);
  await tabs.getByRole('button', { name: "Remove view Sofia's" }).click();
  await expect(tabs.getByRole('tab', { name: "Sofia's" })).toHaveCount(0);
  await expect(tabs.getByRole('tab', { name: 'All tasks' })).toHaveAttribute('aria-selected', 'true');
  await expect(board.getByRole('button', { name: /^FW-2 / })).toBeVisible();
});

test('keyboard: C adds a task to the intake column, S/A/P/D/L jump to the peek fields', async ({ page }) => {
  await page.goto('/s/fieldwork/b/b-roadmap');
  const board = page.getByRole('region', { name: 'Board', exact: true });
  await expect(board.getByRole('button', { name: /^FW-5 / })).toBeVisible();
  await page.keyboard.press('c');
  await expect(page.getByRole('textbox', { name: 'New task in Next' })).toBeFocused();
  await page.keyboard.type('Write the roadmap post');
  await page.keyboard.press('Enter');
  const card = board
    .getByRole('region', { name: 'Next' })
    .getByRole('button', { name: /^FW-17 Write the roadmap post/ });
  await expect(card).toBeVisible();
  await page.keyboard.press('Escape');
  await card.click();
  const panel = page.getByRole('complementary', { name: 'Task FW-17' });
  await expect(panel).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  for (const [key, field] of [
    ['p', 'Priority'],
    ['a', 'Assignee'],
    ['s', 'Status'],
    ['d', 'Due date'],
    ['l', 'Labels'],
  ]) {
    await page.keyboard.press(key);
    await expect(panel.getByLabel(field, { exact: true })).toBeFocused();
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  }
});

test('Catch up shows work notices: assigned, due soon and a page mention, each opening its subject', async ({
  page,
}) => {
  await page.goto('/catch-up');
  await page.getByRole('tab', { name: 'Work' }).click();
  const notices = page.locator('.inbox-card.notice');
  await expect(notices).toHaveCount(3);
  await expect(notices.nth(0)).toContainText('Tasks and docs in Pingo is due');
  await expect(notices.nth(1)).toContainText('Maya Chen assigned you');
  await expect(notices.nth(2)).toContainText('Sofia Reyes mentioned you in');
  // A page mention opens the page; a task notice opens the peek.
  await notices.nth(2).getByRole('button', { name: 'Open page' }).click();
  await expect(page.getByRole('textbox', { name: 'Page title' })).toHaveValue('Release checklist');
  await page.getByRole('button', { name: 'Inbox', exact: true }).click();
  await page.getByRole('tab', { name: 'Work' }).click();
  await notices.nth(1).getByRole('button', { name: 'Open task' }).click();
  await expect(
    page.getByRole('complementary', { name: /^Task FW-/ }).getByRole('textbox', { name: 'Task title' }),
  ).toHaveValue('Friday demo: the new direction');
  await page.getByRole('button', { name: 'Close task' }).click();
  // Done takes it out of the list and the badge.
  // (Read once back in Catch up: the room behind the peek marks the mentions it shows as read.)
  const badge = page.getByRole('button', { name: 'Inbox', exact: true }).locator('.count');
  await page.getByRole('button', { name: 'Inbox', exact: true }).click();
  await page.getByRole('tab', { name: 'Work' }).click();
  await expect(notices).toHaveCount(3);
  const before = Number(await badge.textContent());
  await notices.nth(0).getByRole('button', { name: 'Done' }).click();
  await expect(notices).toHaveCount(2);
  await expect(badge).toHaveText(String(before - 1));
});

test('the palette finds tasks and pages, and Members shows what someone is working on', async ({ page }) => {
  await page.goto('/');
  await page.keyboard.press('Control+k');
  await page.getByRole('combobox').fill('release');
  await expect(page.getByRole('option', { name: /Release notes for 0\.1\.8/ })).toBeVisible();
  await page.getByRole('option', { name: /Release checklist/ }).click();
  await expect(page.getByRole('textbox', { name: 'Page title' })).toHaveValue('Release checklist');
  await page.keyboard.press('Control+k');
  await page.getByRole('combobox').fill('Release notes');
  await page.getByRole('option', { name: /Release notes for 0\.1\.8/ }).click();
  await expect(
    page.getByRole('complementary', { name: /^Task FW-/ }).getByRole('textbox', { name: 'Task title' }),
  ).toHaveValue('Release notes for 0.1.8');
  await page.getByRole('button', { name: 'Close task' }).click();
  await page.keyboard.press('Control+k');
  await page.getByRole('combobox').fill('My work');
  await page.getByRole('combobox').press('Enter');
  const heading = page.locator('.my-work h2');
  await expect(heading).toHaveText(/^My work \d+$/);
  // The sidebar badge counts the same open tasks in this space.
  const total = (await heading.textContent())!.replace(/\D/g, '');
  await expect(
    page.getByRole('navigation', { name: 'Work' }).getByRole('button', { name: 'My work' }),
  ).toHaveAccessibleDescription(new RegExp(`^${total} open tasks?`));

  await page.getByRole('button', { name: 'design-studio', exact: true }).first().click();
  await page.getByRole('button', { name: 'Show members' }).click();
  await page.getByRole('button', { name: 'What Sofia Reyes is working on' }).click();
  const working = page.getByRole('group', { name: 'Sofia Reyes is working on' });
  await expect(working).toContainText('Softer palette for empty states');
  await working.getByRole('button', { name: /Softer palette/ }).click();
  await expect(
    page.getByRole('complementary', { name: /^Task FW-/ }).getByRole('textbox', { name: 'Task title' }),
  ).toHaveValue('Softer palette for empty states');
});

test('import from Outline: the export becomes a page tree with content, chips between its pages', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Import from Outline' }).click();
  const dialog = page.getByRole('dialog', { name: 'Import from Outline' });
  await dialog
    .getByLabel('Outline export')
    .setInputFiles({ name: 'outline-export.zip', mimeType: 'application/zip', buffer: outlineExport() });
  await expect(dialog.getByRole('status')).toContainText('4 pages from 1 collection (JSON export)');
  await expect(dialog.getByRole('status')).toContainText('everyone in this space can open');
  await expect(dialog.getByRole('status')).toContainText('2 images and files (1 KB) come along');
  await dialog.getByRole('button', { name: 'Import 4 pages' }).click();
  await expect(dialog.getByRole('status')).toContainText('2 images and files uploaded');
  await dialog.getByRole('button', { name: 'Open the imported pages' }).click();
  await expect(page.getByRole('textbox', { name: 'Page title' })).toHaveValue('Imported from Outline');

  await docsNav(page).getByRole('button', { name: 'Expand Engineering' }).click();
  await docsNav(page)
    .locator('.conversation-name', { hasText: /^Architecture$/ })
    .click();
  await expect(prose(page).getByRole('heading', { name: 'Overview' })).toBeVisible();
  await expect(prose(page).locator('ul[data-type="taskList"] li')).toHaveCount(2);
  await expect(prose(page).locator('.callout')).toContainText('Mind the migrations');
  await prose(page).locator('.page-chip', { hasText: 'Onboarding' }).click();
  await expect(page.getByRole('textbox', { name: 'Page title' })).toHaveValue('Onboarding');
  await expect(prose(page)).toContainText('Welcome aboard.');

  // The export's image and attachment came along as blocks.
  await docsNav(page).getByRole('button', { name: 'Expand Architecture' }).click();
  await docsNav(page)
    .locator('.conversation-name', { hasText: /^Storage$/ })
    .click();
  const img = prose(page).locator('figure.page-image img');
  await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth)).toBe(2);
  await expect(img).toHaveAttribute('alt', 'Bucket layout');
  await expect(prose(page).locator('.page-file')).toContainText('limits.txt');
});

test('tables: imported from Markdown as tables, edited from their toolbar, made with /table', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const md = [
    '# Company Startup Runbook With A Title Long Enough To Wrap',
    '',
    '## Overview',
    '',
    '| Step | What | Start after | Slow part |',
    '| --- | --- | --- | --- |',
    '| 1 | Mail and DNS | Now |  |',
    '| 2 | Bank account | Step 1 | Takes 1–4 weeks |',
    '',
    '**Company details**',
    '',
    '| Field | Value |',
    '| --- | --- |',
    '| Company name |  |',
    '| Contact email | contact@example.com |',
  ].join('\n');
  const zip = zipSync({
    'Runbooks/Company Startup Runbook With A Title Long Enough To Wrap.md': strToU8(md),
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Import from Outline' }).click();
  const dialog = page.getByRole('dialog', { name: 'Import from Outline' });
  await dialog
    .getByLabel('Outline export')
    .setInputFiles({ name: 'Runbooks.zip', mimeType: 'application/zip', buffer: Buffer.from(zip) });
  await expect(dialog.getByRole('status')).not.toContainText('lines of text');
  await dialog.getByRole('button', { name: /^Import \d+ pages?$/ }).click();
  await dialog.getByRole('button', { name: 'Open the imported pages' }).click();
  await docsNav(page).getByRole('button', { name: 'Expand Runbooks' }).click();
  await docsNav(page)
    .locator('.conversation-name', { hasText: /^Company Startup/ })
    .click();

  // A long title shows every line it wraps to.
  const title = page.getByRole('textbox', { name: 'Page title' });
  await expect(title).toHaveValue(/Long Enough To Wrap$/);
  await page.setViewportSize({ width: 1000, height: 900 });
  await expect.poll(() => title.evaluate((t) => t.scrollHeight - t.clientHeight)).toBeLessThanOrEqual(1);

  const p = prose(page);
  const tables = p.locator('table');
  await expect(tables).toHaveCount(2);
  await expect(tables.first().locator('th')).toHaveText(['Step', 'What', 'Start after', 'Slow part']);
  await expect(tables.first().locator('tr').nth(2).locator('td')).toHaveText([
    '2',
    'Bank account',
    'Step 1',
    'Takes 1–4 weeks',
  ]);
  await expect(p).not.toContainText('|');

  const step = tables.first().locator('th').first();
  const box = (await step.boundingBox())!;
  const edge = box.x + box.width - 1;
  const middle = box.y + box.height / 2;
  await page.mouse.move(edge, middle);
  await expect(step.locator('.column-resize-handle')).toBeVisible();
  await page.mouse.down();
  await page.mouse.move(edge - 40, middle, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => (await step.boundingBox())!.width).toBeLessThan(box.width - 30);

  // In a cell, the table's toolbar adds and removes rows and columns where the cursor is.
  await tables.nth(1).locator('td', { hasText: 'Company name' }).click();
  const bar = page.getByRole('toolbar', { name: 'Table' });
  await expect(bar).toBeVisible();
  await bar.getByRole('button', { name: 'Add a row below' }).click();
  await expect(tables.nth(1).locator('tr')).toHaveCount(4);
  await expect(tables.nth(1).locator('tr').nth(2).locator('td')).toHaveText(['', '']);
  await bar.getByRole('button', { name: 'Add a column to the right' }).click();
  await expect(tables.nth(1).locator('tr').first().locator('th, td')).toHaveCount(3);
  await bar.getByRole('button', { name: 'Delete this column' }).click();
  await expect(tables.nth(1).locator('tr').first().locator('th, td')).toHaveCount(2);
  // Outside a table it goes away.
  await p.getByText('Company details').click();
  await expect(bar).toBeHidden();

  // `/table` makes a 3×3 table with a header row, cursor in its first cell.
  await p.press('Control+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/table');
  await page.keyboard.press('Enter');
  await expect(tables).toHaveCount(3);
  await page.keyboard.type('Name');
  await page.keyboard.press('Tab');
  await page.keyboard.type('Owner');
  await expect(tables.nth(2).locator('th')).toHaveText(['Name', 'Owner', '']);
  await expect(tables.nth(2).locator('tr')).toHaveCount(3);
  expect(errors).toEqual([]);
});

test('images and files in a page: dropped in, or picked from the slash menu', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/s/fieldwork/b/b-roadmap');
  await page.getByRole('button', { name: 'New page', exact: true }).click();
  await page.getByRole('textbox', { name: 'Page title' }).fill('Moodboard');
  await page.keyboard.press('Enter');
  const p = prose(page);
  await expect(p).toBeFocused();
  await page.keyboard.type('Ideas');

  // Dropping an image file onto the page.
  const data = await page.evaluateHandle((b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'swatch.png', { type: 'image/png' }));
    return dt;
  }, tinyPng.toString('base64'));
  const box = (await p.boundingBox())!;
  await p.dispatchEvent('drop', { dataTransfer: data, clientX: box.x + 20, clientY: box.y + box.height - 4 });
  const img = p.locator('figure.page-image img');
  await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth)).toBe(2);
  await expect(img).toHaveAttribute('alt', 'swatch.png');

  // `/file` from the slash menu, on the line the image left below itself.
  await p.press('Control+End');
  await page.keyboard.type('/file');
  const chooser = page.waitForEvent('filechooser');
  await page.keyboard.press('Enter');
  await (
    await chooser
  ).setFiles({ name: 'brief.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') });
  await expect(p.locator('.page-file')).toContainText('brief.pdf');
  await expect(p.locator('.page-file').getByRole('link', { name: 'Download brief.pdf' })).toHaveAttribute(
    'href',
    /^blob:/,
  );
  // Both are blocks of the page, in order after the text.
  const blocks = () =>
    p.evaluate((el) => [...el.children].map((c) => c.className.split(' ')[0] || c.tagName.toLowerCase()));
  await expect.poll(blocks).toEqual(['p', 'page-image', 'page-file', 'is-empty']);
  expect(errors).toEqual([]);
});

test('task descriptions: written in the peek with the page editor, kept, and out of the Docs tree', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/s/fieldwork/b/b-design');
  const board = page.getByRole('region', { name: 'Board', exact: true });

  // A seeded description opens with the task, chips and checklists included.
  await board.getByRole('button', { name: /^FW-1 / }).click();
  let panel = page.getByRole('complementary', { name: 'Task FW-1' });
  let description = panel.getByRole('region', { name: 'Description' });
  await expect(description.getByRole('textbox', { name: 'Page content' })).toContainText(
    'Warm them up without adding noise',
  );
  await expect(description.locator('.task-chip')).toContainText('FW-7');
  // The task it mentions lists it under "Referenced in", as its task.
  await description.locator('.task-chip').click();
  panel = page.getByRole('complementary', { name: 'Task FW-7' });
  const refs = panel.getByRole('region', { name: 'Referenced in' });
  await expect(refs).toContainText('Softer palette for empty states');
  await expect(refs).toContainText('Task description');

  // A task without one offers to start it; the editor takes the focus and the slash menu works.
  await board.getByRole('button', { name: /^FW-2 / }).click();
  panel = page.getByRole('complementary', { name: 'Task FW-2' });
  description = panel.getByRole('region', { name: 'Description' });
  await description.getByRole('button', { name: 'Add a description…' }).click();
  const prose = description.getByRole('textbox', { name: 'Page content' });
  await expect(prose).toBeFocused();
  // Escape closes the menu, not the panel.
  await page.keyboard.type('/');
  await expect(page.getByRole('listbox', { name: 'Blocks' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox', { name: 'Blocks' })).toHaveCount(0);
  await expect(panel).toBeVisible();
  await page.keyboard.press('Backspace');
  await page.keyboard.type('/todo');
  await expect(page.getByRole('listbox', { name: 'Blocks' })).toBeVisible();
  await page.keyboard.press('Enter');
  await page.keyboard.type('Sketch the chair animation');
  await expect(prose.locator('ul[data-type="taskList"]')).toContainText('Sketch the chair animation');

  // Closing and reopening keeps it, and it never shows up as a page in the tree.
  await panel.getByRole('button', { name: 'Close task' }).click();
  await board.getByRole('button', { name: /^FW-2 / }).click();
  await expect(
    page.getByRole('complementary', { name: 'Task FW-2' }).getByRole('textbox', { name: 'Page content' }),
  ).toContainText('Sketch the chair animation');
  await expect(docsNav(page)).toContainText('Team handbook');
  await expect(docsNav(page)).not.toContainText('Make joining a call');
  await expect(docsNav(page)).not.toContainText('Softer palette');

  // Opened on its own (a link, a search hit), a description shows as its task; the palette lists the task once.
  await page.goto('/s/fieldwork/p/p-t1-desc');
  await expect(page.getByRole('complementary', { name: 'Task FW-1' })).toBeVisible();
  await page.keyboard.press('Control+k');
  await page.keyboard.type('Softer palette');
  const dialog = page.getByRole('dialog', { name: 'Search' });
  await expect(dialog.getByRole('option', { name: /FW-1 Softer palette/ })).toBeVisible();
  await expect(dialog.getByText('Softer palette for empty states', { exact: true })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('referencing work in chat: `#` for tasks and pages, the # button, and Copy link pasted as a short link', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/');
  const input = page.getByRole('textbox', { name: 'Message design-studio' });
  const suggestions = page.getByRole('listbox', { name: 'Suggestions' });

  // The # button starts a reference: your open tasks and the first pages, before typing anything.
  await page.getByRole('button', { name: 'Reference a task or page' }).click();
  await expect(input).toHaveValue('#');
  await expect(input).toBeFocused();
  await expect(suggestions).toContainText('FW-10 Friday demo');
  await expect(suggestions).toContainText('Team handbook');
  // A bare `#` and Enter sends text, not the first suggestion.
  await input.fill('Topic for today: #');
  await input.press('Enter');
  await expect(page.getByRole('article').filter({ hasText: 'Topic for today: #' })).toBeVisible();

  // `#` finds pages by title too.
  await input.fill('Read #handbook');
  await expect(suggestions).toContainText('Team handbook');
  await input.press('Enter');
  await expect(input).toHaveValue('Read [Team handbook](/s/fieldwork/p/p-handbook) ');
  await input.press('Enter');
  const read = page.getByRole('article').filter({ hasText: 'Read Team handbook' });
  await expect(read.locator('.work-chip.page')).toContainText('Team handbook');

  // Copy link on a task, pasted into the composer, reads as its key and sends a chip.
  await page.getByRole('tab', { name: 'Board' }).click();
  await page
    .getByRole('region', { name: 'Board', exact: true })
    .getByRole('button', { name: /^FW-1 / })
    .click();
  const panel = page.getByRole('complementary', { name: 'Task FW-1' });
  await panel.getByRole('button', { name: 'Copy link to this task' }).click();
  await expect(panel.getByRole('button', { name: 'Link copied' })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/\/s\/fieldwork\/t\/FW-1$/);
  await page.getByRole('tab', { name: 'Chat' }).click();
  await input.click();
  await page.keyboard.press('Control+V');
  await expect(input).toHaveValue('[FW-1](/s/fieldwork/t/FW-1) ');
  await input.press('Enter');
  await expect(
    page.getByRole('article').filter({ hasText: 'FW-1' }).last().locator('.work-chip'),
  ).toContainText('Softer palette for empty states');

  // And on a page: it reads as the page's title.
  await docsNav(page).getByRole('button', { name: 'Team handbook', exact: true }).click();
  await page.getByRole('button', { name: 'Copy link to this page' }).click();
  await expect(page.getByRole('button', { name: 'Link copied' })).toBeVisible();
  await page.getByRole('button', { name: 'design-studio' }).first().click();
  await input.click();
  await page.keyboard.press('Control+V');
  await expect(input).toHaveValue('[Team handbook](/s/fieldwork/p/p-handbook) ');
});

test('GitHub: pull requests and environments on cards and in the peek, board moves, connecting in settings', async ({
  page,
  context,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/s/fieldwork/b/b-design');
  const board = page.getByRole('region', { name: 'Board', exact: true });

  // The card shows an open PR; the peek lists it, and GitHub's moves in the activity.
  const card = board.getByRole('button', { name: /^FW-9 / });
  await expect(card.locator('.gh.open')).toBeVisible();
  await card.click();
  const panel = page.getByRole('complementary', { name: 'Task FW-9' });
  const prs = panel.getByRole('region', { name: 'Pull requests' });
  await expect(prs.getByRole('link', { name: /FW-9: heading typeface/ })).toHaveAttribute(
    'href',
    'https://github.com/fieldwork-studio/pingo/pull/128',
  );
  await expect(prs).toContainText('pingo#128 · Open · fw-9-heading-typeface');
  await expect(panel.getByRole('region', { name: 'Activity' })).toContainText('GitHub moved it to Review');
  await prs.getByRole('button', { name: 'Copy branch name' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('fw-9-pick-a-typeface-for-headings');

  // A shipped task: merged, in Production (the furthest environment), on its card too.
  await page.goto('/s/fieldwork/b/b-release');
  const release = page.getByRole('region', { name: 'Board', exact: true });
  await expect(release.getByRole('button', { name: /^FW-12 / }).locator('.gh.merged')).toHaveText('Production');
  await release.getByRole('button', { name: /^FW-12 / }).click();
  await expect(
    page.getByRole('complementary', { name: 'Task FW-12' }).getByRole('region', { name: 'Pull requests' }),
  ).toContainText('StagingProduction');

  // The board's moves can be turned off.
  await release.getByText('GitHub', { exact: true }).click();
  const moves = page.getByRole('group', { name: 'GitHub moves' });
  await expect(moves.getByRole('combobox', { name: 'When it merges' })).toHaveValue('b-release-shipped');
  await moves.getByRole('checkbox', { name: /Move tasks/ }).uncheck();
  await expect(release.getByText('GitHub: off')).toBeVisible();

  // Settings → GitHub: connect another account, add an environment.
  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  await page.getByRole('button', { name: 'GitHub', exact: true }).click();
  await expect(page.getByText('fieldwork-studio')).toBeVisible();
  await page.getByRole('button', { name: 'Connect GitHub' }).click();
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.locator('.install-row')).toHaveCount(2);
  await page.getByRole('button', { name: 'Add environment' }).click();
  await page.getByRole('textbox', { name: 'Environment name' }).last().fill('Preview');
  await page.getByRole('button', { name: 'Save environments' }).click();
  await expect(page.getByRole('button', { name: 'Saved' })).toBeVisible();
  expect(errors).toEqual([]);
});
