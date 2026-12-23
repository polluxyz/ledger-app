/** 核對掛載點與世代標記，也提供離線測試初始化標記的共用函式。 */
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { ImportDiskSettings } from '../config/import-env';

export interface MountIdentity {
  device: string;
  inode: string;
}
export interface GenerationMarker {
  generation: string;
  createdAt: number;
  id: string;
}
export type StagingDisk = MountIdentity & GenerationMarker;
const uuidV4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

const decodedWorkName = /^ledger-import-(?:(\d{1,16})-)?(?:([a-f0-9-]{36})-)?[a-zA-Z0-9]{6}$/;

export function decodeWorkIdentity(
  name: string,
): { expiresAt?: number; fileId?: string } | undefined {
  const match = decodedWorkName.exec(name);
  if (!match) return;
  const expiresAt = match[1] === undefined ? undefined : Number(match[1]);
  if (expiresAt !== undefined && !Number.isSafeInteger(expiresAt)) return;
  return { expiresAt, fileId: match[2] };
}

export function isBusyFile(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'EBUSY';
}

/** 只在檔案系統操作的錯誤邊界使用，避免把來源串流錯誤視為磁碟故障。 */
export function isImportStorageFault(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    ['EIO', 'ENOSPC', 'EDQUOT', 'EROFS', 'ENODEV', 'ENXIO', 'ESTALE', 'EACCES', 'EPERM'].includes(
      String(error.code),
    )
  );
}

export interface PermitLocation {
  directory: string;
  owner: number;
  // Windows 離線測試以相同的檔案模擬 Unix 的寫入權限。
  windowsTestMode?: boolean;
}

export function inspectDirectory(path: string): MountIdentity {
  const info = lstatSync(path, { bigint: true });
  if (!info.isDirectory()) throw new Error('IMPORT_DISK_INVALID');
  return { device: String(info.dev), inode: String(info.ino) };
}

export function sameDirectory(first: MountIdentity, second: MountIdentity): boolean {
  return first.device === second.device && first.inode === second.inode;
}

export function sameStagingDisk(first: StagingDisk, second: StagingDisk): boolean {
  return (
    sameDirectory(first, second) &&
    first.generation === second.generation &&
    first.id === second.id &&
    first.createdAt === second.createdAt
  );
}

export function inspectMount(root: string): MountIdentity {
  const directory = inspectDirectory(root);
  const parent = lstatSync(dirname(resolve(root)), { bigint: true });
  if (directory.device === String(parent.dev)) throw new Error('IMPORT_DISK_INVALID');
  return directory;
}

/** 檢查開啟的檔案本身，避免先查路徑再讀取時被換成其他檔案。 */
export function readSmallFile(
  path: string,
  trusted: (info: Stats) => boolean = () => true,
): unknown {
  if (!lstatSync(path).isFile()) throw new Error('IMPORT_FILE_INVALID');
  const file = openSync(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const info = fstatSync(file);
    if (!info.isFile() || info.nlink !== 1 || info.size > 1024 || !trusted(info)) {
      throw new Error('IMPORT_FILE_INVALID');
    }
    return JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } finally {
    closeSync(file);
  }
}

export function readGenerationMarker(root: string, expected: string): GenerationMarker {
  const marker = readSmallFile(join(root, 'generation')) as Partial<GenerationMarker> | null;
  if (
    !marker ||
    !expected ||
    marker.generation !== expected ||
    typeof marker.id !== 'string' ||
    !uuidV4.test(marker.id) ||
    typeof marker.createdAt !== 'number' ||
    !Number.isSafeInteger(marker.createdAt) ||
    marker.createdAt < 0
  ) {
    throw new Error('IMPORT_GENERATION_INVALID');
  }
  return { generation: expected, id: marker.id, createdAt: marker.createdAt };
}

export function readStagingDisk(settings: ImportDiskSettings, mount = inspectMount): StagingDisk {
  return { ...mount(settings.root), ...readGenerationMarker(settings.root, settings.generation) };
}

function trusted(info: Stats, { owner, windowsTestMode }: PermitLocation): boolean {
  return (
    info.uid === owner &&
    ((windowsTestMode && process.platform === 'win32') || (info.mode & 0o022) === 0)
  );
}

export const importPermitName = 'permit';

export function verifyPermitDirectory(location: PermitLocation): void {
  const info = lstatSync(location.directory);
  if (!info.isDirectory() || !trusted(info, location)) throw new Error('IMPORT_PERMIT_INVALID');
}

/** 每次放行產生新識別值，讓 API 察覺兩次讀取之間的撤銷及重新放行。 */
export function readImportPermit(disk: StagingDisk, location: PermitLocation): string | undefined {
  try {
    verifyPermitDirectory(location);
    const permit = readSmallFile(join(location.directory, importPermitName), (info) =>
      trusted(info, location),
    ) as StagingDisk & { releaseId?: unknown };
    if (
      sameStagingDisk(disk, permit) &&
      typeof permit.releaseId === 'string' &&
      uuidV4.test(permit.releaseId)
    )
      return permit.releaseId;
  } catch {
    return undefined;
  }
}

/** 指令在呼叫前核對掛載點。測試可在自己的空目錄明確建立標記。 */
export function initializeGenerationMarker(
  { root, generation }: ImportDiskSettings,
  createdAt = Date.now(),
): void {
  if (
    !/^[A-Za-z0-9_-]{1,128}$/.test(generation) ||
    !lstatSync(root).isDirectory() ||
    readdirSync(root).some(
      (entry) => entry !== 'lost+found' || !lstatSync(join(root, entry)).isDirectory(),
    )
  ) {
    throw new Error('IMPORT_STAGING_INIT_REFUSED');
  }
  const marker: GenerationMarker = { generation, createdAt, id: randomUUID() };
  writeFileSync(join(root, 'generation'), JSON.stringify(marker) + '\n', {
    flag: 'wx',
    mode: 0o644,
  });
}

export function initializeMountedStaging(disk: ImportDiskSettings, mount = inspectMount): void {
  mount(disk.root);
  initializeGenerationMarker(disk);
}
