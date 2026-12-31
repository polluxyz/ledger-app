/** 從正式桌機入口驗收匯入，只使用保留的本機專庫。 */
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: [
    'import-production.isolated.mts',
    'import-production-sources.isolated.mts',
    'import-production-corrections.isolated.mts',
  ],
  outputDir: '../test-results/import-production',
  workers: 1,
  retries: 0,
  timeout: 120_000,
  use: {
    browserName: 'chromium',
    viewport: { width: 1440, height: 960 },
    serviceWorkers: 'block',
    actionTimeout: 7_000,
  },
});
