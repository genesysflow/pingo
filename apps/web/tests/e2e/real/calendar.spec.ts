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
    await expect(alice.getByRole('article')).toContainText('Design review');
    const nextMonth = start.getUTCMonth() !== new Date().getUTCMonth();
    const tokyo = (d: Date) => new Date(+d + 9 * 3600000).toISOString();
    if (tokyo(start).slice(0, 7) !== tokyo(new Date()).slice(0, 7))
      await bob.getByRole('button', { name: 'Next month' }).click();
    const booking = bob.getByRole('article');
    await expect(booking).toContainText('Design review');
    await expect(booking).toContainText(tokyo(start).slice(11, 16));
    await expect(booking.getByRole('button', { name: 'Edit' })).toHaveCount(0);
    await alice.reload();
    if (nextMonth) await alice.getByRole('button', { name: 'Next month' }).click();
    await alice.getByRole('article').getByRole('button', { name: 'Edit' }).click();
    await dialog.getByLabel('Call title').fill('Team review');
    await dialog.getByRole('button', { name: 'Save changes' }).click();
    await expect(booking).toContainText('Team review');
    await booking.getByRole('button', { name: 'Join call' }).click();
    await expect(bob.locator('.stage-tile')).toHaveCount(1);
    await bob.getByRole('button', { name: 'Leave this call', exact: true }).click();
    await expect(booking).toContainText('Team review');
    await alice.getByRole('article').getByRole('button', { name: 'Cancel call' }).click();
    await dialog.getByRole('button', { name: 'Cancel call' }).click();
    await expect(bob.getByText('No calls scheduled this month.')).toBeVisible();
  } finally {
    await alice.close();
    await bob.close();
  }
});
