import { test, expect } from '@playwright/test';
import { signup, createSpace, invite, accept } from './helpers';

test('room calendar syncs bookings, edits and cancellations and opens the call', async ({ browser }) => {
  const alice = await browser.newPage({ timezoneId: 'UTC' });
  const bob = await browser.newPage({ timezoneId: 'Asia/Tokyo', locale: 'en-GB' });
  try {
    await bob.addInitScript(() => localStorage.setItem('pingo-sound-checked', 'true'));
    await signup(alice, 'CalendarAlice');
    await signup(bob, 'CalendarBob');
    await createSpace(alice);
    await accept(bob, await invite(alice));
    await alice.setViewportSize({ width: 390, height: 844 });
    for (const page of [alice, bob]) await page.getByRole('tab', { name: 'Calendar' }).click();
    await expect(alice.getByRole('tab', { name: 'Calendar' })).toBeInViewport();
    const start = new Date(Date.now() + 4 * 60000);
    const iso = start.toISOString();
    await alice.getByRole('button', { name: 'Schedule call' }).click();
    const dialog = alice.getByRole('dialog');
    await dialog.getByLabel('Call title').fill('Design review');
    await dialog.getByLabel('Date', { exact: true }).fill(iso.slice(0, 10));
    await dialog.getByLabel('Start time').fill(iso.slice(11, 16));
    await dialog.getByRole('button', { name: 'Schedule call' }).click();
    const event = (page: typeof alice) => page.locator('.event').first();
    await expect(event(alice)).toContainText('Design review');
    const tokyo = (d: Date) => new Date(+d + 9 * 3600000);
    if (tokyo(start).getUTCDay() === 1 && tokyo(new Date()).getUTCDay() === 0)
      await bob.getByRole('button', { name: 'Next week' }).click();
    await expect(event(bob)).toContainText('Design review');
    await event(bob).click();
    const details = bob.getByRole('dialog');
    await expect(details).toContainText(tokyo(start).toISOString().slice(11, 16));
    await expect(details.getByRole('button', { name: 'Edit' })).toHaveCount(0);
    await alice.reload();
    if (start.getUTCDate() !== new Date().getUTCDate())
      await alice.getByRole('button', { name: 'Next day' }).click();
    await event(alice).click();
    await dialog.getByRole('button', { name: 'Edit' }).click();
    await dialog.getByLabel('Call title').fill('Team review');
    await dialog.getByRole('button', { name: 'Save changes' }).click();
    await expect(details).toContainText('Team review');
    await details.getByRole('button', { name: 'Join call' }).click();
    await expect(bob.locator('.stage-tile')).toHaveCount(1);
    await bob.getByRole('button', { name: 'Leave this call', exact: true }).click();
    await expect(event(bob)).toContainText('Team review');
    await event(alice).click();
    await dialog.getByRole('button', { name: 'Cancel call' }).click();
    await dialog.getByRole('button', { name: 'Cancel call' }).click();
    await expect(bob.locator('.event')).toHaveCount(0);
  } finally {
    await alice.close();
    await bob.close();
  }
});

test('drag a time range, browse the month and open the day', async ({ page }) => {
  await signup(page, 'GridAlice');
  await createSpace(page);
  await page.getByRole('tab', { name: 'Calendar' }).click();
  await page.getByRole('button', { name: 'Next week' }).click();
  const slots = page.locator('.column').first().locator('.slot');
  await slots.nth(19).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Start time')).toHaveValue('09:30');
  await dialog.getByRole('button', { name: 'Dismiss' }).click();
  await slots.nth(20).hover();
  await page.mouse.down();
  await slots.nth(22).hover();
  await page.mouse.up();
  await expect(dialog.getByLabel('Start time')).toHaveValue('10:00');
  await expect(dialog.getByLabel('Duration')).toHaveValue('90');
  await dialog.getByLabel('Call title').fill('Grid test');
  await dialog.getByRole('button', { name: 'Schedule call' }).click();
  await expect(page.locator('.event')).toContainText('Grid test');
  await page.getByRole('button', { name: 'Month', exact: true }).click();
  const cell = page.locator('.cell').filter({ hasText: 'Grid test' });
  await cell.locator('.number').click();
  await expect(page.getByRole('button', { name: 'Day', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.locator('.event')).toContainText('Grid test');
});
