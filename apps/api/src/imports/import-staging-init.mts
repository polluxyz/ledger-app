/** 操作者在掛載的新磁碟上建立世代標記。 */
import { readImportSettings } from '../config/import-env.js';
import { initializeMountedStaging } from './import-staging-disk.js';

try {
  const { disk } = readImportSettings(process.env);
  if (!disk || process.argv.length !== 2) throw new Error('IMPORT_STAGING_INIT_REFUSED');
  initializeMountedStaging(disk);
} catch {
  console.error('IMPORT_STAGING_INIT_REFUSED');
  process.exitCode = 1;
}
