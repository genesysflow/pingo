import { expect, test } from '@playwright/test';

test.use({ hasTouch: true });

test('board columns resize independently with mouse, keyboard and touch', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('pingo-sound-checked', '1'));
  await page.goto('/');
  const open = async () => page.getByRole('tab', { name: 'Board' }).click();
  await open();
  const grip = page.getByRole('slider', { name: 'Width of Backlog' });
  const backlog = page.getByRole('region', { name: 'Backlog', exact: true });
  const doing = page.getByRole('region', { name: 'Doing', exact: true });
  await expect(backlog).toHaveCSS('width', '264px');
  const box = (await grip.boundingBox())!;
  const x = box.x + box.width / 2,
    y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 80, y + 50, { steps: 4 });
  await expect(grip.locator('span')).toBeVisible();
  await page.mouse.up();
  await expect(backlog).toHaveCSS('width', '344px');
  await expect(doing).toHaveCSS('width', '264px');
  await page.reload();
  await open();
  await expect(backlog).toHaveCSS('width', '344px');
  await grip.press('End');
  await expect(grip).toHaveAttribute('aria-valuenow', '100');
  await grip.press('ArrowLeft');
  await expect(grip).toHaveAttribute('aria-valuenow', '99');
  await grip.press('Enter');
  await expect(backlog).toHaveCSS('width', '264px');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await open();
  await expect(grip).toBeInViewport();
  const phone = (await grip.boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  for (const [type, dx] of [
    ['touchStart', 0],
    ['touchMove', 45],
    ['touchEnd', 45],
  ] as const) {
    await cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: type === 'touchEnd' ? [] : [{ x: phone.x + 22 + dx, y: phone.y + 22 }],
    });
  }
  await expect(backlog).toHaveCSS('width', '309px');
  await expect(grip).toHaveAttribute('aria-valuenow', '88');
  await page.setViewportSize({ width: 460, height: 844 });
  await expect.poll(async () => Math.round((await backlog.boundingBox())!.width)).toBe(371);
  await expect(doing).toHaveCSS('width', '264px');
});
