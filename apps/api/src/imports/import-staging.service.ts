/** 驗權後將匯入操作送到隔離暫存。 */
import { createHash, randomUUID } from 'node:crypto';
import { close, createWriteStream, existsSync, open, write, writev } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { Worker } from 'node:worker_threads';
import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { AppException } from '../common/exceptions/app.exception';
import type { ImportSettings } from '../config/import-env';
import { requireLedgerAccess } from '../ledgers/require-ledger-access';
import { PrismaService } from '../prisma/prisma.service';
import {
  decodeImportFile,
  ImportDecodeStorageError,
  type DecodedImportFile,
} from './import-decode';
import { productionPermit } from './import-boot-permit';
import {
  inspectDirectory,
  inspectMount,
  isImportStorageFault,
  readImportPermit,
  readStagingDisk,
  sameDirectory,
  sameStagingDisk,
  type MountIdentity,
  type StagingDisk,
} from './import-staging-disk';
import {
  DAY,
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
  type PostingBasis,
  type ReviewState,
  type SaveReviewState,
  type SourceType,
  type StagedRecognitionDocument,
  type StagingWorkerOptions,
} from './import-staging.types';
import {
  ImportRecognitionFailure,
  hasRecognitionDeadline,
  waitUnlessAborted,
  type OfflineRecognitionAuthorization,
} from './import-recognition';
import { taiwanDay } from './import-recognition-day';

export const IMPORT_STAGING_OPTIONS = Symbol('import-staging-options');
export interface StagingOptions extends StagingWorkerOptions {
  clock: () => number;
  // 離線測試入口明確提供暫存設定。正式入口另外套用開機許可與允許名單。
  policy?: ImportSettings & { permit?: typeof productionPermit; mount?: typeof inspectMount };
}

export type OfflineProcessor<Result = ImportPage> = (input: {
  job: ImportJob;
  original: Buffer;
  signal: AbortSignal;
  setPublishAuthorization?: (check: () => Promise<boolean>, guard?: PublicationGuard) => void;
}) => AsyncIterable<Result> | Iterable<Result>;

export interface PublicationGuard {
  signal: AbortSignal;
  current(): boolean;
}

type PublishablePages = ImportPage | ImportPage[];

/** 同份文件的領件到發布，與人工操作共用順序。 */
export type DocumentTurn = <T>(scope: DocumentScope, run: () => Promise<T>) => Promise<T>;

export interface RecognitionOpening {
  id: number;
  signal: AbortSignal;
}

class OfflineProcessorError extends Error {}
class ImportPublicationDenied extends Error {}

function requirePublication(guard?: PublicationGuard): void {
  if (guard && !guard.current()) throw new ImportPublicationDenied();
}

class RecordedImportFailure extends AppException {
  constructor() {
    super(400, 'IMPORT_PROCESSING_FAILED', 'Offline import processing failed.');
  }
}

async function* processorPages(
  processor: OfflineProcessor<PublishablePages>,
  input: Parameters<OfflineProcessor>[0],
): AsyncIterable<PublishablePages> {
  try {
    yield* processor(input);
  } catch (error) {
    if (error instanceof ImportRecognitionFailure) throw error;
    if (error instanceof AppException && error.getStatus() >= 500) throw error;
    throw new OfflineProcessorError();
  }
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
  disabled?: boolean;
  locked?: boolean;
  cleanupPending?: boolean;
  cleanupBlocked?: boolean;
  nextExpiry?: number | null;
}

const unavailable = () =>
  new AppException(503, 'IMPORT_STORAGE_UNAVAILABLE', 'Import storage unavailable.');
const notOpen = () => new AppException(403, 'IMPORT_NOT_OPEN', 'Import is not open.');
const deniedBySwitch = (error: unknown): boolean =>
  error instanceof AppException && error.errorCode === 'IMPORT_NOT_OPEN';
class RetryableStagingLock extends AppException {}
const canRetryCleanup = (error: unknown): boolean =>
  error instanceof RetryableStagingLock ||
  (error instanceof AppException && error.errorCode === 'IMPORT_CAPACITY');
const badFile = () => new AppException(400, 'VALIDATION_FAILED', 'Invalid import document.');
const refundWaitMs = 5000;
// 給退回 5 秒，再留 2 秒給執行緒收尾。部署的 API 停止時限為 30 秒。
const shutdownWaitMs = 7000;

const postingScopeKey = (scope: BatchScope): string =>
  JSON.stringify([scope.ledgerId, scope.uploaderId, scope.batchId]);
const accessDenied = (error: unknown): boolean =>
  error instanceof AppException &&
  ['FORBIDDEN', 'NOT_FOUND', 'LEDGER_ARCHIVED'].includes(error.errorCode);
const jobAlreadyReleased = (error: unknown): boolean =>
  accessDenied(error) ||
  (error instanceof AppException &&
    ['IMPORT_VERSION_CONFLICT', 'IMPORT_DOCUMENT_REQUIRED'].includes(error.errorCode));
const expiredFile = () =>
  new AppException(409, 'IMPORT_DOCUMENT_REQUIRED', 'Upload the original document.');

interface IncomingUpload {
  fileId: string;
  path: string;
  scope: BatchScope;
  created: boolean;
  expiresAt: number;
  stop: AbortController;
  settled: Promise<unknown>;
  opening: number;
  cleanup?: Promise<void>;
}

/** 由組合模組初始化工作執行緒，關閉時等候資料庫釋放。 */
@Injectable()
export class ImportStagingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ImportStagingService.name);
  private disk?: StagingDisk;
  private mode: 'off' | 'maintenance' | 'open' = 'off';
  private opening = 0;
  private openingStop = new AbortController();
  private permitId?: string;
  private areas: { path: string; identity: MountIdentity }[] = [];
  private transition?: Promise<void>;
  private onOpen?: () => void;
  private worker?: Worker;
  private nextId = 0;
  private pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: AppException) => void }
  >();
  private failed = false;
  private closing = false;
  private ready = false;
  private timer?: { handle: NodeJS.Timeout; dueAt: number };
  private expiry: number | null = null;
  private sweeping?: Promise<void>;
  private fileStop?: Promise<void>;
  private cleanupPending = false;
  private cleanupBlocked = false;
  private processing = false;
  private active?: { job: ImportJob; stop: AbortController };
  private readonly interruptedJobs = new Set<ImportJob>();
  private readonly incoming = new Map<string, IncomingUpload>();
  private readonly previews = new Map<AbortController, Promise<unknown>>();
  private readonly posting = new Map<string, Promise<void>>();
  private readonly postingOpenings = new Map<string, number>();
  private readonly recognitionDebits = new Set<Promise<void>>();

  constructor(
    @Inject(IMPORT_STAGING_OPTIONS) private readonly options: StagingOptions,
    private readonly prisma: PrismaService,
  ) {}

  async onModuleInit(): Promise<void> {
    const { policy } = this.options;
    if (!policy) {
      await this.startWorker();
      await this.open();
      return;
    }
    if (policy.invalid) this.logger.warn('IMPORT_CONFIG_INVALID');
    if (!policy.disk) return;
    try {
      this.disk = readStagingDisk(policy.disk, policy.mount);
      await this.startWorker();
      this.mode = 'maintenance';
      await this.sweep();
    } catch (error) {
      if (this.mode !== 'maintenance' || !canRetryCleanup(error)) this.disable();
    }
  }

  private disable(): void {
    if (this.options.policy && !this.failed && !this.closing)
      this.logger.warn('IMPORT_STORAGE_UNAVAILABLE');
    this.failed = true;
    this.ready = false;
    this.mode = 'off';
    this.openingStop.abort();
    this.cancelSchedule();
    this.active?.stop.abort();
    for (const upload of this.incoming.values()) upload.stop.abort();
    for (const stop of this.previews.keys()) stop.abort();
  }

  async allows(userId: string): Promise<boolean> {
    if (!this.options.policy) return true;
    if (!this.inAllowList(userId)) return false;
    await this.refreshMode();
    try {
      this.requireOpen(userId);
      this.verifyAreas();
      return true;
    } catch {
      return false;
    }
  }

  private inAllowList(userId: string): boolean {
    const { policy } = this.options;
    return !policy || policy.allowedUserIds.includes(userId.toLowerCase());
  }

  private readPermit(): string | undefined {
    const { policy } = this.options;
    if (!policy?.disk || !this.disk || this.failed || this.closing) return;
    try {
      const current = readStagingDisk(policy.disk, policy.mount);
      if (!sameStagingDisk(this.disk, current)) throw unavailable();
      const currentPermit = policy.enabled
        ? readImportPermit(current, policy.permit ?? productionPermit)
        : undefined;
      if (this.mode === 'open' && currentPermit !== this.permitId) this.openingStop.abort();
      return currentPermit;
    } catch {
      this.disable();
      return;
    }
  }

  private requireOpen(userId?: string, opening = this.opening): number {
    if (this.options.policy) {
      if (
        this.mode !== 'open' ||
        !this.permitId ||
        opening !== this.opening ||
        (userId !== undefined && !this.inAllowList(userId)) ||
        this.readPermit() !== this.permitId
      )
        throw notOpen();
    }
    if (!this.ready || this.failed || this.closing) throw unavailable();
    return this.opening;
  }

  private verifyAreas(onFailure = unavailable): void {
    try {
      for (const area of this.areas) {
        if (!sameDirectory(area.identity, inspectDirectory(area.path))) throw unavailable();
      }
    } catch {
      this.disable();
      throw onFailure();
    }
  }

  processWhenOpen(run: () => void): void {
    this.onOpen = run;
    if (this.mode === 'open') run();
  }

  /** 排程與請求共用轉換，放行時先清除再接受請求。 */
  private async refreshMode(): Promise<void> {
    if (!this.options.policy || this.mode === 'off' || this.closing || this.cleanupBlocked) return;
    if (this.transition) return this.transition;
    const update = async (): Promise<void> => {
      try {
        const permitId = this.readPermit();
        if (this.failed || (this.mode === 'open' && permitId === this.permitId)) return;
        if (this.mode === 'open') await this.enterMaintenance();
        await this.fileStop;
        if (permitId && this.readPermit() === permitId) {
          await this.prepareOpen(permitId);
          if (!this.cleanupBlocked && this.readPermit() === permitId) this.markOpen(permitId);
        }
      } catch (error) {
        if (!deniedBySwitch(error) && !canRetryCleanup(error)) this.disable();
      }
    };
    this.transition = update().finally(() => {
      this.transition = undefined;
    });
    return this.transition;
  }

  private async startWorker(): Promise<void> {
    const built = join(__dirname, 'import-staging-worker.mjs');
    const { directory, owner, windowsTestMode } = this.options.policy?.permit ?? productionPermit;
    const worker = new Worker(
      existsSync(built) ? built : join(__dirname, 'import-staging-worker.mts'),
      {
        workerData: {
          root: this.options.root,
          generation: this.options.generation,
          capacity: this.options.capacity,
          mountedDisk: this.options.policy?.mount ? undefined : this.disk,
          permit: this.disk && { disk: this.disk, location: { directory, owner, windowsTestMode } },
          allowedUserIds: this.options.policy?.allowedUserIds,
          wallClock: this.options.clock === Date.now,
        } satisfies StagingWorkerOptions,
        execArgv: [],
      },
    );
    this.worker = worker;
    worker.on(
      'message',
      ({
        id,
        error,
        value,
        disabled,
        locked,
        nextExpiry,
        cleanupPending,
        cleanupBlocked,
      }: WorkerReply) => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        if (disabled) this.disable();
        else {
          if (nextExpiry !== undefined) this.expiry = nextExpiry;
          if (cleanupPending !== undefined) this.cleanupPending = cleanupPending;
          if (cleanupBlocked !== undefined) this.cleanupBlocked = cleanupBlocked;
          if (this.cleanupBlocked && this.mode === 'open') void this.enterMaintenance();
          this.schedule();
        }
        if (error) {
          const ErrorType = locked ? RetryableStagingLock : AppException;
          pending.reject(new ErrorType(error.status, error.code, error.message));
        } else pending.resolve(value);
      },
    );
    const disconnected = () => {
      this.disable();
      for (const pending of this.pending.values()) pending.reject(unavailable());
      this.pending.clear();
    };
    worker.on('error', disconnected);
    worker.on('exit', disconnected);
    this.areas = await this.send({ operation: 'initialize' });
  }

  private async open(): Promise<void> {
    await this.prepareOpen();
    if (!this.cleanupBlocked) this.markOpen();
    else await this.enterMaintenance();
  }

  private async prepareOpen(permitId?: string): Promise<void> {
    await this.send({ operation: 'open' }, permitId);
    if (this.cleanupBlocked) return;
    for (const scope of await this.send<DocumentScope[]>({ operation: 'queued' }, permitId)) {
      if (!this.inAllowList(scope.uploaderId)) continue;
      try {
        await this.access(scope);
      } catch (error) {
        if (!accessDenied(error)) throw error;
        await this.sendAfterPosting(scope, { operation: 'skip', scope }, undefined, permitId);
      }
    }
  }

  private markOpen(permitId?: string): void {
    this.permitId = permitId;
    this.opening += 1;
    this.openingStop = new AbortController();
    this.ready = true;
    this.mode = 'open';
    this.onOpen?.();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.openingStop.abort();
    this.cancelSchedule();
    this.active?.stop.abort();
    const deadline = AbortSignal.timeout(shutdownWaitMs);
    const finish = async () => {
      await this.stopFileWork();
      await Promise.all(this.recognitionDebits);
      await this.transition;
      if (!deadline.aborted && this.worker && !this.failed) await this.send(null);
    };
    try {
      await waitUnlessAborted(finish(), deadline);
    } finally {
      if (deadline.aborted) this.logger.warn('IMPORT_STAGING_SHUTDOWN_TIMEOUT');
      if (this.worker) await waitUnlessAborted(this.worker.terminate(), deadline);
    }
  }

  private async stopFileWork(): Promise<void> {
    for (const upload of this.incoming.values()) upload.stop.abort();
    for (const stop of this.previews.keys()) stop.abort();
    await Promise.allSettled([
      ...[...this.incoming.values()].map(({ settled }) => settled),
      ...this.previews.values(),
    ]);
  }

  private enterMaintenance(): Promise<void> {
    this.ready = false;
    this.mode = 'maintenance';
    this.openingStop.abort();
    this.active?.stop.abort();
    this.fileStop ??= this.stopFileWork().finally(() => {
      this.fileStop = undefined;
    });
    return this.fileStop;
  }

  private cancelSchedule(): void {
    clearTimeout(this.timer?.handle);
    this.timer = undefined;
  }

  private schedule(): void {
    if (this.failed || this.closing || this.sweeping) return;
    const deadline = Math.min(
      this.expiry ?? Infinity,
      ...[...this.incoming.values()].map(({ expiresAt }) => expiresAt),
    );
    const untilExpiry = deadline - this.options.clock();
    if (
      !this.options.policy &&
      !this.active &&
      !this.cleanupPending &&
      !Number.isFinite(untilExpiry)
    )
      return;
    const interval = this.options.policy ? 30_000 : 2_147_483_647;
    const delay =
      untilExpiry <= 0
        ? 1000
        : Math.max(1, Math.min(untilExpiry, this.active || this.cleanupPending ? 1000 : interval));
    // 資料期限用暫存時鐘換算延遲。現有計時器只與實際經過的時間比較。
    const dueAt = performance.now() + delay;
    if (this.timer && this.timer.dueAt <= dueAt) return;
    this.cancelSchedule();
    const handle = setTimeout(() => {
      void this.sweep().catch((error: unknown) => {
        // 清除失敗時關閉入口，等重新初始化再檢查磁碟。
        if (!canRetryCleanup(error)) this.disable();
      });
    }, delay);
    handle.unref();
    this.timer = { handle, dueAt };
  }

  /** 讓離線測試用可控制時鐘觸發與清除排程相同的流程。 */
  sweep(): Promise<void> {
    if (this.sweeping) return this.sweeping;
    this.cancelSchedule();
    this.sweeping = this.sweepOnce().finally(() => {
      this.sweeping = undefined;
      this.schedule();
    });
    return this.sweeping;
  }

  private async sweepOnce(): Promise<void> {
    await this.refreshMode();
    await this.fileStop;
    if (this.mode === 'off' && this.options.policy) return;
    for (const [fileId, upload] of this.incoming) {
      if (upload.expiresAt <= this.options.clock()) {
        upload.stop.abort();
        await this.discard(fileId);
      }
    }
    if (this.mode === 'maintenance') {
      const wasBlocked = this.cleanupBlocked;
      await this.send({ operation: 'sweepMaintenance' });
      if (wasBlocked && !this.cleanupBlocked) {
        if (this.options.policy) await this.refreshMode();
        else await this.open();
      }
      return;
    }
    const active = this.active;
    if (active && !active.stop.signal.aborted) {
      try {
        await this.authorized(active.job, { operation: 'verify', job: active.job });
      } catch {
        active.stop.abort();
      }
    }
    await this.send({ operation: 'sweep' }, this.permitId).catch((error: unknown) => {
      if (!deniedBySwitch(error)) throw error;
    });
  }

  private send<T>(operation: Operation | null, permitId?: string): Promise<T> {
    const worker = this.worker;
    if (
      !worker ||
      this.failed ||
      (this.closing && operation && operation.operation !== 'settleRecognitionDebit')
    )
      return Promise.reject(unavailable());
    const id = ++this.nextId;
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        worker.postMessage({
          id,
          request: operation && { ...operation, now: this.options.clock(), permitId },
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

  async recognitionDocument(scope: DocumentScope): Promise<StagedRecognitionDocument | undefined> {
    try {
      return await this.authorized(scope, { operation: 'recognitionDocument', scope });
    } catch (error) {
      if (error instanceof AppException && error.errorCode === 'NOT_FOUND') return;
      throw error;
    }
  }

  recognitionUsage(scope: OwnerScope): Promise<number> {
    return this.authorized(scope, { operation: 'recognitionUsage', scope });
  }

  captureRecognitionOpening(scope: OwnerScope): RecognitionOpening {
    return { id: this.requireOpen(scope.uploaderId), signal: this.openingStop.signal };
  }

  verifyRecognitionOpening(scope: OwnerScope, opening: RecognitionOpening): void {
    this.requireOpen(scope.uploaderId, opening.id);
    if (opening.signal.aborted) throw notOpen();
  }

  /** 扣頁前後都驗權。最後一次驗權完成後，同步核對交付條件。 */
  async deliverRecognition<T>(
    target: Extract<Operation, { operation: 'deductRecognition' }>['target'],
    limit: number,
    current: () => boolean,
    stillAuthorized: OfflineRecognitionAuthorization | undefined,
    deliver: () => T,
    requestOpening?: RecognitionOpening,
    wasDelivered?: () => boolean,
    stop?: AbortSignal,
  ): Promise<{ result: T } | undefined> {
    const scope = 'job' in target ? target.job : target.scope;
    const opening = 'job' in target ? target.job.opening : (requestOpening?.id ?? this.opening);
    const sessionExpiresAt = stillAuthorized?.sessionExpiresAt;
    const signals = [this.openingStop.signal, requestOpening?.signal, stop].filter(
      (signal): signal is AbortSignal => signal !== undefined,
    );
    const signal = AbortSignal.any(signals);
    if (wasDelivered && !hasRecognitionDeadline(stillAuthorized)) return;
    const sessionCurrent = () =>
      sessionExpiresAt === undefined || this.options.clock() < sessionExpiresAt;
    const debitId = wasDelivered ? randomUUID() : undefined;
    let settle: Promise<void> | undefined;
    let finishDebit: ((refund: boolean) => void) | undefined;
    const authorize = async () => {
      if (wasDelivered && stillAuthorized?.checkDelivery) return stillAuthorized.checkDelivery();
      if (stillAuthorized && !(await stillAuthorized())) return false;
      if ('job' in target) await this.checkJobAccess(target.job);
      else await this.access(scope);
      return true;
    };
    const permitted = () => !signal.aborted && current();
    const check = async () => {
      if (!wasDelivered) return authorize();
      const allowed = await waitUnlessAborted(authorize(), signal);
      if (allowed === false) this.logger.warn('IMPORT_RECOGNITION_AUTHORIZATION_LOST');
      return allowed;
    };
    try {
      this.requireOpen(scope.uploaderId, opening);
      if (!permitted()) return;
      if (!(await check())) return;
      this.requireOpen(scope.uploaderId, opening);
      const batchKey = postingScopeKey(scope);
      if (!permitted() || this.posting.has(batchKey) || (wasDelivered && !sessionCurrent())) return;
      const checkedAt = this.options.clock();
      const debit = this.send<number | null>(
        { operation: 'deductRecognition', target, limit, debitId },
        this.permitId,
      );
      if (debitId) {
        // 扣頁答覆即使晚到，仍由這一處結算。未交付才退回。
        const decision = new Promise<boolean>((resolve) => {
          finishDebit = resolve;
        });
        const tracked = Promise.all([debit, decision]).then(
          ([at, refund]) =>
            at === null ? undefined : this.settleRecognitionDebit(debitId, refund),
          () => undefined,
        );
        settle = tracked;
        this.recognitionDebits.add(tracked);
        void tracked.then(() => this.recognitionDebits.delete(tracked));
      }
      const debitedAt = wasDelivered ? await waitUnlessAborted(debit, signal) : await debit;
      const verifyingAt = this.options.clock();
      if (debitedAt === null && wasDelivered) this.logger.warn('IMPORT_RECOGNITION_DEBIT_DENIED');
      if (debitedAt == null || !permitted() || !(await check())) return;
      this.requireOpen(scope.uploaderId, opening);
      if (!permitted() || this.posting.has(batchKey)) return;
      const now = this.options.clock();
      if (
        (sessionExpiresAt !== undefined && !(now < sessionExpiresAt)) ||
        now < Math.max(checkedAt, debitedAt, verifyingAt) ||
        taiwanDay(now) !== taiwanDay(debitedAt)
      )
        return;
      const result = deliver();
      if (wasDelivered && !wasDelivered()) void Promise.resolve(result).catch(() => undefined);
      return { result };
    } catch (error) {
      if (
        error instanceof AppException &&
        [
          'FORBIDDEN',
          'NOT_FOUND',
          'LEDGER_ARCHIVED',
          'UNAUTHORIZED',
          'IMPORT_NOT_OPEN',
          'IMPORT_DOCUMENT_REQUIRED',
          'IMPORT_VERSION_CONFLICT',
          'IMPORT_STORAGE_UNAVAILABLE',
          'IMPORT_CAPACITY',
        ].includes(error.errorCode)
      )
        return;
      throw error;
    } finally {
      const delivered = wasDelivered?.() ?? true;
      finishDebit?.(!delivered);
      if (!delivered && settle) await waitUnlessAborted(settle, signal);
    }
  }

  private async settleRecognitionDebit(debitId: string, refund: boolean): Promise<void> {
    const deadline = AbortSignal.timeout(refundWaitMs);
    try {
      const result = await waitUnlessAborted(
        this.send<boolean>({
          operation: 'settleRecognitionDebit',
          debitId,
          refund,
          refundBefore: performance.now() + refundWaitMs,
        }),
        deadline,
      );
      if (!result) this.logger.warn('IMPORT_RECOGNITION_REFUND_TIMEOUT');
    } catch {
      this.logger.warn('IMPORT_STORAGE_UNAVAILABLE');
    }
  }

  private async authorized<T>(
    scope: OwnerScope,
    operation: Operation,
    opening = this.opening,
  ): Promise<T> {
    this.requireOpen(scope.uploaderId, opening);
    if ('job' in operation) {
      const { job } = operation;
      if (this.options.policy && job.opening !== opening) throw notOpen();
      // 進行中的離線工作可在本次確認後繼續發布，不必重新領件。
      if (operation.operation !== 'read' && operation.operation !== 'verify')
        return this.sendAfterPosting(
          job,
          operation,
          async () => {
            await this.checkJobAccess(job);
            this.requireOpen(job.uploaderId, opening);
          },
          this.permitId,
        );
      await this.checkJobAccess(job);
    } else await this.access(scope);
    this.requireOpen(scope.uploaderId, opening);
    return this.send(operation, this.permitId);
  }

  private async sendAfterPosting<T>(
    scope: BatchScope,
    operation: Operation | (() => Operation | undefined),
    checkAccess?: () => Promise<void>,
    permitId?: string,
  ): Promise<T> {
    const key = postingScopeKey(scope);
    for (;;) {
      const posting = this.posting.get(key);
      if (posting) {
        await posting;
        continue;
      }
      if (checkAccess) {
        await checkAccess();
        // 查詢期間可能開始入帳。等到解鎖再驗權，最後一次檢查後直接送出。
        if (this.posting.has(key)) continue;
      }
      const request = typeof operation === 'function' ? operation() : operation;
      if (request) return this.send(request, permitId);
      throw new AppException(409, 'IMPORT_VERSION_CONFLICT', 'Import confirmation is stale.');
    }
  }

  private async checkJobAccess(job: ImportJob, guard?: PublicationGuard): Promise<void> {
    try {
      if (guard) {
        requirePublication(guard);
        await waitUnlessAborted(this.access(job), guard.signal);
        requirePublication(guard);
      } else await this.access(job);
    } catch (error) {
      // 正式辨識由領件流程釋放當次工作。晚到的查詢不再執行作廢或停用。
      if (guard && (!guard.current() || accessDenied(error))) throw new ImportPublicationDenied();
      if (accessDenied(error)) {
        if (this.active?.job === job) this.active.stop.abort();
        try {
          await this.sendAfterPosting(job, { operation: 'invalidate', job });
        } catch (invalidateError) {
          if (canRetryCleanup(invalidateError)) {
            this.interruptedJobs.add(job);
            throw error;
          }
          // 無法確認舊工作已失效時，關閉此暫存服務。
          this.disable();
          throw unavailable();
        }
      }
      throw error;
    }
  }

  private async releaseInterruptedJob(job: ImportJob): Promise<void> {
    // 只作廢這次領件。來源仍保留，且 PAUSED 不會被自動重領。
    await this.sendAfterPosting(job, { operation: 'invalidate', job });
    this.interruptedJobs.delete(job);
  }

  private async releaseInterruptedJobs(): Promise<void> {
    for (const job of this.interruptedJobs) await this.releaseInterruptedJob(job);
  }

  private async recoverInterruptedJob(job: ImportJob): Promise<void> {
    if (this.failed || this.closing) return;
    this.interruptedJobs.add(job);
    if (!this.ready) return;
    // 保留原錯誤。若暫存也失敗，下次領件前再釋放同一份工作。
    await this.releaseInterruptedJob(job).catch(() => undefined);
  }

  async mutate(mutation: Exclude<Mutation, { action: 'upload' }>, key: string): Promise<unknown> {
    const digest = createHash('sha256').update(JSON.stringify(mutation)).digest('hex');
    const result = await this.authorized(mutation.scope, {
      operation: 'mutate',
      mutation,
      key,
      digest,
    });
    const active = this.active;
    if (
      active &&
      mutation.action !== 'create' &&
      mutation.scope.batchId === active.job.batchId &&
      (mutation.action === 'removeBatch' ||
        (mutation.action === 'cancel' && mutation.scope.documentId === active.job.documentId))
    )
      active.stop.abort();
    return result;
  }

  batch(scope: BatchScope): Promise<unknown> {
    return this.authorized(scope, { operation: 'batch', scope });
  }

  /** 上傳者身分由呼叫端從登入資料取得。每次讀寫重新查編輯權。 */
  readReviewState(scope: BatchScope): Promise<ReviewState> {
    return this.authorized(scope, { operation: 'readReviewState', scope });
  }

  saveReviewState(scope: BatchScope, update: SaveReviewState): Promise<ReviewState> {
    return this.authorized(scope, { operation: 'saveReviewState', scope, update });
  }

  /** 同批確認依序進入 SQLite 工作執行緒，鎖由原暫存程序獨佔。 */
  async withPostingLock<T>(
    scope: BatchScope,
    run: (token: string) => Promise<T>,
    opening = this.capturePostingOpening(),
  ): Promise<T> {
    this.requireOpen(scope.uploaderId, opening);
    return this.serializeWithPosting(scope, async () => {
      const token = randomUUID();
      await this.authorized(scope, { operation: 'lockPosting', scope, token }, opening);
      this.postingOpenings.set(token, opening);
      try {
        this.requireOpen(scope.uploaderId, opening);
        return await run(token);
      } finally {
        this.postingOpenings.delete(token);
        // 撤權也要釋放。token 僅留在後端，SQLite 核對持有者。
        await this.send({ operation: 'unlockPosting', scope, token }).catch(() => {
          this.disable();
        });
      }
    });
  }

  /** 收據更改、集中配對與確認共用同批順序。更改期間仍可保存審核決定。 */
  async serializeWithPosting<T>(scope: BatchScope, run: () => Promise<T>): Promise<T> {
    const key = postingScopeKey(scope);
    const previous = this.posting.get(key);
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.posting.set(key, done);
    await previous;
    try {
      return await run();
    } finally {
      release();
      if (this.posting.get(key) === done) this.posting.delete(key);
    }
  }

  /** 先保留請求開始時的序號。重讀正式結果時不必驗證許可。 */
  capturePostingOpening(): number {
    return this.opening;
  }

  async verifyPosting(
    scope: BatchScope,
    token: string,
    basis: PostingBasis,
    opening: number,
  ): Promise<void> {
    // 開放前整理可能正在等同批入帳解鎖，因此這裡直接讀許可。
    if (this.postingOpenings.get(token) !== opening) throw notOpen();
    this.requireOpen(scope.uploaderId, opening);
    await this.send({ operation: 'verifyPosting', scope, token, basis }, this.permitId);
    this.requireOpen(scope.uploaderId, opening);
  }

  readPostingProgress(scope: BatchScope): Promise<string[]> {
    return this.authorized(scope, { operation: 'readPostingProgress', scope });
  }

  readPostingFailures(
    scope: BatchScope,
    previewId: string,
  ): Promise<{ groupId: string; code: string }[]> {
    return this.authorized(scope, { operation: 'readPostingFailures', scope, previewId });
  }

  readFailedPostingPreviewIds(scope: BatchScope, code: string): Promise<string[]> {
    return this.authorized(scope, { operation: 'readFailedPostingPreviewIds', scope, code });
  }

  recordPostingFailure(
    scope: BatchScope,
    previewId: string,
    groupId: string,
    code: string,
    expiresAt: number,
  ): Promise<void> {
    return this.authorized(scope, {
      operation: 'recordPostingFailure',
      scope,
      previewId,
      groupId,
      code,
      expiresAt,
    });
  }

  syncPostingProgress(scope: BatchScope, groups: readonly string[]): Promise<void> {
    return this.authorized(scope, { operation: 'syncPostingProgress', scope, groups });
  }

  batches(scope: OwnerScope, query: PageQuery): Promise<unknown> {
    return this.authorized(scope, { operation: 'batches', scope, query });
  }

  collection(scope: BatchScope, collection: Collection, query: PageQuery): Promise<unknown> {
    return this.authorized(scope, { operation: 'collection', scope, collection, query });
  }

  /** 審核另需來源的保留期限。測試介面仍使用原清單形狀。 */
  reviewCollection(scope: BatchScope, collection: Collection, query: PageQuery): Promise<unknown> {
    return this.authorized(scope, {
      operation: 'collection',
      scope,
      collection,
      query,
      includeReviewExpiry: true,
    });
  }

  async claim(scope: DocumentScope): Promise<ImportJob> {
    const opening = this.requireOpen(scope.uploaderId);
    if (this.active)
      throw new AppException(409, 'IMPORT_VERSION_CONFLICT', 'An import is already processing.');
    if (this.interruptedJobs.size) await this.releaseInterruptedJobs();
    const job = await this.authorized<ImportJob>(scope, { operation: 'claim', scope }, opening);
    return { ...job, opening };
  }

  /** 按佇列順序逐件處理，每次領件都重新驗權。 */
  async drain(
    processor: OfflineProcessor<PublishablePages>,
    documentTurn?: DocumentTurn,
  ): Promise<number> {
    let handled = 0;
    for (;;) {
      try {
        if (!(await this.processNext(processor, documentTurn))) return handled;
      } catch (error) {
        // 只有已提交 FAILED 的文件算完成一輪，讓下一份可以領件。
        if (!(error instanceof RecordedImportFailure)) throw error;
      }
      handled += 1;
    }
  }

  /** 辨識替身每次可回傳一頁或一組須一起寫入的頁面。 */
  async processNext(
    processor: OfflineProcessor<PublishablePages>,
    documentTurn?: DocumentTurn,
  ): Promise<boolean> {
    if (this.options.policy) await this.refreshMode();
    if (this.mode === 'maintenance') return false;
    const opening = this.requireOpen();
    if (this.processing) return false;
    this.processing = true;
    try {
      if (this.interruptedJobs.size) await this.releaseInterruptedJobs();
      this.requireOpen(undefined, opening);
      const scope = await this.send<DocumentScope | null>({ operation: 'next' }, this.permitId);
      if (!scope) return false;
      const run = () => this.processDocument(scope, processor, opening);
      return await (documentTurn ? documentTurn(scope, run) : run());
    } finally {
      this.processing = false;
    }
  }

  private async processDocument(
    scope: DocumentScope,
    processor: OfflineProcessor<PublishablePages>,
    opening: number,
  ): Promise<boolean> {
    if (!this.ready || this.closing) return false;
    let job: ImportJob;
    try {
      const claimed = await this.sendAfterPosting<ImportJob>(
        scope,
        { operation: 'claim', scope },
        async () => {
          this.requireOpen(scope.uploaderId, opening);
          await this.access(scope);
          this.requireOpen(scope.uploaderId, opening);
        },
        this.permitId,
      );
      job = { ...claimed, opening };
    } catch (error) {
      if (accessDenied(error)) {
        await this.sendAfterPosting(
          scope,
          { operation: 'skip', scope },
          () => {
            this.requireOpen(scope.uploaderId, opening);
            return Promise.resolve();
          },
          this.permitId,
        );
        return true;
      }
      if (!(error instanceof AppException)) throw error;
      if (error.errorCode === 'IMPORT_NOT_OPEN') return false;
      if (error.errorCode === 'IMPORT_DOCUMENT_REQUIRED') return true;
      if (error.errorCode === 'IMPORT_VERSION_CONFLICT') {
        // 等待人工操作時，文件可能已完成欄位套用。接著處理其他待辦文件。
        this.requireOpen(undefined, opening);
        const next = await this.send<DocumentScope | null>({ operation: 'next' }, this.permitId);
        return (
          next !== null &&
          (postingScopeKey(next) !== postingScopeKey(scope) || next.documentId !== scope.documentId)
        );
      }
      if (error.errorCode === 'IMPORT_POSTING_LOCKED') return false;
      throw error;
    }
    const stop = new AbortController();
    this.active = { job, stop };
    this.schedule();
    let pageNumber = job.pagesDone;
    let released = false;
    let validatingCall = false;
    let publicationGuard: PublicationGuard | undefined;
    try {
      try {
        const original = await this.readOriginal(job);
        let canPublish: (() => Promise<boolean>) | undefined;
        for await (const result of processorPages(processor, {
          job,
          original,
          signal: stop.signal,
          setPublishAuthorization: (check, guard) => {
            canPublish = check;
            publicationGuard = guard;
          },
        })) {
          if (stop.signal.aborted || this.closing) break;
          validatingCall = Array.isArray(result);
          if (canPublish) {
            if (!(await this.publishAuthorized(job, result, canPublish, publicationGuard))) break;
            pageNumber = Array.isArray(result) ? result.at(-1)!.page : result.page;
          } else if (Array.isArray(result)) {
            await this.publishPages(job, result, true);
            pageNumber = result.at(-1)!.page;
          } else {
            await this.publishPage(job, result);
            pageNumber = result.page;
          }
          if (pageNumber === job.pageCount) break;
          validatingCall = false;
        }
        // 正式辨識一開始呼叫就設守衛。之後都以領件識別釋放工作，不再等一次帳本查詢。
        if (!stop.signal.aborted && !publicationGuard && pageNumber < job.pageCount)
          await this.pause(job);
        released = pageNumber === job.pageCount || (!stop.signal.aborted && !publicationGuard);
      } catch (error) {
        const documentFailure =
          error instanceof OfflineProcessorError ||
          error instanceof ImportRecognitionFailure ||
          (error instanceof AppException &&
            ['VALIDATION_FAILED', 'IMPORT_CAPACITY'].includes(error.errorCode));
        if (!documentFailure) throw error;
        if (error instanceof ImportRecognitionFailure)
          this.logger.warn(`IMPORT_RECOGNITION_${error.kind}`);
        if (!stop.signal.aborted && !this.closing && pageNumber < job.pageCount) {
          const reduceBatch =
            error instanceof ImportRecognitionFailure
              ? error.reduceBatch
              : validatingCall &&
                error instanceof AppException &&
                error.errorCode === 'VALIDATION_FAILED';
          const failureCode = 'IMPORT_PROCESSING_FAILED';
          stop.abort();
          if (publicationGuard) {
            // 錯誤只結束原領件。執行緒核對工作識別，不再等驗權或發布任何資料。
            await this.sendAfterPosting(
              job,
              { operation: 'fail', job, failureCode, reduceBatch },
              undefined,
              this.permitId,
            );
          } else {
            await this.fail(job, failureCode, reduceBatch);
          }
          released = true;
          throw new RecordedImportFailure();
        }
      }
    } catch (error) {
      // 記錄失敗時也可能失去權限或遇到文件已由別處釋放。
      if (!jobAlreadyReleased(error)) throw error;
      released = true;
    } finally {
      this.active = undefined;
      this.schedule();
      if (!released) await this.recoverInterruptedJob(job);
    }
    return true;
  }

  pause(job: ImportJob): Promise<void> {
    return this.releaseJob(job, { operation: 'pause', job });
  }

  fail(
    job: ImportJob,
    failureCode: 'IMPORT_DECODE_FAILED' | 'IMPORT_PROCESSING_FAILED',
    reduceBatch?: boolean,
  ): Promise<void> {
    return this.releaseJob(job, { operation: 'fail', job, failureCode, reduceBatch });
  }

  private async releaseJob(job: ImportJob, operation: Operation): Promise<void> {
    try {
      await this.authorized(job, operation);
    } catch (error) {
      // 排隊工作由 processNext 統一收尾，直接領件才在此補做釋放。
      if (this.active?.job !== job && !jobAlreadyReleased(error))
        await this.recoverInterruptedJob(job);
      throw error;
    }
  }

  async readOriginal(job: ImportJob): Promise<Buffer> {
    const bytes = await this.authorized<Uint8Array>(job, { operation: 'read', job });
    await this.authorized(job, { operation: 'verify', job });
    this.requireOpen(job.uploaderId, job.opening);
    return Buffer.from(bytes);
  }

  /** 預覽只讀指定版本的隔離原檔，讀完再驗權及核對是否仍有效。 */
  async readPreviewOriginal(scope: DocumentScope, contentVersion: number): Promise<Buffer> {
    const opening = this.requireOpen(scope.uploaderId);
    const request = { operation: 'readPreviewOriginal', scope, contentVersion } as const;
    const bytes = await this.authorized<Uint8Array>(scope, request, opening);
    await this.authorized(scope, { ...request, verifyOnly: true }, opening);
    this.requireOpen(scope.uploaderId, opening);
    return Buffer.from(bytes);
  }

  publishPage(job: ImportJob, page: ImportPage): Promise<void> {
    return this.publishPages(job, [page]);
  }

  private async publishAuthorized(
    job: ImportJob,
    result: PublishablePages,
    canPublish: () => Promise<boolean>,
    guard?: PublicationGuard,
  ): Promise<boolean> {
    const request: Operation = Array.isArray(result)
      ? { operation: 'publish', job, pages: result, callPlan: true }
      : { operation: 'publish', job, pages: [result] };
    try {
      requirePublication(guard);
      const opening = this.requireOpen(job.uploaderId, job.opening);
      await this.sendAfterPosting(
        job,
        () => {
          // 核可可能在查詢回覆後撤回。此處到 postMessage 之間沒有等待。
          requirePublication(guard);
          return request;
        },
        async () => {
          await this.checkJobAccess(job, guard);
          requirePublication(guard);
          const allowed = guard
            ? await waitUnlessAborted(canPublish(), guard.signal)
            : await canPublish();
          if (!allowed) throw new ImportPublicationDenied();
          requirePublication(guard);
          this.requireOpen(job.uploaderId, opening);
        },
        this.permitId,
      );
      return true;
    } catch (error) {
      if (error instanceof ImportPublicationDenied) return false;
      throw error;
    }
  }

  /** 單頁表格只提交已核對的本機草稿，無須等待其他文件辨識。 */
  async publishMappedTable(
    scope: DocumentScope,
    contentVersion: number,
    readPage: () => ImportPage | undefined,
    stillAuthorized: () => Promise<boolean>,
  ): Promise<void> {
    const opening = this.requireOpen(scope.uploaderId);
    return this.sendAfterPosting(
      scope,
      () => {
        const page = readPage();
        if (page) return { operation: 'publishMappedTable', scope, contentVersion, page };
      },
      async () => {
        await this.access(scope);
        if (!(await stillAuthorized()))
          throw new AppException(409, 'IMPORT_VERSION_CONFLICT', 'Import confirmation is stale.');
        this.requireOpen(scope.uploaderId, opening);
      },
      this.permitId,
    );
  }

  private publishPages(
    job: ImportJob,
    pages: readonly ImportPage[],
    callPlan?: true,
  ): Promise<void> {
    return this.authorized(job, { operation: 'publish', job, pages, callPlan });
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
    // 尚未接上 pipeline 時，來源也可能關閉或發出錯誤。
    let sourceFailed = false;
    void finished(stream, { cleanup: true, writable: false }).catch(() => {
      sourceFailed = true;
    });
    let storageFailed = false;
    // pipeline 會把來源錯誤傳給目的串流，只有檔案操作回報的錯誤算儲存失敗。
    const storageResult =
      <T extends unknown[]>(
        callback: (error: NodeJS.ErrnoException | null, ...result: T) => void,
      ) =>
      (error: NodeJS.ErrnoException | null, ...result: T): void => {
        if (error) storageFailed = true;
        callback(error, ...result);
      };
    const fileId = randomUUID();
    const path = this.workPath(fileId);
    let bytes = 0;
    const hash = createHash('sha256');
    const measure = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > MAX_IMPORT_BYTES) {
          callback(new AppException(413, 'IMPORT_CAPACITY', 'Import limit exceeded.'));
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    const stop = new AbortController();
    const opening = this.opening;
    const reserveAndWrite = async (): Promise<number> => {
      const receivedAt = await this.authorized<number>(
        scope,
        { operation: 'reserveUpload', scope, fileId },
        opening,
      );
      incoming.expiresAt = receivedAt + DAY;
      this.requireOpen(scope.uploaderId, opening);
      if (stop.signal.aborted || incoming.expiresAt <= this.options.clock()) throw expiredFile();
      if (sourceFailed || stream.readableAborted || stream.readableEnded) throw unavailable();
      this.verifyAreas();
      const destination = createWriteStream(path, {
        flags: 'wx',
        mode: 0o600,
        fs: {
          open: (
            path: string,
            flags: string,
            mode: number,
            callback: (error: NodeJS.ErrnoException | null, fd: number) => void,
          ) => open(path, flags, mode, storageResult(callback)),
          write: (
            fd: number,
            buffer: Buffer,
            offset: number,
            length: number,
            position: number | null,
            callback: (error: NodeJS.ErrnoException | null, bytes: number) => void,
          ) => write(fd, buffer, offset, length, position, storageResult(callback)),
          writev: (
            fd: number,
            buffers: Buffer[],
            position: number | null,
            callback: (error: NodeJS.ErrnoException | null, bytes: number) => void,
          ) => writev(fd, buffers, position, storageResult(callback)),
          close: (fd: number, callback: (error: NodeJS.ErrnoException | null) => void) =>
            close(fd, storageResult(callback)),
        },
      });
      // 只有成功建立的工作檔可清除。若遇到同名檔，仍須釋放容量預留。
      destination.once('open', () => {
        incoming.created = true;
      });
      this.schedule();
      await pipeline(stream, measure, destination, { signal: stop.signal });
      this.requireOpen(scope.uploaderId, opening);
      return receivedAt;
    };
    const incoming: IncomingUpload = {
      fileId,
      path,
      scope: { ...scope },
      created: false,
      stop,
      opening,
      settled: Promise.resolve(),
      expiresAt: this.options.clock() + DAY,
    };
    this.incoming.set(fileId, incoming);
    const writing = reserveAndWrite();
    incoming.settled = writing;
    this.schedule();
    try {
      const receivedAt = await writing;
      await this.send({ operation: 'finishFileWrite', fileId });
      this.requireOpen(scope.uploaderId, opening);
      return { fileId, bytes, digest: hash.digest('hex'), receivedAt };
    } catch (error) {
      stream.resume();
      try {
        if (!this.failed && !this.closing) await this.discard(fileId);
      } finally {
        if (storageFailed) this.disable();
      }
      if (storageFailed) throw unavailable();
      if (error instanceof AppException) throw error;
      if (stop.signal.aborted) {
        if (!this.failed && !this.closing) this.requireOpen(scope.uploaderId, opening);
        throw expiredFile();
      }
      throw unavailable();
    }
  }

  async discard(fileId: string): Promise<void> {
    const incoming = this.incoming.get(fileId);
    if (!incoming) return;
    incoming.cleanup ??= (async () => {
      await incoming.settled.catch(() => undefined);
      try {
        await this.send({
          operation: 'releaseUpload',
          fileId: incoming.fileId,
          removeWork: incoming.created,
        });
      } finally {
        // 執行緒先登記要釋放的工作，再清除檔案或嘗試寫入 SQLite。
        this.incoming.delete(incoming.fileId);
        this.schedule();
      }
    })();
    await incoming.cleanup;
  }

  private async validate(
    file: ReceivedFile,
    sourceType: SourceType,
    incoming: IncomingUpload,
  ): Promise<string[]> {
    const {
      path,
      stop: { signal },
    } = incoming;
    let bytes: Buffer;
    try {
      this.verifyAreas();
      const info = await lstat(path);
      if (!info.isFile() || info.nlink !== 1 || info.size !== file.bytes) throw unavailable();
      this.requireOpen(incoming.scope.uploaderId, incoming.opening);
      if (signal.aborted || incoming.expiresAt <= this.options.clock()) throw expiredFile();
      this.verifyAreas(notOpen);
      bytes = await readFile(path, { signal });
      this.requireOpen(incoming.scope.uploaderId, incoming.opening);
    } catch (error) {
      if (isImportStorageFault(error)) {
        this.disable();
        throw unavailable();
      }
      if (error instanceof AppException) throw error;
      if (signal.aborted) {
        this.requireOpen(incoming.scope.uploaderId, incoming.opening);
        throw expiredFile();
      }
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
      const decoded = await this.decode(
        bytes,
        true,
        signal,
        incoming.opening,
        incoming.expiresAt,
        incoming,
      );
      this.requireOpen(incoming.scope.uploaderId, incoming.opening);
      if (signal.aborted) throw expiredFile();
      if (!decoded?.pageDigests) throw badFile();
      return [...decoded.pageDigests];
    }
    if (sourceType === 'XLSX') {
      // 先核對 ZIP 檔頭。完整驗證留到單件排隊領取後執行。
      if (bytes.length < 4 || bytes.readUInt32LE() !== 0x04034b50) throw badFile();
      return [file.digest];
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
    // 上傳物件只提供查詢識別碼。讀檔前核對接收時登記的範圍。
    const incoming = this.incoming.get(file.fileId);
    if (
      !incoming ||
      incoming.scope.ledgerId !== scope.ledgerId ||
      incoming.scope.uploaderId !== scope.uploaderId ||
      incoming.scope.batchId !== scope.batchId
    )
      throw expiredFile();
    this.requireOpen(scope.uploaderId, incoming.opening);
    if (sourceType === 'PDF' || sourceType === 'IMAGE') {
      await this.authorized(
        scope,
        { operation: 'reserveDecode', scope, fileId: incoming.fileId },
        incoming.opening,
      );
    }
    if (incoming.expiresAt <= this.options.clock() || incoming.stop.signal.aborted)
      throw expiredFile();
    this.requireOpen(scope.uploaderId, incoming.opening);
    const validation = this.validate(file, sourceType, incoming).finally(async () => {
      if ((sourceType === 'PDF' || sourceType === 'IMAGE') && !this.failed && !this.closing) {
        await this.send({ operation: 'finishFileWrite', fileId: incoming.fileId });
      }
    });
    incoming.settled = validation;
    const pageDigests = await validation;
    const mutation: Mutation = {
      action: 'upload',
      scope,
      version,
      document,
      upload: {
        fileId: incoming.fileId,
        bytes: file.bytes,
        receivedAt: file.receivedAt,
        sourceType,
        pageCount: pageDigests.length,
        contentDigest: file.digest,
        pageDigests,
      },
    };
    const result = await this.authorized(
      scope,
      { operation: 'mutate', mutation, key, digest },
      incoming.opening,
    );
    if (
      document &&
      this.active?.job.batchId === scope.batchId &&
      this.active.job.documentId === document.id
    )
      this.active.stop.abort();
    return result;
  }

  /** 預覽的解碼工作檔也限於暫存磁碟。 */
  async decodePreview(input: unknown, expiresAt: number): Promise<DecodedImportFile | undefined> {
    const opening = this.requireOpen();
    const stop = new AbortController();
    const pending = this.decode(input, false, stop.signal, opening, expiresAt);
    this.previews.set(stop, pending);
    try {
      return await pending;
    } finally {
      this.previews.delete(stop);
    }
  }

  private async decode(
    input: unknown,
    pageProof: boolean,
    signal: AbortSignal,
    opening: number,
    expiresAt: number,
    incoming?: IncomingUpload,
  ): Promise<DecodedImportFile | undefined> {
    try {
      return await decodeImportFile(
        input,
        undefined,
        join(this.options.root, 'work'),
        pageProof,
        signal,
        () => this.verifyAreas(),
        {
          fileId: incoming?.fileId,
          expiresAt,
          checkAccess: () => {
            this.requireOpen(incoming?.scope.uploaderId, opening);
            if (!Number.isSafeInteger(expiresAt) || expiresAt <= this.options.clock())
              throw expiredFile();
          },
          deferCleanup: (name) => this.send({ operation: 'deferDecodeCleanup', name }),
        },
      );
    } catch (error) {
      if (!(error instanceof ImportDecodeStorageError) && !isImportStorageFault(error)) throw error;
      this.disable();
      throw unavailable();
    }
  }
}
