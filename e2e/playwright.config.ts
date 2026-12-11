import { defineConfig, devices } from 'playwright/test';

const TAG = process.env.REPORT_TAG ?? 'local';

/**
 * Projects run in order (workers: 1) because several suites restart the backend to clear the
 * shared-client session described in BUG-002. "as-shipped" deliberately logs in through the backend
 * and therefore leaves it in the broken state — it runs last.
 */
export default defineConfig({
  testDir: './tests',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  workers: 1,
  fullyParallel: false,
  retries: 0,
  outputDir: `./reports/${TAG}/artifacts`,
  reporter: [['list'], ['json', { outputFile: `./reports/${TAG}/results.json` }], ['html', { outputFolder: `./reports/${TAG}/html`, open: 'never' }]],
  use: {
    baseURL: process.env.WEB_URL ?? 'http://localhost:8081',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
    actionTimeout: 15_000,
  },
  projects: [
    { name: 'isolated-api', testMatch: /(30|40|50)-.*\.spec\.ts/ },
    { name: 'isolated-ui', testMatch: /(00|10|20|60|65)-.*\.spec\.ts/, use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    { name: 'responsive', testMatch: /70-.*\.spec\.ts/ },
    { name: 'as-shipped', testMatch: /90-.*\.spec\.ts/, use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
  ],
});
