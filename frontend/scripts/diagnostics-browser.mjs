import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';

const origin = process.env.TRIVIA_BROWSER_ORIGIN ?? 'https://localhost:4420';
const browser = await chromium.launch({ channel: 'chrome', args: ['--no-sandbox'] });
try {
  const page = await browser.newPage({ ignoreHTTPSErrors: true });
  await page.goto(origin + '/login');
  const selector = page.getByLabel('Active backend');
  await expect(selector).toHaveValue('typescript');
  const rustRequests = [];
  page.on('request', (request) => {
    if (request.url().includes('/dev-backends/rust/')) rustRequests.push(request.url());
  });
  await selector.selectOption('rust');
  await expect(page.getByText('Rust prototype selected.', { exact: false })).toBeVisible();
  await expect(page.getByLabel('Password')).toHaveCount(0);
  assert.deepEqual(rustRequests, []);

  await page.goto(origin + '/dev/diagnostics');
  const versionRows = page.getByRole('region', { name: 'Version information' });
  const angularVersion = versionRows.getByRole('row', { name: /^Angular bundle/ });
  const typescriptVersion = versionRows.getByRole('row', { name: /^TypeScript API/ });
  const rustVersion = versionRows.getByRole('row', { name: /^Rust API/ });
  await expect(angularVersion.getByRole('cell').nth(1)).toHaveText(
    process.env.TRIVIA_EXPECT_ANGULAR_BUILD_ID ?? 'Unstamped',
  );
  if (process.env.TRIVIA_EXPECT_TYPESCRIPT_BUILD_ID)
    await expect(typescriptVersion.getByRole('cell').nth(1)).toHaveText(
      process.env.TRIVIA_EXPECT_TYPESCRIPT_BUILD_ID,
    );
  await expect(rustVersion.getByRole('cell').nth(2)).toHaveText(/^\d{4}-.*Z$/);
  if (process.env.TRIVIA_EXPECT_RUST_BUILD_ID)
    await expect(rustVersion.getByRole('cell').nth(1)).toHaveText(
      process.env.TRIVIA_EXPECT_RUST_BUILD_ID,
    );
  const typescript = page.getByRole('region', { name: 'TypeScript' });
  const rust = page.getByRole('region', { name: 'Rust' });
  const passed = async (panel) => {
    await expect(panel.getByText(/^HTTP 200/)).toBeVisible();
    await expect(panel.getByText('Connected', { exact: true })).toBeVisible();
    await expect(panel.getByText('Passed · WebSocket')).toBeVisible();
    await expect(panel.getByText(/^Verified · \d+ ms$/)).toBeVisible();
  };
  await page.getByRole('button', { name: 'Run both' }).click();
  await Promise.all([passed(typescript), passed(rust)]);

  await page.route('**/dev-backends/rust/version', (route) =>
    route.fulfill({ json: { buildId: 'invalid' } }),
  );
  await rust.getByRole('button', { name: 'Run Rust' }).click();
  await expect(rustVersion.getByText('Unavailable')).toBeVisible();
  await passed(rust);
  await page.unroute('**/dev-backends/rust/version');

  await page.route('**/dev-backends/rust/**', (route) => route.abort('connectionrefused'));
  await page.getByRole('button', { name: 'Run both' }).click();
  await expect(rust.getByText(/^Error:/)).toBeVisible();
  await expect(rustVersion.getByText('Unavailable')).toBeVisible();
  await expect(rust.getByText('Skipped · no connection')).toBeVisible();
  await passed(typescript);
  await page.unroute('**/dev-backends/rust/**');

  let pollingOnly = false;
  await page.route('**/dev-backends/rust/socket.io/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('transport') !== 'polling' || url.searchParams.has('sid')) {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    const packet = await response.text();
    assert.equal(packet[0], '0');
    const handshake = JSON.parse(packet.slice(1));
    assert.ok(handshake.upgrades.includes('websocket'));
    pollingOnly = true;
    await route.fulfill({ response, body: '0' + JSON.stringify({ ...handshake, upgrades: [] }) });
  });
  await rust.getByRole('button', { name: 'Run Rust' }).click();
  await expect(rust.getByText('Connected', { exact: true })).toBeVisible();
  await expect(rust.getByText(/^Verified · \d+ ms$/)).toBeVisible();
  await expect(rust.getByText(/^Failed · .*upgrade/i)).toBeVisible();
  assert.ok(pollingOnly);
} finally {
  await browser.close();
}
