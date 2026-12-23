/** 啟動許可只在 /run 保留，並綁定掛載點和世代標記。 */
import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ImportDiskSettings } from '../config/import-env';
import {
  inspectMount,
  importPermitName,
  readImportPermit,
  readStagingDisk,
  verifyPermitDirectory,
  type PermitLocation,
  type StagingDisk,
} from './import-staging-disk';

export const IMPORT_PERMIT_DIRECTORY = '/run/ledger-import';
export const IMPORT_RELEASE_CONFIRMATION = '--confirm-no-restore-or-restore-complete';

export const productionPermit: PermitLocation = { directory: IMPORT_PERMIT_DIRECTORY, owner: 0 };

export function hasImportPermit(disk: StagingDisk, location = productionPermit): boolean {
  return readImportPermit(disk, location) !== undefined;
}

/** 先完成所有檢查，再原子替換許可，讓執行中的 API 讀到完整內容。 */
export function manageImportPermit(
  args: readonly string[],
  disk: ImportDiskSettings | undefined,
  options = { ...productionPermit, uid: process.getuid?.(), mount: inspectMount },
): void {
  const { directory, uid, owner, mount } = options;
  if (uid !== owner || args.length !== 1) throw new Error('IMPORT_RELEASE_REFUSED');
  if (args[0] === '--revoke') {
    if (!lstatSync(directory, { throwIfNoEntry: false })) return;
    verifyPermitDirectory(options);
    rmSync(join(directory, importPermitName), { force: true });
    return;
  }
  if (args[0] !== IMPORT_RELEASE_CONFIRMATION || !disk) throw new Error('IMPORT_RELEASE_REFUSED');
  const identity = readStagingDisk(disk, mount);
  if (mkdirSync(directory, { recursive: true, mode: 0o755 })) chmodSync(directory, 0o755);
  verifyPermitDirectory(options);
  const temporary = join(directory, randomUUID());
  writeFileSync(temporary, JSON.stringify({ ...identity, releaseId: randomUUID() }) + '\n', {
    flag: 'wx',
    mode: 0o644,
  });
  try {
    chmodSync(temporary, 0o644);
    renameSync(temporary, join(directory, importPermitName));
  } finally {
    rmSync(temporary, { force: true });
  }
}
