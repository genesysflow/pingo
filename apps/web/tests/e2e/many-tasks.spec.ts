// A column with more cards than it loads at first, in demo mode: every card can still be reached.
import { expect, test, type Page } from '@playwright/test';

const MANY = 450;
test.beforeEach(async ({ page }) => {
  page.on('pageerror', (e) => {
    throw e;
  });
  await page.goto('/s/fieldwork/b/b-design');
  await expect(page.getByRole('region', { name: 'Board', exact: true })).toBeVisible();
  await page.evaluate(async (many) => {
    const hooks = '/src/lib/data/hooks.svelte.ts';
    const { backend } = await import(/* @vite-ignore */ hooks);
    const { columns } = backend.query('boards:get', { board: 'b-design' });
    for (let i = 1; i <= many; i++)
      backend.mutate('tasks:create', {
        board: 'b-design',
        status: columns[0]._id,
        title: `Bulk ${i}`,
        labels: i === many ? ['needle'] : [],
      });
  }, MANY);
});
const cards = (page: Page) => page.locator('.work-column').first().locator('.work-card');
const last = (page: Page) => page.getByRole('button', { name: new RegExp(`Bulk ${MANY}$`) });

test('a long column loads more as its end comes near', async ({ page }) => {
  await expect(cards(page)).toHaveCount(200);
  await expect(last(page)).toHaveCount(0);
  await expect(async () => {
    await cards(page).last().scrollIntoViewIfNeeded();
    await expect(last(page)).toBeInViewport({ timeout: 200 });
  }).toPass();
  await expect(page.getByText(/ loaded$/)).toHaveCount(0);
  // It moves like any other card.
  await last(page).focus();
  await page.keyboard.press('Alt+ArrowUp');
  await expect(cards(page).nth(-2)).toContainText(`Bulk ${MANY}`);
});

test('a filter finds a task that had not loaded yet, on the board and in the list', async ({ page }) => {
  await page.getByPlaceholder('#label').fill('needle');
  await page.keyboard.press('Enter');
  await expect(last(page)).toBeVisible();
  await page.getByPlaceholder('#label').fill('');
  await page.keyboard.press('Enter');
  await page.getByText('List', { exact: true }).click();
  const rows = page.locator('.task-list .row');
  await expect(rows).toHaveCount(100);
  await rows.last().scrollIntoViewIfNeeded();
  await expect.poll(() => rows.count()).toBeGreaterThan(100);
});

test('cards near the screen slide to their new places, unless motion is reduced', async ({ page }) => {
  // Counts the slides one move starts, and checks none begins somewhere the card wasn't.
  const slides = (key: string) =>
    page.evaluate(async (key) => {
      const all = [...document.querySelectorAll<HTMLElement>('.work-column .work-card')];
      const was = new Map(all.map((c) => [c, c.getBoundingClientRect().top]));
      const begun: number[] = [];
      const animate = Element.prototype.animate;
      Element.prototype.animate = function (...args) {
        const a = animate.apply(this, args);
        begun.push(Math.abs(this.getBoundingClientRect().top - was.get(this as HTMLElement)!));
        return a;
      };
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key, altKey: true, bubbles: true }),
      );
      await new Promise((r) => setTimeout(r, 100));
      Element.prototype.animate = animate;
      return { count: begun.length, off: Math.max(0, ...begun) };
    }, key);
  await cards(page).nth(3).focus();
  expect(await slides('ArrowUp')).toEqual({ count: 0, off: 0 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const { count, off } = await slides('ArrowDown');
  expect(count).toBe(2);
  expect(off).toBeLessThan(2);
  // Leaving the column shifts everything below it, and only what's near the screen slides.
  const left = await slides('ArrowRight');
  expect(left.count).toBeGreaterThan(5);
  expect(left.count).toBeLessThan(40);
});
