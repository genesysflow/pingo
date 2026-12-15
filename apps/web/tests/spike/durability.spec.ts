// W0 co-editing spike, durability without client resync: the editor's tab is gone before the server restarts,
// so only what the server stored can bring the page back.
import { expect, test, type Browser } from '@playwright/test';
import { Backend } from './backend';

async function setup(backend: Backend) {
  const auth = await backend.signup('durable');
  const space = await backend.call('mutation', 'spaces:create', { name: 'Durable' }, auth);
  const page = await backend.call('mutation', 'spike_docs:create', { space, title: 'Notes' }, auth);
  return async (browser: Browser, baseURL: string) => {
    const token = await backend.call('mutation', 'spike_docs:connect', { page }, auth);
    const p = await (await browser.newContext()).newPage();
    await p.goto(
      `${baseURL}/spike/docs.html?server=${encodeURIComponent(backend.ws)}&page=${page}&name=Dee&token=${token}`,
    );
    await expect.poll(() => p.evaluate(() => !!(window as any).spike?.synced())).toBe(true);
    return p;
  };
}

async function typeInto(p: import('@playwright/test').Page, s: string) {
  await p.evaluate(() => (window as any).spike.editor.commands.focus('end'));
  await p.waitForFunction(() => (window as any).spike.editor.isFocused);
  await p.keyboard.type(s, { delay: 5 });
}

const text = (p: import('@playwright/test').Page) => p.evaluate(() => (window as any).spike.text() as string);

test('flushed edits, deletions included, survive SIGKILL with no client left to resync', async ({
  browser,
  baseURL,
}) => {
  const backend = new Backend('8101', { PINGO_LIVE_FLUSH_MS: '300' });
  await backend.start();
  try {
    const open = await setup(backend);
    const p = await open(browser, baseURL!);
    await typeInto(p, 'keep this sentence. delete-me');
    for (let i = 0; i < 'delete-me'.length; i++) await p.keyboard.press('Backspace');
    await typeInto(p, 'end.');
    expect(await text(p)).toBe('keep this sentence. end.');
    await p.waitForTimeout(1500); // several flush intervals
    backend.kill();
    await p.context().close();
    await backend.start();
    const fresh = await open(browser, baseURL!);
    expect(await text(fresh)).toBe('keep this sentence. end.');
  } finally {
    await backend.dispose();
  }
});

test('graceful shutdown flushes before exit, well inside a long flush interval', async ({
  browser,
  baseURL,
}) => {
  const backend = new Backend('8102', { PINGO_LIVE_FLUSH_MS: '600000' });
  await backend.start();
  try {
    const open = await setup(backend);
    const p = await open(browser, baseURL!);
    await typeInto(p, 'written just before a deploy');
    await p.waitForTimeout(200); // the update reaches the hub; no flush is due for ten minutes
    await backend.stop();
    await p.context().close();
    await backend.start();
    const fresh = await open(browser, baseURL!);
    expect(await text(fresh)).toBe('written just before a deploy');
  } finally {
    await backend.dispose();
  }
});
