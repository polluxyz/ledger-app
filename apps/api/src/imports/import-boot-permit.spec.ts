/** 在虛構磁碟上驗證操作者指令與清理模式，使用真實 SQLite。 */
import { randomUUID } from 'node:crypto';
import fs, { lstatSync } from 'node:fs';
import disk from 'node:fs/promises';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough, Readable } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import workerThreads from 'node:worker_threads';
import type { PrismaService } from '../prisma/prisma.service';
import * as decoder from './import-decode';
import {
  hasImportPermit,
  IMPORT_RELEASE_CONFIRMATION,
  manageImportPermit,
} from './import-boot-permit';
import { ImportDocumentService } from './import-document.service';
import {
  initializeGenerationMarker,
  initializeMountedStaging,
  readStagingDisk,
} from './import-staging-disk';
import { ImportStagingService } from './import-staging.service';
import { DAY, type Operation, type StagingCapacity } from './import-staging.types';
import { makePdf } from './import-test-pdf.fixture-spec';

/** 替換掛載檢查結果，保留實際檔案、權限及工作執行緒。 */
describe('匯入啟動許可及清理', () => {
  const mount = () => ({ device: 'mock-disk', inode: '10' });
  const generation = 't15a';
  let temp: string, root: string, directory: string, owner: number;
  let staging: ImportStagingService | undefined;
  let now: number;
  const user = randomUUID();
  const ledgerId = randomUUID();
  const clock = () => now;
  const prisma = {
    ledgerMember: { findUnique: () => ({ role: 'OWNER' }) },
    ledger: { findUnique: () => ({ archivedAt: null }) },
  } as unknown as PrismaService;
  const permit = () => ({ directory, owner, uid: owner, mount, windowsTestMode: true });
  const release = (value = generation) =>
    manageImportPermit([IMPORT_RELEASE_CONFIRMATION], { root, generation: value }, permit());
  const revoke = () => manageImportPermit(['--revoke'], undefined, permit());

  async function start(allowedUserIds?: string[], value = generation, capacity?: StagingCapacity) {
    await staging?.onModuleDestroy();
    staging = new ImportStagingService(
      {
        root,
        generation: value,
        clock,
        capacity,
        policy: allowedUserIds && {
          disk: { root, generation: value },
          invalid: false,
          enabled: true,
          allowedUserIds,
          permit: permit(),
          mount,
        },
      },
      prisma,
    );
    await staging.onModuleInit();
    return staging;
  }

  async function batch(uploaderId = user) {
    const ownerScope = { ledgerId, uploaderId };
    const { id, version } = (await staging!.mutate(
      { action: 'create', scope: ownerScope },
      randomUUID(),
    )) as { id: string; version: number };
    return { scope: { ...ownerScope, batchId: id }, version };
  }

  const csv = () => Readable.from(['name,amount\nitem,100']);
  function reservations(): unknown {
    const db = new DatabaseSync(join(root, 'staging.sqlite'), { readOnly: true });
    try {
      return db.prepare('SELECT count(*) AS count FROM incoming').get();
    } finally {
      db.close();
    }
  }

  async function expectUploadRecovered(
    service: ImportStagingService,
    { scope, version }: Awaited<ReturnType<typeof batch>>,
  ): Promise<void> {
    expect(await service.allows(user)).toBe(true);
    expect(await readdir(join(root, 'work'))).toEqual([]);
    expect(reservations()).toEqual({ count: 0 });
    const retry = await service.receive(scope, csv());
    try {
      const uploaded = (await service.upload(scope, version, 'CSV', retry, randomUUID())) as {
        documentId: string;
      };
      expect(typeof uploaded.documentId).toBe('string');
    } finally {
      await service.discard(retry.fileId);
    }
  }

  async function queue(uploaderId = user) {
    const { scope, version } = await batch(uploaderId);
    const file = await staging!.receive(scope, csv());
    const { documentId } = (await staging!.upload(scope, version, 'CSV', file, randomUUID())) as {
      documentId: string;
    };
    return { ...scope, documentId };
  }
  beforeEach(async () => {
    now = Date.now();
    temp = await mkdtemp(join(tmpdir(), 'ledger-boot-permit-'));
    root = join(temp, 'disk');
    directory = join(temp, 'run');
    await mkdir(root);
    owner = lstatSync(temp).uid;
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await staging?.onModuleDestroy();
    staging = undefined;
    await rm(temp, { recursive: true, force: true });
  });

  function injectWorkerIo() {
    const command = join(temp, 'fs-command');
    const reads = join(temp, 'reads');
    const script = `
      import fs from 'node:fs';
      import { basename, dirname } from 'node:path';
      import { syncBuiltinESMExports } from 'node:module';
      const command = ${JSON.stringify(command)};
      const originalArea = ${JSON.stringify(join(root, 'files'))};
      const reads = ${JSON.stringify(reads)};
      const permitPath = ${JSON.stringify(join(directory, 'permit'))};
      const read = fs.readFileSync;
      const statfs = fs.statfsSync;
      const unlink = fs.unlinkSync;
      const rmdir = fs.rmdirSync;
      const uploadArea = ${JSON.stringify(join(root, 'work'))};
      const action = () => fs.existsSync(command) ? read(command, 'utf8') : '';
      fs.statfsSync = (...args) => {
        const info = statfs(...args);
        const fault = action();
        if (fault === 'full') return { ...info, bavail: 0 };
        return fault.startsWith('space-')
          ? { ...info, bavail: Number(fault.slice(6)) * 1024, bsize: 1024 } : info;
      };
      fs.unlinkSync = (path) => {
        if (typeof path === 'string') {
          const parent = dirname(path);
          const target = parent === uploadArea
            ? basename(path).startsWith('retired-') ? 'files' : 'work'
            : dirname(parent) === uploadArea && basename(parent).startsWith('ledger-import-')
              ? 'decoded' : '';
          if (target && action() === 'busy-r5:' + target)
            throw Object.assign(new Error('測試刪除忙碌'), { code: 'EBUSY' });
          if (target === 'work' && action() === 'exit-r5:work') {
            unlink(path);
            process.exit(92);
          }
        }
        if (typeof path === 'string' && [uploadArea, originalArea].includes(dirname(path))) {
          if (action() === 'unlink-error') throw Object.assign(new Error('測試刪檔失敗'), { code: 'EIO' });
          if (action() === 'unlink-exit') process.exit(91);
          if (action() === 'unlink-absent') {
            unlink(path);
            throw Object.assign(new Error('虛構的並行清除已完成'), { code: 'ENOENT' });
          }
        }
        return unlink(path);
      };
      fs.rmdirSync = (path, ...args) => {
        const result = rmdir(path, ...args);
        if (typeof path === 'string' && dirname(path) === uploadArea &&
            basename(path).startsWith('ledger-import-') && action() === 'exit-r5:decoded')
          process.exit(92);
        return result;
      };
      fs.readFileSync = (path, ...args) => {
        if (typeof path !== 'string' || dirname(path) !== originalArea || !action())
          return read(path, ...args);
        fs.appendFileSync(reads, 'read\\n');
        if (action() === 'EIO') throw Object.assign(new Error('測試硬碟讀取失敗'), { code: 'EIO' });
        if (action() === 'revoke') fs.rmSync(permitPath, { force: true });
        return read(path, ...args);
      };
      syncBuiltinESMExports();
    `;
    const Worker = workerThreads.Worker;
    jest.spyOn(workerThreads, 'Worker').mockImplementation((filename, options) => {
      return new Worker(filename, {
        ...options,
        execArgv: ['--import', `data:text/javascript,${encodeURIComponent(script)}`],
      });
    });
    return { command, reads };
  }

  it('R5fix1 第 23 小時的預覽重啟後仍在第 24 小時清除', async () => {
    initializeGenerationMarker({ root, generation });
    release();
    const service = await start([user]);
    const { scope, version } = await batch();
    const file = await service.receive(scope, Readable.from([makePdf([{}])]));
    const { documentId } = (await service.upload(scope, version, 'PDF', file, randomUUID())) as {
      documentId: string;
    };
    await service.discard(file.fileId);
    const expiresAt = file.receivedAt + DAY;
    now += 23 * 60 * 60_000;
    jest.spyOn(disk, 'rm').mockResolvedValueOnce(undefined);
    const documents = new ImportDocumentService(
      service,
      prisma,
      undefined,
      0,
      clock,
      (input, deadline) => service.decodePreview(input, deadline),
    );
    try {
      expect((await documents.preview({ ...scope, documentId }, true))?.pages).toHaveLength(1);
    } finally {
      documents.close();
    }
    const work = join(root, 'work');
    const [directory] = await readdir(work);
    expect(await readdir(join(work, directory!))).toEqual(['0.png']);
    await utimes(join(work, directory!), new Date(now), new Date(now));
    revoke();
    const maintenance = await start([user]);
    expect(await maintenance.allows(user)).toBe(false);
    now = expiresAt;
    await maintenance.sweep();
    expect(await readdir(work)).toEqual([]);
    expect(await readdir(join(root, 'files'))).toEqual([]);
  });

  it('R5fix2 取消遇 SQLite 鎖定，剩 4 MiB 仍可建批次且排程會釋放', async () => {
    initializeGenerationMarker({ root, generation });
    const { command } = injectWorkerIo();
    const other = randomUUID();
    release();
    const service = await start([user, other]);
    const { scope } = await batch();
    const file = await service.receive(scope, csv());
    const db = new DatabaseSync(join(root, 'staging.sqlite'));
    try {
      db.exec('BEGIN IMMEDIATE');
      await expect(service.discard(file.fileId)).rejects.toMatchObject({
        errorCode: 'IMPORT_STORAGE_UNAVAILABLE',
      });
      expect(reservations()).toEqual({ count: 1 });
    } finally {
      db.close();
    }
    const sweep = jest.spyOn(service, 'sweep');
    await writeFile(command, 'space-4');
    await expect(batch(other)).resolves.toHaveProperty('scope');
    expect(await service.allows(other)).toBe(true);
    for (let attempt = 0; attempt < 250 && !sweep.mock.results.length; attempt++) await wait(10);
    await sweep.mock.results[0]?.value;
    expect(reservations()).toEqual({ count: 0 });
    expect(await readdir(join(root, 'work'))).toEqual([]);
  });

  it('R5fix3 解碼目錄一次 EBUSY，下一輪才刪目錄及釋放預留', async () => {
    initializeGenerationMarker({ root, generation });
    const other = randomUUID();
    release();
    const service = await start([user, other]);
    const { scope, version } = await batch();
    const file = await service.receive(scope, Readable.from([makePdf([{}])]));
    const error = Object.assign(new Error('測試解碼目錄仍忙碌'), { code: 'EBUSY' });
    jest.spyOn(disk, 'rm').mockRejectedValueOnce(error);
    await expect(service.upload(scope, version, 'PDF', file, randomUUID())).resolves.toHaveProperty(
      'documentId',
    );
    await service.discard(file.fileId);
    expect(await readdir(join(root, 'work'))).toHaveLength(1);
    expect(reservations()).toEqual({ count: 1 });
    expect(await service.allows(other)).toBe(true);
    await service.sweep();
    expect(await readdir(join(root, 'work'))).toEqual([]);
    expect(reservations()).toEqual({ count: 0 });
  });

  it('R5fix3 預覽目錄一次 EBUSY，開放中下一輪即清除', async () => {
    initializeGenerationMarker({ root, generation });
    release();
    const service = await start([user]);
    const error = Object.assign(new Error('測試預覽目錄仍忙碌'), { code: 'EBUSY' });
    jest.spyOn(disk, 'rm').mockRejectedValueOnce(error);
    const result = await service.decodePreview(makePdf([{}]), now + DAY);
    expect(result?.pages).toHaveLength(1);
    expect(await readdir(join(root, 'work'))).toHaveLength(1);
    expect(await service.allows(user)).toBe(true);
    await service.sweep();
    expect(await readdir(join(root, 'work'))).toEqual([]);
    expect(reservations()).toEqual({ count: 0 });
  });

  it.each(['上傳解碼', '預覽解碼'])(
    'R7cleanup %s 正式收尾後到期遇鎖，解鎖後首輪清理並恢復開放',
    async (path) => {
      initializeGenerationMarker({ root, generation });
      const other = randomUUID();
      release();
      const service = await start([user, other]);
      const { scope, version } = await batch();
      const file = await service.receive(scope, Readable.from([makePdf([{}])]));
      const busy = Object.assign(new Error('測試解碼目錄忙碌'), { code: 'EBUSY' });
      const remove = jest.spyOn(disk, 'rm');
      if (path === '上傳解碼') remove.mockRejectedValueOnce(busy);
      let response: { documentId: string };
      try {
        response = (await service.upload(scope, version, 'PDF', file, randomUUID())) as {
          documentId: string;
        };
      } finally {
        // 正式上傳入口會在回覆前等待 discard 完成。
        await service.discard(file.fileId);
      }
      now = file.receivedAt + 23 * 60 * 60_000;
      if (path === '預覽解碼') {
        const documents = new ImportDocumentService(
          service,
          prisma,
          undefined,
          0,
          clock,
          (input, deadline) => service.decodePreview(input, deadline),
        );
        try {
          remove.mockRejectedValueOnce(busy);
          const preview = await documents.preview(
            { ...scope, documentId: response.documentId },
            true,
          );
          expect(preview?.pages).toHaveLength(1);
        } finally {
          documents.close();
        }
      }

      const work = join(root, 'work');
      const copies = await readdir(work);
      expect(copies).toHaveLength(1);
      const copy = join(work, copies[0]!);
      expect(await readdir(copy)).toEqual(['0.png']);
      expect(reservations()).toEqual({ count: path === '上傳解碼' ? 1 : 0 });
      await expect(batch(other)).resolves.toHaveProperty('scope');

      const db = new DatabaseSync(join(root, 'staging.sqlite'));
      try {
        db.exec('BEGIN IMMEDIATE');
        now = file.receivedAt + DAY;
        await expect(service.sweep()).rejects.toMatchObject({
          errorCode: 'IMPORT_STORAGE_UNAVAILABLE',
        });
        expect(await readdir(copy)).toEqual(['0.png']);
        await expect(batch(other)).rejects.toMatchObject({ errorCode: 'IMPORT_NOT_OPEN' });
      } finally {
        db.close();
      }

      await service.sweep();
      expect(await readdir(work)).toEqual([]);
      expect(await readdir(join(root, 'files'))).toEqual([]);
      expect(reservations()).toEqual({ count: 0 });
      await expect(batch(other)).resolves.toHaveProperty('scope');
    },
    15_000,
  );

  it.each(['SQLite 鎖定', '解碼目錄 EBUSY'])(
    'R6fix1 %s 後持續有請求時，排程仍清除檔案與預留',
    async (fault) => {
      initializeGenerationMarker({ root, generation });
      const other = randomUUID();
      release();
      const service = await start([user, other]);
      const { scope, version } = await batch();
      if (fault === 'SQLite 鎖定') {
        const file = await service.receive(scope, csv());
        const db = new DatabaseSync(join(root, 'staging.sqlite'));
        try {
          db.exec('BEGIN IMMEDIATE');
          await expect(service.discard(file.fileId)).rejects.toMatchObject({
            errorCode: 'IMPORT_STORAGE_UNAVAILABLE',
          });
        } finally {
          db.close();
        }
      } else {
        const file = await service.receive(scope, Readable.from([makePdf([{}])]));
        const busy = Object.assign(new Error('測試解碼目錄忙碌'), { code: 'EBUSY' });
        jest.spyOn(disk, 'rm').mockRejectedValueOnce(busy);
        await service.upload(scope, version, 'PDF', file, randomUUID());
        await service.discard(file.fileId);
      }
      expect(reservations()).toEqual({ count: 1 });
      const end = performance.now() + 2_500;
      let requests = 0;
      let clearedDuringTraffic = false;
      let longestGap = 0;
      let last = performance.now();
      while (performance.now() < end) {
        await batch(other);
        const time = performance.now();
        longestGap = Math.max(longestGap, time - last);
        last = time;
        requests++;
        const state = reservations();
        if (
          requests > 1 &&
          typeof state === 'object' &&
          state !== null &&
          'count' in state &&
          state.count === 0 &&
          (await readdir(join(root, 'work'))).length === 0
        )
          clearedDuringTraffic = true;
        await wait(40);
      }
      expect(requests).toBeGreaterThan(10);
      expect(longestGap).toBeLessThan(1_000);
      expect(clearedDuringTraffic).toBe(true);
    },
    15_000,
  );

  it('R6fix2 第 24 小時取消遇鎖，解鎖後首輪刪除預留與空批次', async () => {
    initializeGenerationMarker({ root, generation });
    release();
    const service = await start([user]);
    const { scope } = await batch();
    const file = await service.receive(scope, csv());
    now += DAY - 60_000;
    const fresh = await batch();
    now = file.receivedAt + DAY;
    const db = new DatabaseSync(join(root, 'staging.sqlite'));
    try {
      db.exec('BEGIN IMMEDIATE');
      await expect(service.discard(file.fileId)).rejects.toMatchObject({
        errorCode: 'IMPORT_STORAGE_UNAVAILABLE',
      });
      expect(reservations()).toEqual({ count: 1 });
      db.exec('ROLLBACK');
      await service.sweep();
      expect(reservations()).toEqual({ count: 0 });
      expect(db.prepare('SELECT batchId FROM batches').all()).toEqual([
        { batchId: fresh.scope.batchId },
      ]);
    } finally {
      db.close();
    }
  });

  const retentionStates = ['開放中', '關閉', '關閉再放行', '重啟仍關閉', '重啟後放行'] as const;
  const retentionCases = [
    ['work', 'EBUSY', null],
    ['work', 'SQLite', null],
    ['work', '中斷', null],
    ['files', 'EBUSY', null],
    ['files', 'SQLite', null],
    ['files', '中斷', '原檔在 SQLite 提交後才從磁碟刪除'],
    ['上傳解碼', 'EBUSY', null],
    ['上傳解碼', 'SQLite', null],
    ['上傳解碼', '中斷', null],
    ['預覽解碼', 'EBUSY', null],
    ['預覽解碼', 'SQLite', null],
    ['預覽解碼', '中斷', '預覽目錄沒有 SQLite 提交步驟'],
    ['incoming', 'EBUSY', '紀錄由 SQLite 交易刪除'],
    ['incoming', 'SQLite', null],
    ['incoming', '中斷', null],
  ] as const;

  function retainedRows() {
    const db = new DatabaseSync(join(root, 'staging.sqlite'), { readOnly: true });
    try {
      return db
        .prepare(
          `SELECT
        (SELECT count(*) FROM incoming) AS incoming,
        (SELECT count(*) FROM files) AS files,
        (SELECT count(*) FROM batches b WHERE createdAt + ? <= ? AND NOT EXISTS (
          SELECT 1 FROM documents d WHERE d.ledgerId = b.ledgerId AND d.uploaderId = b.uploaderId
            AND d.batchId = b.batchId AND d.status <> 'CANCELLED'
        )) AS expiredBatches`,
        )
        .get(DAY, now);
    } finally {
      db.close();
    }
  }

  describe.each(retentionCases)('R6matrix %s × %s', (object, fault, reason) => {
    for (const state of retentionStates) {
      if (reason) {
        it.skip(`${state} 不適用：${reason}`, () => undefined);
        continue;
      }

      it(
        state,
        async () => {
          const other = randomUUID();
          const { command } = injectWorkerIo();
          const work = join(root, 'work');
          const files = join(root, 'files');
          const receivedAt = now;
          const expiresAt = receivedAt + DAY;
          const isDecoded = object === '上傳解碼' || object === '預覽解碼';
          const reopens = state === '關閉再放行' || state === '重啟後放行';
          const startsClosed = state !== '開放中';
          const startsWithPermit = state === '重啟後放行';
          initializeGenerationMarker({ root, generation });
          release();
          let service = await start([user, other]);
          const { scope } = await batch();
          // 以真實的上傳建立時間與紀錄。解碼頁使用虛構檔案，不啟動解碼子程序。
          const upload =
            object === 'files' || object === '預覽解碼'
              ? undefined
              : await service.receive(scope, csv());
          if (!upload) await queue();
          now += 23 * 60 * 60_000;
          if (!upload) {
            const [name] = await readdir(files);
            await utimes(join(files, name!), new Date(now), new Date(now));
          }
          let decodedName: string | undefined;
          if (isDecoded) {
            decodedName = `ledger-import-${expiresAt}-${upload ? `${upload.fileId}-` : ''}Ab1234`;
            await mkdir(join(work, decodedName));
            await writeFile(join(work, decodedName, '0.png'), '虛構頁面');
            await utimes(join(work, decodedName), new Date(now), new Date(now));
          }
          if (upload && (object === '上傳解碼' || (object === 'incoming' && fault === 'SQLite'))) {
            await rm(join(work, upload.fileId));
          } else if (upload) {
            await utimes(join(work, upload.fileId), new Date(now), new Date(now));
          }

          const incomingDeadline = (): number | undefined => {
            if (!upload) return;
            const db = new DatabaseSync(join(root, 'staging.sqlite'), { readOnly: true });
            try {
              const row = db
                .prepare('SELECT receivedAt FROM incoming WHERE fileId = ?')
                .get(upload.fileId);
              return row && Number(row.receivedAt) + DAY;
            } finally {
              db.close();
            }
          };
          const deferred = service as unknown as { send(operation: Operation): Promise<unknown> };
          if (!startsClosed && decodedName) {
            await deferred.send({ operation: 'deferDecodeCleanup', name: decodedName });
          }
          if (startsClosed) {
            revoke();
            if (state === '重啟仍關閉') {
              service = await start([user, other]);
              expect(await readdir(files)).toHaveLength(upload ? 0 : 1);
              expect(retainedRows()).toEqual({
                incoming: upload ? 1 : 0,
                files: upload ? 0 : 1,
                expiredBatches: 0,
              });
            }
            await expect(batch(other)).rejects.toMatchObject({ errorCode: 'IMPORT_NOT_OPEN' });
          }
          if (upload) expect(incomingDeadline()).toBe(expiresAt);
          if (decodedName) expect(await readdir(join(work, decodedName))).toEqual(['0.png']);

          // 啟動整理可提早清理孤檔。已提交的原檔仍留到期限。
          const earlyBusy = fault === 'EBUSY' && !startsClosed && object !== 'files';
          if ((!reopens && !earlyBusy) || object === 'files') now = expiresAt;
          const db =
            fault === 'SQLite' ? new DatabaseSync(join(root, 'staging.sqlite')) : undefined;
          if (db) db.exec('BEGIN IMMEDIATE');
          else {
            const area = object === 'files' ? 'files' : isDecoded ? 'decoded' : 'work';
            await writeFile(command, `${fault === 'EBUSY' ? 'busy' : 'exit'}-r5:${area}`);
          }
          try {
            if (reopens) {
              release();
              if (startsWithPermit) {
                // /run 的許可可跨 API 重新啟動。先查啟動整理結果，再呼叫 sweep。
                service = await start([user, other]);
                expect(retainedRows()).toMatchObject({
                  incoming: upload ? 1 : 0,
                  files:
                    object === '預覽解碼' || (object === 'files' && fault === 'SQLite') ? 1 : 0,
                });
                if (decodedName) {
                  const dirs = await readdir(work);
                  if (fault === '中斷') expect(dirs).not.toContain(decodedName);
                  else expect(dirs).toContain(decodedName);
                }
              } else await service.allows(other);
            }
            // 開放時由請求取消或清理排程處理。關閉時只有維護排程處理。
            const action =
              !startsClosed && upload && (object === 'work' || object === 'incoming')
                ? service.discard(upload.fileId)
                : service.sweep();
            if (fault === '中斷' && reopens) {
              // 重新放行時已觸發退出，後續排程在停用狀態直接返回。
              await action;
            } else if (fault === '中斷' || (fault === 'SQLite' && !reopens)) {
              await expect(action).rejects.toMatchObject({
                errorCode: 'IMPORT_STORAGE_UNAVAILABLE',
              });
            } else if (fault === 'SQLite') {
              // 放行因鎖定失敗後，維護可能無工作可做，也可能在到期清理時再遇鎖。
              await action.catch((error: unknown) => {
                expect(error).toMatchObject({ errorCode: 'IMPORT_STORAGE_UNAVAILABLE' });
              });
            } else await action;
            if (upload) expect(incomingDeadline()).toBe(expiresAt);
            if (fault === '中斷') {
              expect(await readdir(work)).toEqual([]);
              await expect(batch(other)).rejects.toMatchObject({ errorCode: 'IMPORT_NOT_OPEN' });
            } else if (fault === 'EBUSY' && now < expiresAt) {
              await expect(batch(other)).resolves.toHaveProperty('scope');
            } else if (fault === 'SQLite' && !startsClosed) {
              // SQLite 的寫入鎖會擋建立批次。解鎖後須能直接恢復寫入。
              await expect(batch(other)).rejects.toMatchObject({
                errorCode: 'IMPORT_STORAGE_UNAVAILABLE',
              });
            } else
              await expect(batch(other)).rejects.toMatchObject({ errorCode: 'IMPORT_NOT_OPEN' });
            if (fault === 'EBUSY') {
              now = expiresAt;
              await service.sweep();
              await expect(batch(other)).rejects.toMatchObject({ errorCode: 'IMPORT_NOT_OPEN' });
              if (object === 'files') {
                expect(await readdir(work)).toEqual([
                  expect.stringMatching(`^retired-${expiresAt}-`),
                ]);
              }
            }
          } finally {
            if (db) db.close();
            else await rm(command);
          }

          now = expiresAt;
          const expectClean = async () => {
            expect(await readdir(work)).toEqual([]);
            expect(await readdir(files)).toEqual([]);
            expect(retainedRows()).toEqual({ incoming: 0, files: 0, expiredBatches: 0 });
          };
          if (fault === '中斷') service = await start([user, other]);
          if (fault === '中斷') await expectClean();
          await service.sweep();
          await expectClean();
          if (!startsClosed || reopens) await expect(batch(other)).resolves.toHaveProperty('scope');
          else {
            // 維護期間原本就不開放。用故障解除後可以重新放行證明服務沒有永久停用。
            await expect(batch(other)).rejects.toMatchObject({ errorCode: 'IMPORT_NOT_OPEN' });
            release();
            // HTTP 入口會先核對是否可用，並在有新許可時完成放行。
            await service.allows(other);
            await expect(batch(other)).resolves.toHaveProperty('scope');
          }
        },
        20_000,
      );
    }
  });

  it.each(['撤銷', '更換工作目錄'])('R4fix1 上傳檔屬性核對期間%s，讀取次數為 0', async (change) => {
    initializeGenerationMarker({ root, generation });
    release();
    const service = await start([user]);
    const { scope, version } = await batch();
    const file = await service.receive(scope, csv());
    const status = await disk.lstat(join(root, 'work', file.fileId));
    jest.spyOn(disk, 'lstat').mockImplementationOnce(async () => {
      if (change === '撤銷') revoke();
      else {
        await rename(join(root, 'work'), join(root, 'work-old'));
        await mkdir(join(root, 'work'));
      }
      return status;
    });
    const read = jest.spyOn(disk, 'readFile');
    const outcome = await service
      .upload(scope, version, 'CSV', file, randomUUID())
      .catch((error: unknown) => error);
    expect(read).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ errorCode: 'IMPORT_NOT_OPEN' });
  });

  it.each(['建立空批次', '到期清除', '維護清除'])(
    'R4fix2 剩 4 MiB 且已有 8 MiB 原檔可%s',
    async (operation) => {
      initializeGenerationMarker({ root, generation });
      const { command } = injectWorkerIo();
      release();
      const service = await start([user]);
      const { scope, version } = await batch();
      const content = Buffer.alloc(8 * 1024 * 1024, 65);
      content.write('name,amount\n');
      const file = await service.receive(scope, Readable.from([content]));
      await service.upload(scope, version, 'CSV', file, randomUUID());
      await service.discard(file.fileId);
      if (operation === '維護清除') {
        now += 60_000;
        await service.receive(scope, csv());
        revoke();
        const maintenance = await start([user]);
        await writeFile(command, 'space-4');
        now += DAY - 60_000;
        await maintenance.sweep();
        expect(await readdir(join(root, 'files'))).toEqual([]);
        expect(await readdir(join(root, 'work'))).toHaveLength(1);
        expect(reservations()).toEqual({ count: 1 });
        return;
      }
      await writeFile(command, 'space-4');
      if (operation === '到期清除') {
        now += DAY;
        await service.sweep();
        expect(await readdir(join(root, 'files'))).toEqual([]);
      } else await expect(batch()).resolves.toHaveProperty('scope');
      expect(await service.allows(user)).toBe(true);
    },
  );

  it('R4fix2 只保留尚未寫入的上傳空間，真正不足仍停用', async () => {
    initializeGenerationMarker({ root, generation });
    const { command } = injectWorkerIo();
    release();
    const service = await start([user]);
    const { scope } = await batch();
    const stream = new PassThrough();
    const upload = service.receive(scope, stream).catch((error: unknown) => error);
    const work = join(root, 'work');
    const written = 12 * 1024 * 1024;
    stream.write(Buffer.alloc(written));
    try {
      let received = 0;
      for (let attempt = 0; attempt < 100 && received < written; attempt++) {
        const [name] = await readdir(work);
        if (name) received = (await disk.stat(join(work, name))).size;
        if (received < written) await wait(10);
      }
      expect(received).toBe(written);
      await writeFile(command, 'space-6');
      await expect(batch()).resolves.toHaveProperty('scope');
      await writeFile(command, 'space-2');
      await expect(batch()).rejects.toMatchObject({ errorCode: 'IMPORT_STORAGE_UNAVAILABLE' });
      expect(await service.allows(user)).toBe(false);
    } finally {
      stream.destroy();
      await upload;
    }
  });

  it.each(['清理', '重新放行', '排程'])(
    'R4fix3 %s遇暫時鎖定後可恢復',
    async (operation) => {
      initializeGenerationMarker({ root, generation });
      const reopening = operation === '重新放行';
      if (!reopening) release();
      const service = await start([user]);
      const scheduled = operation === '排程' ? jest.spyOn(service, 'sweep') : undefined;
      if (!reopening) {
        await batch();
        now += DAY;
      } else release();
      const db = new DatabaseSync(join(root, 'staging.sqlite'));
      try {
        db.exec('BEGIN IMMEDIATE');
        if (operation === '排程') {
          const schedule = service as unknown as { schedule(): void };
          schedule.schedule();
          for (let attempt = 0; attempt < 300 && !scheduled!.mock.results.length; attempt++)
            await wait(10);
          await expect(scheduled!.mock.results[0]?.value).rejects.toMatchObject({
            errorCode: 'IMPORT_STORAGE_UNAVAILABLE',
          });
        } else if (reopening) expect(await service.allows(user)).toBe(false);
        else
          await expect(service.sweep()).rejects.toMatchObject({
            errorCode: 'IMPORT_STORAGE_UNAVAILABLE',
          });
      } finally {
        db.close();
      }
      expect(await service.allows(user)).toBe(true);
      if (scheduled) {
        for (let attempt = 0; attempt < 300 && scheduled.mock.results.length < 2; attempt++)
          await wait(10);
        await expect(scheduled.mock.results[1]?.value).resolves.toBeUndefined();
      } else await expect(service.sweep()).resolves.toBeUndefined();
      const check = new DatabaseSync(join(root, 'staging.sqlite'), { readOnly: true });
      try {
        expect(check.prepare('SELECT count(*) AS count FROM batches').get()).toEqual({ count: 0 });
      } finally {
        check.close();
      }
    },
    15_000,
  );

  it.each(['unlink-error', 'unlink-exit'])('R4fix4 %s 後保留接收時間並如期清除', async (fault) => {
    initializeGenerationMarker({ root, generation });
    const service = await start();
    const { scope } = await batch();
    const file = await service.receive(scope, csv());
    await service.onModuleDestroy();
    const work = join(root, 'work', file.fileId);
    const path = fault === 'unlink-exit' ? join(root, 'files', file.fileId) : work;
    if (path !== work) await rename(work, path);
    now += DAY - 60_000;
    await utimes(path, new Date(now), new Date(now));
    const { command } = injectWorkerIo();
    const opening = await start([user]);
    await writeFile(command, fault);
    release();
    expect(await opening.allows(user)).toBe(false);
    revoke();
    expect(reservations()).toEqual({ count: 1 });
    await rm(command);
    const maintenance = await start([user]);
    now += 60_000;
    await maintenance.sweep();
    expect(reservations()).toEqual({ count: 0 });
    expect(await readdir(join(root, 'work'))).toEqual([]);
    expect(await readdir(join(root, 'files'))).toEqual([]);
    const check = new DatabaseSync(join(root, 'staging.sqlite'), { readOnly: true });
    try {
      expect(check.prepare('SELECT count(*) AS count FROM batches').get()).toEqual({ count: 0 });
    } finally {
      check.close();
    }
  });

  it('R4fix4 工作檔由請求先清除時，重新放行仍完成', async () => {
    initializeGenerationMarker({ root, generation });
    const service = await start();
    const { scope } = await batch();
    await service.receive(scope, csv());
    await service.onModuleDestroy();
    const { command } = injectWorkerIo();
    const opening = await start([user]);
    await writeFile(command, 'unlink-absent');
    release();
    expect(await opening.allows(user)).toBe(true);
    expect(reservations()).toEqual({ count: 0 });
    expect(await readdir(join(root, 'work'))).toEqual([]);
  });

  it('R4fix5 撤銷先中止並等候預覽解碼，才重新整理', async () => {
    initializeGenerationMarker({ root, generation });
    release();
    const service = await start([user]);
    let markAborted!: () => void;
    const aborted = new Promise<void>((resolve) => {
      markAborted = resolve;
    });
    let finish!: () => void;
    const hold = new Promise<undefined>((resolve) => {
      finish = () => resolve(undefined);
    });
    jest
      .spyOn(decoder, 'decodeImportFile')
      .mockImplementationOnce((_input, _time, _root, _proof, signal) => {
        signal?.addEventListener('abort', markAborted, { once: true });
        return hold;
      });
    const preview = service.decodePreview(Buffer.from('虛構文件'), now + DAY);
    revoke();
    release();
    const reopen = service.allows(user);
    try {
      expect(await Promise.race([aborted.then(() => 'aborted'), reopen.then(() => 'open')])).toBe(
        'aborted',
      );
      let ready = false;
      void reopen.then(() => {
        ready = true;
      });
      await wait(10);
      expect(ready).toBe(false);
    } finally {
      finish();
      await preview.catch(() => undefined);
    }
    expect(await reopen).toBe(true);
  });

  it('R4fix5 預覽頁面屬性核對期間撤銷，讀取次數為 0', async () => {
    initializeGenerationMarker({ root, generation });
    release();
    const service = await start([user]);
    const stat = disk.lstat;
    jest.spyOn(disk, 'lstat').mockImplementation(async (path) => {
      const value = await stat(path);
      if (String(path).endsWith('0.png')) revoke();
      return value;
    });
    const read = jest.spyOn(disk, 'readFile');
    await expect(service.decodePreview(makePdf([{}]), now + DAY)).rejects.toMatchObject({
      errorCode: 'IMPORT_NOT_OPEN',
    });
    expect(read).not.toHaveBeenCalled();
    expect(await readdir(join(root, 'work'))).toEqual([]);
  });

  it('R3修正2 開放前整理遇到撤銷就停止讀取其餘原檔並回滾', async () => {
    initializeGenerationMarker({ root, generation });
    await start();
    await queue();
    await queue();
    const files = join(root, 'files');
    const names = await readdir(files);
    for (const name of names) {
      const path = join(files, name);
      await writeFile(path, Buffer.alloc((await readFile(path)).length, 65));
    }
    const { command, reads } = injectWorkerIo();
    const service = await start([user]);
    expect(await service.allows(user)).toBe(false);
    const orphan = randomUUID();
    await writeFile(join(root, 'work', orphan), '未到期的孤檔');
    await writeFile(command, 'revoke');
    release();
    expect(await service.allows(user)).toBe(false);
    expect(await readFile(reads, 'utf8')).toBe('read\n');
    expect(await readdir(files)).toEqual(names);
    expect(await readdir(join(root, 'work'))).toEqual([orphan]);
  });

  it.each(['EIO', 'full'])('R3修正3 暫存執行緒遇到 %s 會停用', async (fault) => {
    initializeGenerationMarker({ root, generation });
    const { command } = injectWorkerIo();
    release();
    const service = await start([user]);
    const job = await service.claim(await queue());
    await writeFile(command, fault);
    const outcome = fault === 'full' ? batch() : service.readOriginal(job);
    await expect(outcome).rejects.toMatchObject({ errorCode: 'IMPORT_STORAGE_UNAVAILABLE' });
    expect(await service.allows(user)).toBe(false);
  });

  it.each(['工作檔讀取', '解碼目錄建立'])('R3修正3 %s失敗會停用', async (fault) => {
    initializeGenerationMarker({ root, generation });
    release();
    const service = await start([user]);
    const { scope, version } = await batch();
    const file = await service.receive(scope, Readable.from(['%PDF-測試檔']));
    const error = Object.assign(new Error('測試本機儲存故障'), {
      code: fault === '工作檔讀取' ? 'EIO' : 'ENOSPC',
    });
    if (fault === '工作檔讀取') jest.spyOn(disk, 'readFile').mockRejectedValueOnce(error);
    else jest.spyOn(disk, 'mkdtemp').mockRejectedValueOnce(error);
    await expect(service.upload(scope, version, 'PDF', file, randomUUID())).rejects.toMatchObject({
      errorCode: 'IMPORT_STORAGE_UNAVAILABLE',
    });
    expect(await service.allows(user)).toBe(false);
  });

  it('R3修正3 解碼程序無法寫入頁面時會停用', async () => {
    initializeGenerationMarker({ root, generation });
    release();
    const service = await start([user]);
    const { scope, version } = await batch();
    const file = await service.receive(scope, Readable.from([makePdf([{}])]));
    const decode = join(root, 'work', 'ledger-import-Bb1234');
    await mkdir(decode);
    await writeFile(join(decode, '0.png'), '既有檔案使寫入失敗');
    jest.spyOn(disk, 'mkdtemp').mockResolvedValueOnce(decode);
    await expect(service.upload(scope, version, 'PDF', file, randomUUID())).rejects.toMatchObject({
      errorCode: 'IMPORT_STORAGE_UNAVAILABLE',
    });
    expect(await service.allows(user)).toBe(false);
  });

  it.each(['單人配額', '總量預算'])('R3修正3 %s不足只拒絕該次操作', async (limit) => {
    initializeGenerationMarker({ root, generation });
    release();
    const mib = 1024 * 1024;
    const service = await start([user], generation, {
      batch: 128 * mib,
      uploader: (limit === '單人配額' ? 16 : 128) * mib,
      total: (limit === '總量預算' ? 8 : 256) * mib,
    });
    const { scope } = await batch();
    const held = limit === '單人配額' ? await service.receive(scope, csv()) : undefined;
    try {
      await expect(service.receive(scope, csv())).rejects.toMatchObject({
        errorCode: 'IMPORT_CAPACITY',
      });
      expect(await service.allows(user)).toBe(true);
    } finally {
      if (held) await service.discard(held.fileId);
    }
  });

  it.each(['無效文件', '可補件', '期限已到'])(
    'R3修正3 %s維持原判定且匯入可用',
    async (scenario) => {
      initializeGenerationMarker({ root, generation });
      release();
      const service = await start([user]);
      if (scenario === '無效文件') {
        const { scope, version } = await batch();
        const file = await service.receive(scope, Readable.from(['%PDF-截斷的文件']));
        await expect(
          service.upload(scope, version, 'PDF', file, randomUUID()),
        ).rejects.toMatchObject({
          errorCode: 'VALIDATION_FAILED',
        });
        await service.discard(file.fileId);
      } else {
        const scope = await queue();
        if (scenario === '可補件') {
          const [file] = await readdir(join(root, 'files'));
          await rm(join(root, 'files', file!));
        } else now += DAY;
        await expect(service.readPreviewOriginal(scope, 1)).rejects.toMatchObject({
          errorCode: 'IMPORT_DOCUMENT_REQUIRED',
        });
      }
      expect(await service.allows(user)).toBe(true);
    },
  );

  it.each(['毫無結構', '版本不符', '變體不符'])(
    'R3修正6 識別值%s時拒絕標記與許可',
    async (scenario) => {
      initializeGenerationMarker({ root, generation });
      const id =
        scenario === '毫無結構'
          ? '-'.repeat(36)
          : scenario === '版本不符'
            ? '00000000-0000-1000-8000-000000000000'
            : '00000000-0000-4000-7000-000000000000';
      const identity = readStagingDisk({ root, generation }, mount);
      release();
      await writeFile(join(directory, 'permit'), JSON.stringify({ ...identity, releaseId: id }));
      const permitted = hasImportPermit(identity, permit());
      await writeFile(join(root, 'generation'), JSON.stringify({ ...identity, id }));
      expect(() => readStagingDisk({ root, generation }, mount)).toThrow(
        'IMPORT_GENERATION_INVALID',
      );
      expect(permitted).toBe(false);
    },
  );

  it.each(['標記識別值', '新世代', '識別表不存在', '識別紀錄不存在'])(
    'R1 [%s] 不符時舊暫存保持原樣',
    async (change) => {
      initializeGenerationMarker({ root, generation });
      await start();
      await queue();
      await staging!.onModuleDestroy();
      const path = join(root, 'staging.sqlite');
      const markerPath = join(root, 'generation');
      const marker = readStagingDisk({ root, generation }, mount);
      const value = change === '新世代' ? 'new-generation' : generation;
      if (change === '標記識別值' || change === '新世代') {
        await writeFile(
          markerPath,
          JSON.stringify({ ...marker, generation: value, id: randomUUID() }),
        );
      } else {
        const db = new DatabaseSync(path);
        try {
          if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'staging_identity'").get()) {
            db.exec(
              change === '識別表不存在'
                ? 'DROP TABLE staging_identity'
                : 'DELETE FROM staging_identity',
            );
          }
        } finally {
          db.close();
        }
      }
      const files = join(root, 'files');
      const originals = await readdir(files);
      const before = await readFile(path);
      const original = await readFile(join(files, originals[0]!));
      release(value);
      const closed = await start([user], value);
      expect(await closed.allows(user)).toBe(false);
      expect(await readFile(path)).toEqual(before);
      expect(await readdir(files)).toEqual(originals);
      expect(await readFile(join(files, originals[0]!))).toEqual(original);
    },
  );

  it.each(['work', 'files'])('R2 [%s] 換成連結後停用且保留外部檔案', async (area) => {
    initializeGenerationMarker({ root, generation });
    const service = await start([user]);
    const outside = join(temp, 'outside');
    await mkdir(outside);
    const file = join(outside, randomUUID());
    await writeFile(file, 'outside');
    await utimes(file, new Date(now - DAY), new Date(now - DAY));
    await rename(join(root, area), join(root, `${area}-old`));
    await symlink(outside, join(root, area), 'junction');
    await expect(service.sweep()).rejects.toMatchObject({
      errorCode: 'IMPORT_STORAGE_UNAVAILABLE',
    });
    release();
    expect(await service.allows(user)).toBe(false);
    expect(await readFile(file, 'utf8')).toBe('outside');
  });

  it('R2 離線工作目錄換成另一個實體目錄後拒絕寫入', async () => {
    initializeGenerationMarker({ root, generation });
    const service = await start();
    const { scope } = await batch();
    await rename(join(root, 'work'), join(root, 'work-old'));
    await mkdir(join(root, 'work'));
    await expect(service.receive(scope, csv())).rejects.toMatchObject({
      errorCode: 'IMPORT_STORAGE_UNAVAILABLE',
    });
    expect(await readdir(join(root, 'work'))).toEqual([]);
  });

  it('R2 維護只刪除連結、空目錄和已知解碼檔', async () => {
    initializeGenerationMarker({ root, generation });
    const service = await start([user]);
    const work = join(root, 'work');
    const unknown = join(work, 'unknown');
    const empty = join(work, 'empty');
    const decoded = join(work, 'ledger-import-Ab1234');
    await mkdir(unknown);
    await mkdir(empty);
    await mkdir(decoded);
    await writeFile(join(unknown, 'file.txt'), 'keep');
    await writeFile(join(decoded, '1.png'), 'remove');
    await symlink(unknown, join(work, 'link'), 'junction');
    now += DAY + 5000;
    await service.sweep();
    expect(await readdir(work)).toEqual(['unknown']);
    expect(await readFile(join(unknown, 'file.txt'), 'utf8')).toBe('keep');
  });

  it('R3 名單外的舊工作不領件，名單內的下一件與重新加入後的舊工作可處理', async () => {
    initializeGenerationMarker({ root, generation });
    await start();
    const first = await queue(randomUUID());
    now += 100;
    const second = await queue();
    release();
    const service = await start([user]);
    expect(await service.allows(user)).toBe(true);
    await expect(service.claim(first)).rejects.toMatchObject({ errorCode: 'IMPORT_NOT_OPEN' });
    const read = jest.spyOn(service, 'readOriginal');
    await expect(service.drain(() => [{ page: 1, rows: [] }])).resolves.toBe(1);
    expect(read.mock.calls.map(([job]) => job.documentId)).toEqual([second.documentId]);
    const reopened = await start([user, first.uploaderId]);
    expect(await reopened.allows(first.uploaderId)).toBe(true);
    const resume = jest.spyOn(reopened, 'readOriginal');
    await expect(reopened.drain(() => [{ page: 1, rows: [] }])).resolves.toBe(1);
    expect(resume.mock.calls.map(([job]) => job.documentId)).toEqual([first.documentId]);
  });

  it('R4 撤銷並立即放行後，原工作不能讀原檔或發布', async () => {
    initializeGenerationMarker({ root, generation });
    release();
    const service = await start([user]);
    const job = await service.claim(await queue());
    revoke();
    release();
    await expect(service.readOriginal(job)).rejects.toMatchObject({ errorCode: 'IMPORT_NOT_OPEN' });
    await expect(service.publishPage(job, { page: 1, rows: [] })).rejects.toMatchObject({
      errorCode: 'IMPORT_NOT_OPEN',
    });
    expect(await service.allows(user)).toBe(true);
  });

  it('R5 撤銷時仍在預留的上傳釋放容量且不建立工作檔', async () => {
    initializeGenerationMarker({ root, generation });
    release();
    const service = await start([user]);
    const { scope } = await batch();
    const worker = service as unknown as {
      send: (operation: Operation, permitId?: string) => Promise<unknown>;
    };
    const send = worker.send.bind(worker);
    jest.spyOn(worker, 'send').mockImplementation(async (operation, permitId) => {
      const result = await send(operation, permitId);
      if (operation.operation === 'reserveUpload') {
        revoke();
        release();
      }
      return result;
    });
    await expect(service.receive(scope, csv())).rejects.toMatchObject({
      errorCode: 'IMPORT_NOT_OPEN',
    });
    expect(await readdir(join(root, 'work'))).toEqual([]);
    const db = new DatabaseSync(join(root, 'staging.sqlite'), { readOnly: true });
    try {
      expect(db.prepare('SELECT count(*) AS count FROM incoming').get()).toEqual({ count: 0 });
    } finally {
      db.close();
    }
  });

  it('R5 維護清除到期上傳，1 秒內最多觸發 2 次', async () => {
    initializeGenerationMarker({ root, generation });
    release();
    const service = await start([user]);
    const { scope } = await batch();
    const stream = new PassThrough();
    const upload = service.receive(scope, stream).catch((error: unknown) => error);
    stream.write('name,amount\n');
    let releaseCleanup!: () => void;
    const pending = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    const discard = service.discard.bind(service);
    jest.spyOn(service, 'discard').mockImplementation(async (fileId) => {
      await pending;
      await discard(fileId);
    });
    let cleaning: Promise<void> | undefined;
    try {
      for (let retry = 0; retry < 50 && !(await readdir(join(root, 'work'))).length; retry++)
        await wait(10);
      expect(await readdir(join(root, 'work'))).toHaveLength(1);
      revoke();
      const sweep = jest.spyOn(service, 'sweep');
      now += DAY;
      cleaning = service.sweep();
      await wait(950);
      expect(sweep.mock.calls.length).toBeLessThanOrEqual(2);
      releaseCleanup();
      await cleaning;
      expect(await readdir(join(root, 'work'))).toEqual([]);
    } finally {
      releaseCleanup();
      stream.end();
      await cleaning;
      await upload;
    }
  });

  it('R7 中斷在搬至 files 後，兩區都按接收時間清除', async () => {
    initializeGenerationMarker({ root, generation });
    const service = await start();
    const { scope } = await batch();
    const work = await service.receive(scope, csv());
    const moved = await service.receive(scope, csv());
    await service.onModuleDestroy();
    await rename(join(root, 'work', moved.fileId), join(root, 'files', moved.fileId));
    now += DAY - 60_000;
    for (const [area, file] of [
      ['work', work],
      ['files', moved],
    ] as const) {
      await utimes(join(root, area, file.fileId), new Date(now), new Date(now));
    }
    const maintenance = await start([user]);
    expect(await readdir(join(root, 'work'))).toEqual([work.fileId]);
    expect(await readdir(join(root, 'files'))).toEqual([moved.fileId]);
    now += 60_000;
    await maintenance.sweep();
    expect(await readdir(join(root, 'work'))).toEqual([]);
    expect(await readdir(join(root, 'files'))).toEqual([]);
    const db = new DatabaseSync(join(root, 'staging.sqlite'), { readOnly: true });
    try {
      expect(db.prepare('SELECT count(*) AS count FROM incoming').get()).toEqual({ count: 0 });
    } finally {
      db.close();
    }
  });

  it.each([
    ['提前關閉', undefined],
    ['來源錯誤', new Error('來源中斷')],
    [
      'ECONNRESET',
      Object.assign(new Error('來源連線中斷'), { code: 'ECONNRESET', syscall: 'read' }),
    ],
  ])('R2upload 來源 %s 後仍可上傳', async (_label, error) => {
    initializeGenerationMarker({ root, generation });
    release();
    const service = await start([user]);
    const target = await batch();
    const stream = new PassThrough();
    const work = join(root, 'work');
    const failure = expect(service.receive(target.scope, stream)).rejects.toMatchObject({
      errorCode: 'IMPORT_STORAGE_UNAVAILABLE',
    });
    stream.write('name,amount\n');
    try {
      for (let attempt = 0; attempt < 100 && !(await readdir(work)).length; attempt++)
        await wait(10);
      expect(await readdir(work)).toHaveLength(1);
    } finally {
      stream.destroy(error);
      await failure;
    }
    await expectUploadRecovered(service, target);
  });

  it.each(['關閉', '錯誤', '提前結束'])('R2upload 預留期間來源%s後仍可上傳', async (ending) => {
    initializeGenerationMarker({ root, generation });
    release();
    const service = await start([user]);
    const target = await batch();
    const stream = new PassThrough();
    let signalReserved!: () => void;
    let releaseReservation!: () => void;
    const reserved = new Promise<void>((resolve) => {
      signalReserved = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      releaseReservation = resolve;
    });
    const worker = service as unknown as {
      send: (operation: Operation, permitId?: string) => Promise<unknown>;
    };
    const send = worker.send.bind(worker);
    const paused = jest.spyOn(worker, 'send').mockImplementation(async (operation, permitId) => {
      const result = await send(operation, permitId);
      if (operation.operation === 'reserveUpload') {
        signalReserved();
        await resume;
      }
      return result;
    });
    const receiving = service.receive(target.scope, stream);
    const result = receiving.catch((error: unknown) => error);
    try {
      await reserved;
      expect(reservations()).toEqual({ count: 1 });
      if (ending === '提前結束') {
        stream.resume();
        stream.end();
      } else {
        stream.destroy(ending === '錯誤' ? new Error('預留中斷線') : undefined);
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      paused.mockRestore();
      releaseReservation();
      await result;
    }
    await expect(receiving).rejects.toMatchObject({ errorCode: 'IMPORT_STORAGE_UNAVAILABLE' });
    await expectUploadRecovered(service, target);
  });

  it('R2upload 工作檔寫入失敗仍停用匯入', async () => {
    initializeGenerationMarker({ root, generation });
    release();
    const service = await start([user]);
    const { scope } = await batch();
    jest.spyOn(fs, 'write').mockImplementationOnce((...args) => {
      const callback = args.at(-1);
      if (typeof callback !== 'function') throw new Error('測試必須使用非同步寫入');
      const error = Object.assign(new Error('測試磁碟已滿'), { code: 'ENOSPC', syscall: 'write' });
      queueMicrotask(() => callback(error, 0, args[1]));
    });
    await expect(service.receive(scope, csv())).rejects.toMatchObject({
      errorCode: 'IMPORT_STORAGE_UNAVAILABLE',
    });
    expect(await service.allows(user)).toBe(false);
    expect(await readdir(join(root, 'work'))).toEqual([]);
    expect(reservations()).toEqual({ count: 0 });
  });

  it('初始化拒絕一般目錄、非空磁碟及已建立的磁碟', async () => {
    expect(() => initializeMountedStaging({ root, generation })).toThrow('IMPORT_DISK_INVALID');
    expect(await readdir(root)).toEqual([]);
    await writeFile(join(root, 'other'), 'unchanged');
    expect(() => initializeMountedStaging({ root, generation }, mount)).toThrow(
      'IMPORT_STAGING_INIT_REFUSED',
    );
    expect(await readdir(root)).toEqual(['other']);
    expect(await readFile(join(root, 'other'), 'utf8')).toBe('unchanged');
    await rm(join(root, 'other'));
    await mkdir(join(root, 'lost+found'));
    initializeMountedStaging({ root, generation }, mount);
    expect(await readdir(root)).toEqual(['generation', 'lost+found']);
    const before = await readFile(join(root, 'generation'));
    expect(() => initializeMountedStaging({ root, generation }, mount)).toThrow(
      'IMPORT_STAGING_INIT_REFUSED',
    );
    expect(await readFile(join(root, 'generation'))).toEqual(before);
    expect(readStagingDisk({ root, generation }, mount).createdAt).toBeGreaterThan(0);
    expect(await readdir(temp)).toEqual(['disk']);
  });

  it('沒有明確確認、沒有掛載、世代不符或不是管理者時都不寫許可', async () => {
    initializeGenerationMarker({ root, generation });
    const disk = { root, generation };
    const options = { directory, owner, uid: owner, mount, windowsTestMode: true };
    expect(() => manageImportPermit([], disk, options)).toThrow();
    expect(() =>
      manageImportPermit([IMPORT_RELEASE_CONFIRMATION], disk, {
        ...options,
        mount: () => {
          throw new Error('未掛載');
        },
      }),
    ).toThrow();
    expect(() =>
      manageImportPermit([IMPORT_RELEASE_CONFIRMATION], { root, generation: 'wrong' }, options),
    ).toThrow();
    expect(() =>
      manageImportPermit([IMPORT_RELEASE_CONFIRMATION], disk, { ...options, uid: owner + 1 }),
    ).toThrow();
    expect(await readdir(temp)).toEqual(['disk']);
  });

  it('只接受正確擁有者、磁碟及世代的完整許可', async () => {
    initializeGenerationMarker({ root, generation });
    const disk = { root, generation };
    const options = { directory, owner, uid: owner, mount, windowsTestMode: true };
    const identity = readStagingDisk(disk, mount);
    manageImportPermit([IMPORT_RELEASE_CONFIRMATION], disk, options);
    expect(hasImportPermit(identity, options)).toBe(true);
    expect(hasImportPermit({ ...identity, generation: 'previous' }, options)).toBe(false);
    expect(hasImportPermit({ ...identity, device: 'other-disk' }, options)).toBe(false);
    expect(hasImportPermit(identity, { ...options, owner: owner + 1 })).toBe(false);
    await writeFile(join(directory, 'permit'), '{"device":');
    expect(hasImportPermit(identity, options)).toBe(false);
    manageImportPermit(['--revoke'], undefined, options);
    expect(await readdir(directory)).toEqual([]);
  });

  it('維護模式只依保留期限清除，放行時才補做開放前清理', async () => {
    let now = Date.UTC(2026, 11, 23);
    const userId = randomUUID();
    const ledgerId = randomUUID();
    const clock = () => now;
    const prisma = {
      ledgerMember: { findUnique: () => ({ role: 'OWNER' }) },
      ledger: { findUnique: () => ({ archivedAt: null }) },
    } as unknown as PrismaService;
    initializeGenerationMarker({ root, generation }, now);
    staging = new ImportStagingService({ root, generation, clock }, prisma);
    await staging.onModuleInit();
    const ownerScope = { ledgerId, uploaderId: userId };
    const { id: batchId, version } = (await staging.mutate(
      { action: 'create', scope: ownerScope },
      randomUUID(),
    )) as { id: string; version: number };
    const scope = { ...ownerScope, batchId };
    const original = 'name,amount\nitem,100';
    const expired = await staging.receive(scope, Readable.from([original]));
    const first = (await staging.upload(scope, version, 'CSV', expired, randomUUID())) as {
      version: number;
    };
    now += 2 * 60_000;
    const retained = await staging.receive(scope, Readable.from([original]));
    const { documentId } = (await staging.upload(
      scope,
      first.version,
      'CSV',
      retained,
      randomUUID(),
    )) as { documentId: string };
    await staging.claim({ ...scope, documentId });
    await staging.onModuleDestroy();

    const unrecorded = join(root, 'work', randomUUID());
    const leftover = join(root, 'work', 'ledger-import-Ab1234');
    await mkdir(leftover);
    await writeFile(join(leftover, '1.png'), 'leftover');
    await writeFile(unrecorded, 'interrupted');
    const orphanTime = new Date(now - 60_000);
    await utimes(leftover, orphanTime, orphanTime);
    await utimes(unrecorded, orphanTime, orphanTime);
    const remainingPath = join(root, 'files', retained.fileId);
    const before = await readFile(remainingPath);
    now += DAY - 2 * 60_000;
    const opts = { directory, owner, uid: owner, mount, windowsTestMode: true };
    staging = new ImportStagingService(
      {
        root,
        generation,
        clock,
        policy: {
          disk: { root, generation },
          invalid: false,
          enabled: true,
          allowedUserIds: [userId],
          permit: opts,
          mount,
        },
      },
      prisma,
    );
    await staging.onModuleInit();
    expect(await staging.allows(userId)).toBe(false);
    const db = new DatabaseSync(join(root, 'staging.sqlite'), { readOnly: true });
    try {
      expect(
        db.prepare('SELECT status FROM documents WHERE documentId = ?').get(documentId),
      ).toEqual({
        status: 'PROCESSING',
      });
    } finally {
      db.close();
    }
    expect(await readdir(join(root, 'files'))).toEqual([retained.fileId]);
    expect(await readFile(remainingPath)).toEqual(before);
    expect(await readFile(unrecorded, 'utf8')).toBe('interrupted');
    expect(await readFile(join(leftover, '1.png'), 'utf8')).toBe('leftover');
    now += 60_000;
    await staging.sweep();
    expect(await readdir(join(root, 'work'))).toEqual([]);
    expect(await readFile(remainingPath)).toEqual(before);

    const young = join(root, 'work', randomUUID());
    await writeFile(young, 'young');
    await utimes(young, new Date(now), new Date(now));
    manageImportPermit([IMPORT_RELEASE_CONFIRMATION], { root, generation }, opts);
    expect(await Promise.all([staging.allows(userId), staging.allows(userId)])).toEqual([
      true,
      true,
    ]);
    expect(await readdir(join(root, 'work'))).toEqual([]);
    const { items } = (await staging.collection(scope, 'documents', { page: 1, limit: 20 })) as {
      items: unknown[];
    };
    expect(items).toContainEqual(expect.objectContaining({ documentId, status: 'QUEUED' }));
    manageImportPermit(['--revoke'], undefined, opts);
    expect(await staging.allows(userId)).toBe(false);
    expect(await readFile(remainingPath)).toEqual(before);
  });
});
