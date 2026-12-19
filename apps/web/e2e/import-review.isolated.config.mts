/** 獨立離線驗收。只載入匯入測試，使用隨機回環埠。 */
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: 'import-review.isolated.mts',
  workers: 1,
  retries: 0,
  timeout: 120_000,
  use: { browserName: 'chromium', viewport: { width: 1440, height: 960 } },
});
