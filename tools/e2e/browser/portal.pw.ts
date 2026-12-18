import { expect, Page, test } from '@playwright/test';

const accounts = {
  admin: { email: 'admin@example.com', password: 'E2e-Admin-Password-1' },
  viewer: { email: 'viewer@example.com', password: 'E2e-Viewer-Password-1' },
};
const FLEET_SIZE = 5;
/** A model no simulated device has, so the campaign created here updates nothing. */
const MODEL = 'E2E-BROWSER';

async function signIn(page: Page, account: { email: string; password: string }): Promise<void> {
  await page.goto('/login');
  await page.getByTestId('login-email').fill(account.email);
  await page.getByTestId('login-password').fill(account.password);
  await page.getByTestId('login-submit').click();
  await expect(page).toHaveURL(/\/dashboard$/);
}

test('refuses a wrong password, then signs in and shows the live fleet', async ({ page }) => {
  await page.goto('/dashboard');
  await expect(page).toHaveURL(/\/login/);

  await page.getByTestId('login-email').fill(accounts.viewer.email);
  await page.getByTestId('login-password').fill('not-the-password');
  await page.getByTestId('login-submit').click();
  await expect(page.getByTestId('login-error')).toBeVisible();

  await signIn(page, accounts.viewer);
  await expect(page.getByRole('heading', { name: 'Fleet overview' })).toBeVisible();
  const online = page.locator('app-kpi-card', { hasText: 'Online now' }).locator('.value');
  await expect(online).toHaveText(String(FLEET_SIZE));
  // The summary stream keeps the page current.
  await expect(page.locator('.refresh-status')).toContainText('Updated');

  // A viewer sees the catalog but cannot upload.
  await page.goto('/firmware');
  await expect(page.getByRole('heading', { name: 'Firmware', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Upload firmware' })).toHaveCount(0);
});

test('releases firmware: upload, approve and schedule a campaign', async ({ page }) => {
  const version = `3.0.${Date.now() % 100_000}`;
  await signIn(page, accounts.admin);

  await page.goto('/firmware');
  await page.getByLabel('Model ID').fill(MODEL);
  await page.getByLabel('Semantic version').fill(version);
  await page.locator('input[type="file"]').setInputFiles({
    name: `firmware-${version}.bin`,
    mimeType: 'application/octet-stream',
    buffer: Buffer.from(`browser test build ${version}`),
  });
  await page.getByRole('button', { name: 'Upload' }).click();

  const row = page.getByRole('row', { name: new RegExp(`v${version.replace(/\./g, '\\.')}`) });
  await expect(row).toContainText('Pending approval');
  await row.getByRole('button', { name: 'Approve' }).click();
  await expect(row).toContainText('Approved');

  await page.goto('/ota-updates/new');
  await page.getByRole('combobox', { name: 'Firmware to deploy' }).click();
  await page.getByRole('option', { name: `${MODEL} · v${version}` }).click();
  await expect(page.getByLabel('Campaign name')).toHaveValue(`${MODEL} v${version} rollout`);
  await page.getByLabel('Rollout start time').fill('2030-01-01T09:00');
  await page.getByRole('button', { name: 'Add stage' }).click();
  await page.getByRole('button', { name: 'Create campaign' }).click();

  await expect(page).toHaveURL(/\/ota-updates\/[0-9a-f-]{36}$/);
  await expect(page.getByRole('heading', { name: `${MODEL} v${version} rollout` })).toBeVisible();
});

test('signs in through the identity provider and creates the account', async ({ page }) => {
  await page.goto('/login');
  await page.getByTestId('login-sso').click();

  // The mock provider signs in at once and sends the browser back with a session.
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto('/settings');
  await expect(page.getByText('sso.operator@example.com')).toBeVisible();
  await expect(page.getByRole('main').getByText('SSO Operator')).toBeVisible();
});
