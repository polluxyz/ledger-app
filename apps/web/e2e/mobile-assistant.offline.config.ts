import { defineConfig } from '@playwright/test';

/** 手機操作的離線瀏覽器測試，只使用本機建置產物與虛構回應。 */
export default defineConfig({
  testDir: '.',
  testMatch: ['mobile-assistant.browser.ts', 'mobile-touch-fields.browser.ts'],
  workers: 2,
  retries: 0,
  use: { browserName: 'chromium', serviceWorkers: 'block' },
});
