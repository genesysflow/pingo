import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { test, expect } from '@playwright/test';
import { signup, createSpace } from './helpers';

// GitHub on the real server, against a fake of GitHub's sign-in and API (tests/e2e/server.ts points the
// server's GitHub App at it): Connect GitHub in settings, then signed webhooks link and move a task.
const githubPort = Number(process.env.PINGO_E2E_GITHUB_PORT ?? '8097');
const backend = `http://127.0.0.1:${process.env.PINGO_E2E_PORT ?? '8098'}`;

let fake: Server;
let appOrigin = '';
test.beforeAll(async () => {
  fake = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${githubPort}`);
    const json = (body: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/login/oauth/authorize') {
      // The admin approves; GitHub sends the browser to the app's callback with a code and the state.
      const state = url.searchParams.get('state') ?? '';
      res.writeHead(302, {
        location: `${appOrigin}/github/callback?code=good&state=${encodeURIComponent(state)}`,
      });
      return res.end();
    }
    if (url.pathname === '/login/oauth/access_token') return json({ access_token: 'user-token' });
    if (url.pathname === '/user/installations' && req.headers.authorization === 'Bearer user-token')
      return json({ total_count: 1, installations: [{ id: 4242, account: { login: 'e2e-org' } }] });
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => fake.listen(githubPort, '127.0.0.1', r));
});
test.afterAll(() => new Promise<void>((r) => fake.close(() => r())));

async function deliver(event: string, payload: unknown) {
  const body = JSON.stringify(payload);
  const signature = `sha256=${createHmac('sha256', 'e2e-webhook-secret').update(body).digest('hex')}`;
  const res = await fetch(`${backend}/github/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-hub-signature-256': signature },
    body,
  });
  expect(res.status).toBe(200);
}
const pr = (branch: string, state: 'open' | 'closed', merged: string | null) => ({
  action: state === 'open' ? 'opened' : 'closed',
  installation: { id: 4242 },
  repository: { full_name: 'e2e-org/app' },
  pull_request: {
    number: 7,
    title: 'Login page',
    body: '',
    state,
    draft: false,
    merged: merged !== null,
    merged_at: merged ? '2026-12-16T10:00:00Z' : null,
    merge_commit_sha: merged,
    html_url: 'https://github.com/e2e-org/app/pull/7',
    head: { ref: branch, repo: { full_name: 'e2e-org/app' } },
    base: { ref: 'main' },
    user: { login: 'octo' },
  },
});

test('GitHub on the real server: connect in settings, a PR links its task, merging moves it to Done', async ({
  page,
}, info) => {
  appOrigin = new URL(info.project.use.baseURL ?? page.url()).origin;
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await signup(page, 'HubAnn');
  await createSpace(page);

  // A board with one task.
  await page.getByRole('tab', { name: 'Board' }).click();
  await page.getByRole('button', { name: 'Create a board' }).click();
  const board = page.getByRole('region', { name: 'Board', exact: true });
  await board.getByRole('region', { name: 'To do' }).getByRole('button', { name: 'Add task' }).click();
  await page.keyboard.type('Login page');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  const card = board.getByRole('button', { name: /^[A-Z0-9]+-1 Login page/ });
  const key = (await card.locator('.key').textContent())!.trim();

  // Settings → GitHub → Connect GitHub: GitHub's sign-in comes back to the app, which offers e2e-org.
  await page.locator('.space-heading-main').click();
  await page.getByRole('button', { name: 'Space settings & invites' }).click();
  await page.getByRole('button', { name: 'GitHub', exact: true }).click();
  await expect(page.getByText('No GitHub account is connected to this space.')).toBeVisible();
  await page.getByRole('button', { name: 'Connect GitHub' }).click();
  await expect(page.getByRole('heading', { name: 'GitHub', exact: true })).toBeVisible();
  expect(page.url()).not.toContain('githubCode');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.locator('.install-row')).toHaveText(/e2e-org/);
  await expect(page.getByRole('button', { name: 'Disconnect' })).toBeVisible();

  // A PR from a lower-case branch with the key links the task; merging it moves the task to Done.
  await deliver('pull_request', pr(`${key.toLowerCase()}-login`, 'open', null));
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('tab', { name: 'Board' }).click();
  await expect(card.locator('.gh.open')).toBeVisible();
  await card.click();
  const panel = page.getByRole('complementary', { name: `Task ${key}` });
  await expect(panel.getByRole('region', { name: 'Pull requests' })).toContainText(
    `app#7 · Open · ${key.toLowerCase()}-login`,
  );
  await expect(panel.getByRole('region', { name: 'Activity' })).toContainText('GitHub linked e2e-org/app#7');
  await deliver('pull_request', pr(`${key.toLowerCase()}-login`, 'closed', 'abc123'));
  await expect(panel.getByRole('region', { name: 'Activity' })).toContainText('GitHub moved it to Done');
  await expect(
    board.getByRole('region', { name: 'Done' }).getByRole('button', { name: new RegExp(`^${key} Login`) }),
  ).toBeVisible();
  expect(errors).toEqual([]);
});
