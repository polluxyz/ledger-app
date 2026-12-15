/** 驗權後轉送暫存操作。測試模組之外沒有入口。 */
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Worker } from 'node:worker_threads';
import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AppException } from '../common/exceptions/app.exception';
import { requireLedgerAccess } from '../ledgers/require-ledger-access';
import { PrismaService } from '../prisma/prisma.service';
import { decodeImportFile } from './import-decode';
import {
  MAX_IMPORT_BYTES,
  type BatchScope,
  type Collection,
  type DocumentScope,
  type DraftValues,
  type ImportJob,
  type ImportPage,
  type Mutation,
  type Operation,
  type OwnerScope,
  type PageQuery,
  type SourceType,
} from './import-staging.types';

export const IMPORT_STAGING_OPTIONS = Symbol('import-staging-options');
export interface StagingOptions {
  root: string;
  clock: () => number;
}
export interface ReceivedFile {
  fileId: string;
  bytes: number;
  digest: string;
  receivedAt: number;
}

interface WorkerReply {
  id: number;
  value?: unknown;
  error?: { status: number; code: string; message: string };
}

const unavailable = () =>
  new AppException(503, 'IMPORT_STORAGE_UNAVAILABLE', 'Import storage unavailable.');
const badFile = () => new AppException(400, 'VALIDATION_FAILED', 'Invalid import document.');

/** 只在測試模組初始化工作執行緒，關閉時等候資料庫釋放。 */
@Injectable()
export class ImportStagingService implements OnModuleInit, OnModuleDestroy {
  private worker?: Worker;
  private nextId = 0;
  private pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: AppException) => void }
  >();
  private failed = false;

  constructor(
    @Inject(IMPORT_STAGING_OPTIONS) private readonly options: StagingOptions,
    private readonly prisma: PrismaService,
  ) {}

  async onModuleInit(): Promise<void> {
    const built = join(__dirname, 'import-staging-worker.mjs');
    const worker = new Worker(
      existsSync(built) ? built : join(__dirname, 'import-staging-worker.mts'),
      {
        workerData: this.options.root,
        execArgv: [],
      },
    );
    this.worker = worker;
    worker.on('message', ({ id, error, value }: WorkerReply) => {
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (error) pending.reject(new AppException(error.status, error.code, error.message));
      else pending.resolve(value);
    });
    const disconnected = () => {
      this.failed = true;
      for (const pending of this.pending.values()) pending.reject(unavailable());
      this.pending.clear();
    };
    worker.on('error', disconnected);
    worker.on('exit', disconnected);
    // 第一個訊息也核對 SQLite 初始化結果，未就緒就停止測試入口。
    await this.send({
      operation: 'batches',
      scope: { ledgerId: '', uploaderId: '' },
      query: { page: 1, limit: 1 },
    });
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.worker) return;
    try {
      if (!this.failed) await this.send(null);
    } finally {
      await this.worker.terminate();
    }
  }

  private send<T>(operation: Operation | null): Promise<T> {
    const worker = this.worker;
    if (!worker || this.failed) return Promise.reject(unavailable());
    const id = ++this.nextId;
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        worker.postMessage({
          id,
          request: operation && { ...operation, now: this.options.clock() },
        });
      } catch {
        this.pending.delete(id);
        reject(unavailable());
      }
    }) as Promise<T>;
  }

  private async access(scope: OwnerScope): Promise<void> {
    await requireLedgerAccess(this.prisma, scope.uploaderId, scope.ledgerId, 'EDITOR', false);
  }

  private async authorized<T>(scope: OwnerScope, operation: Operation): Promise<T> {
    if ('job' in operation) await this.checkJobAccess(operation.job);
    else await this.access(scope);
    return this.send(operation);
  }

  private async checkJobAccess(job: ImportJob): Promise<void> {
    try {
      await this.access(job);
    } catch (error) {
      if (
        error instanceof AppException &&
        ['FORBIDDEN', 'NOT_FOUND', 'LEDGER_ARCHIVED'].includes(error.errorCode)
      ) {
        try {
          await this.send({ operation: 'invalidate', job });
        } catch {
          // 無法確認舊工作已失效時，關閉此暫存服務。
          this.failed = true;
          throw unavailable();
        }
      }
      throw error;
    }
  }

  async mutate(mutation: Exclude<Mutation, { action: 'upload' }>, key: string): Promise<unknown> {
    const digest = createHash('sha256').update(JSON.stringify(mutation)).digest('hex');
    return this.authorized(mutation.scope, { operation: 'mutate', mutation, key, digest });
  }

  batch(scope: BatchScope): Promise<unknown> {
    return this.authorized(scope, { operation: 'batch', scope });
  }

  batches(scope: OwnerScope, query: PageQuery): Promise<unknown> {
    return this.authorized(scope, { operation: 'batches', scope, query });
  }

  collection(scope: BatchScope, collection: Collection, query: PageQuery): Promise<unknown> {
    return this.authorized(scope, { operation: 'collection', scope, collection, query });
  }

  claim(scope: DocumentScope): Promise<ImportJob> {
    return this.authorized(scope, { operation: 'claim', scope });
  }

  pause(job: ImportJob): Promise<void> {
    return this.authorized(job, { operation: 'pause', job });
  }

  fail(
    job: ImportJob,
    failureCode: 'IMPORT_DECODE_FAILED' | 'IMPORT_PROCESSING_FAILED',
  ): Promise<void> {
    return this.authorized(job, { operation: 'fail', job, failureCode });
  }

  async readOriginal(job: ImportJob): Promise<Buffer> {
    const bytes = await this.authorized<Uint8Array>(job, { operation: 'read', job });
    await this.checkJobAccess(job);
    return Buffer.from(bytes);
  }

  publishPage(job: ImportJob, page: ImportPage): Promise<void> {
    return this.authorized(job, { operation: 'publish', job, page });
  }

  /** 離線替身可保存人工修正。正式編輯入口留後續階段。 */
  correctDraft(job: ImportJob, draftId: string, correction: DraftValues): Promise<void> {
    return this.authorized(job, { operation: 'correct', job, draftId, correction });
  }

  private workPath(fileId: string): string {
    if (!/^[0-9a-f-]{36}$/.test(fileId)) throw unavailable();
    return join(this.options.root, 'work', fileId);
  }

  async receive(scope: BatchScope, stream: Readable): Promise<ReceivedFile> {
    const fileId = randomUUID();
    const path = this.workPath(fileId);
    let receivedAt: number;
    try {
      receivedAt = await this.authorized(scope, { operation: 'reserveUpload', scope, fileId });
    } catch (error) {
      stream.resume();
      throw error;
    }
    let bytes = 0;
    const hash = createHash('sha256');
    const measure = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    try {
      await pipeline(stream, measure, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
      return { fileId, bytes, digest: hash.digest('hex'), receivedAt };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') await this.discard(fileId);
      if (error instanceof AppException) throw error;
      throw unavailable();
    }
  }

  async discard(fileId: string): Promise<void> {
    try {
      await rm(this.workPath(fileId), { force: true });
    } catch {
      this.failed = true;
      throw unavailable();
    }
    await this.send({ operation: 'releaseUpload', fileId });
  }

  private async validate(file: ReceivedFile, sourceType: SourceType): Promise<string[]> {
    let bytes: Buffer;
    try {
      bytes = await readFile(this.workPath(file.fileId));
    } catch {
      throw unavailable();
    }
    if (
      bytes.length === 0 ||
      bytes.length !== file.bytes ||
      createHash('sha256').update(bytes).digest('hex') !== file.digest
    )
      throw badFile();
    if (sourceType === 'PDF' || sourceType === 'IMAGE') {
      const pdf = bytes.subarray(0, 5).toString('ascii') === '%PDF-';
      if (pdf !== (sourceType === 'PDF')) throw badFile();
      const decoded = await decodeImportFile(
        bytes,
        undefined,
        join(this.options.root, 'work'),
        true,
      );
      if (!decoded?.pageDigests) throw badFile();
      return [...decoded.pageDigests];
    }
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (sourceType === 'JSON') {
        const value: unknown = JSON.parse(text);
        if (value === null || typeof value !== 'object') throw badFile();
      } else if (text.includes('\0') || !/^[^\r\n]+,[^\r\n]+\r?\n/.test(text)) {
        throw badFile();
      }
    } catch {
      throw badFile();
    }
    return [file.digest];
  }

  async upload(
    scope: BatchScope,
    version: number,
    sourceType: SourceType,
    file: ReceivedFile,
    key: string,
    document?: { id: string; version: number },
  ): Promise<unknown> {
    await this.access(scope);
    if (file.bytes > MAX_IMPORT_BYTES) {
      throw new AppException(413, 'IMPORT_CAPACITY', 'Import limit exceeded.');
    }
    const digest = createHash('sha256')
      .update(
        JSON.stringify({
          action: 'upload',
          scope,
          version,
          sourceType,
          document,
          content: file.digest,
        }),
      )
      .digest('hex');
    const prior = await this.authorized<{ value: unknown } | null>(scope, {
      operation: 'checkUpload',
      scope,
      version,
      document,
      key,
      digest,
    });
    if (prior) return prior.value;
    const pageDigests = await this.validate(file, sourceType);
    const mutation: Mutation = {
      action: 'upload',
      scope,
      version,
      document,
      upload: {
        fileId: file.fileId,
        bytes: file.bytes,
        receivedAt: file.receivedAt,
        sourceType,
        pageCount: pageDigests.length,
        contentDigest: file.digest,
        pageDigests,
      },
    };
    return this.authorized(scope, { operation: 'mutate', mutation, key, digest });
  }
}
