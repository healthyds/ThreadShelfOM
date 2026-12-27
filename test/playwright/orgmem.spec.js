import { spawn } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test as base, expect } from '@playwright/test';
import { repoRoot, stopChildProcess, waitForHealth } from '../shared/helpers.js';
import { createWorkspace, qmdRuntime } from '../shared/orgmem.js';

/** Set ORGMEM_SCREENSHOTS to a folder to keep synthetic screenshots of the main views. */
const shots = process.env.ORGMEM_SCREENSHOTS;
const shot = async (page, name) => {
  if (!shots) return;
  await page.waitForTimeout(400); // The page fades in.
  await page.screenshot({ path: join(shots, `${name}.png`) });
};

const test = base.extend({
  reader: [
    async ({}, use) => {
      const space = await createWorkspace({ qmd: Boolean(qmdRuntime) });
      const { file, config } = await space.configure({ label: 'OrgMem Alpha' });
      const port = String(5900 + Math.floor(Math.random() * 90));
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
        cwd: repoRoot,
        env: {
          ...process.env,
          PORT: port,
          HOST: '127.0.0.1',
          ORGMEM_CONFIG: file,
          THREADSHELF_DATA_DIR: join(space.root, 'threadshelf'),
          CODEX_HOME: join(space.root, 'codex-home'),
          CLAUDE_CONFIG_DIR: join(space.root, 'claude-home'),
          THREADSHELF_DISABLE_DEFAULT_MODEL_PATHS: '1',
          OPENROUTER_API_KEY: '',
          STRATA_BASE_URL: 'http://127.0.0.1:9',
        },
        stdio: 'ignore',
      });
      try {
        const url = `http://127.0.0.1:${port}`;
        await waitForHealth(url);
        await use({ url, config, space });
      } finally {
        await stopChildProcess(child);
        await space.cleanup();
      }
    },
    { scope: 'worker' },
  ],
  outside: async ({ page }, use) => {
    const requests = [];
    page.on('request', (request) => {
      if (!/^(http:\/\/127\.0\.0\.1:|data:|blob:)/.test(request.url()))
        requests.push(request.url());
    });
    await use(requests);
    expect(requests).toEqual([]);
  },
});

const search = async (page, reader, query) => {
  await page.goto(`${reader.url}/orgmem`);
  await page.fill('#orgmemQuery', query);
  await page.keyboard.press('Enter');
};
const current = (page) => page.locator('.turn[data-current="true"]');

test('search, open the matching message and return to the same result', async ({
  page,
  reader,
  outside,
}) => {
  await search(page, reader, 'ORCHARD-17');
  const cards = page.locator('.om-open');
  await expect(cards.first()).toBeVisible();
  const before = await cards.evaluateAll((all) => all.map((card) => card.dataset.note));
  expect(before.length).toBeGreaterThan(3);
  await shot(page, 'search_dark');

  const chosen = page.locator('.om-open', { hasText: 'Orchard irrigation plan' });
  await chosen.focus();
  await page.keyboard.press('Enter');
  await expect(current(page)).toContainText('ORCHARD-17');
  await expect(current(page)).toHaveAttribute('data-seq', '4');
  await expect(page.locator('.turn[data-seq="3"]')).toContainText('What did we call the valve');
  await expect(current(page).locator('mark')).toHaveText('ORCHARD-17');
  await shot(page, 'reader_dark');

  await page.keyboard.press('Escape');
  await expect(chosen).toBeFocused();
  expect(await cards.evaluateAll((all) => all.map((card) => card.dataset.note))).toEqual(before);
  await page.keyboard.press('ArrowUp');
  await expect(chosen).not.toBeFocused();
  expect(outside).toEqual([]);
});

test('scopes, no results and honest search labels', async ({ page, reader }) => {
  await search(page, reader, 'nonexistentword');
  await expect(page.getByText('No matches')).toBeVisible();
  await page.fill('#orgmemQuery', 'ORCHARD-17');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Documents', exact: true }).click();
  await expect(page.locator('.om-open')).toHaveCount(1);
  await expect(page.getByText('Keyword search, matches words rather than meaning')).toBeVisible();
  await expect(page.getByText(/more like this/i)).toHaveCount(0);
  await expect(page.getByText(/Static snapshot, .* old/)).toBeVisible();
  await page.fill('#orgmemQuery', '17');
  await page.keyboard.press('Enter');
  await expect(page.locator('.om-open').first()).toBeVisible();
  await page.reload();
  await expect(page.locator('#orgmemQuery')).toHaveValue('17');
});

test('keyboard steps through matches and turns of a long thread', async ({ page, reader }) => {
  await search(page, reader, '"cobalt lantern"');
  await page.locator('.om-open').first().click();
  await expect(current(page)).toHaveAttribute('data-seq', '114');
  await page.keyboard.press('n');
  await expect(current(page)).toHaveAttribute('data-seq', '286');
  await expect(current(page)).toBeInViewport();
  await expect(page.getByRole('button', { name: /Previous match/ })).toBeInViewport();
  await expect(page.getByRole('button', { name: /Next match/ })).toBeDisabled();
  await page.keyboard.press('j');
  await expect(current(page)).toHaveAttribute('data-seq', '287');
  await page.keyboard.press('k');
  await page.keyboard.press('p');
  await expect(current(page)).toHaveAttribute('data-seq', '114');
  const count = await page.locator('.turn').count();
  await page.getByRole('button', { name: 'Load later turns' }).click();
  await expect(page.locator('.turn')).toHaveCount(count + 40);
});

test('archived markup stays inert', async ({ page, reader, outside }) => {
  await search(page, reader, 'marmalade');
  await page.locator('.om-open').first().click();
  await expect(page.locator('.turn')).toHaveCount(2);
  const body = page.locator('.thread-body');
  await expect(body).toContainText('<script>window.pwned=1</script>');
  await expect(body).toContainText('Image not loaded: tracker');
  await expect(body).toContainText('(https://example.invalid/guide)');
  await expect(body.locator('a, img, script, iframe')).toHaveCount(0);
  expect(await page.evaluate(() => window.pwned)).toBeUndefined();
  expect(outside).toEqual([]);
});

test('attachments, retrieval and branches link both ways', async ({ page, reader }) => {
  await search(page, reader, '"rootstock seed"');
  await page.locator('.om-open').first().click();
  await expect(page.locator('.om-related .btn')).toHaveCount(3);
  await page.getByRole('button', { name: 'Retrieved passages s2' }).click();
  await expect(page.locator('.om-note')).toContainText('tolerates clay');
  await page.getByRole('button', { name: 'Used in turn 2 of Seed inventory' }).click();
  await expect(current(page)).toHaveAttribute('data-seq', '2');
  await page.getByRole('button', { name: 'Open alternate branch' }).click();
  await expect(page.locator('.thread-body')).toContainText('heliotrope');
  await expect(page.getByText('Alternate branch.')).toBeVisible();
});

test('copy and export', async ({ page, reader, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await search(page, reader, 'café');
  await page.locator('.om-open').first().click();
  await expect(current(page)).toBeVisible();
  await page.keyboard.press('c');
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toContain('Résumé of the naïve café menu, 日本語の質問');
  for (const format of ['md', 'json']) {
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: `Export .${format}` }).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^[a-zA-Z0-9_.-]+$/);
    expect(await readFile(await download.path(), 'utf8')).toContain('👩🏽‍🌾 The code is C++/CLI #42.');
  }
});

test('continue locally, reload and continue the same branch', async ({ page, reader }) => {
  await search(page, reader, '"amber telescope"');
  await page.locator('.om-open').first().click();
  await page.getByRole('button', { name: 'Continue from the last turn' }).click();
  await expect(page.locator('#omDestination')).toContainText('Nothing leaves this computer');
  await expect(page.locator('#omContext summary')).toContainText('4 of 4 turns included');
  await page.locator('#omContext summary').click();
  await page.fill('#omPrompt', 'Which folder was it in?');
  await shot(page, 'continuation_dark');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.locator('.om-new-turn[data-role="assistant"]')).toContainText('Stub reply');
  await page.reload();
  await page.locator('.om-branch summary').click();
  await expect(page.locator('.om-branch')).toContainText('Which folder was it in?');
  await page.getByRole('button', { name: 'Continue this branch' }).click();
  await page.fill('#omPrompt', 'And the date?');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.locator('.om-composer .om-new-turn')).toHaveCount(4);
  const files = await readdir(reader.config.continuations);
  expect(files).toHaveLength(1);
});

test('Dark, AMOLED and Light keep their contrast rules', async ({ page, reader }) => {
  const background = (selector) =>
    page
      .locator(selector)
      .first()
      .evaluate((node) => getComputedStyle(node).backgroundColor);
  await search(page, reader, 'ORCHARD-17');
  const toggle = page.locator('.theme-toggle').first();
  await expect(toggle).toHaveAttribute('title', 'Switch to AMOLED theme');
  await toggle.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'amoled');
  expect(await background('body')).toBe('rgb(0, 0, 0)');
  const chip = page.locator('.om-open .r-title').first();
  await expect(chip).toHaveCSS('color', 'rgb(255, 255, 255)');
  await expect(page.locator('.r-snippet mark').first()).toHaveCSS(
    'background-color',
    'rgb(97, 68, 0)',
  );
  await shot(page, 'search_amoled');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'amoled');
  await page.locator('.om-open').first().focus();
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('.om-open').nth(1)).toHaveCSS('outline-width', '2px');
  await page.locator('.om-open', { hasText: 'Orchard irrigation plan' }).click();
  const disabled = page.locator('.om-actions .btn:disabled').first();
  await expect(disabled).toHaveCSS('border-style', 'dashed');
  await expect(disabled).toHaveCSS('opacity', '1');
  await shot(page, 'reader_amoled');
  await toggle.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await shot(page, 'reader_light');
  await toggle.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});
