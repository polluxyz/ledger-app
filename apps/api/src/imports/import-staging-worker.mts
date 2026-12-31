/** 單一工作執行緒持有 SQLite 連線與已發布檔案的讀寫權。 */
import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statfsSync,
  unlinkSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import type { ReviewReason } from './import-review-reasons.js';
import type {
  BatchScope,
  DocumentScope,
  DraftInput,
  DraftMatch,
  DraftValues,
  ImportJob,
  ImportPage,
  OwnerScope,
  PageQuery,
  SourcePosition,
  SourceRow,
  StagingWorkerOptions,
  WorkerRequest,
} from './import-staging.types.js';

// 測試直接啟動 TypeScript，建置後則使用 JavaScript。
const reviewModule = import.meta.url.endsWith('.mts')
  ? './import-review-store.mts'
  : './import-review-store.mjs';
const { ReviewStore, ReviewStoreError, reviewDeadlines, reviewSchema, statement } = (await import(
  reviewModule
)) as typeof import('./import-review-store.mjs');
const usageModule = import.meta.url.endsWith('.mts')
  ? './import-recognition-usage.mts'
  : './import-recognition-usage.mjs';
const {
  initializeRecognitionUsage,
  refundRecognitionUsage,
  usedRecognitionPages,
  updateRecognitionUsage,
} = (await import(usageModule)) as typeof import('./import-recognition-usage.mjs');

const diskModule = import.meta.url.endsWith('.mts')
  ? './import-staging-disk.ts'
  : './import-staging-disk.js';
const {
  decodeWorkIdentity,
  inspectDirectory,
  isBusyFile,
  isImportStorageFault,
  readGenerationMarker,
  readImportPermit,
  readStagingDisk,
  sameDirectory,
  sameStagingDisk,
} = (await import(diskModule)) as typeof import('./import-staging-disk.js');
const { root, generation, capacity, mountedDisk, permit, allowedUserIds, wallClock } =
  workerData as StagingWorkerOptions;
const allowed = allowedUserIds && new Set(allowedUserIds);
const inAllowList = ({ uploaderId }: OwnerScope): boolean =>
  !allowed || allowed.has(uploaderId.toLowerCase());
let permitId: string | undefined;
let requestTime = 0;
const stoppedUploads = new Map<string, boolean>();
const fileWrites = new Map<string, 'upload' | 'decode'>();
const deferredOrphans = new Map<
  string,
  { area: 'work' | 'files'; name: string; expiresAt: number }
>();
const busyThisRequest = new Set<string>();
const day = 86_400_000;
const mib = 1024 * 1024;
const uploadReservation = 16 * mib;
const decodeReservation = 64 * mib;
const limits = capacity ?? { batch: 256 * mib, uploader: 512 * mib, total: 1024 * mib };
// 解碼器在寫頁前限制累計輸出。單次上傳持有一份原檔及這組工作頁。
const documentLimit = Math.min(limits.document ?? Infinity, 128 * mib);
const scopeColumns = 'ledgerId, uploaderId, batchId';
const scoped = 'ledgerId = ? AND uploaderId = ? AND batchId = ?';
const owned = 'ledgerId = ? AND uploaderId = ?';
const documentScoped = scoped + ' AND documentId = ?';
const scopedColumns = 'ledgerId TEXT NOT NULL, uploaderId TEXT NOT NULL, batchId TEXT NOT NULL';
const batchParent =
  'FOREIGN KEY (ledgerId, uploaderId, batchId) REFERENCES batches ON DELETE CASCADE';
const documentParent =
  'FOREIGN KEY (ledgerId, uploaderId, batchId, documentId) REFERENCES documents ON DELETE CASCADE';
// 來源列仍被有效草稿引用時，保留到最後一份草稿到期。
const linkedSourceDrafts = `FROM draft_sources s JOIN drafts d
    ON d.ledgerId = s.ledgerId AND d.uploaderId = s.uploaderId AND d.batchId = s.batchId AND d.id = s.draftId
  WHERE s.ledgerId = source_rows.ledgerId AND s.uploaderId = source_rows.uploaderId
    AND s.batchId = source_rows.batchId AND s.documentId = source_rows.documentId
    AND s.ordinal = source_rows.ordinal`;
const visibleSource = `(source_rows.expiresAt > ? OR EXISTS (
  SELECT 1 ${linkedSourceDrafts} AND d.expiresAt > ?
))`;

function ensureDirectory(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  if (!lstatSync(path).isDirectory()) throw new Error('暫存目錄無效');
}

const rootIdentity = inspectDirectory(root);
const identity = readGenerationMarker(root, generation);
const areaPaths = ['work', 'files'].map((area) => join(root, area));
function verifyRoot(): void {
  const current = readGenerationMarker(root, generation);
  if (
    !sameDirectory(rootIdentity, inspectDirectory(root)) ||
    current.id !== identity.id ||
    current.createdAt !== identity.createdAt ||
    (mountedDisk && !sameStagingDisk(mountedDisk, readStagingDisk({ root, generation })))
  )
    throw unavailable();
}
verifyRoot();
const marker = join(root, 'generation');

const databasePath = join(root, 'staging.sqlite');
const leasePath = join(root, 'owner.sqlite');
for (const path of [
  databasePath,
  databasePath + '-wal',
  databasePath + '-shm',
  databasePath + '-journal',
  leasePath,
  leasePath + '-journal',
]) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error('暫存資料庫路徑無效');
}

function verifyIdentity(database: DatabaseSync): boolean {
  const tables = database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
  if (!tables.length) return false;
  if (!tables.some(({ name }) => name === 'staging_identity'))
    throw new Error('IMPORT_GENERATION_INVALID');
  const ids = database.prepare('SELECT id, generation FROM staging_identity').all();
  if (ids.length !== 1 || ids[0]?.id !== identity.id || ids[0]?.generation !== generation)
    throw new Error('IMPORT_GENERATION_INVALID');
  return true;
}

function verifyExistingDatabase(): void {
  if (!lstatSync(databasePath, { throwIfNoEntry: false })) return;
  // 日誌沒有資料時用不可變模式，讓唯讀核對也不建立日誌副檔。
  const path = lstatSync(databasePath + '-wal', { throwIfNoEntry: false })?.size
    ? databasePath
    : `${pathToFileURL(databasePath).href}?immutable=1`;
  const existing = new DatabaseSync(path, { readOnly: true, timeout: 1000 });
  try {
    verifyIdentity(existing);
  } finally {
    existing.close();
  }
}

// 拒絕舊資料前不建目錄、切換日誌或清除資料。
const hadLease = lstatSync(leasePath, { throwIfNoEntry: false });
if (!hadLease) verifyExistingDatabase();
// SQLite 在執行緒結束後釋放這把鎖，因此續辦不依賴程序自行清除鎖檔。
const lease = new DatabaseSync(leasePath, { timeout: 1000 });
lease.exec('BEGIN EXCLUSIVE');
if (hadLease) verifyExistingDatabase();
const areas = areaPaths.map((path) => {
  ensureDirectory(path);
  return { path, identity: inspectDirectory(path) };
});

function verifyDisk(): void {
  try {
    verifyRoot();
    for (const area of areas) {
      if (
        area.identity.device !== rootIdentity.device ||
        !sameDirectory(area.identity, inspectDirectory(area.path))
      )
        throw unavailable();
    }
  } catch {
    disabled = true;
    throw unavailable();
  }
}

function verifyPermit(): void {
  if (
    permitId !== undefined &&
    (!permit || readImportPermit(permit.disk, permit.location) !== permitId)
  )
    throw new ImportError(403, 'IMPORT_NOT_OPEN', 'Import is not open.');
}

function readStagedFile(path: string): Buffer {
  verifyDisk();
  verifyPermit();
  return readFileSync(path);
}

const sqliteTimeout = 1000;
const db = new DatabaseSync(databasePath, { timeout: sqliteTimeout });
const existingSchema = verifyIdentity(db);
const reviewStore = new ReviewStore(db, generation, validateValues);
const postingLocks = new Map<string, string>();
const recognitionDebits = new Map<string, { at: number; uploaderId: string; pages: number }>();
const postingSchema = `
  CREATE TABLE IF NOT EXISTS posting_progress (
    ${scopedColumns}, groupId TEXT NOT NULL,
    PRIMARY KEY (${scopeColumns}, groupId), ${batchParent}
  );`;
const postingFailureSchema = `
  CREATE TABLE IF NOT EXISTS posting_failures (
    ${scopedColumns}, previewId TEXT NOT NULL, groupId TEXT NOT NULL,
    code TEXT NOT NULL, expiresAt INTEGER NOT NULL,
    PRIMARY KEY (${scopeColumns}, previewId, groupId), ${batchParent}
  );
  CREATE INDEX IF NOT EXISTS posting_failure_expiry ON posting_failures (expiresAt);`;
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA secure_delete = ON;
  PRAGMA temp_store = MEMORY;
  PRAGMA cache_spill = OFF;
  PRAGMA wal_autocheckpoint = 1;
`);
const schema = `
  CREATE TABLE staging_identity (
    slot INTEGER PRIMARY KEY CHECK (slot = 1), id TEXT NOT NULL, generation TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS batches (
    ${scopedColumns}, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, version INTEGER NOT NULL,
    PRIMARY KEY (${scopeColumns})
  );
  CREATE INDEX IF NOT EXISTS batch_order ON batches (ledgerId, uploaderId, updatedAt DESC, batchId);
  CREATE TABLE IF NOT EXISTS documents (
    ${scopedColumns}, documentId TEXT NOT NULL, sourceType TEXT NOT NULL, uploadedAt INTEGER NOT NULL,
    expiresAt INTEGER NOT NULL, contentVersion INTEGER NOT NULL, previewVersion INTEGER NOT NULL,
    status TEXT NOT NULL, pageCount INTEGER NOT NULL, pagesDone INTEGER NOT NULL,
    progressVersion INTEGER NOT NULL, executionId TEXT, failureCode TEXT,
    originalPageOffset INTEGER NOT NULL, contentDigest TEXT NOT NULL, pageDigests TEXT NOT NULL,
    rowsDone INTEGER NOT NULL DEFAULT 0,
    recognitionMaxPages INTEGER NOT NULL DEFAULT 4 CHECK (recognitionMaxPages IN (1, 2, 4)),
    PRIMARY KEY (${scopeColumns}, documentId), ${batchParent}
  );
  CREATE INDEX IF NOT EXISTS document_queue ON documents (status, uploadedAt, documentId);
  CREATE UNIQUE INDEX IF NOT EXISTS single_processing_document ON documents (status)
    WHERE status = 'PROCESSING';
  CREATE TABLE IF NOT EXISTS files (
    ${scopedColumns}, documentId TEXT NOT NULL, fileId TEXT NOT NULL UNIQUE,
    bytes INTEGER NOT NULL, contentVersion INTEGER NOT NULL, expiresAt INTEGER NOT NULL, digest TEXT NOT NULL,
    PRIMARY KEY (${scopeColumns}, documentId), ${documentParent}
  );
  CREATE TABLE IF NOT EXISTS incoming (
    ${scopedColumns}, fileId TEXT PRIMARY KEY, receivedAt INTEGER NOT NULL,
    decodeBytes INTEGER NOT NULL DEFAULT 0, ${batchParent}
  );
  CREATE TABLE IF NOT EXISTS source_rows (
    ${scopedColumns}, documentId TEXT NOT NULL, ordinal INTEGER NOT NULL,
    disposition TEXT NOT NULL, payload TEXT NOT NULL, expiresAt INTEGER NOT NULL,
    PRIMARY KEY (${scopeColumns}, documentId, ordinal), ${documentParent}
  );
  CREATE TABLE IF NOT EXISTS positions (
    ${scopedColumns}, documentId TEXT NOT NULL, ordinal INTEGER NOT NULL, positionOrdinal INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (${scopeColumns}, documentId, ordinal, positionOrdinal),
    FOREIGN KEY (${scopeColumns}, documentId, ordinal) REFERENCES source_rows ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS drafts (
    ${scopedColumns}, documentId TEXT NOT NULL, id TEXT NOT NULL, groupId TEXT NOT NULL,
    status TEXT NOT NULL, createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (${scopeColumns}, id), ${documentParent}
  );
  CREATE INDEX IF NOT EXISTS draft_status ON drafts (${scopeColumns}, status, id);
  CREATE TABLE IF NOT EXISTS draft_sources (
    ${scopedColumns}, documentId TEXT NOT NULL, ordinal INTEGER NOT NULL, draftId TEXT NOT NULL,
    PRIMARY KEY (${scopeColumns}, documentId, ordinal, draftId),
    FOREIGN KEY (${scopeColumns}, documentId, ordinal) REFERENCES source_rows ON DELETE CASCADE,
    FOREIGN KEY (${scopeColumns}, draftId) REFERENCES drafts ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS proposals (
    ${scopedColumns}, documentId TEXT NOT NULL, id TEXT NOT NULL, status TEXT NOT NULL,
    expiresAt INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (${scopeColumns}, id), ${documentParent}
  );
  CREATE TABLE IF NOT EXISTS matches (
    ${scopedColumns}, draftId TEXT NOT NULL, role TEXT NOT NULL, targetKind TEXT NOT NULL,
    targetId TEXT NOT NULL, proposalId TEXT, reason TEXT NOT NULL, selectionReason TEXT,
    PRIMARY KEY (${scopeColumns}, draftId, role, targetKind, targetId),
    FOREIGN KEY (${scopeColumns}, draftId) REFERENCES drafts ON DELETE CASCADE,
    FOREIGN KEY (${scopeColumns}, proposalId) REFERENCES proposals ON DELETE CASCADE
  );
  CREATE UNIQUE INDEX IF NOT EXISTS match_selection ON matches (${scopeColumns}, draftId, role)
    WHERE selectionReason IS NOT NULL;
  CREATE TABLE IF NOT EXISTS requests (
    ${scopedColumns}, documentId TEXT, key TEXT NOT NULL, digest TEXT NOT NULL,
    result TEXT NOT NULL, expiresAt INTEGER NOT NULL, PRIMARY KEY (uploaderId, key)
  );
  CREATE INDEX IF NOT EXISTS request_scope ON requests (${scopeColumns}, documentId);
  CREATE INDEX IF NOT EXISTS request_expiry ON requests (expiresAt);
`;
if (db.prepare('PRAGMA secure_delete').get()?.secure_delete !== 1) {
  throw new Error('暫存資料庫保護無效');
}

type Row = Record<string, string | number | null>;
type StoredSource = Omit<SourceRow, 'ordinal' | 'positions' | 'disposition'> & {
  callEndPage?: number;
};

interface Document extends Row {
  documentId: string;
  sourceType: string;
  uploadedAt: number;
  expiresAt: number;
  contentVersion: number;
  status: string;
  pageCount: number;
  pagesDone: number;
  executionId: string | null;
  failureCode: string | null;
  progressVersion: number;
  originalPageOffset: number;
  recognitionMaxPages: 1 | 2 | 4;
  rowsDone: number;
  contentDigest: string;
  pageDigests: string;
}
interface Batch extends Row {
  batchId: string;
  version: number;
  createdAt: number;
  updatedAt: number;
}
interface FileObject extends Row {
  fileId: string;
  bytes: number;
  digest: string;
  expiresAt: number;
  contentVersion: number;
}

class ImportError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const missing = () => new ImportError(404, 'NOT_FOUND', 'Import resource not found.');
const needed = () =>
  new ImportError(409, 'IMPORT_DOCUMENT_REQUIRED', 'Upload the original document.');
const conflict = (version: number) =>
  new ImportError(
    409,
    'IMPORT_VERSION_CONFLICT',
    `Import version changed. Current version: ${version}.`,
  );
const invalidPage = () => new ImportError(400, 'VALIDATION_FAILED', 'Invalid import page.');
const unavailable = () =>
  new ImportError(503, 'IMPORT_STORAGE_UNAVAILABLE', 'Import storage unavailable.');
const capacityExceeded = () => new ImportError(413, 'IMPORT_CAPACITY', 'Import limit exceeded.');

function get<T extends Row>(sql: string, ...args: SQLInputValue[]): T | undefined {
  return statement(db, sql).get(...args) as T | undefined;
}
function all<T extends Row>(sql: string, ...args: SQLInputValue[]): T[] {
  return statement(db, sql).all(...args) as T[];
}
function run(sql: string, ...args: SQLInputValue[]): void {
  statement(db, sql).run(...args);
}
const owner = (scope: OwnerScope) => [scope.ledgerId, scope.uploaderId];
const batch = (scope: BatchScope) => [...owner(scope), scope.batchId];
const document = (scope: DocumentScope) => [...batch(scope), scope.documentId];

const visible = `(createdAt + ? > ? OR EXISTS (
  SELECT 1 FROM documents d WHERE d.ledgerId = batches.ledgerId AND d.uploaderId = batches.uploaderId
  AND d.batchId = batches.batchId AND d.status <> 'CANCELLED'
))`;

function getBatch(scope: BatchScope, now: number): Batch {
  const result = get<Batch>(
    `SELECT * FROM batches WHERE ${scoped} AND ${visible}`,
    ...batch(scope),
    day,
    now,
  );
  if (!result) throw missing();
  return result;
}

function getDocument(scope: DocumentScope): Document {
  const result = get<Document>(
    `SELECT * FROM documents WHERE ${documentScoped} AND status <> 'CANCELLED'`,
    ...document(scope),
  );
  if (!result) throw missing();
  return result;
}

function getFile(scope: DocumentScope): FileObject | undefined {
  return get<FileObject>(`SELECT * FROM files WHERE ${documentScoped}`, ...document(scope));
}

function objectPath(kind: 'files' | 'work', fileId: string): string {
  if (!/^[0-9a-f-]{36}$/.test(fileId)) throw unavailable();
  return join(root, kind, fileId);
}

function hasFile(path: string): boolean {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return false;
  if (!info.isFile() || info.nlink !== 1) throw unavailable();
  return true;
}

const retiredWorkName = /^retired-(\d+)-[a-f0-9-]{36}$/;

function pendingFileBytes(): number {
  const uploads = all<{ fileId: string; decodeBytes: number }>(
    'SELECT fileId, decodeBytes FROM incoming WHERE receivedAt + ? > ?',
    day,
    requestTime,
  ).filter(({ fileId }) => fileWrites.has(fileId));
  const decodedBytes = new Map<string, number>();
  const work = join(root, 'work');
  if (uploads.some(({ decodeBytes }) => decodeBytes > 0)) {
    for (const name of readdirSync(work)) {
      const fileId = decodeWorkIdentity(name)?.fileId;
      if (!fileId) continue;
      const directory = join(work, name);
      const info = lstatSync(directory, { throwIfNoEntry: false });
      if (!info?.isDirectory() || String(info.dev) !== rootIdentity.device) continue;
      let size = decodedBytes.get(fileId) ?? 0;
      let pages: string[];
      try {
        pages = readdirSync(directory);
      } catch (error) {
        // 解碼器可能已結束並回收它的工作目錄。
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue;
        throw error;
      }
      for (const page of pages) {
        if (/^\d+\.png$/.test(page)) size += landedFileSize(join(directory, page));
      }
      decodedBytes.set(fileId, size);
    }
  }
  return uploads.reduce((sum, { fileId, decodeBytes }) => {
    if (fileWrites.get(fileId) === 'decode') {
      return sum + Math.max(0, decodeBytes - (decodedBytes.get(fileId) ?? 0));
    }
    const written = Math.max(
      landedFileSize(objectPath('work', fileId)),
      landedFileSize(objectPath('files', fileId)),
    );
    return sum + Math.max(0, uploadReservation - written);
  }, 0);
}

function landedFileSize(path: string): number {
  const info = lstatSync(path, { throwIfNoEntry: false });
  return info?.isFile() && info.nlink === 1 ? info.size : 0;
}

function requireFile(scope: DocumentScope, current: Document, now: number): string {
  const file = getFile(scope);
  if (!file || file.expiresAt <= now || file.contentVersion !== current.contentVersion)
    throw new MissingOriginal(scope, current);
  const path = objectPath('files', file.fileId);
  if (!hasFile(path)) throw new MissingOriginal(scope, current);
  return path;
}

function reserved(where: string, args: SQLInputValue[]): number {
  const originals = get(`SELECT coalesce(sum(bytes), 0) AS bytes FROM files ${where}`, ...args);
  const incoming = get(
    `SELECT coalesce(sum(? + decodeBytes), 0) AS bytes FROM incoming ${where}`,
    uploadReservation,
    ...args,
  );
  return Number(originals?.bytes) + Number(incoming?.bytes);
}

function databaseSize(): number {
  return [
    databasePath,
    databasePath + '-wal',
    databasePath + '-shm',
    leasePath,
    leasePath + '-journal',
    databasePath + '-journal',
    marker,
  ].reduce((total, path) => total + fileSize(path), 0);
}

function fileSize(path: string): number {
  return lstatSync(path, { throwIfNoEntry: false })?.size ?? 0;
}

function payloadSize(where: string, args: SQLInputValue[]): number {
  let bytes = 0;
  for (const table of ['source_rows', 'positions', 'drafts', 'proposals']) {
    bytes += Number(
      get(
        `SELECT coalesce(sum(length(CAST(payload AS BLOB))), 0) AS bytes
      FROM ${table} WHERE ${where}`,
        ...args,
      )?.bytes,
    );
  }
  bytes += Number(
    get(
      `SELECT coalesce(sum(length(CAST(reason AS BLOB)) +
    coalesce(length(CAST(selectionReason AS BLOB)), 0)), 0) AS bytes FROM matches WHERE ${where}`,
      ...args,
    )?.bytes,
  );
  for (const [table, columns] of [
    ['posting_progress', 'groupId'],
    ['posting_failures', 'previewId || groupId || code'],
    ['review_decisions', 'value || documentId || subjectId || decisionKind || role || basisDigest'],
    ['review_selections', "draftId || groupId || mode || coalesce(filter, '') || basisDigest"],
  ] as const) {
    bytes += Number(
      get(
        `SELECT coalesce(sum(length(CAST(${columns} AS BLOB))), 0) AS bytes FROM ${table} WHERE ${where}`,
        ...args,
      )?.bytes,
    );
  }
  return bytes;
}

function reserveCapacity(scope: BatchScope, bytes: number): void {
  const batchWhere = scoped;
  const uploaderWhere = 'uploaderId = ?';
  const uploader = [scope.uploaderId];
  if (
    reserved(`WHERE ${batchWhere}`, batch(scope)) + payloadSize(batchWhere, batch(scope)) + bytes >
      limits.batch ||
    reserved(`WHERE ${uploaderWhere}`, uploader) + payloadSize(uploaderWhere, uploader) + bytes >
      limits.uploader
  )
    throw capacityExceeded();
}

function pageBytes(value: object): number {
  const bytes = Buffer.byteLength(JSON.stringify(value));
  if (bytes > decodeReservation) throw capacityExceeded();
  return bytes;
}

// 在交易內改名，回滾時移回原路徑。提交後才刪除退役檔。
class FileChanges {
  private readonly moves: { from: string; to: string; remove: boolean }[] = [];

  private move(from: string, to: string, remove: boolean): void {
    verifyDisk();
    if (hasFile(to)) throw unavailable();
    renameSync(from, to);
    this.moves.push({ from, to, remove });
  }

  publish(upload: { fileId: string; bytes: number; contentDigest: string }): void {
    verifyDisk();
    const path = objectPath('work', upload.fileId);
    if (!hasFile(path)) throw unavailable();
    if (
      lstatSync(path).size !== upload.bytes ||
      createHash('sha256').update(readStagedFile(path)).digest('hex') !== upload.contentDigest
    )
      throw unavailable();
    this.move(path, objectPath('files', upload.fileId), false);
  }

  retire(id: string, expiresAt: number): void {
    try {
      const path = objectPath('files', id);
      if (hasFile(path)) this.move(path, join(root, 'work', `retired-${expiresAt}-${id}`), true);
    } catch {
      disabled = true;
      throw unavailable();
    }
  }

  rollback(): void {
    if (this.moves.length) verifyDisk();
    for (const { from, to } of this.moves.reverse()) renameSync(to, from);
  }

  finish(): void {
    if (this.moves.length) verifyDisk();
    for (const { to, remove } of this.moves) {
      if (!remove) continue;
      const name = basename(to);
      tryRemoveOrphan('work', name, Number(retiredWorkName.exec(name)![1]));
    }
  }
}

let disabled = false;
let schemaReady = false;
let checkpointPending = false;
let capacityCheckpointPending = false;

class TemporaryStagingLock extends Error {}

function sqliteErrorCode(error: unknown): number | undefined {
  if (
    error instanceof Error &&
    'code' in error &&
    error.code === 'ERR_SQLITE_ERROR' &&
    'errcode' in error &&
    typeof error.errcode === 'number'
  )
    return error.errcode & 0xff;
}

function isTemporaryLock(error: unknown): boolean {
  const code = sqliteErrorCode(error);
  return error instanceof TemporaryStagingLock || code === 5 || code === 6;
}

// 禁用快取溢寫後，提交前只會在記憶體修改頁面。每頁至多寫一筆 WAL。
// 一般寫入另外留一輪完整 WAL，供取消、清除及重啟使用。
function reserveCommit(
  filesBefore: number,
  pagesBefore: number,
  recovery: boolean,
  uploadsStopped: boolean,
): void {
  const pageSize = Number(get('PRAGMA page_size')?.page_size);
  const after = Number(get('PRAGMA page_count')?.page_count);
  const frames = Math.max(pagesBefore, after);
  const wal = fileSize(databasePath + '-wal');
  const shm = fileSize(databasePath + '-shm');
  const main = fileSize(databasePath);
  const walGrowth = (recovery ? 1 : 2) * frames * (pageSize + 24) + 32;
  const shmSize = Math.max(shm, Math.ceil((wal + walGrowth) / ((pageSize + 24) * 4000)) * 32768);
  const growth = Math.max(0, frames * pageSize - main) + walGrowth + shmSize - shm;
  const files = Math.max(filesBefore, reserved('', []));
  // statfs 已扣除落盤資料。只留尚未寫入的預留量；關閉時的整理沒有執行中的上傳。
  const pending = schemaReady && !uploadsStopped ? pendingFileBytes() : 0;
  const disk = statfsSync(root);
  if (disk.bavail === 0 || growth + pending > disk.bavail * disk.bsize) {
    disabled = true;
    throw unavailable();
  }
  if (databaseSize() + growth + files > limits.total) {
    capacityCheckpointPending = wal > 0;
    throw capacityExceeded();
  }
}

function transaction<T>(
  action: (changes: FileChanges) => T,
  recovery = false,
  schemaChange = false,
  uploadsStopped = false,
): T {
  if (capacityCheckpointPending) checkpoint('capacity');
  db.exec('BEGIN IMMEDIATE');
  const changes = new FileChanges();
  let result: T;
  try {
    const filesBefore = schemaReady ? reserved('', []) : 0;
    const pagesBefore = Number(get('PRAGMA page_count')?.page_count);
    const changesBefore = get('SELECT total_changes() AS count')?.count;
    result = action(changes);
    if (
      !schemaReady ||
      schemaChange ||
      changesBefore !== get('SELECT total_changes() AS count')?.count
    )
      reserveCommit(filesBefore, pagesBefore, recovery, uploadsStopped);
    verifyDisk();
    verifyPermit();
    db.exec('COMMIT');
  } catch (error) {
    try {
      if (db.isTransaction) db.exec('ROLLBACK');
      changes.rollback();
    } catch {
      disabled = true;
      throw unavailable();
    }
    throw error;
  }
  try {
    changes.finish();
  } catch {
    disabled = true;
    throw unavailable();
  }
  return result;
}

function checkpoint(mode: 'cleanup' | 'capacity' = 'cleanup'): void {
  // 預算拒絕後，下一筆寫入先嘗試縮小日誌。讀取交易仍持鎖時保留原本的容量判定。
  if (mode === 'capacity') db.exec('PRAGMA busy_timeout = 0');
  try {
    const result = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    if (result?.busy === 1) throw new TemporaryStagingLock();
    if (result?.busy !== 0) throw unavailable();
    checkpointPending = false;
    capacityCheckpointPending = false;
  } catch (error) {
    if (isTemporaryLock(error)) {
      if (mode === 'capacity') return;
      checkpointPending = true;
      throw error;
    }
    disabled = true;
    throw unavailable();
  } finally {
    if (mode === 'capacity') db.exec(`PRAGMA busy_timeout = ${sqliteTimeout}`);
  }
}

function increment(scope: BatchScope, now: number, maintenance = false): void {
  run(
    `UPDATE batches SET version = version + 1, updatedAt = ? WHERE ${scoped}`,
    now,
    ...batch(scope),
  );
  reviewStore.sourceChanged(scope, now);
  if (!maintenance) run(`DELETE FROM posting_failures WHERE ${scoped}`, ...batch(scope));
}

function summary(record: Batch) {
  const { batchId, ledgerId, uploaderId, version, createdAt } = record;
  const result = get(
    `SELECT count(*) AS total, sum(status = 'REVIEW_READY') AS ready
    FROM documents WHERE ${scoped} AND status <> 'CANCELLED'`,
    ledgerId as string,
    uploaderId as string,
    batchId,
  );
  return {
    id: batchId,
    ledgerId,
    version,
    status: result?.total && result.total === result.ready ? 'REVIEW_READY' : 'OPEN',
    createdAt,
  };
}

function documentSummary(record: Document) {
  const {
    documentId,
    sourceType,
    uploadedAt,
    expiresAt,
    contentVersion,
    status,
    pageCount,
    pagesDone,
    progressVersion,
    failureCode,
  } = record;
  return {
    documentId,
    sourceType,
    uploadedAt,
    expiresAt,
    contentVersion,
    status,
    pageCount,
    pagesDone,
    progressVersion,
    failureCode,
  };
}

function list(sql: string, args: SQLInputValue[], order: string, query: PageQuery, fields = '*') {
  const { page, limit } = query;
  const total = get(`SELECT COUNT(*) AS total ${sql}`, ...args)?.total;
  const items = all(
    `SELECT ${fields} ${sql} ORDER BY ${order} LIMIT ? OFFSET ?`,
    ...args,
    limit,
    (page - 1) * limit,
  );
  return { page, limit, total, items };
}

function collection(request: Extract<WorkerRequest, { operation: 'collection' }>) {
  const { now, scope, query, collection, includeReviewExpiry } = request;
  const entry = getBatch(scope, now);
  const table = collection === 'source-rows' ? 'source_rows' : collection;
  const args: SQLInputValue[] = batch(scope);
  let sql = `FROM ${table} WHERE ${scoped}`;
  if (table === 'source_rows') {
    sql += ` AND ${visibleSource}`;
    args.push(now, now);
  } else if (table !== 'documents') {
    sql += ' AND expiresAt > ?';
    args.push(now);
  }
  if (query.status) {
    sql += table === 'source_rows' ? ' AND disposition = ?' : ' AND status = ?';
    args.push(query.status);
  }
  const order =
    table === 'documents'
      ? 'uploadedAt, documentId'
      : table === 'source_rows'
        ? 'documentId, ordinal'
        : 'id';
  const sourceExpiry = table === 'source_rows' && includeReviewExpiry;
  const fields = sourceExpiry
    ? `source_rows.*, max(expiresAt, coalesce((
    SELECT max(d.expiresAt) ${linkedSourceDrafts}
  ), 0)) AS reviewExpiresAt`
    : '*';
  const result = list(sql, args, order, query, fields);
  const sourceOrdinals = new Map<string, number[]>();
  if (table === 'drafts' && result.items.length > 0) {
    // 先取草稿頁，再以單一參數傳入該頁 ID，維持分頁與快取查詢的形狀。
    const sources = all<{ draftId: string; ordinal: number }>(
      `SELECT draftId, ordinal FROM draft_sources WHERE ${scoped}
      AND draftId IN (SELECT value FROM json_each(?)) ORDER BY draftId, ordinal`,
      ...batch(scope),
      JSON.stringify(result.items.map(({ id }) => id)),
    );
    for (const { draftId, ordinal } of sources) {
      const ordinals = sourceOrdinals.get(draftId);
      if (ordinals) ordinals.push(ordinal);
      else sourceOrdinals.set(draftId, [ordinal]);
    }
  }
  const mapRecord = (record: Row) => {
    if (table === 'documents') return documentSummary(record as Document);
    const payload = JSON.parse(record.payload as string) as object;
    if (table === 'source_rows') {
      const {
        callEndPage: _callEndPage,
        continuationDirection: _continuationDirection,
        description,
        ...source
      } = payload as StoredSource;
      return {
        ...source,
        ...(includeReviewExpiry && description !== undefined ? { description } : {}),
        documentId: record.documentId,
        ordinal: record.ordinal,
        disposition: record.disposition,
        ...(sourceExpiry ? { reviewExpiresAt: Number(record.reviewExpiresAt) } : {}),
        positions: all(
          `SELECT payload FROM positions WHERE ${documentScoped} AND ordinal = ? ORDER BY positionOrdinal`,
          ...batch(scope),
          record.documentId as string,
          record.ordinal as number,
        ).map(({ payload }) => {
          const position = JSON.parse(String(payload)) as SourcePosition;
          // 保持既有清單形狀。正式來源定位只經審核讀取。
          if (!includeReviewExpiry && 'sheet' in position)
            return { sheet: position.sheet, row: position.row };
          return position;
        }),
      };
    }
    const metadata = {
      id: record.id,
      documentId: record.documentId,
      status: record.status,
      expiresAt: record.expiresAt,
    };
    if (table !== 'drafts') return { ...payload, ...metadata };
    const draft = payload as ReturnType<typeof draftPayload>;
    return {
      ...draft.values,
      ...metadata,
      recognized: draft.recognized,
      correction: draft.correction,
      issueCodes: draft.issueCodes,
      groupId: record.groupId,
      createdAt: record.createdAt,
      sourceOrdinals: sourceOrdinals.get(record.id as string) ?? [],
      matches: all(
        `SELECT role, targetKind, targetId, proposalId, reason, selectionReason FROM matches
        WHERE ${scoped} AND draftId = ? ORDER BY role, targetKind, targetId`,
        ...batch(scope),
        record.id as string,
      ).map(({ role, targetKind, targetId, proposalId, reason, selectionReason }) => ({
        role,
        targetKind,
        targetId,
        ...(proposalId ? { proposalId } : {}),
        reason,
        selected: selectionReason !== null,
        selectionReason,
      })),
    };
  };
  return { version: entry.version, ...result, items: result.items.map(mapRecord) };
}

function retireFile(scope: DocumentScope, changes: FileChanges): void {
  const previous = getFile(scope);
  if (previous) changes.retire(previous.fileId, previous.expiresAt);
  run(`DELETE FROM files WHERE ${documentScoped}`, ...document(scope));
}

class MissingOriginal extends Error {
  readonly scope: DocumentScope;
  readonly expected: Document;

  constructor(scope: DocumentScope, expected: Document) {
    super('原檔需要補件');
    this.scope = scope;
    this.expected = expected;
  }
}

// 等原操作回滾後才寫入待補狀態，並只更新當次確認缺檔的版本。
function recordMissingOriginal({ scope, expected }: MissingOriginal, now: number): void {
  const current = getDocument(scope);
  if (
    current.contentVersion !== expected.contentVersion ||
    current.executionId !== expected.executionId ||
    current.status !== expected.status ||
    current.status === 'REVIEW_READY' ||
    current.failureCode === 'IMPORT_DOCUMENT_REQUIRED'
  )
    return;
  transaction((changes) => {
    retireFile(scope, changes);
    run(`DELETE FROM requests WHERE ${documentScoped}`, ...document(scope));
    run(
      `UPDATE documents SET status = 'PAUSED', failureCode = 'IMPORT_DOCUMENT_REQUIRED',
      executionId = NULL WHERE ${documentScoped}`,
      ...document(scope),
    );
    increment(scope, now);
  }, true);
  checkpoint();
}

function reconcileMissingFiles(now: number): void {
  const pending = all<Document & DocumentScope>(`SELECT * FROM documents
    WHERE status IN ('QUEUED', 'PROCESSING', 'PAUSED', 'FAILED')
      AND failureCode IS NOT 'IMPORT_DOCUMENT_REQUIRED'`);
  for (const current of pending) {
    if (!inAllowList(current)) continue;
    try {
      requireFile(current, current, now);
    } catch (error) {
      if (!(error instanceof MissingOriginal)) throw error;
      recordMissingOriginal(error, now);
    }
  }
}

/** 解碼器只建立 ledger-import-* 目錄和數字命名的 PNG 頁面。 */
function removeOrphan(path: string, decoded: boolean): boolean {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return true;
  if (info.isFile() || info.isSymbolicLink()) {
    unlinkOrAbsent(path);
    return true;
  }
  if (!info.isDirectory()) return false;
  if (decoded && String(info.dev) === rootIdentity.device) {
    for (const child of readdirSync(path)) {
      if (!/^\d+\.png$/.test(child)) continue;
      const entry = join(path, child);
      const page = lstatSync(entry, { throwIfNoEntry: false });
      if (page?.isFile() || page?.isSymbolicLink()) unlinkOrAbsent(entry);
    }
  }
  try {
    rmdirSync(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return true;
    if (code === 'ENOTEMPTY') return false;
    throw error;
  }
}

function unlinkOrAbsent(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    // 請求端可能剛清除同一個工作檔。只有確定已不存在才可繼續清理。
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
}

const unreferencedSource = `NOT EXISTS (
    SELECT 1 FROM draft_sources s WHERE s.ledgerId = source_rows.ledgerId
      AND s.uploaderId = source_rows.uploaderId AND s.batchId = source_rows.batchId
      AND s.documentId = source_rows.documentId AND s.ordinal = source_rows.ordinal
  )`;

const noIncoming = `NOT EXISTS (
  SELECT 1 FROM incoming i WHERE i.ledgerId = batches.ledgerId
    AND i.uploaderId = batches.uploaderId AND i.batchId = batches.batchId
)`;

function removeExpiredEmptyBatches(now: number): void {
  run(`DELETE FROM batches WHERE NOT ${visible} AND ${noIncoming}`, day, now);
}

const noDocumentContent = ['files', 'source_rows', 'drafts', 'proposals']
  .map(
    (table) => `NOT EXISTS (
    SELECT 1 FROM ${table} retained WHERE retained.ledgerId = documents.ledgerId
      AND retained.uploaderId = documents.uploaderId AND retained.batchId = documents.batchId
      AND retained.documentId = documents.documentId
  )`,
  )
  .join(' AND ');

const cleanupDates = `
  SELECT expiresAt FROM files UNION ALL SELECT expiresAt FROM drafts
  UNION ALL SELECT expiresAt FROM proposals UNION ALL SELECT expiresAt FROM requests
  UNION ALL SELECT expiresAt FROM posting_failures
  UNION ALL SELECT expiresAt FROM source_rows WHERE ${unreferencedSource}
  UNION ALL SELECT createdAt + ${day} FROM batches WHERE NOT EXISTS (
    SELECT 1 FROM documents d WHERE d.ledgerId = batches.ledgerId
      AND d.uploaderId = batches.uploaderId AND d.batchId = batches.batchId AND d.status <> 'CANCELLED'
  ) AND ${noIncoming}
   UNION ALL SELECT uploadedAt + ${30 * day} FROM documents WHERE ${noDocumentContent}
   UNION ALL ${reviewDeadlines}`;

type ScopedFile = FileObject & DocumentScope & { status: string; documentVersion: number };

function matchesFile(file: FileObject, bytes: Buffer): boolean {
  return (
    bytes.length === file.bytes && createHash('sha256').update(bytes).digest('hex') === file.digest
  );
}

function nextExpiry(): number | null {
  return get(`SELECT min(expiresAt) AS at FROM (${cleanupDates})`)?.at as number | null;
}

function clean(now: number, startup = false, maintenance = false): void {
  const deadline = nextExpiry();
  if (!startup && (deadline == null || Number(deadline) > now)) {
    if (checkpointPending) checkpoint();
    return;
  }
  try {
    transaction(
      (changes) => {
        const affected = new Map<string, BatchScope>();
        const mark = (scope: BatchScope): void => {
          affected.set(JSON.stringify(batch(scope)), scope);
        };
        const files = all<ScopedFile>(
          `SELECT files.*, documents.status, documents.contentVersion AS documentVersion
        FROM files JOIN documents USING (ledgerId, uploaderId, batchId, documentId)
        ${startup ? '' : 'WHERE files.expiresAt <= ?'}`,
          ...(startup ? [] : [now]),
        );
        for (const file of files) {
          const path = objectPath('files', file.fileId);
          const expired = file.expiresAt <= now;
          if (!expired && !inAllowList(file)) continue;
          const terminal = ['REVIEW_READY', 'CANCELLED'].includes(file.status);
          if (
            !expired &&
            !terminal &&
            file.contentVersion === file.documentVersion &&
            hasFile(path) &&
            lstatSync(path).size === file.bytes &&
            matchesFile(file, readStagedFile(path))
          )
            continue;
          retireFile(file, changes);
          if (!maintenance) run(`DELETE FROM requests WHERE ${documentScoped}`, ...document(file));
          if (!maintenance && !terminal) {
            run(
              `UPDATE documents SET status = 'PAUSED', failureCode = 'IMPORT_DOCUMENT_REQUIRED',
            executionId = NULL WHERE ${documentScoped}`,
              ...document(file),
            );
            mark(file);
          }
        }

        if (startup) {
          // 即使上傳者不在名單，也要釋放中斷的領件，其他人才能領件。
          for (const scope of all<DocumentScope & Row>(
            "SELECT * FROM documents WHERE status = 'PROCESSING'",
          )) {
            run(
              `UPDATE documents SET status = 'QUEUED', executionId = NULL WHERE ${documentScoped}`,
              ...document(scope),
            );
            mark(scope);
          }
        }

        for (const table of ['drafts', 'proposals', 'source_rows']) {
          if (table === 'proposals') flagLostProposalSelections(now);
          const predicate =
            table === 'source_rows' ? `expiresAt <= ? AND ${unreferencedSource}` : 'expiresAt <= ?';
          for (const scope of all<BatchScope & Row>(
            `SELECT DISTINCT ${scopeColumns} FROM ${table} WHERE ${predicate}`,
            now,
          ))
            mark(scope);
          run(`DELETE FROM ${table} WHERE ${predicate}`, now);
        }
        run('DELETE FROM requests WHERE expiresAt <= ?', now);
        run('DELETE FROM posting_failures WHERE expiresAt <= ?', now);
        const expiredEmptyDocument = `uploadedAt + ? <= ? AND ${noDocumentContent}`;
        for (const scope of all<BatchScope & Row>(
          `SELECT DISTINCT ${scopeColumns} FROM documents WHERE ${expiredEmptyDocument}`,
          30 * day,
          now,
        ))
          mark(scope);
        run(`DELETE FROM documents WHERE ${expiredEmptyDocument}`, 30 * day, now);
        if (maintenance) {
          // 維護時只依各筆的期限刪除。相關決定與選取留到開放後再核對。
          for (const table of ['review_decisions', 'review_selections']) {
            for (const scope of all<BatchScope & Row>(
              `DELETE FROM ${table} WHERE expiresAt <= ? RETURNING ${scopeColumns}`,
              now,
            ))
              mark(scope);
          }
        } else {
          const reviewScopes = new Map(affected);
          for (const scope of reviewStore.expired(now)) {
            reviewScopes.set(JSON.stringify(batch(scope)), scope);
          }
          for (const scope of reviewScopes.values()) reviewStore.prune(scope, now);
        }
        for (const scope of reviewStore.removeExpiredState(now)) mark(scope);
        removeExpiredEmptyBatches(now);
        for (const scope of affected.values()) increment(scope, now, maintenance);
      },
      true,
      false,
      startup || maintenance,
    );
    if (startup) {
      // 不可回滾的孤檔刪除留到有許可的整理交易提交之後。
      cleanOrphans(now, true);
    }
    checkpoint();
  } catch (error) {
    if (
      isTemporaryLock(error) ||
      (error instanceof ImportError && ['IMPORT_NOT_OPEN', 'IMPORT_CAPACITY'].includes(error.code))
    )
      throw error;
    disabled = true;
    throw unavailable();
  }
}

/** 維護依原檔期限清除。沒有期限的孤檔才以修改時間起算。 */
function cleanMaintenance(now: number): number | null {
  clean(now, false, true);
  return cleanOrphans(now, false);
}

function cleanOrphans(now: number, startup: boolean): number | null {
  verifyDisk();
  let next = Infinity;
  const retained = new Set(all('SELECT fileId FROM files').map(({ fileId }) => fileId));
  const uploads = new Map(
    all<{ fileId: string; receivedAt: number }>('SELECT fileId, receivedAt FROM incoming').map(
      ({ fileId, receivedAt }) => [fileId, receivedAt + day],
    ),
  );
  if (startup) {
    // 啟動整理前已停止所有檔案工作。留下的紀錄仍計入總量，但無需預留寫入空間。
    for (const fileId of uploads.keys()) stoppedUploads.set(fileId, true);
  }
  const retainedUploads = new Set<string>();
  for (const area of ['work', 'files'] as const) {
    for (const name of readdirSync(join(root, area))) {
      if (area === 'files' && retained.has(name)) continue;
      const path = join(root, area, name);
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info) continue;
      const decoded = area === 'work' ? decodeWorkIdentity(name) : undefined;
      const fileId = decoded?.fileId ?? name;
      const retired = area === 'work' ? retiredWorkName.exec(name)?.[1] : undefined;
      const expiry =
        uploads.get(fileId) ??
        decoded?.expiresAt ??
        (retired ? Number(retired) : info.mtimeMs + day);
      if (!startup && expiry > now && !deferredOrphans.has(path)) {
        next = Math.min(next, expiry);
        retainedUploads.add(fileId);
      } else if (!tryRemoveOrphan(area, name, expiry)) retainedUploads.add(fileId);
    }
  }
  const released: string[] = [];
  for (const [fileId, expiry] of uploads) {
    if (!startup && expiry > now) next = Math.min(next, expiry);
    else if (!retainedUploads.has(fileId) && !uploadFileExists(fileId)) released.push(fileId);
  }
  if (released.length) {
    transaction(
      () => {
        for (const fileId of released) clearIncomingIfGone(fileId);
        removeExpiredEmptyBatches(now);
      },
      true,
      false,
      true,
    );
    for (const fileId of released) stoppedUploads.delete(fileId);
    if (!startup) checkpoint();
  }
  next = Math.min(next, nextExpiry() ?? Infinity);
  return Number.isFinite(next) ? next : null;
}

function uploadFileExists(fileId: string): boolean {
  const exists = (area: 'work' | 'files') =>
    !!lstatSync(objectPath(area, fileId), { throwIfNoEntry: false });
  return (
    exists('work') ||
    (exists('files') && !get('SELECT 1 FROM files WHERE fileId = ?', fileId)) ||
    readdirSync(join(root, 'work')).some((name) => decodeWorkIdentity(name)?.fileId === fileId)
  );
}

function clearIncomingIfGone(fileId: string): boolean {
  if (uploadFileExists(fileId)) return false;
  run('DELETE FROM incoming WHERE fileId = ?', fileId);
  return true;
}

function tryRemoveOrphan(area: 'work' | 'files', name: string, expiresAt: number): boolean {
  const path = join(root, area, name);
  if (busyThisRequest.has(path)) return false;
  verifyDisk();
  try {
    const removed = removeOrphan(path, area === 'work' && !!decodeWorkIdentity(name));
    if (removed) deferredOrphans.delete(path);
    return removed;
  } catch (error) {
    if (!isBusyFile(error)) throw error;
    busyThisRequest.add(path);
    deferredOrphans.set(path, { area, name, expiresAt });
    return false;
  }
}

function deferDecodeCleanup(name: string): void {
  const decoded = decodeWorkIdentity(name);
  if (decoded?.expiresAt === undefined) throw unavailable();
  if (decoded.fileId) fileWrites.delete(decoded.fileId);
  deferredOrphans.set(join(root, 'work', name), {
    area: 'work',
    name,
    expiresAt: decoded.expiresAt,
  });
}

function cleanupBlocked(now: number): boolean {
  return [...deferredOrphans.values()].some(({ expiresAt }) => expiresAt <= now);
}

function releaseUpload(fileId: string, removeWork: boolean): void {
  fileWrites.delete(fileId);
  const incoming = get<{ receivedAt: number }>(
    'SELECT receivedAt FROM incoming WHERE fileId = ?',
    fileId,
  );
  const published = get('SELECT 1 FROM files WHERE fileId = ?', fileId);
  if (removeWork) tryRemoveOrphan('work', fileId, (incoming?.receivedAt ?? requestTime) + day);
  if (incoming && !published) tryRemoveOrphan('files', fileId, incoming.receivedAt + day);
  if (!incoming) {
    stoppedUploads.delete(fileId);
    return;
  }
  if (uploadFileExists(fileId)) return;
  const released = transaction(() => {
    if (!clearIncomingIfGone(fileId)) return false;
    removeExpiredEmptyBatches(requestTime);
    return true;
  }, true);
  if (released) stoppedUploads.delete(fileId);
}

function startFileWrite<T>(fileId: string, phase: 'upload' | 'decode', reserve: () => T): T {
  const previous = fileWrites.get(fileId);
  fileWrites.set(fileId, phase);
  try {
    return transaction(reserve);
  } catch (error) {
    if (previous) fileWrites.set(fileId, previous);
    else fileWrites.delete(fileId);
    throw error;
  }
}

function retryOrphans(deadline = Infinity): void {
  // 只重試解碼已結束或清理時確定無人使用的孤檔。
  for (const { area, name, expiresAt } of deferredOrphans.values()) {
    if (expiresAt <= deadline) tryRemoveOrphan(area, name, expiresAt);
  }
}

function retryCleanup(): void {
  retryOrphans();
  for (const [fileId, removeWork] of stoppedUploads) releaseUpload(fileId, removeWork);
}

function replay(
  scope: OwnerScope,
  key: string,
  digest: string,
  now: number,
): { value: unknown } | null {
  const prior = get(
    'SELECT * FROM requests WHERE uploaderId = ? AND key = ? AND expiresAt > ?',
    scope.uploaderId,
    key,
    now,
  );
  if (!prior) return null;
  if (prior.digest !== digest) {
    throw new ImportError(409, 'IDEMPOTENCY_KEY_REUSED', 'Request key already used.');
  }
  return { value: JSON.parse(prior.result as string) as unknown };
}

function update(request: Extract<WorkerRequest, { operation: 'mutate' }>) {
  const { mutation, key, digest, now } = request;
  const { scope } = mutation;
  let cleaned = false;
  const output = transaction(
    (changes) => {
      const prior = replay(scope, key, digest, now);
      if (prior) return prior.value;
      run('DELETE FROM requests WHERE uploaderId = ? AND key = ?', scope.uploaderId, key);
      let result: object | null = null;
      let expiresAt = now + day;
      let documentId: string | null = null;
      let batchId: string;
      if (mutation.action === 'create') {
        batchId = randomUUID();
        run('INSERT INTO batches VALUES (?, ?, ?, ?, ?, 1)', ...owner(scope), batchId, now, now);
        result = summary(getBatch({ ...scope, batchId }, now));
      } else {
        const target = mutation.scope;
        batchId = target.batchId;
        const before = getBatch(target, now);
        if (mutation.action === 'upload' && mutation.document) {
          getDocument({ ...target, documentId: mutation.document.id });
        } else if (mutation.action === 'cancel' || mutation.action === 'retry') {
          getDocument(mutation.scope);
        }
        if (before.version !== mutation.version) throw conflict(before.version);
        switch (mutation.action) {
          case 'removeBatch':
            if (get(`SELECT fileId FROM incoming WHERE ${scoped} LIMIT 1`, ...batch(target))) {
              throw unavailable();
            }
            for (const file of all<{ fileId: string; expiresAt: number }>(
              `SELECT fileId, expiresAt FROM files WHERE ${scoped}`,
              ...batch(target),
            )) {
              changes.retire(file.fileId, file.expiresAt);
            }
            run(`DELETE FROM requests WHERE ${scoped}`, ...batch(target));
            run(`DELETE FROM batches WHERE ${scoped}`, ...batch(target));
            cleaned = true;
            break;
          case 'upload': {
            const { upload, document: replacement } = mutation;
            documentId = replacement?.id ?? randomUUID();
            const fileScope = { ...target, documentId };
            const expires = upload.receivedAt + day;
            if (expires <= now) throw needed();
            if (
              !get(
                `SELECT fileId FROM incoming WHERE ${scoped} AND fileId = ? AND receivedAt = ?`,
                ...batch(target),
                upload.fileId,
                upload.receivedAt,
              )
            )
              throw unavailable();
            if (replacement) {
              const previous = getDocument(fileScope);
              if (previous.contentVersion !== replacement.version) throw conflict(before.version);
              const remaining = previous.pageCount - previous.pagesDone;
              const entireFile = upload.contentDigest === previous.contentDigest;
              const originalPages = JSON.parse(previous.pageDigests) as string[];
              const sameRemainingPages =
                previous.pagesDone > 0 &&
                upload.pageCount === remaining &&
                upload.pageDigests.every(
                  (digest, index) => digest === originalPages[previous.pagesDone + index],
                );
              if (
                upload.sourceType !== previous.sourceType ||
                remaining < 1 ||
                (!entireFile && !sameRemainingPages)
              ) {
                throw new ImportError(
                  409,
                  'IMPORT_DOCUMENT_REQUIRED',
                  'Upload the matching original document or remaining pages.',
                );
              }
              const originalPageOffset = entireFile ? 0 : previous.pagesDone;
              if (
                get(
                  `SELECT 1 AS expired FROM drafts WHERE ${documentScoped} AND expiresAt <= ?`,
                  ...document(fileScope),
                  now,
                )
              )
                throw needed();
              cleaned = true;
              retireFile(fileScope, changes);
              run(`DELETE FROM requests WHERE ${documentScoped}`, ...document(fileScope));
              run(
                `UPDATE documents SET sourceType = ?, uploadedAt = ?, expiresAt = ?,
              contentVersion = contentVersion + 1, previewVersion = previewVersion + 1, status = 'QUEUED',
              pageCount = ?, originalPageOffset = ?, failureCode = NULL, executionId = NULL WHERE ${documentScoped}`,
                upload.sourceType,
                upload.receivedAt,
                expires,
                originalPageOffset + upload.pageCount,
                originalPageOffset,
                ...document(fileScope),
              );
            } else {
              run(
                `INSERT INTO documents VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, 'QUEUED', ?, 0, 0, NULL, NULL, 0, ?, ?, 0, 4)`,
                ...document(fileScope),
                upload.sourceType,
                upload.receivedAt,
                expires,
                upload.pageCount,
                upload.contentDigest,
                JSON.stringify(upload.pageDigests),
              );
            }
            changes.publish(upload);
            const current = getDocument(fileScope);
            run(
              'INSERT INTO files VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
              ...document(fileScope),
              upload.fileId,
              upload.bytes,
              current.contentVersion,
              expires,
              upload.contentDigest,
            );
            clearIncomingIfGone(upload.fileId);
            increment(target, now);
            const { status, contentVersion, uploadedAt } = current;
            result = {
              documentId,
              status,
              contentVersion,
              uploadedAt,
              expiresAt: expires,
              version: before.version + 1,
            };
            expiresAt = expires;
            break;
          }
          case 'retry':
          case 'cancel': {
            const fileScope = mutation.scope;
            documentId = fileScope.documentId;
            const current = getDocument(fileScope);
            if (current.contentVersion !== mutation.documentVersion) throw conflict(before.version);
            if (mutation.action === 'retry') {
              requireFile(fileScope, current, now);
              if (current.status === 'PROCESSING') throw conflict(before.version);
              run(
                `UPDATE documents SET status = 'QUEUED', failureCode = NULL, executionId = NULL WHERE ${documentScoped}`,
                ...document(fileScope),
              );
              result = {
                documentId,
                status: 'QUEUED',
                contentVersion: current.contentVersion,
                version: before.version + 1,
              };
              expiresAt = Math.min(expiresAt, current.expiresAt);
            } else {
              retireFile(fileScope, changes);
              reviewStore.retainStagedProposals(fileScope, now);
              flagLostProposalSelections(now, fileScope);
              run(`DELETE FROM requests WHERE ${documentScoped}`, ...document(fileScope));
              run(`DELETE FROM documents WHERE ${documentScoped}`, ...document(fileScope));
              reviewStore.prune(fileScope, now);
              cleaned = true;
            }
            increment(target, now);
            break;
          }
        }
      }
      run(
        'INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ...owner(scope),
        batchId,
        documentId,
        key,
        digest,
        JSON.stringify(result),
        expiresAt,
      );
      return result;
    },
    mutation.action === 'removeBatch' || mutation.action === 'cancel',
  );
  if (cleaned) checkpoint();
  return output;
}

function verifyJob(job: ImportJob, now: number): Document {
  const entry = getBatch(job, now);
  const item = getDocument(job);
  if (
    job.generation === generation &&
    item.contentVersion === job.contentVersion &&
    item.expiresAt <= now
  )
    throw needed();
  if (
    job.generation !== generation ||
    item.executionId !== job.executionId ||
    item.contentVersion !== job.contentVersion ||
    item.status !== 'PROCESSING'
  ) {
    throw conflict(entry.version);
  }
  requireFile(job, item, now);
  return item;
}

function readOriginal(scope: DocumentScope, current: Document, now: number): Buffer {
  const path = requireFile(scope, current, now);
  const file = getFile(scope)!;
  try {
    if (lstatSync(path).size !== file.bytes) throw new MissingOriginal(scope, current);
    const bytes = readStagedFile(path);
    if (!matchesFile(file, bytes)) throw new MissingOriginal(scope, current);
    return bytes;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new MissingOriginal(scope, current);
    throw error;
  }
}

function currentOriginal(scope: DocumentScope, contentVersion: number, now: number) {
  const entry = getBatch(scope, now);
  const current = getDocument(scope);
  if (current.contentVersion !== contentVersion) throw conflict(entry.version);
  if (current.expiresAt <= now) throw needed();
  return { entry, current };
}

function validPosition(position: SourcePosition, current: Document): boolean {
  if (!position || typeof position !== 'object') return false;
  const keys = Object.keys(position).length;
  const positive = (value: number) => Number.isSafeInteger(value) && value > 0;
  if ('sheet' in position) {
    return (
      (position.sheetOrdinal === undefined
        ? keys === 2
        : keys === 3 &&
          current.sourceType === 'XLSX' &&
          positive(position.sheetOrdinal) &&
          position.sheetOrdinal <= 2147483647) &&
      (current.sourceType === 'CSV' ||
        current.sourceType === 'JSON' ||
        current.sourceType === 'XLSX') &&
      typeof position.sheet === 'string' &&
      position.sheet.trim().length > 0 &&
      positive(position.row) &&
      (current.sourceType !== 'XLSX' ||
        (position.sheet.length <= 31 &&
          !/[\\/?*[\]:\p{Cc}]/u.test(position.sheet) &&
          position.row <= 1_048_576))
    );
  }
  if (!positive(position.page) || position.page > current.pageCount || keys !== 2) return false;
  if ('region' in position) {
    if (current.sourceType !== 'IMAGE' || !position.region || typeof position.region !== 'object')
      return false;
    const { x, y, width, height } = position.region;
    return (
      Object.keys(position.region).length === 4 &&
      Number.isSafeInteger(x) &&
      x >= 0 &&
      Number.isSafeInteger(y) &&
      y >= 0 &&
      positive(width) &&
      positive(height)
    );
  }
  return current.sourceType === 'PDF' && positive(position.row);
}

const currencies = new Set(Intl.supportedValuesOf('currency'));
const integerAmount = /^-?[0-9]{1,64}$/;
const currencyShape = /^[A-Z]{3}$/;
const draftFields = new Set([
  'date',
  'purchaseDate',
  'postingDate',
  'dateBasis',
  'currency',
  'amountMinor',
  'minorUnitDigits',
]);

function isDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validMoneyFields(
  value: Pick<DraftValues, 'currency' | 'amountMinor' | 'minorUnitDigits'>,
): boolean {
  return (
    (value.currency === undefined ||
      (typeof value.currency === 'string' && currencyShape.test(value.currency))) &&
    (value.amountMinor === undefined ||
      (typeof value.amountMinor === 'string' && integerAmount.test(value.amountMinor))) &&
    (value.minorUnitDigits === undefined ||
      (Number.isInteger(value.minorUnitDigits) &&
        value.minorUnitDigits >= 0 &&
        value.minorUnitDigits <= 9))
  );
}

function validateValues(values: DraftValues): void {
  if (
    !values ||
    typeof values !== 'object' ||
    Array.isArray(values) ||
    Object.keys(values).some((field) => !draftFields.has(field)) ||
    !validMoneyFields(values) ||
    [values.date, values.purchaseDate, values.postingDate].some(
      (date) => date !== undefined && !isDate(date),
    ) ||
    (values.dateBasis !== undefined &&
      values.dateBasis !== 'PURCHASE' &&
      values.dateBasis !== 'POSTING')
  )
    throw invalidPage();
}

function adoptedDate(values: DraftValues): string | undefined {
  if (values.dateBasis === 'PURCHASE') return values.purchaseDate;
  if (values.dateBasis === 'POSTING') return values.postingDate;
  return values.date ?? values.purchaseDate ?? values.postingDate;
}

function scaleFor(currency?: string): number | undefined {
  if (!currency || !currencies.has(currency)) return;
  return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
    .maximumFractionDigits;
}

function amountOutOfRange(value?: string): boolean {
  if (value === undefined) return false;
  const amount = BigInt(value);
  return amount < -2147483648n || amount > 2147483647n;
}

interface StoredDraft {
  unresolvedMatchRoles?: string[];
  recognized: DraftValues;
  correction: DraftValues;
  reportedIssues: string[];
  recognitionChanged: boolean;
  continuationReview?: true;
}

const continuationIssue = 'CONTINUATION_REVIEW_REQUIRED';

function draftPayload(
  draft: StoredDraft,
  sources: Pick<SourceRow, 'currency' | 'amountMinor' | 'minorUnitDigits'>[],
) {
  const values = { ...draft.recognized, ...draft.correction };
  const date = adoptedDate(values);
  const expectedScale = scaleFor(values.currency);
  const minorUnitDigits = values.minorUnitDigits ?? expectedScale;
  const issueCodes = new Set<ReviewReason>();
  if (
    !date ||
    !values.currency ||
    values.amountMinor === undefined ||
    !sources.some((source) => source.currency && source.amountMinor !== undefined)
  )
    issueCodes.add('MISSING_DRAFT_VALUE');
  if (expectedScale === undefined && values.currency) issueCodes.add('UNSUPPORTED_CURRENCY');
  if (values.currency && sources.some(({ currency }) => currency && currency !== values.currency))
    issueCodes.add('SETTLEMENT_CURRENCY_MISMATCH');
  if (
    (expectedScale !== undefined && minorUnitDigits !== expectedScale) ||
    sources.some(
      ({ currency, minorUnitDigits: digits }) =>
        currency === values.currency && digits !== undefined && digits !== minorUnitDigits,
    )
  )
    issueCodes.add('AMOUNT_PRECISION_MISMATCH');
  if (
    amountOutOfRange(values.amountMinor) ||
    sources.some((row) => amountOutOfRange(row.amountMinor))
  )
    issueCodes.add('AMOUNT_OUT_OF_RANGE');
  if (draft.recognitionChanged) issueCodes.add('RECOGNITION_CHANGED');
  if (draft.unresolvedMatchRoles?.length) issueCodes.add('MATCH_SELECTION_CHANGED');
  if (draft.continuationReview) issueCodes.add(continuationIssue);
  return {
    ...draft,
    values: { ...values, date, minorUnitDigits },
    // 舊暫存保留原始代碼。新產生的代碼必須有桌機文案。
    issueCodes: [...new Set([...draft.reportedIssues, ...issueCodes])],
  };
}

function draftSources(job: DocumentScope, rowOrdinals: number[], now: number) {
  if (
    !Array.isArray(rowOrdinals) ||
    !rowOrdinals.length ||
    new Set(rowOrdinals).size !== rowOrdinals.length ||
    rowOrdinals.some((ordinal) => !Number.isSafeInteger(ordinal) || ordinal < 1)
  )
    throw invalidPage();
  return rowOrdinals.map((ordinal) => {
    const row = get(
      `SELECT payload FROM source_rows WHERE ${documentScoped} AND ordinal = ? AND ${visibleSource}`,
      ...document(job),
      ordinal,
      now,
      now,
    );
    if (!row) throw invalidPage();
    return JSON.parse(String(row.payload)) as Pick<
      SourceRow,
      'currency' | 'amountMinor' | 'minorUnitDigits'
    >;
  });
}

function getDraft(job: DocumentScope, draftId: string, now: number) {
  const row = get(
    `SELECT * FROM drafts WHERE ${documentScoped} AND id = ? AND expiresAt > ?`,
    ...document(job),
    draftId,
    now,
  );
  if (!row) throw missing();
  return row;
}

function linkedOrdinals(job: DocumentScope, draftId: string): number[] {
  return all(
    `SELECT ordinal FROM draft_sources WHERE ${documentScoped} AND draftId = ? ORDER BY ordinal`,
    ...document(job),
    draftId,
  ).map(({ ordinal }) => Number(ordinal));
}

function recognitionChanged(
  stored: StoredDraft,
  recognized: DraftValues,
  corrected: boolean,
): boolean {
  return (
    stored.recognitionChanged ||
    (corrected &&
      [...draftFields].some(
        (field) =>
          recognized[field as keyof DraftValues] !== stored.recognized[field as keyof DraftValues],
      ))
  );
}

function writeDraft(
  job: DocumentScope,
  draftId: string,
  draft: StoredDraft,
  rowOrdinals: number[],
  now: number,
  exists: boolean,
): void {
  const payload = draftPayload(draft, draftSources(job, rowOrdinals, now));
  const status = payload.issueCodes.some(
    (code) => code !== 'RECOGNIZED_FEE' && code !== 'RECOGNIZED_CONTINUATION',
  )
    ? 'NEEDS_REVIEW'
    : 'READY';
  if (exists) {
    run(
      `UPDATE drafts SET status = ?, payload = ? WHERE ${documentScoped} AND id = ?`,
      status,
      JSON.stringify(payload),
      ...document(job),
      draftId,
    );
    return;
  }
  run(
    'INSERT INTO drafts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ...document(job),
    draftId,
    randomUUID(),
    status,
    now,
    now + 30 * day,
    JSON.stringify(payload),
  );
  for (const ordinal of rowOrdinals) {
    run('INSERT INTO draft_sources VALUES (?, ?, ?, ?, ?, ?)', ...document(job), ordinal, draftId);
  }
}

function flagLostProposalSelections(now: number, cancelled?: DocumentScope): void {
  // 先標記存續草稿，再讓外鍵刪除提案及配對。草稿只保留失去選擇的角色。
  const removed = cancelled
    ? 'p.ledgerId = ? AND p.uploaderId = ? AND p.batchId = ? AND p.documentId = ? AND d.documentId <> p.documentId'
    : 'p.expiresAt <= ?';
  const affected = all<DocumentScope & Row>(
    `SELECT d.ledgerId, d.uploaderId, d.batchId, d.documentId, d.id, m.role FROM drafts d
    JOIN matches m ON d.ledgerId = m.ledgerId AND d.uploaderId = m.uploaderId
      AND d.batchId = m.batchId AND d.id = m.draftId
    JOIN proposals p ON m.ledgerId = p.ledgerId AND m.uploaderId = p.uploaderId
      AND m.batchId = p.batchId AND m.proposalId = p.id
    WHERE m.selectionReason IS NOT NULL AND d.expiresAt > ? AND ${removed}`,
    now,
    ...(cancelled ? document(cancelled) : [now]),
  );
  for (const scope of affected) {
    const id = String(scope.id);
    const draft = getDraft(scope, id, now);
    const stored = JSON.parse(String(draft.payload)) as StoredDraft;
    stored.unresolvedMatchRoles = [
      ...new Set([...(stored.unresolvedMatchRoles ?? []), String(scope.role)]),
    ];
    writeDraft(scope, id, stored, linkedOrdinals(scope, id), now, true);
  }
}

interface SavedSelection extends Row {
  role: string;
  targetKind: string;
  targetId: string;
  selectionReason: string;
}

function putMatches(
  job: DocumentScope,
  draftId: string,
  groups: DraftMatch[],
  proposals: { id: string; kind: 'ACCOUNT' | 'CATEGORY' }[],
  now: number,
  unresolved: Set<string>,
): void {
  const selections = new Map(
    all<SavedSelection>(
      `SELECT role, targetKind, targetId, selectionReason FROM matches
        WHERE ${scoped} AND draftId = ? AND selectionReason IS NOT NULL AND selectionReason <> 'PROPOSED'`,
      ...batch(job),
      draftId,
    ).map((pick) => [pick.role, pick]),
  );
  const retained = new Set<string>();
  run(`DELETE FROM matches WHERE ${scoped} AND draftId = ?`, ...batch(job), draftId);
  const validReason = (reason: unknown) =>
    typeof reason === 'string' && reason.trim().length > 0 && reason.length <= 500;
  const seen = new Set<string>();
  for (const group of groups) {
    if (!group || typeof group !== 'object') throw invalidPage();
    const { role, candidates, selection } = group;
    if (
      !['CATEGORY', 'ACCOUNT', 'TRANSFER_ACCOUNT', 'TRANSACTION'].includes(role) ||
      seen.has(role) ||
      !Array.isArray(candidates) ||
      !candidates.length ||
      (selection &&
        (!Number.isSafeInteger(selection.candidateIndex) ||
          selection.candidateIndex < 0 ||
          selection.candidateIndex >= candidates.length ||
          !validReason(selection.reason)))
    )
      throw invalidPage();
    seen.add(role);
    const expected = role === 'TRANSFER_ACCOUNT' ? 'ACCOUNT' : role;
    const prior = selections.get(role);
    const targetKeys = new Set<string>();
    for (const [index, candidate] of candidates.entries()) {
      if (!candidate || typeof candidate !== 'object') throw invalidPage();
      const { target, reason } = candidate;
      if (!validReason(reason) || !target || typeof target !== 'object') throw invalidPage();
      let targetKind: string;
      let targetId: string;
      let proposalId: string | null = null;
      if ('proposalIndex' in target) {
        const proposal = proposals[target.proposalIndex];
        if (!Number.isSafeInteger(target.proposalIndex) || !proposal || proposal.kind !== expected)
          throw invalidPage();
        targetKind = 'PROPOSAL';
        targetId = proposal.id;
        proposalId = proposal.id;
      } else if ('proposalId' in target) {
        if (typeof target.proposalId !== 'string') throw invalidPage();
        const proposal = get(
          `SELECT payload FROM proposals WHERE ${scoped} AND id = ? AND expiresAt > ?`,
          ...batch(job),
          target.proposalId,
          now,
        );
        if (
          !proposal ||
          (JSON.parse(String(proposal.payload)) as { kind: string }).kind !== expected
        ) {
          if (prior?.targetKind === 'PROPOSAL' && prior.targetId === target.proposalId) continue;
          throw invalidPage();
        }
        targetKind = 'PROPOSAL';
        targetId = target.proposalId;
        proposalId = target.proposalId;
      } else {
        if (
          target.kind !== expected ||
          typeof target.id !== 'string' ||
          !/^[0-9a-f-]{36}$/i.test(target.id)
        )
          throw invalidPage();
        if (
          (target.kind === 'ACCOUNT'
            ? target.ownerId !== job.uploaderId
            : target.ledgerId !== job.ledgerId) ||
          (target.kind === 'TRANSACTION' && target.visibleTo !== job.uploaderId)
        ) {
          // 只有已選目標失效時可繼續發布，且不寫入失效目標。
          if (prior?.targetKind === target.kind && prior.targetId === target.id) continue;
          throw invalidPage();
        }
        targetKind = target.kind;
        targetId = target.id;
      }
      const key = targetKind + ':' + targetId;
      if (targetKeys.has(key)) throw invalidPage();
      targetKeys.add(key);
      const selectionReason = prior
        ? prior.targetKind === targetKind && prior.targetId === targetId
          ? prior.selectionReason
          : null
        : !unresolved.has(role) && index === selection?.candidateIndex
          ? selection.reason
          : null;
      if (prior && selectionReason !== null) retained.add(role);
      run(
        'INSERT INTO matches VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ...batch(job),
        draftId,
        role,
        targetKind,
        targetId,
        proposalId,
        reason,
        selectionReason,
      );
    }
  }
  for (const role of selections.keys()) if (!retained.has(role)) unresolved.add(role);
}

function putDraft(
  job: DocumentScope,
  input: DraftInput,
  proposals: { id: string; kind: 'ACCOUNT' | 'CATEGORY' }[],
  now: number,
): void {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalidPage();
  const { draftId, rowOrdinals, matches, candidateGroups, issueCodes, ...recognized } = input;
  validateValues(recognized);
  if (
    !Array.isArray(issueCodes) ||
    issueCodes.some((code) => typeof code !== 'string' || !/^[A-Z0-9_]{1,80}$/.test(code)) ||
    (candidateGroups !== undefined && !Array.isArray(candidateGroups)) ||
    (matches !== undefined &&
      (!Array.isArray(matches) || matches.some((match) => !match || typeof match !== 'object')))
  )
    throw invalidPage();
  const id = draftId ?? randomUUID();
  let correction: DraftValues = {};
  let hasChangedRecognition = false;
  let unresolvedMatchRoles: string[] | undefined;
  let continuationReview: true | undefined;
  if (draftId !== undefined) {
    if (typeof draftId !== 'string' || !Array.isArray(rowOrdinals)) throw invalidPage();
    const prior = getDraft(job, draftId, now);
    const stored = JSON.parse(String(prior.payload)) as StoredDraft;
    if (
      JSON.stringify(linkedOrdinals(job, draftId)) !==
      JSON.stringify([...rowOrdinals].sort((a, b) => a - b))
    )
      throw invalidPage();
    correction = stored.correction;
    unresolvedMatchRoles = stored.unresolvedMatchRoles;
    continuationReview = stored.continuationReview;
    hasChangedRecognition = recognitionChanged(
      stored,
      recognized,
      Object.keys(correction).length > 0,
    );
  }
  const draft: StoredDraft = {
    recognized,
    correction,
    reportedIssues: issueCodes,
    recognitionChanged: hasChangedRecognition,
    continuationReview,
    unresolvedMatchRoles,
  };
  writeDraft(job, id, draft, rowOrdinals, now, draftId !== undefined);
  if (matches || candidateGroups) {
    const unresolved = new Set(unresolvedMatchRoles);
    putMatches(
      job,
      id,
      [
        ...(candidateGroups ?? []),
        ...(matches ?? []).map(({ role, proposalIndex }) => ({
          role,
          candidates: [{ target: { proposalIndex }, reason: 'PROPOSED' }],
          selection: { candidateIndex: 0, reason: 'PROPOSED' },
        })),
      ],
      proposals,
      now,
      unresolved,
    );
    if (unresolved.size !== (unresolvedMatchRoles?.length ?? 0)) {
      draft.unresolvedMatchRoles = [...unresolved];
      writeDraft(job, id, draft, rowOrdinals, now, true);
    }
  }
}

function putPageRows(
  job: DocumentScope,
  page: ImportPage,
  current: Document,
  next: number,
  now: number,
  callEndPage?: number,
): void {
  const expiresAt = now + 30 * day;
  const rowFields = new Set([
    'ordinal',
    'reference',
    'description',
    'positions',
    'disposition',
    'currency',
    'amountMinor',
    'minorUnitDigits',
    'continuationDirection',
  ]);
  for (const row of page.rows) {
    if (
      !row ||
      typeof row !== 'object' ||
      Object.keys(row).some((field) => !rowFields.has(field)) ||
      row.ordinal !== next++ ||
      typeof row.reference !== 'string' ||
      (row.description !== undefined &&
        (typeof row.description !== 'string' || row.description.length > 300)) ||
      typeof row.disposition !== 'string' ||
      (row.continuationDirection !== undefined &&
        row.continuationDirection !== 'IN' &&
        row.continuationDirection !== 'OUT') ||
      !Array.isArray(row.positions) ||
      row.positions.length === 0 ||
      row.positions.some((position: SourcePosition) => !validPosition(position, current)) ||
      !validMoneyFields(row)
    )
      throw invalidPage();
    const { ordinal, positions, disposition, description, ...payload } = row;
    run(
      'INSERT INTO source_rows VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ...document(job),
      ordinal,
      disposition,
      JSON.stringify({ ...payload, description: description?.trim() || undefined, callEndPage }),
      expiresAt,
    );
    for (const [index, position] of positions.entries()) {
      run(
        'INSERT INTO positions VALUES (?, ?, ?, ?, ?, ?, ?)',
        ...document(job),
        ordinal,
        index + 1,
        JSON.stringify(position),
      );
    }
  }
}

function putPage(
  job: DocumentScope & { executionId: string | null },
  page: ImportPage,
  rowsDone: number,
  done: boolean,
  now: number,
): void {
  const expiresAt = now + 30 * day;
  const proposals = (page.proposals ?? []).map((proposal) => {
    if (
      !proposal ||
      typeof proposal !== 'object' ||
      Object.keys(proposal).some((field) => field !== 'kind' && field !== 'name') ||
      !['ACCOUNT', 'CATEGORY'].includes(proposal.kind) ||
      typeof proposal.name !== 'string' ||
      !proposal.name.trim() ||
      proposal.name.length > 500
    )
      throw invalidPage();
    const id = randomUUID();
    run(
      'INSERT INTO proposals VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ...document(job),
      id,
      'PENDING',
      expiresAt,
      JSON.stringify(proposal),
    );
    return { id, kind: proposal.kind };
  });
  for (const draft of page.drafts ?? []) putDraft(job, draft, proposals, now);
  run(
    `UPDATE documents SET pagesDone = ?, rowsDone = ?, progressVersion = progressVersion + 1,
      status = ?, executionId = ? WHERE ${documentScoped}`,
    page.page,
    rowsDone,
    done ? 'REVIEW_READY' : 'PROCESSING',
    done ? null : job.executionId,
    ...document(job),
  );
}

type ContinuationRow = Omit<SourceRow, 'positions'>;
type ContinuationDraft = { id: string; stored: StoredDraft; ordinals: number[] };
type ContinuationDraftRecord = Row & {
  id: string;
  groupId: string;
  status: string;
  payload: string;
};
const nonTransactionRows = new Set([
  'header',
  'balance',
  'subtotal',
  'page-footer',
  'footer',
  'non-transaction',
  'receipt-paid',
  'receipt-component',
  'receipt-item',
]);

function transactionRowsInCall(
  job: ImportJob,
  endPage: number,
  now: number,
): (ContinuationRow & { page: number })[] {
  // 頁次隨暫存列保存，重新核可後仍能辨認上一個完整呼叫。
  return all(
    `SELECT ordinal, disposition, payload, (
       SELECT CASE WHEN count(*) = count(p.page) AND min(p.page) = max(p.page)
         THEN min(p.page) END
       FROM (SELECT *, json_extract(payload, '$.page') AS page FROM positions) p
       WHERE p.uploaderId = source_rows.uploaderId AND p.ledgerId = source_rows.ledgerId
       AND p.batchId = source_rows.batchId AND p.documentId = source_rows.documentId
       AND p.ordinal = source_rows.ordinal
     ) AS page FROM source_rows WHERE ${documentScoped}
     AND json_extract(payload, '$.callEndPage') = ? AND ${visibleSource} ORDER BY ordinal`,
    ...document(job),
    endPage,
    now,
    now,
  ).flatMap(({ ordinal, disposition, payload, page }) =>
    nonTransactionRows.has(String(disposition))
      ? []
      : [
          {
            ...(JSON.parse(String(payload)) as StoredSource),
            ordinal: Number(ordinal),
            disposition: String(disposition),
            page: Number(page),
          },
        ],
  );
}

function sameRecognitionIssues(head: StoredDraft, tail: StoredDraft): boolean {
  // 只有一段寫出方向時，仍可辨識出兩段都是手續費。稍後另檢查實際方向。
  const kinds = (draft: StoredDraft) =>
    new Set(
      draft.reportedIssues
        .filter((code) => code.startsWith('RECOGNIZED_'))
        .map((code) => (code === 'RECOGNIZED_FEE_DIRECTION' ? 'RECOGNIZED_FEE' : code)),
    );
  const left = kinds(head);
  const right = kinds(tail);
  return left.size === right.size && [...left].every((code) => right.has(code));
}

/** 保留完整列序供標記。人工編組或已有入帳證據的草稿由審核流程處理。 */
function continuationDrafts(
  job: ImportJob,
  ordinal: number,
  now: number,
): {
  count: number;
  hasDate: boolean;
  drafts: ContinuationDraft[];
} {
  const records = all<ContinuationDraftRecord>(
    `SELECT id, groupId, status, payload FROM drafts WHERE ${documentScoped} AND expiresAt > ? AND id IN (
      SELECT draftId FROM draft_sources WHERE ${documentScoped} AND ordinal = ?
    )`,
    ...document(job),
    now,
    ...document(job),
    ordinal,
  );
  let hasDate = false;
  const drafts: ContinuationDraft[] = [];
  for (const record of records) {
    const { id } = record;
    const stored = JSON.parse(record.payload) as StoredDraft;
    if (adoptedDate(stored.recognized)) hasDate = true;
    const ordinals = linkedOrdinals(job, id);
    // 單一草稿的正式組別以同一份草稿識別碼清單產生。
    const groupId = createHash('sha256')
      .update(JSON.stringify([id]))
      .digest('hex');
    if (
      (record.status !== 'NEEDS_REVIEW' && record.status !== 'READY') ||
      (ordinals.length > 1 && Object.keys(stored.correction).length > 0) ||
      get(
        `SELECT 1 FROM posting_progress WHERE ${scoped} AND groupId IN (?, ?)`,
        ...batch(job),
        record.groupId,
        groupId,
      ) ||
      get(`SELECT 1 FROM review_selections WHERE ${scoped} AND draftId = ?`, ...batch(job), id) ||
      get(
        `SELECT 1 FROM review_decisions WHERE ${scoped} AND expiresAt > ? AND (
        (documentId = ? AND subjectKind = 'DRAFT' AND subjectId = ? AND (
          ? > 1 OR decisionKind IN ('TRANSFER', 'RECEIPT')
          OR (decisionKind = 'SKIP' AND (value = 'true' OR json_extract(value, '$.transactionId') IS NOT NULL))
          OR (decisionKind = 'DETAIL' AND (
            json_extract(value, '$.fee.draftId') IS NOT NULL OR json_extract(value, '$.linkedTransferId') IS NOT NULL
          ))
        )) OR (decisionKind = 'TRANSFER' AND json_extract(value, '$.toDraftId') = ?)
           OR (decisionKind = 'DETAIL' AND json_extract(value, '$.fee.draftId') = ?)
      )`,
        ...batch(job),
        now,
        job.documentId,
        id,
        ordinals.length,
        id,
        id,
      )
    )
      continue;
    drafts.push({ id, stored, ordinals });
  }
  return { count: records.length, hasDate, drafts };
}

function flagContinuation(
  job: ImportJob,
  draft: ContinuationDraft,
  call: readonly ContinuationRow[],
  now: number,
): void {
  if (draft.stored.continuationReview) return;
  const { recognized } = draft.stored;
  const linked = new Set(draft.ordinals);
  const transactionRows = call.filter(({ ordinal }) => linked.has(ordinal));
  const [head, tail] = transactionRows;
  // 完整同次續行可引用表頭或頁尾。只用交易列判斷是否為一組。
  if (
    transactionRows.length === 2 &&
    head &&
    tail &&
    call[call.indexOf(head) + 1] === tail &&
    recognized.amountMinor === tail.amountMinor &&
    mergedRecognition(head, tail, { ...recognized, amountMinor: undefined }) &&
    !get(
      `SELECT 1 FROM draft_sources WHERE ${documentScoped} AND ordinal IN (?, ?) AND draftId <> ?`,
      ...document(job),
      head.ordinal,
      tail.ordinal,
      draft.id,
    )
  )
    return;
  draft.stored.continuationReview = true;
  writeDraft(job, draft.id, draft.stored, draft.ordinals, now, true);
}

function mergedRecognition(
  head: ContinuationRow,
  tail: ContinuationRow,
  before: DraftValues,
  after?: DraftValues,
): DraftValues | undefined {
  const { amountMinor, currency } = tail;
  const tailDirection =
    tail.continuationDirection ??
    (amountMinor === undefined || BigInt(amountMinor) === 0n
      ? undefined
      : amountMinor.startsWith('-')
        ? 'OUT'
        : 'IN');
  const currencies = new Set(
    [head.currency, before.currency, tail.currency, after?.currency].filter(Boolean),
  );
  if (
    head.disposition !== 'continuation' ||
    tail.disposition !== 'continuation' ||
    (head.continuationDirection && tailDirection && head.continuationDirection !== tailDirection) ||
    !adoptedDate(before) ||
    head.amountMinor !== undefined ||
    before.amountMinor !== undefined ||
    after?.date ||
    after?.purchaseDate ||
    after?.postingDate ||
    amountMinor === undefined ||
    currency === undefined ||
    (after?.amountMinor !== undefined && after.amountMinor !== amountMinor) ||
    currencies.size > 1 ||
    !head.reference.trim() ||
    !tail.reference.endsWith('+') ||
    tail.reference.endsWith('++') ||
    tail.reference.slice(0, -1) !== head.reference
  )
    return;
  return {
    ...before,
    currency,
    amountMinor,
    minorUnitDigits: tail.minorUnitDigits ?? after?.minorUnitDigits ?? before.minorUnitDigits,
  };
}

/** 合併會改變審核依據。新決定種類預設保護原草稿與來源列。 */
function hasProtectedContinuationDecision(
  job: ImportJob,
  draft: ContinuationDraft,
  ordinal: number,
  now: number,
): boolean {
  return (
    Object.keys(draft.stored.correction).length > 0 ||
    Boolean(
      get(
        `SELECT 1 FROM review_decisions WHERE ${documentScoped} AND expiresAt > ? AND (
           (subjectKind = 'DRAFT' AND subjectId = ? AND decisionKind NOT IN ('REVIEWED', 'MATCH'))
           OR (subjectKind = 'SOURCE_ROW' AND subjectId = ?)
         )`,
        ...document(job),
        now,
        draft.id,
        String(ordinal),
      ),
    )
  );
}

/** 只在本次來源與草稿都通過暫存驗證後，處理呼叫邊界的續行。 */
function reconcileContinuations(
  job: ImportJob,
  previousEnd: number,
  pages: readonly ImportPage[],
  now: number,
): void {
  const current = pages.flatMap(({ rows }) =>
    rows.filter(({ disposition }) => !nonTransactionRows.has(disposition)),
  );
  for (const row of current) {
    if (row.disposition !== 'continuation') continue;
    for (const draft of continuationDrafts(job, row.ordinal, now).drafts)
      flagContinuation(job, draft, current, now);
  }
  const tail = current.find(
    (row, index) =>
      (row.reference.endsWith('+') &&
        (index === 0 ||
          row.disposition === 'continuation' ||
          row.amountMinor === undefined ||
          !continuationDrafts(job, row.ordinal, now).hasDate)) ||
      (row.disposition === 'continuation' && row.amountMinor !== undefined),
  );
  if (!tail) return;
  const previous = transactionRowsInCall(job, previousEnd, now);
  const head = previous.findLast(
    (row) =>
      row.amountMinor === undefined ||
      (row.disposition === 'continuation' && !row.reference.endsWith('+')),
  );
  if (!head) return;
  const heads = continuationDrafts(job, head.ordinal, now);
  const tails = continuationDrafts(job, tail.ordinal, now);
  const [headDraft] = heads.drafts;
  const [tailDraft] = tails.drafts;
  const tailPosition = tail.positions[0];
  const recognized =
    heads.count === 1 &&
    headDraft?.ordinals.length === 1 &&
    tails.count === 1 &&
    tailDraft?.ordinals.length === 1 &&
    head === previous.at(-1) &&
    tail === current[0] &&
    head.page > 0 &&
    tailPosition &&
    'page' in tailPosition &&
    tailPosition.page === head.page + 1 &&
    tail.positions.every((position) => 'page' in position && position.page === tailPosition.page) &&
    sameRecognitionIssues(headDraft.stored, tailDraft.stored)
      ? mergedRecognition(head, tail, headDraft.stored.recognized, tailDraft.stored.recognized)
      : undefined;
  if (
    headDraft &&
    tailDraft &&
    recognized &&
    !hasProtectedContinuationDecision(job, headDraft, head.ordinal, now) &&
    !hasProtectedContinuationDecision(job, tailDraft, tail.ordinal, now)
  ) {
    const { id, stored } = headDraft;
    stored.recognized = recognized;
    const issues = new Set([...stored.reportedIssues, ...tailDraft.stored.reportedIssues]);
    issues.delete('RECOGNIZED_CONTINUATION');
    if (issues.has('RECOGNIZED_FEE') && recognized.amountMinor?.startsWith('-'))
      issues.delete('RECOGNIZED_FEE_DIRECTION');
    stored.reportedIssues = [...issues];
    delete stored.continuationReview;
    writeDraft(job, id, stored, [head.ordinal, tail.ordinal], now, true);
    // 只有這個分支可替既有草稿加列。尾列來自同一寫入交易。
    run('INSERT INTO draft_sources VALUES (?, ?, ?, ?, ?, ?)', ...document(job), tail.ordinal, id);
    run(`DELETE FROM drafts WHERE ${documentScoped} AND id = ?`, ...document(job), tailDraft.id);
    return;
  }
  for (const draft of heads.drafts) flagContinuation(job, draft, previous, now);
  for (const draft of tails.drafts) flagContinuation(job, draft, current, now);
  if (!tails.count) {
    const { amountMinor, currency, minorUnitDigits } = tail;
    writeDraft(
      job,
      randomUUID(),
      {
        recognized: { amountMinor, currency, minorUnitDigits },
        correction: {},
        reportedIssues: [],
        recognitionChanged: false,
        continuationReview: true,
      },
      [tail.ordinal],
      now,
      false,
    );
  }
}

function publishPages(
  target: ImportJob | { scope: DocumentScope; contentVersion: number },
  pages: readonly ImportPage[],
  now: number,
  callPlan?: true,
): void {
  const job = 'scope' in target ? { ...target.scope, executionId: null } : target;
  const done = transaction((changes) => {
    let current: Document;
    if ('scope' in target) {
      const original = currentOriginal(target.scope, target.contentVersion, now);
      current = original.current;
      if (
        !['CSV', 'JSON', 'XLSX'].includes(current.sourceType) ||
        !['QUEUED', 'PAUSED'].includes(current.status) ||
        current.pageCount !== 1 ||
        current.pagesDone !== 0
      )
        throw conflict(original.entry.version);
      requireFile(target.scope, current, now);
    } else current = verifyJob(target, now);
    if (!pages.length) throw invalidPage();
    let lastPage = current.pagesDone;
    let bytes = 0;
    let rows = 0;
    for (const page of pages) {
      if (
        !page ||
        page.page !== ++lastPage ||
        page.page > current.pageCount ||
        !Array.isArray(page.rows) ||
        (page.drafts !== undefined && !Array.isArray(page.drafts)) ||
        (page.proposals !== undefined && !Array.isArray(page.proposals))
      )
        throw invalidPage();
      bytes += pageBytes(page);
      rows += page.rows.length;
    }
    reserveCapacity(job, bytes);
    const count = get(
      `SELECT coalesce(sum(rowsDone), 0) AS count FROM documents WHERE ${scoped}`,
      ...batch(job),
    );
    if (Number(count?.count) + rows > 2000)
      throw new ImportError(413, 'IMPORT_CAPACITY', 'Import limit exceeded.');

    // 先保存整次的來源列，草稿才可引用同次回覆中較後的來源列。
    let rowsDone = current.rowsDone;
    for (const page of pages) {
      putPageRows(job, page, current, rowsDone + 1, now, callPlan ? lastPage : undefined);
      rowsDone += page.rows.length;
    }
    rowsDone = current.rowsDone;
    for (const page of pages) {
      rowsDone += page.rows.length;
      const done = page.page === current.pageCount;
      putPage(job, page, rowsDone, done, now);
      if (done) retireFile(job, changes);
      if (done || page.rows.length || page.drafts?.length || page.proposals?.length)
        increment(job, now);
    }
    if (callPlan && !('scope' in target)) {
      reconcileContinuations(target, current.pagesDone, pages, now);
      reserveCapacity(job, 0);
    }
    return lastPage === current.pageCount;
  });
  if (done) checkpoint();
}

/** 鎖定期間允許讀取及清除到期資料，來源和人工決定不可改寫。 */
function checkPostingMutation(request: WorkerRequest): void {
  let scope: BatchScope;
  switch (request.operation) {
    case 'mutate':
      if (request.mutation.action === 'create') return;
      scope = request.mutation.scope;
      break;
    case 'saveReviewState':
    case 'claim':
    case 'skip':
    case 'publishMappedTable':
      scope = request.scope;
      break;
    case 'correct':
    case 'fail':
    case 'invalidate':
    case 'pause':
    case 'publish':
      scope = request.job;
      break;
    default:
      return;
  }
  if (postingLocks.has(JSON.stringify(batch(scope))))
    throw new ReviewStoreError(409, 'IMPORT_POSTING_LOCKED', 'Import confirmation is active.');
}

function deductRecognition(
  request: Extract<WorkerRequest, { operation: 'deductRecognition' }>,
): number | null {
  const { target, limit, debitId } = request;
  const scope = 'job' in target ? target.job : target.scope;
  const pages = 'job' in target ? target.pages : 1;
  if (debitId && recognitionDebits.has(debitId)) return null;
  const at = transaction(() => {
    const now = wallClock ? Date.now() : request.now;
    verifyPermit();
    if (
      (permit && !permitId) ||
      !inAllowList(scope) ||
      postingLocks.has(JSON.stringify(batch(scope)))
    )
      return null;
    if ('job' in target) {
      const current = verifyJob(target.job, now);
      if (
        !['PDF', 'IMAGE'].includes(current.sourceType) ||
        ![1, 2, 4].includes(target.pages) ||
        ![1, 2, 4].includes(current.recognitionMaxPages) ||
        target.maxPages !== current.recognitionMaxPages ||
        target.pages > current.recognitionMaxPages ||
        target.firstPage !== current.pagesDone + 1 ||
        current.pageCount !== target.job.pageCount ||
        target.pages > current.pageCount - current.pagesDone
      )
        return null;
    } else {
      const { current } = currentOriginal(scope, target.contentVersion, now);
      if (
        !['CSV', 'JSON', 'XLSX'].includes(current.sourceType) ||
        !['QUEUED', 'PAUSED'].includes(current.status) ||
        current.pagesDone !== 0 ||
        current.pageCount !== 1
      )
        return null;
      requireFile(scope, current, now);
    }
    // 用量出錯時取消這筆交易，並保留本機表格操作。
    try {
      const charged = updateRecognitionUsage(db, now, {
        uploaderId: scope.uploaderId,
        pages,
        limit,
      });
      return charged ? now : null;
    } catch {
      throw new ImportError(503, 'IMPORT_STORAGE_UNAVAILABLE', 'Import storage is unavailable.');
    }
  });
  if (debitId && at !== null)
    recognitionDebits.set(debitId, { at, uploaderId: scope.uploaderId, pages });
  return at;
}

function handle(request: WorkerRequest): unknown {
  if (disabled) throw unavailable();
  verifyDisk();
  verifyPermit();
  const { now } = request;
  const needsOpen =
    request.permitId !== undefined && !['open', 'sweep'].includes(request.operation);
  const verifyCleanup = () => {
    if (needsOpen && cleanupBlocked(now))
      throw new ImportError(403, 'IMPORT_NOT_OPEN', 'Import is not open.');
  };
  verifyCleanup();
  if (request.operation === 'initialize') {
    try {
      checkpoint();
    } catch (error) {
      if (!existingSchema || !isTemporaryLock(error)) throw error;
    }
    if (!existingSchema) {
      transaction(() => {
        db.exec(schema + reviewSchema + postingSchema + postingFailureSchema);
        run('INSERT INTO staging_identity VALUES (1, ?, ?)', identity.id, generation);
        initializeRecognitionUsage(db, now);
      });
    } else if (
      !get("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'review_state'")
    ) {
      // 舊暫存可直接續辦。建表時把現有原檔計入容量。
      schemaReady = true;
      transaction(() => db.exec(reviewSchema + postingSchema + postingFailureSchema), false, true);
    } else if (
      !get("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'posting_progress'")
    ) {
      transaction(() => db.exec(postingSchema + postingFailureSchema));
    } else if (
      !get("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'posting_failures'")
    ) {
      transaction(() => db.exec(postingFailureSchema));
    }
    schemaReady = true;
    if (existingSchema && get('PRAGMA user_version')?.user_version === 0) {
      transaction(
        () => {
          db.exec(
            'ALTER TABLE documents ADD COLUMN recognitionMaxPages INTEGER NOT NULL DEFAULT 4 CHECK (recognitionMaxPages IN (1, 2, 4))',
          );
          initializeRecognitionUsage(db, now);
        },
        false,
        true,
      );
    } else if (existingSchema) {
      try {
        transaction(() => updateRecognitionUsage(db, now));
      } catch {
        if (disabled) throw unavailable();
        // 用量無法讀寫時，實際外送仍會拒絕。保留清理與本機匯入。
      }
    }
    return areas;
  }
  if (request.operation === 'open') {
    clean(now, true);
    reconcileMissingFiles(now);
    return null;
  }
  if (request.operation === 'sweepMaintenance') {
    const next = cleanMaintenance(now);
    retryCleanup();
    return next;
  }
  if (request.operation === 'deferDecodeCleanup') return deferDecodeCleanup(request.name);
  if (request.operation === 'finishFileWrite') {
    fileWrites.delete(request.fileId);
    return null;
  }
  if (
    !['readPreviewOriginal', 'releaseUpload', 'unlockPosting', 'invalidate'].includes(
      request.operation,
    )
  ) {
    clean(now);
    verifyCleanup();
  }
  checkPostingMutation(request);
  switch (request.operation) {
    case 'sweep':
      reconcileMissingFiles(now);
      retryCleanup();
      return null;
    case 'queued':
      return all<DocumentScope & Row>(
        `SELECT ${scopeColumns}, documentId FROM documents WHERE status IN ('QUEUED', 'PAUSED')`,
      ).filter(inAllowList);
    case 'next': {
      const queued = all<DocumentScope & Row>(
        `SELECT ${scopeColumns}, documentId FROM documents WHERE status = 'QUEUED'
        AND NOT EXISTS (SELECT 1 FROM documents WHERE status = 'PROCESSING')
        ORDER BY uploadedAt, documentId`,
      ).filter(inAllowList);
      // 優先領取未鎖定的批次。只剩鎖定批次時，讓領件者等候解鎖再驗權。
      return (
        queued.find((scope) => !postingLocks.has(JSON.stringify(batch(scope)))) ?? queued[0] ?? null
      );
    }
    case 'skip':
      return transaction(() => {
        const changed = statement(
          db,
          `UPDATE documents SET status = 'PAUSED'
          WHERE ${documentScoped} AND status = 'QUEUED'`,
        ).run(...document(request.scope));
        if (changed.changes) increment(request.scope, now);
        return null;
      });
    case 'mutate':
      return update(request);
    case 'lockPosting':
    case 'unlockPosting': {
      const key = JSON.stringify(batch(request.scope));
      const held = postingLocks.get(key);
      if (request.operation === 'unlockPosting') {
        if (held === request.token) postingLocks.delete(key);
      } else {
        getBatch(request.scope, now);
        if (held)
          throw new ReviewStoreError(
            409,
            'IMPORT_POSTING_LOCKED',
            'Import confirmation is active.',
          );
        postingLocks.set(key, request.token);
      }
      return null;
    }
    case 'verifyPosting': {
      const { scope, token, basis } = request;
      const entry = getBatch(scope, now);
      const state = get(
        `SELECT decisionVersion FROM review_state WHERE ${scoped}`,
        ...batch(scope),
      );
      if (
        postingLocks.get(JSON.stringify(batch(scope))) !== token ||
        basis.generation !== generation ||
        basis.sourceVersion !== entry.version ||
        basis.decisionVersion !== Number(state?.decisionVersion ?? 0) ||
        now >= basis.validUntil
      )
        throw new ReviewStoreError(409, 'IMPORT_SNAPSHOT_CHANGED', 'Import review data changed.');
      return null;
    }
    case 'readPostingFailures':
      return all(
        `SELECT groupId, code FROM posting_failures
        WHERE ${scoped} AND previewId = ? AND expiresAt > ?`,
        ...batch(request.scope),
        request.previewId,
        now,
      );
    case 'readFailedPostingPreviewIds':
      return all<{ previewId: string }>(
        `SELECT DISTINCT previewId FROM posting_failures
        WHERE ${scoped} AND code = ? AND expiresAt > ?`,
        ...batch(request.scope),
        request.code,
        now,
      ).map(({ previewId }) => previewId);
    case 'recordPostingFailure':
      return transaction(() => {
        const { scope, groupId, previewId, code, expiresAt } = request;
        if (
          expiresAt <= now ||
          !get(`SELECT batchId FROM batches WHERE ${scoped}`, ...batch(scope))
        )
          return null;
        run(
          `INSERT INTO posting_failures VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT DO UPDATE SET code = excluded.code, expiresAt = excluded.expiresAt`,
          ...batch(scope),
          previewId,
          groupId,
          code,
          expiresAt,
        );
        reserveCapacity(scope, 0);
        return null;
      });
    case 'readPostingProgress':
      getBatch(request.scope, now);
      return all(
        `SELECT groupId FROM posting_progress WHERE ${scoped} ORDER BY groupId`,
        ...batch(request.scope),
      ).map(({ groupId }) => groupId);
    case 'syncPostingProgress':
      return transaction(() => {
        // 正式結果可在草稿期限後重送。暫存批次已清除時無須重建。
        if (!get(`SELECT batchId FROM batches WHERE ${scoped}`, ...batch(request.scope)))
          return null;
        for (const groupId of request.groups) {
          run(
            'INSERT INTO posting_progress VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING',
            ...batch(request.scope),
            groupId,
          );
          run(
            `DELETE FROM posting_failures WHERE ${scoped} AND groupId = ?`,
            ...batch(request.scope),
            groupId,
          );
        }
        reserveCapacity(request.scope, 0);
        return null;
      });
    case 'readReviewState': {
      const entry = getBatch(request.scope, now);
      return reviewStore.read(request.scope, entry.version, now);
    }
    case 'saveReviewState': {
      const { scope, update } = request;
      return transaction(() => {
        const entry = getBatch(scope, now);
        const deadlines = get(
          `SELECT max(expiresAt) AS at FROM (
             SELECT uploadedAt + ${30 * day} AS expiresAt FROM documents WHERE ${scoped}
             UNION ALL SELECT expiresAt FROM drafts WHERE ${scoped}
             UNION ALL SELECT expiresAt FROM source_rows WHERE ${scoped}
             UNION ALL SELECT expiresAt FROM proposals WHERE ${scoped}
           )`,
          ...batch(scope),
          ...batch(scope),
          ...batch(scope),
          ...batch(scope),
        );
        const horizon = Math.max(entry.createdAt + day, Number(deadlines?.at ?? 0));
        const result = reviewStore.save(scope, entry.version, now, update, horizon);
        run(`DELETE FROM posting_failures WHERE ${scoped}`, ...batch(scope));
        reserveCapacity(scope, 0);
        return result;
      });
    }
    case 'reserveUpload':
      return startFileWrite(request.fileId, 'upload', () => {
        getBatch(request.scope, now);
        if (uploadReservation > documentLimit) throw capacityExceeded();
        reserveCapacity(request.scope, uploadReservation);
        run(
          'INSERT INTO incoming (ledgerId, uploaderId, batchId, fileId, receivedAt) VALUES (?, ?, ?, ?, ?)',
          ...batch(request.scope),
          request.fileId,
          now,
        );
        return now;
      });
    case 'reserveDecode':
      return startFileWrite(request.fileId, 'decode', () => {
        if (
          !get(
            `SELECT fileId FROM incoming WHERE ${scoped} AND fileId = ? AND receivedAt + ? > ?`,
            ...batch(request.scope),
            request.fileId,
            day,
            now,
          )
        )
          throw needed();
        if (uploadReservation + decodeReservation > documentLimit) throw capacityExceeded();
        reserveCapacity(request.scope, decodeReservation);
        run(
          'UPDATE incoming SET decodeBytes = ? WHERE fileId = ?',
          decodeReservation,
          request.fileId,
        );
        return null;
      });
    case 'releaseUpload':
      stoppedUploads.set(request.fileId, request.removeWork ?? false);
      // 到期取消時先確認已結束的解碼能否清除。釋放紀錄遇鎖不代表磁碟仍有逾期檔案。
      retryOrphans(now);
      releaseUpload(request.fileId, request.removeWork ?? false);
      return null;
    case 'checkUpload': {
      const prior = replay(request.scope, request.key, request.digest, now);
      if (prior) return prior;
      const current = getBatch(request.scope, now);
      if (request.document) {
        const fileScope = { ...request.scope, documentId: request.document.id };
        const target = getDocument(fileScope);
        if (request.document.version !== target.contentVersion) throw conflict(current.version);
      }
      if (request.version !== current.version) throw conflict(current.version);
      return null;
    }
    case 'invalidate':
      return transaction(() => {
        const { job } = request;
        if (job.generation !== generation) return null;
        const changed = statement(
          db,
          `UPDATE documents SET status = 'PAUSED', executionId = NULL
          WHERE ${documentScoped} AND status = 'PROCESSING' AND contentVersion = ? AND executionId = ?`,
        ).run(...document(job), job.contentVersion, job.executionId);
        if (changed.changes) increment(job, now);
        return null;
      }, true);
    case 'correct':
      return transaction(() => {
        const { job, draftId, correction } = request;
        verifyJob(job, now);
        validateValues(correction);
        reserveCapacity(job, pageBytes(correction));
        const prior = getDraft(job, draftId, now);
        const draft = JSON.parse(String(prior.payload)) as StoredDraft;
        draft.correction = { ...draft.correction, ...correction };
        draft.recognitionChanged = false;
        writeDraft(job, draftId, draft, linkedOrdinals(job, draftId), now, true);
        increment(job, now);
        return null;
      });
    case 'batches': {
      const { scope, query } = request;
      const args: SQLInputValue[] = [...owner(scope), day, now];
      const result = list(
        `FROM batches WHERE ${owned} AND ${visible}`,
        args,
        'updatedAt DESC, batchId',
        query,
      );
      return { ...result, items: result.items.map((record) => summary(record as Batch)) };
    }
    case 'batch': {
      const { scope } = request;
      const entry = getBatch(scope, now);
      const retention = get(
        `SELECT min(expiresAt) AS nextDraftExpiryAt,
        count(CASE WHEN expiresAt <= ? THEN 1 END) AS expiringDraftCount,
        count(*) AS drafts FROM drafts WHERE ${scoped} AND expiresAt > ?`,
        now + 3 * day,
        ...batch(scope),
        now,
      );
      const documents = get(
        `SELECT COUNT(*) AS count FROM documents WHERE ${scoped} AND status <> 'CANCELLED'`,
        ...batch(scope),
      );
      const sourceRows = get(
        `SELECT COUNT(*) AS count FROM source_rows WHERE ${scoped} AND ${visibleSource}`,
        ...batch(scope),
        now,
        now,
      );
      const proposals = get(
        `SELECT COUNT(*) AS count FROM proposals WHERE ${scoped} AND expiresAt > ?`,
        ...batch(scope),
        now,
      );
      return {
        ...summary(entry),
        counts: {
          drafts: retention?.drafts,
          documents: documents?.count,
          sourceRows: sourceRows?.count,
          proposals: proposals?.count,
        },
        nextDraftExpiryAt: retention?.nextDraftExpiryAt,
        expiringDraftCount: retention?.expiringDraftCount,
      };
    }
    case 'collection':
      return collection(request);
    case 'recognitionDocument': {
      getBatch(request.scope, now);
      const current = getDocument(request.scope);
      return {
        ...documentSummary(current),
        originalPageOffset: current.originalPageOffset,
        recognitionMaxPages: current.recognitionMaxPages,
      };
    }
    case 'recognitionUsage':
      return usedRecognitionPages(db, now, request.scope.uploaderId);
    case 'deductRecognition':
      return deductRecognition(request);
    case 'settleRecognitionDebit': {
      const debit = recognitionDebits.get(request.debitId);
      recognitionDebits.delete(request.debitId);
      if (debit && request.refund)
        return transaction(() => {
          if (performance.now() >= request.refundBefore) return false;
          refundRecognitionUsage(db, debit);
          return true;
        }, true);
      return true;
    }
    case 'claim':
      return transaction(() => {
        const entry = getBatch(request.scope, now);
        const current = getDocument(request.scope);
        requireFile(request.scope, current, now);
        if (current.status !== 'QUEUED' && current.status !== 'PAUSED')
          throw conflict(entry.version);
        if (get("SELECT 1 AS busy FROM documents WHERE status = 'PROCESSING'"))
          throw conflict(entry.version);
        const executionId = randomUUID();
        run(
          `UPDATE documents SET status = 'PROCESSING', executionId = ? WHERE ${documentScoped}`,
          executionId,
          ...document(request.scope),
        );
        increment(request.scope, now);
        return {
          ...request.scope,
          generation,
          executionId,
          contentVersion: current.contentVersion,
          pagesDone: current.pagesDone,
          rowsDone: current.rowsDone,
          pageCount: current.pageCount,
          originalPageOffset: current.originalPageOffset,
        } satisfies ImportJob;
      });
    case 'pause':
    case 'fail':
      return transaction(() => {
        verifyJob(request.job, now);
        run(
          `UPDATE documents SET status = ?, failureCode = ?, executionId = NULL,
            recognitionMaxPages = CASE WHEN ? THEN max(1, recognitionMaxPages / 2) ELSE recognitionMaxPages END
            WHERE ${documentScoped}`,
          request.operation === 'pause' ? 'PAUSED' : 'FAILED',
          request.operation === 'fail' ? request.failureCode : null,
          request.operation === 'fail' && request.reduceBatch ? 1 : 0,
          ...document(request.job),
        );
        increment(request.job, now);
        return null;
      }, true);
    case 'verify':
      verifyJob(request.job, now);
      return null;
    case 'read':
      return readOriginal(request.job, verifyJob(request.job, now), now);
    case 'readPreviewOriginal': {
      const { scope, contentVersion } = request;
      const { current } = currentOriginal(scope, contentVersion, now);
      try {
        if (!request.verifyOnly) return readOriginal(scope, current, now);
        requireFile(scope, current, now);
        return null;
      } catch (error) {
        // 唯讀操作只回報缺檔，由背景整理程序更新狀態。
        if (error instanceof MissingOriginal) throw needed();
        throw error;
      }
    }
    case 'publish':
      publishPages(request.job, request.pages, now, request.callPlan);
      return null;
    case 'publishMappedTable':
      publishPages(request, [request.page], now);
      return null;
  }
}

parentPort?.on('message', ({ id, request }: { id: number; request: WorkerRequest }) => {
  try {
    if (request === null) {
      db.close();
      lease.close();
      parentPort?.postMessage({ id });
      parentPort?.close();
      return;
    }
    permitId = request.permitId;
    requestTime = request.now;
    busyThisRequest.clear();
    const value = handle(request);
    parentPort?.postMessage({
      id,
      value,
      cleanupPending: deferredOrphans.size > 0 || stoppedUploads.size > 0,
      cleanupBlocked: cleanupBlocked(requestTime),
      nextExpiry: request.operation === 'sweepMaintenance' ? value : nextExpiry(),
    });
  } catch (error) {
    let locked = isTemporaryLock(error);
    const sqlite = sqliteErrorCode(error);
    // 暫時鎖定和已回滾的約束拒絕不需停用磁碟。
    if (isImportStorageFault(error) || (sqlite !== undefined && sqlite !== 19 && !locked)) {
      disabled = true;
    }
    let safe =
      error instanceof ImportError || error instanceof ReviewStoreError ? error : unavailable();
    if (error instanceof MissingOriginal) {
      try {
        recordMissingOriginal(error, request.now);
        safe = needed();
      } catch (cleanupError) {
        locked = isTemporaryLock(cleanupError);
        if (
          !locked &&
          !(cleanupError instanceof ImportError && cleanupError.code === 'IMPORT_CAPACITY')
        )
          disabled = true;
      }
    }
    parentPort?.postMessage({
      id,
      disabled,
      locked,
      cleanupPending: deferredOrphans.size > 0 || stoppedUploads.size > 0,
      cleanupBlocked: cleanupBlocked(requestTime),
      error: { status: safe.status, code: safe.code, message: safe.message },
    });
  } finally {
    permitId = undefined;
  }
});
