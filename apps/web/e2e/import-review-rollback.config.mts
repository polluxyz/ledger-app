/** 手動執行基準升版與退版演練。需要本機的 957aaf84 提交。 */
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: 'import-review-rollback.rehearsal.mts',
  outputDir: '../test-results/import-review-rollback',
  workers: 1,
  retries: 0,
  timeout: 120_000,
});
