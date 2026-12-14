/** 單一工作執行緒持有 SQLite 連線與已發布檔案的讀寫權。 */
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import type {
  BatchScope,
  DocumentScope,
  ImportJob,
  ImportPage,
  OwnerScope,
  PageQuery,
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
    originalPageOffset INTEGER NOT NULL,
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
    page INTEGER NOT NULL, row INTEGER NOT NULL,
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
    ${scopedColumns}, draftId TEXT NOT NULL, role TEXT NOT NULL, proposalId TEXT NOT NULL,
    PRIMARY KEY (${scopeColumns}, draftId, role, proposalId),
    FOREIGN KEY (${scopeColumns}, draftId) REFERENCES drafts ON DELETE CASCADE,
    FOREIGN KEY (${scopeColumns}, proposalId) REFERENCES proposals ON DELETE CASCADE
  );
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
  if (table !== 'documents') {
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
          `SELECT page, row FROM positions WHERE ${documentScoped} AND ordinal = ? ORDER BY positionOrdinal`,
          ...batch(scope),
          record.documentId as string,
          record.ordinal as number,
        ),
      };
    }
    const metadata = {
      ...payload,
      id: record.id,
      documentId: record.documentId,
      status: record.status,
      expiresAt: record.expiresAt,
    };
    if (table !== 'drafts') return metadata;
    return {
      ...metadata,
      groupId: record.groupId,
      sourceOrdinals: all(
        `SELECT ordinal FROM draft_sources WHERE ${scoped} AND draftId = ? ORDER BY ordinal`,
        ...batch(scope),
        record.id as string,
      ).map(({ ordinal }) => ordinal),
      matches: all(
        `SELECT role, proposalId FROM matches WHERE ${scoped} AND draftId = ? ORDER BY role, proposalId`,
        ...batch(scope),
        record.id as string,
      ),
    };
  });
  return { version: entry.version, ...result };
}

function retireFile(scope: DocumentScope, changes: FileChanges): void {
  const previous = getFile(scope);
  if (previous) changes.retire(previous.fileId);
  run(`DELETE FROM files WHERE ${documentScoped}`, ...document(scope));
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
            const entireFile = previous.pagesDone === 0 || upload.pageCount === previous.pageCount;
            const remaining = previous.pageCount - previous.pagesDone;
            if (remaining < 1 || (!entireFile && upload.pageCount !== remaining))
              throw invalidPage();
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
              `INSERT INTO documents VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, 'QUEUED', ?, 0, 0, NULL, NULL, 0)`,
              ...document(fileScope),
              upload.sourceType,
              upload.receivedAt,
              expires,
              upload.pageCount,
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

function putPage(job: ImportJob, page: ImportPage, now: number): void {
  const done = transaction((changes) => {
    const current = verifyJob(job, now);
    if (page.page !== current.pagesDone + 1 || page.page > current.pageCount) throw invalidPage();
    const prior = get(
      `SELECT MAX(ordinal) AS ordinal FROM source_rows WHERE ${documentScoped}`,
      ...document(job),
    );
    let next = (Number(prior?.ordinal) || 0) + 1;
    const count = get(`SELECT COUNT(*) AS count FROM source_rows WHERE ${scoped}`, ...batch(job));
    if (Number(count?.count) + page.rows.length > 2000)
      throw new ImportError(413, 'IMPORT_CAPACITY', 'Import limit exceeded.');
    const expiresAt = now + 30 * day;
    for (const row of page.rows) {
      if (
        row.ordinal !== next++ ||
        row.positions.length === 0 ||
        row.positions.some(
          ({ page, row }) =>
            !Number.isSafeInteger(page) ||
            page < 1 ||
            page > current.pageCount ||
            !Number.isSafeInteger(row) ||
            row < 1,
        ) ||
        (row.amountMinor !== undefined && !/^-?\d+$/.test(row.amountMinor))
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
      for (const [index, { page, row }] of positions.entries()) {
        run(
          'INSERT INTO positions VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          ...document(job),
          ordinal,
          index + 1,
          page,
          row,
        );
      }
    }
    const proposals = (page.proposals ?? []).map((proposal) => {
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
    for (const { rowOrdinals, matches = [], ...draft } of page.drafts ?? []) {
      const amount = Number(draft.amountMinor);
      const date = new Date(draft.date);
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(draft.date) ||
        !Number.isFinite(date.getTime()) ||
        date.toISOString().slice(0, 10) !== draft.date ||
        !/^[A-Z]{3}$/.test(draft.currency) ||
        !/^-?\d{1,10}$/.test(draft.amountMinor) ||
        amount < -2147483648 ||
        amount > 2147483647 ||
        rowOrdinals.length === 0 ||
        new Set(rowOrdinals).size !== rowOrdinals.length
      )
        throw invalidPage();
      const ids = rowOrdinals.map((ordinal) => {
        const row = get(
          `SELECT expiresAt FROM source_rows WHERE ${documentScoped} AND ordinal = ? AND expiresAt > ?`,
          ...document(job),
          ordinal,
          now,
        );
        if (!row) throw invalidPage();
        return Number(row.expiresAt);
      });
      const id = randomUUID();
      const deadline = Math.min(expiresAt, ...ids);
      run(
        'INSERT INTO drafts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ...document(job),
        id,
        randomUUID(),
        draft.issueCodes.length ? 'NEEDS_REVIEW' : 'READY',
        deadline - 30 * day,
        deadline,
        JSON.stringify(draft),
      );
      for (const ordinal of rowOrdinals) {
        run('INSERT INTO draft_sources VALUES (?, ?, ?, ?, ?, ?)', ...document(job), ordinal, id);
      }
      for (const { role, proposalIndex } of matches) {
        const proposal = proposals[proposalIndex];
        if (!proposal || proposal.kind !== (role === 'CATEGORY' ? 'CATEGORY' : 'ACCOUNT'))
          throw invalidPage();
        run('INSERT INTO matches VALUES (?, ?, ?, ?, ?, ?)', ...batch(job), id, role, proposal.id);
      }
    }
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
        const target = getDocument({ ...request.scope, documentId: request.document.id });
        if (request.document.version !== target.contentVersion) throw conflict(current.version);
      }
      if (request.version !== current.version) throw conflict(current.version);
      return null;
    }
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
        `SELECT COUNT(*) AS count FROM source_rows WHERE ${scoped} AND expiresAt > ?`,
        ...batch(scope),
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
