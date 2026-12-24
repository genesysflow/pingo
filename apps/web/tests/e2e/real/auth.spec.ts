import { test, expect, type Page } from '@playwright/test';
import { signup, createSpace, invite, submitAuth, userId } from './helpers';

test('password signup without an invite returns to the server origin', async ({ page }) => {
  const request = page.waitForRequest(
    (candidate) => new URL(candidate.url()).pathname === '/api/auth/signup',
  );
  await signup(page, 'NoInvite');
  expect((await request).postDataJSON().redirectTo).toBe(new URL(page.url()).origin);
});

test('password signup carries the invitation URL and joins its space', async ({ page, browser }) => {
  await signup(page, 'InviteOwner');
  await createSpace(page);
  const link = await invite(page);
  const guestContext = await browser.newContext();
  try {
    const guest = await guestContext.newPage();
    await guest.goto(`${link}?source=email`);
    await guest.getByRole('button', { name: 'Create an account', exact: true }).click();
    await guest.getByLabel('Your name', { exact: true }).fill('InvitedGuest');
    const email = `invited-${crypto.randomUUID()}@pingo.test`;
    await guest.getByLabel('Email address', { exact: true }).fill(email);
    await guest.getByLabel('Password', { exact: true }).fill('correct-horse-pingo');
    const redirectTo = guest.url();
    const request = guest.waitForRequest(
      (candidate) => new URL(candidate.url()).pathname === '/api/auth/signup',
    );
    await submitAuth(guest, guest.getByRole('button', { name: 'Create account', exact: true }), 'signup');
    expect((await request).postDataJSON()).toEqual({
      email,
      password: 'correct-horse-pingo',
      name: 'InvitedGuest',
      redirectTo,
    });
    await expect(guest.getByRole('heading', { name: 'general', exact: true })).toBeVisible();
  } finally {
    await guestContext.close();
  }
});

async function emailedLink(page: Page, email: string) {
  let link = '';
  await expect(async () => {
    const response = await page.request.post('/api/action', {
      data: { path: 'dev:last_link', args: { email } },
    });
    link = (await response.json()).value;
    expect(link).toContain('#rxferrix_');
  }).toPass();
  return link;
}

test('a confirmation link opened in another browser asks for the password', async ({ page, browser }) => {
  const email = await signup(page, 'Confirm');
  const link = await emailedLink(page, email);
  const elsewhere = await browser.newContext();
  try {
    const other = await elsewhere.newPage();
    await other.goto(link);
    await expect(other.getByRole('heading', { name: 'Confirm your email' })).toBeVisible();
    await other.getByLabel('Password', { exact: true }).fill('not-the-password');
    await other.getByRole('button', { name: 'Confirm email', exact: true }).click();
    await expect(other.getByRole('alert')).toBeVisible();
    await other.getByLabel('Password', { exact: true }).fill('correct-horse-pingo');
    await submitAuth(
      other,
      other.getByRole('button', { name: 'Confirm email', exact: true }),
      'verify-email/confirm',
    );
    await expect(other.getByText('Your email address is confirmed.')).toBeVisible();
    await expect(other.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  } finally {
    await elsewhere.close();
  }
});

test('a sign-in link opened while signed in asks before switching accounts', async ({ page, browser }) => {
  await signup(page, 'Current');
  await createSpace(page);
  const email = `other-${crypto.randomUUID()}@pingo.test`;
  const elsewhere = await browser.newContext();
  try {
    const other = await elsewhere.newPage();
    await other.goto('/signin');
    await other.getByRole('button', { name: 'Email me a magic link instead' }).click();
    await other.getByLabel('Email address', { exact: true }).fill(email);
    await submitAuth(other, other.getByRole('button', { name: 'Send me a sign-in link' }), 'magic/request');
  } finally {
    await elsewhere.close();
  }
  const link = await emailedLink(page, email);
  const before = await userId(page);
  // The link only differs by its fragment, so a plain goto wouldn't load the page again.
  const open = async (accept: boolean) => {
    await page.goto('about:blank');
    const asked = page.waitForEvent('dialog').then((d) => (accept ? d.accept() : d.dismiss()));
    await page.goto(link);
    await asked;
  };
  await open(false);
  await expect(page.getByRole('heading', { name: 'general', exact: true })).toBeVisible();
  expect(await userId(page)).toBe(before);
  await open(true);
  await expect(page.getByRole('heading', { name: 'Create your first space' })).toBeVisible();
  expect(await userId(page)).not.toBe(before);
});
