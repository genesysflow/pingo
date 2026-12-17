import { readFile } from 'node:fs/promises';
import { test, expect, type Page } from '@playwright/test';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const body = (page: Page) => page.getByRole('textbox', { name: 'Page content' });
test.beforeEach(async ({ page }) => {
  page.on('pageerror', (e) => {
    throw e;
  });
  await page.addInitScript(() => {
    localStorage.setItem('pingo-theme', 'light');
    localStorage.setItem('pingo-sound-checked', '1');
  });
  await page.goto('/s/fieldwork/b/b-roadmap');
  await button(page, 'New page').click();
  const title = page.getByRole('textbox', { name: 'Page title' });
  await title.fill('Release checklist');
  await title.press('Enter');
  await expect(body(page)).toBeFocused();
});
test('selection formatting, links, anchored discussions and restore', async ({ page }) => {
  const p = body(page);
  await page.keyboard.type('Review the plan');
  await page.keyboard.press('Shift+Home');
  await button(page, 'Highlight').click();
  await button(page, 'highlight #ffe28a').click();
  await expect(p.locator('mark')).toHaveText('Review the plan');
  await p.press('Control+k');
  await page.getByLabel('link', { exact: true }).fill('https://example.org/');
  await button(page, 'Apply').click();
  await expect(p.locator('a')).toHaveAttribute('href', 'https://example.org/');
  await p.press('End');
  await page.keyboard.press('Shift+Home');
  await button(page, 'Comment on selection').click();
  await page.getByRole('textbox', { name: 'Comment', exact: true }).fill('Ready?');
  await button(page, 'Post comment').click();
  await expect(p.locator('.comment-anchor').first()).toBeVisible();
  await button(page, 'Reply').click();
  await page.getByRole('textbox', { name: 'Comment', exact: true }).fill('Yes');
  await button(page, 'Send reply').click();
  await expect(page.locator('aside section')).toContainText('Yes');
  await button(page, 'Resolve').click();
  await button(page, 'Show resolved comments').click();
  await button(page, 'Reopen').click();
  await button(page, 'Page options').click();
  await button(page, 'Version history').click();
  await button(page, 'Save version now').click();
  await expect(page.locator('aside .version').first()).toContainText('Release checklist');
  await p.press('Control+End');
  await page.keyboard.type(' updated');
  await page.locator('aside .version').first().click();
  await expect(page.locator('aside pre')).toContainText('updated');
  page.once('dialog', (d) => d.accept());
  await button(page, 'Restore version').click();
  await expect(p).not.toContainText('updated');
  await expect(p).toContainText('Review the plan');
});
test('templates, contents, full width, Markdown and code', async ({ page }) => {
  await button(page, 'Page options').click();
  await button(page, 'Templates').click();
  await button(page, 'Runbook').click();
  await button(page, 'Table of contents').click();
  await button(page, 'Verification').click();
  await expect(body(page).locator('h2')).toHaveCount(5);
  await expect(page.getByRole('complementary', { name: 'Contents' })).toBeVisible();
  await button(page, 'Page options').click();
  await button(page, 'Full width').click();
  await expect(page.locator('.page-column')).toHaveClass(/wide/);
  await body(page).press('Control+End');
  await page.keyboard.type('/code');
  await page.keyboard.press('Enter');
  await page.keyboard.type('const item = 1');
  await page.getByLabel('Code language').selectOption('javascript');
  await expect(body(page).locator('.hljs-keyword')).toHaveText('const');
  await button(page, 'Page options').click();
  const download = page.waitForEvent('download');
  await button(page, 'Export Markdown').click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('Release checklist.md');
  const markdown = await readFile(await file.path(), 'utf8');
  expect(markdown).toContain('# Release checklist');
  expect(markdown).toContain('const item = 1');
  await page.evaluate(() => {
    window.print = () => {};
  });
  await button(page, 'Page options').click();
  await button(page, 'Print / Save PDF').click();
  await page.emulateMedia({ media: 'print' });
  await expect(page.locator('.docs-print > h1')).toBeVisible();
  await expect(page.locator('.docs-print > h1')).toHaveText('Release checklist');
  await expect(page.locator('.docs-print')).toContainText('const item = 1');
});
test('formulas, gated embeds and Mermaid diagrams', async ({ page }) => {
  const p = body(page);
  await page.keyboard.type('/formula');
  await page.keyboard.press('Enter');
  await page.getByLabel('formula', { exact: true }).fill('x^2');
  await button(page, 'Apply').click();
  await expect(p.locator('.katex')).toBeVisible();
  await p.press('Control+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/embed');
  await page.keyboard.press('Enter');
  await page.getByLabel('embed', { exact: true }).fill('https://youtu.be/abcdefghijk');
  await button(page, 'Apply').click();
  await expect(p.locator('.external-embed button')).toBeVisible();
  await expect(p.locator('iframe')).toHaveCount(0);
  await p.press('Control+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/diagram');
  await page.keyboard.press('Enter');
  await page.keyboard.insertText('graph TD\n A-->B');
  await expect(p.locator('.code-preview img')).toBeVisible();
});
test('table actions, drag, CSV and image caption', async ({ page }) => {
  const p = body(page);
  await page.keyboard.type('/table');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Team');
  await page.keyboard.press('Tab');
  await page.keyboard.type('Lead');
  const table = p.locator('table'),
    bar = page.getByRole('toolbar', { name: 'Table' });
  await table.locator('th').first().hover();
  await button(page, 'Insert row here').click();
  await expect(table.locator('tr')).toHaveCount(4);
  await table.locator('td').first().click();
  await page.keyboard.type('Team A');
  await button(page, 'Insert row here').dragTo(table.locator('tr').nth(2).locator('td').first());
  await expect(table.locator('tr').nth(2)).toContainText('Team A');
  await bar.getByText('More ▾').click();
  await bar.getByText('Full width').click();
  await expect(p.locator('.table-wide')).toBeVisible();
  const file = page.waitForEvent('download');
  await bar.getByText('Download CSV').click();
  expect((await file).suggestedFilename()).toBe('table.csv');
  await p.press('Control+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/image');
  const chooser = page.waitForEvent('filechooser');
  await page.keyboard.press('Enter');
  await (
    await chooser
  ).setFiles({
    name: 'logo.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    ),
  });
  await p.locator('figure img').click();
  await button(page, '50%').click();
  await button(page, 'Caption').click();
  await page.getByLabel('caption', { exact: true }).fill('Logo');
  await button(page, 'Apply').click();
  await expect(p.locator('figcaption')).toHaveText('Logo');
});

test('filters include the first data row when headers are disabled', async ({ page }) => {
  await page.keyboard.type('/table');
  await page.keyboard.press('Enter');
  await page.keyboard.type('First');
  await button(page, 'Turn the header row on or off').click();
  const table = body(page).locator('table');
  await table.locator('tr').nth(1).locator('td').first().click();
  await page.keyboard.type('Second');
  await button(page, 'More ▾').click();
  const filter = page.getByLabel('Filter column', { exact: true });
  await filter.selectOption({ label: 'Second' });
  await expect(table.locator('tr').first()).toBeHidden();
  await filter.selectOption({ label: 'First' });
  await expect(table.locator('tr').first()).toBeVisible();
  await expect(table.locator('tr').nth(1)).toBeHidden();
});
