import { defineConfig } from '@playwright/test';

/** 單獨執行手機助手的瀏覽器測試，直接使用本機建置產物和虛構回應。 */
export default defineConfig({
  testDir: '.',
  testMatch: 'mobile-assistant.browser.ts',
  workers: 2,
  retries: 0,
  use: { browserName: 'chromium', serviceWorkers: 'block' },
});
