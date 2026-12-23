/** 管理者確認還原狀態後放行本次開機的匯入，也可隨時撤銷。 */
import { readImportSettings } from '../config/import-env.js';
import { manageImportPermit } from './import-boot-permit.js';

try {
  manageImportPermit(process.argv.slice(2), readImportSettings(process.env).disk);
} catch {
  console.error('IMPORT_RELEASE_REFUSED');
  process.exitCode = 1;
}
