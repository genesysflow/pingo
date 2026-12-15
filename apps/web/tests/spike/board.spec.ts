// W0 board spike (docs/WORK_PLAN.md §8): a 500-card board in two browsers. Measures first render, drag frame
// times, optimistic paint, and how fast a move shows up for the other person, with five column queries
// versus one board query. Concurrent moves must leave both screens identical.
import { expect, test, type Page } from '@playwright/test';
import { Backend } from './backend';

const backend = new Backend(process.env.PINGO_SPIKE_BOARD_PORT ?? '8100');
test.beforeAll(() => backend.start());
test.afterAll(() => backend.dispose());

type State = string[][];
const state = (p: Page) => p.evaluate(() => (window as any).boardState() as State);
const where = (s: State, id: string) => s.findIndex((col) => col.includes(id));
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length * p)];

async function open(page: Page, url: string) {
  await page.goto(url);
  await page.waitForFunction(() => (window as any).__readyAt !== undefined, null, { timeout: 30_000 });
  return page.evaluate(() => (window as any).__readyAt as number);
}

/** A real pointer drag: press on a card, move in steps, drop above a card in another column. */
async function drag(page: Page, from: number, index: number, to: number, toIndex: number) {
  const card = page.locator(`section[data-status="${from}"] article`).nth(index);
  const id = (await card.getAttribute('data-id'))!;
  const box = (await card.boundingBox())!;
  const target = (await page.locator(`section[data-status="${to}"] article`).nth(toIndex).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(target.x + target.width / 2, target.y + 4, { steps: 20 });
  await page.mouse.up();
  return id;
}

for (const mode of ['columns', 'board'] as const) {
  test(`500 cards, ${mode === 'columns' ? 'one query per column' : 'one board query'}`, async ({
    browser,
    baseURL,
  }) => {
    const auth = await backend.signup(`board-${mode}`);
    const space = await backend.call('mutation', 'spaces:create', { name: 'Board' }, auth);
    await backend.call('mutation', 'spike_board:seed', { space, n: 500 }, auth);
    const url = `${baseURL}/spike/board.html?server=${encodeURIComponent(backend.api)}&token=${auth}&space=${space}&mode=${mode}`;
    const a = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
    const b = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
    const renderA = await open(a, url);
    await open(b, url);
    expect((await state(a)).flat().length).toBe(500);

    await a.evaluate(() => {
      (window as any).__frames.length = 0;
      (window as any).__measuring = true;
    });
    const optimistic: number[] = [];
    const remote: number[] = [];
    for (let i = 0; i < 10; i++) {
      const from = i % 5;
      const to = (i + 2) % 5;
      const id = await drag(a, from, 3 + i, to, 1 + (i % 4));
      const t0 = Date.now(); // mouse released
      // Optimistic: A shows the card in its new column before the server answers.
      await expect.poll(async () => where(await state(a), id), { intervals: [2] }).toBe(to);
      optimistic.push(Date.now() - t0);
      await expect.poll(async () => where(await state(b), id), { intervals: [5] }).toBe(to);
      remote.push(Date.now() - t0);
    }
    const frames = await a.evaluate(() => {
      (window as any).__measuring = false;
      return (window as any).__frames as number[];
    });

    // Two people drop different cards into the same spot at the same time.
    const s = await state(a);
    const [idA, idB] = await Promise.all([drag(a, 0, 0, 2, 0), drag(b, 1, 0, 2, 0)]);
    await expect
      .poll(async () => {
        const [sa, sb] = await Promise.all([state(a), state(b)]);
        return JSON.stringify(sa) === JSON.stringify(sb) && where(sa, idA) === 2 && where(sa, idB) === 2;
      })
      .toBe(true);
    expect(s.flat().length).toBe(500);

    const long = frames.filter((f) => f > 25).length;
    console.log(
      `[${mode}] first render ${renderA.toFixed(0)} ms; drag frames p50 ${median(frames).toFixed(1)} ms, ` +
        `p95 ${pct(frames, 0.95).toFixed(1)} ms, ${long}/${frames.length} over 25 ms; ` +
        `drop→own screen median ${median(optimistic)} ms; ` +
        `drop→other screen median ${median(remote)} ms`,
    );
  });
}
