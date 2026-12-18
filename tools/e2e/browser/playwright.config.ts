import { defineConfig } from '@playwright/test';

/**
 * Browser tests of the admin portal, against the stack tools/e2e/run.sh starts (the portal
 * and the APIs behind the `gateway` service on port 18000). Run after the API suite.
 */
export default defineConfig({
  testDir: '.',
  testMatch: '*.pw.ts',
  timeout: 120_000,
  expect: { timeout: 30_000 },
  workers: 1,
  reporter: [
    ['list'],
    ['html', { outputFolder: '../../../dist/e2e-browser/report', open: 'never' }],
  ],
  outputDir: '../../../dist/e2e-browser/results',
  use: {
    baseURL: process.env['E2E_PORTAL_URL'] ?? 'http://127.0.0.1:18000',
    browserName: 'chromium',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
