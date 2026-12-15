/** 單一工作執行緒持有 SQLite 連線與已發布檔案的讀寫權。 */
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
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
  WorkerRequest,
} from './import-staging.types.js';

const root = workerData as string;
const day = 86_400_000;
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
const visibleSource = `(source_rows.expiresAt > ? OR EXISTS (
  SELECT 1 FROM draft_sources s JOIN drafts d
    ON d.ledgerId = s.ledgerId AND d.uploaderId = s.uploaderId AND d.batchId = s.batchId AND d.id = s.draftId
  WHERE s.ledgerId = source_rows.ledgerId AND s.uploaderId = source_rows.uploaderId
    AND s.batchId = source_rows.batchId AND s.documentId = source_rows.documentId
    AND s.ordinal = source_rows.ordinal AND d.expiresAt > ?
))`;

function ensureDirectory(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  if (!lstatSync(path).isDirectory()) throw new Error('暫存目錄無效');
}

if (!lstatSync(root).isDirectory()) throw new Error('暫存根目錄無效');
ensureDirectory(join(root, 'work'));
ensureDirectory(join(root, 'files'));
const databasePath = join(root, 'staging.sqlite');
for (const path of [
  databasePath,
  databasePath + '-wal',
  databasePath + '-shm',
  databasePath + '-journal',
]) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error('暫存資料庫路徑無效');
}
const db = new DatabaseSync(databasePath, { timeout: 1000 });
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA secure_delete = ON;
  PRAGMA temp_store = MEMORY;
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
    PRIMARY KEY (${scopeColumns}, documentId), ${batchParent}
  );
  CREATE INDEX IF NOT EXISTS document_queue ON documents (status, uploadedAt, documentId);
  CREATE TABLE IF NOT EXISTS files (
    ${scopedColumns}, documentId TEXT NOT NULL, fileId TEXT NOT NULL UNIQUE,
    bytes INTEGER NOT NULL, contentVersion INTEGER NOT NULL, expiresAt INTEGER NOT NULL,
    PRIMARY KEY (${scopeColumns}, documentId), ${documentParent}
  );
  CREATE TABLE IF NOT EXISTS incoming (
    ${scopedColumns}, fileId TEXT PRIMARY KEY, receivedAt INTEGER NOT NULL, ${batchParent}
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
`);
if (db.prepare('PRAGMA secure_delete').get()?.secure_delete !== 1) {
  throw new Error('暫存資料庫保護無效');
}

type Row = Record<string, string | number | null>;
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

function get<T extends Row>(sql: string, ...args: SQLInputValue[]): T | undefined {
  return db.prepare(sql).get(...args) as T | undefined;
}
function all<T extends Row>(sql: string, ...args: SQLInputValue[]): T[] {
  return db.prepare(sql).all(...args) as T[];
}
function run(sql: string, ...args: SQLInputValue[]): void {
  db.prepare(sql).run(...args);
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

function requireFile(scope: DocumentScope, current: Document, now: number): string {
  const file = getFile(scope);
  if (!file || file.expiresAt <= now || file.contentVersion !== current.contentVersion)
    throw needed();
  const path = objectPath('files', file.fileId);
  if (!hasFile(path)) throw needed();
  return path;
}

// 在交易內改名，回滾時移回原路徑。提交後才刪除退役檔。
class FileChanges {
  private readonly moves: { from: string; to: string; remove: boolean }[] = [];

  private move(from: string, to: string, remove: boolean): void {
    if (hasFile(to)) throw unavailable();
    renameSync(from, to);
    this.moves.push({ from, to, remove });
  }

  publish(id: string): void {
    const path = objectPath('work', id);
    if (!hasFile(path)) throw unavailable();
    this.move(path, objectPath('files', id), false);
  }

  retire(id: string): void {
    const path = objectPath('files', id);
    if (hasFile(path)) this.move(path, objectPath('work', randomUUID()), true);
  }

  rollback(): void {
    for (const { from, to } of this.moves.reverse()) renameSync(to, from);
  }

  finish(): void {
    for (const { to, remove } of this.moves) {
      if (remove) {
        rmSync(to);
        if (hasFile(to)) throw unavailable();
      }
    }
  }
}

let disabled = false;
function transaction<T>(action: (changes: FileChanges) => T): T {
  db.exec('BEGIN IMMEDIATE');
  const changes = new FileChanges();
  let result: T;
  try {
    result = action(changes);
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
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

function checkpoint(): void {
  try {
    if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy !== 0) throw unavailable();
  } catch {
    disabled = true;
    throw unavailable();
  }
}

function increment(scope: BatchScope, now: number): void {
  run(
    `UPDATE batches SET version = version + 1, updatedAt = ? WHERE ${scoped}`,
    now,
    ...batch(scope),
  );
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

function list<T>(
  sql: string,
  args: SQLInputValue[],
  order: string,
  query: PageQuery,
  map: (record: Row) => T,
) {
  const { page, limit } = query;
  const total = get(`SELECT COUNT(*) AS total ${sql}`, ...args)?.total;
  const items = all(
    `SELECT * ${sql} ORDER BY ${order} LIMIT ? OFFSET ?`,
    ...args,
    limit,
    (page - 1) * limit,
  ).map(map);
  return { page, limit, total, items };
}

function collection(request: Extract<WorkerRequest, { operation: 'collection' }>) {
  const { now, scope, query, collection } = request;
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
  const result = list(sql, args, order, query, (record) => {
    if (table === 'documents') return documentSummary(record as Document);
    const payload = JSON.parse(record.payload as string) as object;
    if (table === 'source_rows') {
      return {
        ...payload,
        documentId: record.documentId,
        ordinal: record.ordinal,
        disposition: record.disposition,
        positions: all(
          `SELECT payload FROM positions WHERE ${documentScoped} AND ordinal = ? ORDER BY positionOrdinal`,
          ...batch(scope),
          record.documentId as string,
          record.ordinal as number,
        ).map(({ payload }) => JSON.parse(String(payload)) as SourcePosition),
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
      sourceOrdinals: all(
        `SELECT ordinal FROM draft_sources WHERE ${scoped} AND draftId = ? ORDER BY ordinal`,
        ...batch(scope),
        record.id as string,
      ).map(({ ordinal }) => ordinal),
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
  });
  return { version: entry.version, ...result };
}

function retireFile(scope: DocumentScope, changes: FileChanges): void {
  const previous = getFile(scope);
  if (previous) changes.retire(previous.fileId);
  run(`DELETE FROM files WHERE ${documentScoped}`, ...document(scope));
}

function retireExpiredOriginal(scope: DocumentScope, now: number, job?: ImportJob): void {
  const file = getFile(scope);
  if (!file || file.expiresAt > now) return;
  if (job) {
    const current = getDocument(scope);
    if (current.executionId !== job.executionId || current.contentVersion !== job.contentVersion)
      return;
  }
  transaction((changes) => retireFile(scope, changes));
  checkpoint();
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
  const output = transaction((changes) => {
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
          for (const file of all(`SELECT fileId FROM files WHERE ${scoped}`, ...batch(target))) {
            changes.retire(file.fileId as string);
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
              `INSERT INTO documents VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, 'QUEUED', ?, 0, 0, NULL, NULL, 0, ?, ?)`,
              ...document(fileScope),
              upload.sourceType,
              upload.receivedAt,
              expires,
              upload.pageCount,
              upload.contentDigest,
              JSON.stringify(upload.pageDigests),
            );
          }
          changes.publish(upload.fileId);
          run('DELETE FROM incoming WHERE fileId = ?', upload.fileId);
          const current = getDocument(fileScope);
          run(
            'INSERT INTO files VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            ...document(fileScope),
            upload.fileId,
            upload.bytes,
            current.contentVersion,
            expires,
          );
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
            for (const table of ['drafts', 'proposals', 'source_rows', 'requests']) {
              run(`DELETE FROM ${table} WHERE ${documentScoped}`, ...document(fileScope));
            }
            run(
              `UPDATE documents SET status = 'CANCELLED', failureCode = NULL, executionId = NULL WHERE ${documentScoped}`,
              ...document(fileScope),
            );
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
  });
  if (cleaned) checkpoint();
  return output;
}

function verifyJob(job: ImportJob, now: number): Document {
  const entry = getBatch(job, now);
  const item = getDocument(job);
  if (
    item.executionId !== job.executionId ||
    item.contentVersion !== job.contentVersion ||
    item.status !== 'PROCESSING'
  ) {
    throw conflict(entry.version);
  }
  requireFile(job, item, now);
  return item;
}

function validPosition(position: SourcePosition, current: Document): boolean {
  if (!position || typeof position !== 'object') return false;
  const keys = Object.keys(position).length;
  const positive = (value: number) => Number.isSafeInteger(value) && value > 0;
  if ('sheet' in position) {
    return (
      keys === 2 &&
      (current.sourceType === 'CSV' || current.sourceType === 'JSON') &&
      typeof position.sheet === 'string' &&
      position.sheet.trim().length > 0 &&
      positive(position.row)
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
  recognized: DraftValues;
  correction: DraftValues;
  reportedIssues: string[];
  recognitionChanged: boolean;
}

function draftPayload(
  draft: StoredDraft,
  sources: Pick<SourceRow, 'currency' | 'amountMinor' | 'minorUnitDigits'>[],
) {
  const values = { ...draft.recognized, ...draft.correction };
  const date = adoptedDate(values);
  const expectedScale = scaleFor(values.currency);
  const minorUnitDigits = values.minorUnitDigits ?? expectedScale;
  const issueCodes = new Set(draft.reportedIssues);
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
  return { ...draft, values: { ...values, date, minorUnitDigits }, issueCodes: [...issueCodes] };
}

function draftSources(job: ImportJob, rowOrdinals: number[], now: number) {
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

function getDraft(job: ImportJob, draftId: string, now: number) {
  const row = get(
    `SELECT * FROM drafts WHERE ${documentScoped} AND id = ? AND expiresAt > ?`,
    ...document(job),
    draftId,
    now,
  );
  if (!row) throw missing();
  return row;
}

function linkedOrdinals(job: ImportJob, draftId: string): number[] {
  return all(
    `SELECT ordinal FROM draft_sources WHERE ${documentScoped} AND draftId = ? ORDER BY ordinal`,
    ...document(job),
    draftId,
  ).map(({ ordinal }) => Number(ordinal));
}

function writeDraft(
  job: ImportJob,
  draftId: string,
  draft: StoredDraft,
  rowOrdinals: number[],
  now: number,
  exists: boolean,
): void {
  const payload = draftPayload(draft, draftSources(job, rowOrdinals, now));
  const status = payload.issueCodes.length ? 'NEEDS_REVIEW' : 'READY';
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

function putMatches(
  job: ImportJob,
  draftId: string,
  groups: DraftMatch[],
  proposals: { id: string; kind: 'ACCOUNT' | 'CATEGORY' }[],
  now: number,
): void {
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
        )
          throw invalidPage();
        targetKind = 'PROPOSAL';
        targetId = target.proposalId;
        proposalId = target.proposalId;
      } else {
        if (
          target.kind !== expected ||
          typeof target.id !== 'string' ||
          !/^[0-9a-f-]{36}$/i.test(target.id) ||
          (target.kind === 'ACCOUNT'
            ? target.ownerId !== job.uploaderId
            : target.ledgerId !== job.ledgerId) ||
          (target.kind === 'TRANSACTION' && target.visibleTo !== job.uploaderId)
        )
          throw invalidPage();
        targetKind = target.kind;
        targetId = target.id;
      }
      const key = targetKind + ':' + targetId;
      if (targetKeys.has(key)) throw invalidPage();
      targetKeys.add(key);
      run(
        'INSERT INTO matches VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ...batch(job),
        draftId,
        role,
        targetKind,
        targetId,
        proposalId,
        reason,
        index === selection?.candidateIndex ? selection.reason : null,
      );
    }
  }
}

function putDraft(
  job: ImportJob,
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
  let recognitionChanged = false;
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
    recognitionChanged =
      stored.recognitionChanged ||
      (Object.keys(correction).length > 0 &&
        [...draftFields].some(
          (field) =>
            recognized[field as keyof DraftValues] !==
            stored.recognized[field as keyof DraftValues],
        ));
  }
  writeDraft(
    job,
    id,
    { recognized, correction, reportedIssues: issueCodes, recognitionChanged },
    rowOrdinals,
    now,
    draftId !== undefined,
  );
  if (matches || candidateGroups) {
    run(`DELETE FROM matches WHERE ${scoped} AND draftId = ?`, ...batch(job), id);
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
    );
  }
}

function putPage(job: ImportJob, page: ImportPage, now: number): void {
  const done = transaction((changes) => {
    const current = verifyJob(job, now);
    if (
      !page ||
      page.page !== current.pagesDone + 1 ||
      page.page > current.pageCount ||
      !Array.isArray(page.rows) ||
      (page.drafts !== undefined && !Array.isArray(page.drafts)) ||
      (page.proposals !== undefined && !Array.isArray(page.proposals))
    )
      throw invalidPage();
    const prior = get(
      `SELECT MAX(ordinal) AS ordinal FROM source_rows WHERE ${documentScoped}`,
      ...document(job),
    );
    let next = (Number(prior?.ordinal) || 0) + 1;
    const count = get(`SELECT COUNT(*) AS count FROM source_rows WHERE ${scoped}`, ...batch(job));
    if (Number(count?.count) + page.rows.length > 2000)
      throw new ImportError(413, 'IMPORT_CAPACITY', 'Import limit exceeded.');
    const expiresAt = now + 30 * day;
    const rowFields = new Set([
      'ordinal',
      'reference',
      'positions',
      'disposition',
      'currency',
      'amountMinor',
      'minorUnitDigits',
    ]);
    for (const row of page.rows) {
      if (
        !row ||
        typeof row !== 'object' ||
        Object.keys(row).some((field) => !rowFields.has(field)) ||
        row.ordinal !== next++ ||
        typeof row.reference !== 'string' ||
        typeof row.disposition !== 'string' ||
        !Array.isArray(row.positions) ||
        row.positions.length === 0 ||
        row.positions.some((position: SourcePosition) => !validPosition(position, current)) ||
        !validMoneyFields(row)
      )
        throw invalidPage();
      const { ordinal, positions, disposition, ...payload } = row;
      run(
        'INSERT INTO source_rows VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ...document(job),
        ordinal,
        disposition,
        JSON.stringify(payload),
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
    const done = page.page === current.pageCount;
    run(
      `UPDATE documents SET pagesDone = ?, progressVersion = progressVersion + 1,
      status = ?, executionId = ? WHERE ${documentScoped}`,
      page.page,
      done ? 'REVIEW_READY' : 'PROCESSING',
      done ? null : job.executionId,
      ...document(job),
    );
    if (done) {
      retireFile(job, changes);
    }
    if (done || page.rows.length || page.drafts?.length || page.proposals?.length)
      increment(job, now);
    return done;
  });
  if (done) checkpoint();
}

function handle(request: WorkerRequest): unknown {
  if (disabled) throw unavailable();
  const { now } = request;
  // 只有當次獲授權且適用的工作可在使用原檔前觸發清除。排程由 T04 接續。
  if ('job' in request && request.operation !== 'invalidate') {
    retireExpiredOriginal(request.job, now, request.job);
  } else if (request.operation === 'claim') {
    retireExpiredOriginal(request.scope, now);
  } else if (request.operation === 'mutate' && request.mutation.action === 'retry') {
    retireExpiredOriginal(request.mutation.scope, now);
  }
  switch (request.operation) {
    case 'mutate':
      return update(request);
    case 'reserveUpload':
      return transaction(() => {
        getBatch(request.scope, now);
        run(
          'INSERT INTO incoming VALUES (?, ?, ?, ?, ?)',
          ...batch(request.scope),
          request.fileId,
          now,
        );
        return now;
      });
    case 'releaseUpload':
      return transaction(() => {
        run('DELETE FROM incoming WHERE fileId = ?', request.fileId);
        return null;
      });
    case 'checkUpload': {
      const prior = replay(request.scope, request.key, request.digest, now);
      if (prior) return prior;
      const current = getBatch(request.scope, now);
      if (request.document) {
        const fileScope = { ...request.scope, documentId: request.document.id };
        const target = getDocument(fileScope);
        if (request.document.version !== target.contentVersion) throw conflict(current.version);
        retireExpiredOriginal(fileScope, now);
      }
      if (request.version !== current.version) throw conflict(current.version);
      return null;
    }
    case 'invalidate':
      return transaction(() => {
        const { job } = request;
        const changed = db
          .prepare(
            `UPDATE documents SET status = 'PAUSED', executionId = NULL
          WHERE ${documentScoped} AND status = 'PROCESSING' AND contentVersion = ? AND executionId = ?`,
          )
          .run(...document(job), job.contentVersion, job.executionId);
        if (changed.changes) increment(job, now);
        return null;
      });
    case 'correct':
      return transaction(() => {
        const { job, draftId, correction } = request;
        verifyJob(job, now);
        validateValues(correction);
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
      return list(
        `FROM batches WHERE ${owned} AND ${visible}`,
        args,
        'updatedAt DESC, batchId',
        query,
        (record) => summary(record as Batch),
      );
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
    case 'claim':
      return transaction(() => {
        const entry = getBatch(request.scope, now);
        const current = getDocument(request.scope);
        requireFile(request.scope, current, now);
        if (current.status !== 'QUEUED' && current.status !== 'PAUSED')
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
          executionId,
          contentVersion: current.contentVersion,
          pagesDone: current.pagesDone,
          pageCount: current.pageCount,
          originalPageOffset: current.originalPageOffset,
        } satisfies ImportJob;
      });
    case 'pause':
    case 'fail':
      return transaction(() => {
        verifyJob(request.job, now);
        run(
          `UPDATE documents SET status = ?, failureCode = ?, executionId = NULL WHERE ${documentScoped}`,
          request.operation === 'pause' ? 'PAUSED' : 'FAILED',
          request.operation === 'fail' ? request.failureCode : null,
          ...document(request.job),
        );
        increment(request.job, now);
        return null;
      });
    case 'read': {
      const current = verifyJob(request.job, now);
      return readFileSync(requireFile(request.job, current, now));
    }
    case 'publish':
      putPage(request.job, request.page, now);
      return null;
  }
}

parentPort?.on('message', ({ id, request }: { id: number; request: WorkerRequest }) => {
  try {
    if (request === null) {
      db.close();
      parentPort?.postMessage({ id });
      parentPort?.close();
      return;
    }
    parentPort?.postMessage({ id, value: handle(request) });
  } catch (error) {
    const safe = error instanceof ImportError ? error : unavailable();
    parentPort?.postMessage({
      id,
      error: { status: safe.status, code: safe.code, message: safe.message },
    });
  }
});
