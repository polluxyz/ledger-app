/** 以真實暫存庫和離線替身驗收 T15b 的呼叫紀錄。 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import net, { createConnection, createServer, type Server, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { writeFile } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import { serveRecognizerConnection } from '../claude-cli/import-recognizer-service';
import { recognizerCredentialName } from '../claude-cli/import-recognizer-credential';
import * as wire from '../claude-cli/import-recognizer-wire';
import { encodeRecognizerFrame } from '../claude-cli/import-recognizer-wire';
import * as processes from '../claude-cli/cli-process';
import { openGrant } from '../claude-cli/upload-gate-client';
import { openProxy } from '../claude-cli/upload-gate-proxy';
import { createUploadGate } from '../claude-cli/upload-gate';
import { tableSuggestionUploadLimit } from '../claude-cli/upload-gate-budget';
import { DatabaseSync } from 'node:sqlite';
import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { validateEnv } from '../config/env.validation';
import type { PrismaService } from '../prisma/prisma.service';
import { manageImportPermit, IMPORT_RELEASE_CONFIRMATION } from './import-boot-permit';
import { decodeImportFile } from './import-decode';
import type { OfflineDocumentBatchRecognizer } from './import-document.service';
import { ImportDocumentReview, type StagedReviewDocument } from './import-document-review';
import { ImportIntakeModule, type ImportIntakeOptions } from './import-intake.module';
import { ImportPreview } from './import-preview';
import { IMPORT_INTAKE_OPTIONS, ImportIntakeService } from './import-intake.service';
import { ImportRecognizerClient } from './import-recognizer-client';
import { documentRecognition } from './import-recognition-format';
import { tableSuggestion } from './import-table-suggestion-format';
import { prepareRecognitionDocument } from './import-recognizer-delivery';
import { ImportRecognitionFailure, type ImportRecognitionFailureKind } from './import-recognition';
import { initializeMountedStaging } from './import-staging-disk';
import { ImportStagingService } from './import-staging.service';
import {
  DAY,
  type DocumentScope,
  type DraftValues,
  type ImportPage,
  type Operation,
  type SourceType,
} from './import-staging.types';
import type { ImportTableAssistTransport } from './import-table-assist';
import { makePdf } from './import-test-pdf.fixture-spec';
import { xlsxFixtureParts, xlsxRow, xlsxTexts, zipFixture } from './import-xlsx.fixture-spec';

// 每日頁數案例會實際處理 99 頁並重啟暫存庫，單獨跑就約 5 秒，須保留等候時間。
jest.setTimeout(30_000);

type BatchInput = Parameters<OfflineDocumentBatchRecognizer>[0];
type SuggestInput = Parameters<ImportTableAssistTransport['suggest']>[0];
const money = { currency: 'TWD', amountMinor: '-125' };
const realProcess = processes.runCliProcess;
/** 被卡住的步驟只由測試放行。上限低於退回扣頁的 5 秒期限，並容許忙碌的主機短暫停頓。 */
const releaseLimitMs = 4_000;

/** 直接呼叫正式工廠，確認兩個用途收到同一個用戶端。 */
describe('T15c 正式匯入組裝', () => {
  it('設定連線檔才注入辨識，且共用單一用戶端與每日頁數', () => {
    const provider = ImportIntakeModule.register({}).providers?.find(
      (entry) =>
        typeof entry === 'object' && 'provide' in entry && entry.provide === IMPORT_INTAKE_OPTIONS,
    );
    if (!provider || typeof provider !== 'object' || !('useFactory' in provider))
      throw new Error('FIXTURE_FACTORY');
    const factory = provider.useFactory as (config: ConfigService) => ImportIntakeOptions;
    const env = {
      DATABASE_URL: 'postgresql://fixture@localhost/fixture',
      JWT_SECRET: 'a'.repeat(32),
      IMPORT_DAILY_PAGE_LIMIT: '23',
    };
    const disabled = factory(new ConfigService(validateEnv(env)));
    expect(disabled.recognition).toBeUndefined();
    expect(disabled.tableSuggestion).toBeUndefined();
    const enabled = factory(
      new ConfigService(
        validateEnv({
          ...env,
          IMPORT_RECOGNIZER_SOCKET: join(tmpdir(), 'fixture.sock'),
        }),
      ),
    );
    expect(enabled.recognition?.recognizer).toBeInstanceOf(ImportRecognizerClient);
    expect(enabled.recognition?.recognizer).toBe(enabled.tableSuggestion?.recognizer);
    expect(enabled.recognition?.dailyPageLimit).toBe(23);
  });
});
const tableBytes = Buffer.from(
  'Day,Value,Note\n2026-12-22,-1.25,虛構明細\n2026-12-22,-2.50,虛構明細',
);
const tableMapping = JSON.stringify({
  status: 'MAPPING',
  mapping: {
    dates: { column: 1, format: 'ISO' },
    amount: { signed: 2, positive: 'CREDIT' },
    currency: { fixed: 'TWD' },
    numberFormat: { decimal: 'DOT', grouping: false },
  },
});

function answer({ pages }: BatchInput) {
  return pages.map(({ page }, index) => ({
    page,
    rows: [
      {
        ordinal: index + 1,
        reference: String(page),
        disposition: 'keep' as const,
        positions: [{ page, row: 1 }],
        ...money,
      },
    ],
    drafts: [{ rowOrdinals: [index + 1], date: '2026-12-22', issueCodes: [], ...money }],
  }));
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixturePdf(pages: number): Buffer {
  return makePdf(
    Array.from({ length: pages }, (_, index) => ({
      box: '0 0 48 32',
      paint: `1 0 0 rg ${(index % 8) * 5} ${Math.floor(index / 8) * 4} 4 4 re f`,
    })),
  );
}

/** 使用可控時鐘、實際放行檔與可撤銷的成員替身，不開網路服務。 */
describe('T15b 正式審核與每日頁數', () => {
  const initial = Date.UTC(2026, 11, 22, 15, 58);
  const owner = { uploaderId: randomUUID(), ledgerId: randomUUID() };
  const nextOwner = { uploaderId: randomUUID(), ledgerId: randomUUID() };
  const generation = 'recognition';
  const mount = () => ({ device: 'mock-disk', inode: '215' });
  let temp: string, root: string, now: number;
  let staging: ImportStagingService, review: ImportDocumentReview;
  let role: 'EDITOR' | 'VIEWER';
  let permit: {
    directory: string;
    owner: number;
    uid: number;
    mount: typeof mount;
    windowsTestMode: true;
  };
  let allowList: string[];
  let recognize: jest.Mock<ReturnType<OfflineDocumentBatchRecognizer>, [BatchInput]>;
  let suggest: jest.Mock<Promise<string>, [SuggestInput, AbortSignal]>;
  const clock = () => now;
  const database = {
    ledgerMember: {
      findUnique: () => ({ role, updatedAt: new Date(1), ledger: { archivedAt: null } }),
      findFirst: (
        query: Parameters<PrismaService['ledgerMember']['findFirst']>[0],
      ): Promise<{ userId: string } | null> =>
        Promise.resolve(
          query?.where?.userId === owner.uploaderId ? { userId: owner.uploaderId } : null,
        ),
    },
    ledger: { findUnique: () => ({ archivedAt: null }) },
    authSession: {
      findUnique: () => ({
        userId: owner.uploaderId,
        revokedAt: null as Date | null,
        expiresAt: new Date(now + DAY),
      }),
    },
  };
  const prisma = database as unknown as PrismaService;
  let fixturePng: Buffer;
  let stopRecognizer: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    fixturePng = await readFile(join(__dirname, 'fixtures', 'preview-files', 'transparent.png'));
  });

  /** 用量與重啟測試保留真實上傳及扣頁。預覽重製可使用固定的虛構像素。 */
  function useFixturePreview(count: number) {
    const width = fixturePng.readUInt32BE(16);
    const height = fixturePng.readUInt32BE(20);
    return jest.spyOn(staging, 'decodePreview').mockResolvedValue({
      pages: Array.from({ length: count }, (_, index) => ({
        index,
        width,
        height,
        png: fixturePng,
      })),
      peakRssKiB: 0,
    });
  }

  async function approveCopy(scope: DocumentScope) {
    const images = review['images'];
    const copy = await images.preview(scope, true);
    if (!copy) throw new Error('無法建立虛構副本');
    const pages = copy.pages.map((_, index) => index);
    expect(await images.confirm(scope, copy.version, pages, true)).toBe(true);
  }

  async function start(dailyPageLimit = 100) {
    staging = new ImportStagingService(
      {
        root,
        generation,
        clock,
        policy: {
          invalid: false,
          enabled: true,
          allowedUserIds: allowList,
          disk: { root, generation },
          permit,
          mount,
        },
      },
      prisma,
    );
    await staging.onModuleInit();
    review = new ImportDocumentReview(staging, prisma, {
      clock,
      recognize,
      dailyPageLimit,
      transport: { suggest },
      documentTurn: (_scope, run) => run(),
      accessVersion: () => Promise.resolve(role === 'EDITOR' ? 1 : undefined),
    });
  }

  async function restart(dailyPageLimit = 100) {
    review.close();
    await staging.onModuleDestroy();
    await start(dailyPageLimit);
  }

  beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), 'ledger-t15b-'));
    root = join(temp, 'disk');
    await mkdir(root);
    now = initial;
    role = 'EDITOR';
    allowList = [owner.uploaderId, nextOwner.uploaderId];
    const uid = lstatSync(temp).uid;
    permit = { directory: join(temp, 'run'), uid, owner: uid, mount, windowsTestMode: true };
    initializeMountedStaging({ root, generation }, mount);
    manageImportPermit([IMPORT_RELEASE_CONFIRMATION], { root, generation }, permit);
    recognize = jest.fn(answer);
    suggest = jest
      .fn<Promise<string>, [SuggestInput, AbortSignal]>()
      .mockResolvedValue(tableMapping);
    await start();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    review.close();
    await staging.onModuleDestroy();
    await stopRecognizer?.();
    stopRecognizer = undefined;
    await rm(temp, { recursive: true, force: true });
  });

  function useRecognizer(client?: ImportRecognizerClient, report?: (error: unknown) => void): void {
    review.close();
    review = new ImportDocumentReview(staging, prisma, {
      clock,
      recognizer: client,
      reportProviderError: report,
      documentTurn: (_scope, run) => run(),
      accessVersion: () => Promise.resolve(role === 'EDITOR' ? 1 : undefined),
    });
  }

  function authorized(sessionExpiresAt = now + DAY) {
    return Object.assign(() => Promise.resolve(true), { sessionExpiresAt });
  }

  function socketPath(name: string): string {
    return process.platform === 'win32' ? `\\\\.\\pipe\\t15c-${randomUUID()}` : join(temp, name);
  }

  function listen(server: Server, address: string | number): Promise<void> {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      if (typeof address === 'string') server.listen(address, resolve);
      else server.listen(address, '127.0.0.1', resolve);
    });
  }

  function closeServer(server: Server): Promise<void> {
    return new Promise((resolve) => server.close(() => resolve()));
  }

  async function scriptRecognizer(handle: (socket: Socket, call: number) => void) {
    let connections = 0;
    const peers = new Set<Socket>();
    const path = socketPath('recognizer');
    const server = createServer({ allowHalfOpen: true }, (socket) => {
      peers.add(socket);
      socket.on('error', () => socket.destroy());
      socket.on('close', () => peers.delete(socket));
      handle(socket, ++connections);
    });
    const close = async () => {
      for (const peer of peers) peer.destroy();
      await closeServer(server);
    };
    stopRecognizer = close;
    await listen(server, path);
    return { path, peers, close, connections: () => connections };
  }

  function scriptedClient(path: string) {
    const close = jest.fn();
    const grant = jest.fn((input: { limitBytes: number }) =>
      Promise.resolve({
        close,
        lost: new AbortController().signal,
        stats: () => Promise.resolve({ bytes: 1, limit: input.limitBytes, tripped: false }),
      }),
    );
    const client = new ImportRecognizerClient(path, grant);
    useRecognizer(client);
    return { client, grant, close };
  }

  // 替身只接受領件和一次送件。忙碌用關閉連線模擬 systemd 拒絕。
  function ready(socket: Socket, sent: (value: unknown) => void) {
    socket.once('data', () => {
      socket.write(encodeRecognizerFrame({ kind: 'READY' }));
      const frame = new wire.RecognizerFrame(wire.recognizerPngBytes * 2);
      socket.on('data', (chunk: Buffer) => {
        const message = frame.push(chunk);
        if (message) sent(message.value);
      });
    });
    socket.once('end', () => socket.end());
  }

  async function realRecognizer(mode: string) {
    const credential = join(temp, recognizerCredentialName);
    const marker = join(temp, 'model.ndjson');
    await writeFile(credential, 'fixture-only-token', { mode: 0o400 });
    jest.spyOn(processes, 'runCliProcess').mockImplementation((options) =>
      realProcess({
        ...options,
        args: [
          join(__dirname, '../claude-cli/fake-claude.cjs'),
          `wiring:${mode}`,
          marker,
          ...options.args,
        ],
      }),
    );

    const control = createServer({ allowHalfOpen: true });
    const data = createServer({ allowHalfOpen: true });
    const received: Buffer[] = [];
    const retryUpload = mode === 'retryTableUpload' || mode === 'retryImageUpload';
    const upstreamPeers = new Set<Socket>();
    const upstream = createServer({ allowHalfOpen: true }, (socket) => {
      const parts: Buffer[] = [];
      upstreamPeers.add(socket);
      socket.on('close', () => upstreamPeers.delete(socket));
      socket.on('data', (chunk: Buffer) => {
        parts.push(chunk);
        if (retryUpload && Buffer.concat(parts).subarray(-13).toString() === 'FIXTURE_END\r\n')
          socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n');
      });
      if (retryUpload) socket.on('close', () => received.push(Buffer.concat(parts)));
      socket.on('end', () => {
        if (!retryUpload) received.push(Buffer.concat(parts));
        if (!retryUpload) socket.end('fixture-ack');
      });
      socket.on('error', () => socket.destroy());
    });
    const controlPath = socketPath('control');
    const dataPath = socketPath('data');
    const gateLog = jest.fn();
    const gate = createUploadGate({
      control,
      data,
      log: gateLog,
      upstream: {
        resolve: () => Promise.resolve([{ address: '8.8.8.8', family: 4 }]),
        connect: () => {
          const address = upstream.address();
          if (!address || typeof address === 'string') throw new Error('FIXTURE_UPSTREAM');
          return createConnection({ host: '127.0.0.1', port: address.port, allowHalfOpen: true });
        },
      },
    });
    await Promise.all([listen(control, controlPath), listen(data, dataPath), listen(upstream, 0)]);
    const tasks: Promise<void>[] = [];
    const shutdown = new AbortController();
    const service = await scriptRecognizer((socket) => {
      tasks.push(
        serveRecognizerConnection(socket, {
          executable: process.execPath,
          expectedVersion: '2.1.358',
          environment: { CREDENTIALS_DIRECTORY: temp },
          document: documentRecognition,
          tableSuggestion,
          openProxy: () => openProxy(dataPath),
          shutdown: shutdown.signal,
        }),
      );
    });
    stopRecognizer = async () => {
      shutdown.abort();
      await service.close();
      await Promise.all(tasks);
      await gate.close();
      for (const socket of upstreamPeers) socket.destroy();
      await closeServer(upstream);
    };
    const grantLimits: number[] = [];
    const client = new ImportRecognizerClient(service.path, (input) => {
      grantLimits.push(input.limitBytes);
      return openGrant(input, controlPath);
    });
    useRecognizer(client);
    return {
      received,
      gateLog,
      grantLimits,
      shutdown,
      client,
      service,
      settled: () => Promise.all(tasks),
      events: async () =>
        (await readFile(marker, 'utf8'))
          .trim()
          .split('\n')
          .map(
            (line) =>
              JSON.parse(line) as {
                cwd?: string;
                pid?: number;
                modelCall?: number;
                descendant?: number;
              },
          ),
    };
  }

  it.each(['PDF', 'IMAGE'] as const)(
    'T15c %s 的額度與模型輸入逐位元組相同，補後 PNG 能辨識',
    async (sourceType) => {
      now += DAY;
      const fixture = await realRecognizer('document');
      const file = await upload(sourceType);
      useFixturePreview(1);
      const view = await approve(file, authorized());
      const png = Buffer.from(view.image.pngBase64, 'base64');
      const prepared = prepareRecognitionDocument({ sourceType, pages: [{ page: 1, png }] });
      expect(prepared.input.pages[0]?.png.length).toBeGreaterThan(png.length);
      await review.drain();
      await fixture.settled();
      expect(fixture.received).toHaveLength(1);
      expect(fixture.received[0]).toEqual(Buffer.from(prepared.serialized.input));
      expect((await document(file)).pagesDone).toBe(1);
      expect(debitRecord()?.used).toBe(1);
      const events = await fixture.events();
      expect(events.filter(({ modelCall }) => modelCall)).toHaveLength(1);
      expect(events.some(({ cwd }) => cwd && existsSync(cwd))).toBe(false);
    },
  );

  it.each([
    ['limit', false, 1],
    ['overage', true, 1],
    ['malformed', false, 1],
    ['recognizerOversized', false, 1],
    ['wrongStreamingModel', true, 1],
    ['authRetry', false, 1],
    ['killed', false, 1],
    ['wrongVersion', true, 0],
  ] as const)('T15c 替身 %s 失敗，當次草稿和自動重送皆為 0', async (mode, stopped, pages) => {
    now += DAY;
    const fixture = await realRecognizer(mode);
    const file = await upload('PDF');
    useFixturePreview(1);
    await approve(file, authorized());
    await review.drain();
    await fixture.settled();
    const drafts = await staging.collection(file, 'drafts', { page: 1, limit: 10 });
    expect(drafts).toMatchObject({ total: 0 });
    expect((await document(file)).pagesDone).toBe(0);
    expect(debitRecord()?.used).toBe(pages);
    expect(fixture.service.connections()).toBe(1);
    expect(fixture.received).toHaveLength(pages);
    const events = await fixture.events();
    expect(events.flatMap(({ modelCall }) => modelCall ?? [])).toEqual(pages ? [1] : []);
    expect(events.some(({ cwd }) => cwd && existsSync(cwd))).toBe(false);
    for (const { pid } of events) {
      if (pid) expect(() => process.kill(pid, 0)).toThrow();
    }
    if (stopped) {
      const image = await upload('PDF');
      const preview = await review.preview(image, await document(image), 'session', 1);
      expect(preview).toMatchObject({ canConsent: false, disclosure: { recipient: '未啟用' } });
      const csv = await upload('CSV');
      await expect(
        review.readColumns(csv, await document(csv), 'session', {}),
      ).resolves.toMatchObject({
        canSuggest: false,
        disclosure: undefined,
      });
    }
  });

  it('T15c 欄位建議經過正式限制程式，使用補過大小的副本', async () => {
    now += DAY;
    const fixture = await realRecognizer('table');
    const bytes = Buffer.from('Day,Value,Currency\n2026-12-22,-1.25,TWD\n2026-12-23,-2.50,USD');
    const file = await upload('CSV', 1, bytes);
    const columns = await table(file);
    await expect(suggestColumns(columns, authorized())).resolves.toMatchObject({
      suggested: true,
      fields: { date: 'Day', amount: 'Value', currency: 'Currency' },
    });
    await fixture.settled();
    expect(fixture.received).toHaveLength(1);
    const input = JSON.parse(fixture.received[0]!.toString()) as {
      message: { content: { text: string }[] };
    };
    expect(Buffer.byteLength(input.message.content[0]!.text)).toBe(4096);
    expect(await staging.collection(file, 'drafts', { page: 1, limit: 10 })).toMatchObject({
      total: 0,
    });
    expect(debitRecord()?.used).toBe(1);
  });

  it.each(['逾時', 'API 中斷', '辨識服務停用'] as const)(
    'T15c 交付後%s，強制結束不理會結束指令的子程序',
    async (reason) => {
      now += DAY;
      const fixture = await realRecognizer('tree');
      if (reason === '逾時') {
        const claim = fixture.client.claim.bind(fixture.client);
        jest
          .spyOn(fixture.client, 'claim')
          .mockImplementation((request) =>
            claim({ ...request, deadlineAtMs: Math.min(request.deadlineAtMs, Date.now() + 5_000) }),
          );
      }
      const file = await upload('PDF');
      useFixturePreview(1);
      await approve(file, authorized());
      const draining = review.drain();
      const until = performance.now() + 10_000;
      try {
        while (true) {
          const events = await fixture.events().catch(() => []);
          if (events.filter(({ descendant }) => descendant).length === 2) break;
          if (performance.now() >= until) throw new Error('FIXTURE_PROCESS_NOT_READY');
          await delay(10);
        }
      } finally {
        if (reason === 'API 中斷') review.close();
        if (reason === '辨識服務停用') fixture.shutdown.abort();
        await draining;
      }
      await fixture.settled();
      expect(await staging.collection(file, 'drafts', { page: 1, limit: 10 })).toMatchObject({
        total: 0,
      });
      expect(debitRecord()?.used).toBe(1);
      expect(fixture.received).toHaveLength(1);
      expect(fixture.service.connections()).toBe(1);
      const events = await fixture.events();
      expect(events.flatMap(({ modelCall }) => modelCall ?? [])).toEqual([1]);
      expect(events.some(({ cwd }) => cwd && existsSync(cwd))).toBe(false);
      const pids = events.flatMap(({ pid, descendant }) =>
        [pid ?? descendant].filter((id) => id !== undefined),
      );
      for (const pid of pids) {
        // Linux 上若程序只剩尚待系統回收的紀錄，已無法執行。
        if (process.platform === 'linux' && existsSync(`/proc/${pid}/stat`)) {
          const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => ') Z');
          expect(stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3)).toMatch(
            /^[ZX]$/,
          );
        } else {
          expect(() => process.kill(pid, 0)).toThrow();
        }
      }
    },
  );

  it('T15c 33 頁分 17 次交付，16 個空檔各忙碌 1 次，仍保留全部原頁碼', async () => {
    now += DAY;
    const source = await upload('PDF', 33);
    useFixturePreview(33);
    const batches: number[][] = [];
    const service = await scriptRecognizer((socket, call) => {
      if (call % 2 === 0) {
        socket.once('data', () => socket.destroy());
        return;
      }
      // 頁圖補過大小後可能跨多塊資料，先讀完整一行。
      let opening = true;
      let data = '';
      socket.on('data', (chunk: Buffer) => {
        data += chunk.toString();
        if (!data.endsWith('\n')) return;
        if (opening) {
          opening = false;
          data = '';
          socket.write(encodeRecognizerFrame({ kind: 'READY' }));
          return;
        }
        const input = JSON.parse(data) as { sourceType: string; pages: { page: number }[] };
        expect(input.sourceType).toBe('PDF');
        batches.push(input.pages.map(({ page }) => page));
        socket.end(
          encodeRecognizerFrame({
            kind: 'document',
            pages: input.pages.map(({ page }) => ({ page, rows: [] })),
          }),
        );
      });
    });
    const { close } = scriptedClient(service.path);
    await approve(source, authorized());
    await review.drain();
    expect((await document(source)).pagesDone).toBe(33);
    expect(batches.map((batch) => batch.length)).toEqual([...Array<number>(16).fill(2), 1]);
    expect(batches.flat()).toEqual(Array.from({ length: 33 }, (_, index) => index + 1));
    expect(service.connections()).toBe(33);
    expect(close).toHaveBeenCalledTimes(17);
    expect(debitRecord()?.used).toBe(33);
  });

  it('T15c 欄位建議等滿 10 秒仍忙碌時，使用者可以用原同意再送 1 次', async () => {
    now += DAY;
    let busy = true;
    const sends = jest.fn();
    const service = await scriptRecognizer((socket) => {
      if (busy) {
        socket.once('data', () => socket.destroy());
        return;
      }
      ready(socket, (value) => {
        sends(value);
        socket.end(encodeRecognizerFrame({ kind: 'tableSuggestion', suggestion: tableMapping }));
      });
    });
    const { grant, close } = scriptedClient(service.path);
    const columns = await table();
    const began = performance.now();
    await expect(suggestColumns(columns, authorized())).rejects.toMatchObject({
      errorCode: 'IMPORT_RECOGNITION_BUSY',
    });
    expect(performance.now() - began).toBeGreaterThanOrEqual(9_900);
    expect(debitRecord()?.used).toBe(0);
    expect(grant).not.toHaveBeenCalled();
    expect(sends).not.toHaveBeenCalled();
    busy = false;
    await expect(suggestColumns(columns, authorized())).resolves.toMatchObject({ suggested: true });
    await expect(suggestColumns(columns, authorized())).rejects.toBeDefined();
    expect(sends).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(debitRecord()?.used).toBe(1);
    const sentCopy = (sends.mock.calls[0] as [{ copy: string }])[0].copy;
    expect(Buffer.byteLength(sentCopy)).toBe(4096);
  });

  it('T15c 文件等滿 10 秒仍忙碌時，記錄 BUSY 且扣頁與送出皆為 0', async () => {
    now += DAY;
    const service = await scriptRecognizer((socket) => socket.once('data', () => socket.destroy()));
    const { client, grant } = scriptedClient(service.path);
    const report = jest.fn();
    useRecognizer(client, report);
    const file = await upload('PDF');
    useFixturePreview(1);
    await approve(file, authorized());
    await review.drain(file);
    expect(grant).not.toHaveBeenCalled();
    expect(debitRecord()?.used).toBe(0);
    expect((await document(file)).pagesDone).toBe(0);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ kind: 'BUSY' }));
  });

  it('T15c 未設定辨識時仍可用人工欄位對應產生草稿', async () => {
    now += DAY;
    useRecognizer();
    const pdf = await upload('PDF');
    const preview = await review.preview(pdf, await document(pdf), 'session', 1);
    expect(preview).toMatchObject({ canConsent: false, disclosure: { recipient: '未啟用' } });
    const csv = await upload('CSV');
    const doc = await document(csv);
    const columns = await review.readColumns(csv, doc, 'session', {});
    expect(columns.canSuggest).toBe(false);
    await review.applyColumns(csv, doc, 'session', {
      revision: columns.revision,
      fields: {
        date: 'Day',
        amount: 'Value',
        title: 'Note',
        direction: '',
        currency: '',
        transfer: '',
      },
    });
    expect(await staging.collection(csv, 'drafts', { page: 1, limit: 10 })).toMatchObject({
      total: 2,
    });
    expect(debitRecord()?.used).toBe(0);
  });

  it.each(['撤銷放行', '失去編輯權', '登入到期', '修改遮蔽', '關閉 API'] as const)(
    'T15c 已扣頁且交付前%s，退回扣頁並釋放名額',
    async (reason) => {
      now += DAY;
      const sends = jest.fn();
      const service = await scriptRecognizer((socket) => ready(socket, sends));
      const { close } = scriptedClient(service.path);
      const file = await upload('PDF');
      useFixturePreview(1);
      const login = authorized(now + 30_000);
      await approve(file, login);
      let shutdown: Promise<void> | undefined;
      const intercepted = afterDebit(async () => {
        if (reason === '撤銷放行') revoke();
        if (reason === '失去編輯權') role = 'VIEWER';
        if (reason === '登入到期') now = login.sessionExpiresAt;
        if (reason === '修改遮蔽') {
          expect(
            await review['images'].setRedactions(file, 0, [
              { left: 0, top: 0, right: 1, bottom: 1 },
            ]),
          ).toBe(true);
        }
        if (reason === '關閉 API') shutdown = staging.onModuleDestroy();
      });
      await review.drain().catch((error: unknown) => {
        if (!(error instanceof Error) || !('errorCode' in error)) throw error;
        expect(String(error.errorCode)).toMatch(/^IMPORT_/);
      });
      await shutdown;
      expect(
        intercepted.mock.calls.some(([operation]) => operation?.operation === 'deductRecognition'),
      ).toBe(true);
      expect(sends).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(1);
      expect(debitRecord()?.used).toBe(0);
      expect(service.connections()).toBe(1);
    },
  );

  function sql(query: string): void {
    const db = new DatabaseSync(join(root, 'staging.sqlite'), { timeout: 1000 });
    try {
      db.exec(query);
    } finally {
      db.close();
    }
  }

  function debitRecord() {
    const db = new DatabaseSync(join(root, 'staging.sqlite'), { readOnly: true });
    try {
      return db.prepare('SELECT lastSeen, used FROM recognition_usage').get();
    } finally {
      db.close();
    }
  }

  async function upload(
    type: SourceType,
    pages = 1,
    table: Buffer = tableBytes,
    scope = owner,
  ): Promise<DocumentScope> {
    const { id: batchId, version } = (await staging.mutate(
      { action: 'create', scope },
      randomUUID(),
    )) as { id: string; version: number };
    const batch = { ...scope, batchId };
    const bytes = type === 'PDF' ? fixturePdf(pages) : type === 'IMAGE' ? fixturePng : table;
    const file = await staging.receive(batch, Readable.from([bytes]));
    try {
      const { documentId } = (await staging.upload(batch, version, type, file, randomUUID())) as {
        documentId: string;
      };
      return { ...batch, documentId };
    } finally {
      await staging.discard(file.fileId);
    }
  }

  async function document(scope: DocumentScope): Promise<StagedReviewDocument> {
    const doc = await staging.recognitionDocument(scope);
    if (!doc) throw new Error('虛構文件不存在');
    return doc;
  }

  async function retry(scope: DocumentScope) {
    const { version } = (await staging.batch(scope)) as { version: number };
    await staging.mutate(
      { action: 'retry', scope, version, documentVersion: (await document(scope)).contentVersion },
      randomUUID(),
    );
  }

  async function approve(scope: DocumentScope, stillAuthorized?: () => Promise<boolean>) {
    const stored = await document(scope);
    const first = await review.preview(scope, stored, 'session', 1);
    let { revision } = first;
    const reviewedPages = Array.from({ length: first.pageCount }, (_, index) => index + 1);
    for (const page of reviewedPages) {
      if (page > 1) await review.preview(scope, stored, 'session', page);
      const change = { kind: 'check', value: true, revision } as const;
      ({ revision } = await review.preview(scope, stored, 'session', page, change));
    }
    await review.consent(
      scope,
      'session',
      { consent: true, reviewedPages, revision },
      stillAuthorized,
    );
    return first;
  }

  async function pixelAnswers(count: number): Promise<(input: BatchInput) => ImportPage[]> {
    const digest = (png: Buffer) => createHash('sha256').update(png).digest('hex');
    const decoded = await decodeImportFile(fixturePdf(count));
    if (!decoded) throw new Error('無法讀取虛構頁圖');
    const known = new Map(decoded.pages.map(({ png, index }) => [digest(png), index + 1]));
    expect(known.size).toBe(count);
    return (input) => {
      const matched = input.pages.map(({ page, png }) => {
        const original = known.get(digest(png));
        if (original !== page) throw new Error('虛構替身收到錯誤頁圖');
        return { page: original, png };
      });
      return answer({ ...input, pages: matched });
    };
  }

  async function table(scope?: DocumentScope) {
    const file = scope ?? (await upload('CSV'));
    const doc = await document(file);
    const view = await review.readColumns(file, doc, 'session', {});
    expect(view.canSuggest).toBe(true);
    return { file, doc, view };
  }

  function suggestColumns(
    { file, doc, view }: Awaited<ReturnType<typeof table>>,
    authorized?: () => Promise<boolean>,
  ) {
    return review.readColumns(file, doc, 'session', { suggestRevision: view.revision }, authorized);
  }

  // 交易已提交，暫存執行緒的答覆尚未交還呼叫者。
  function afterDebit(change: () => void | Promise<void>) {
    const channel = staging as unknown as {
      send(operation: Operation | null, permitId?: string): Promise<unknown>;
    };
    const send = channel.send.bind(channel);
    return jest.spyOn(channel, 'send').mockImplementation(async (operation, permitId) => {
      const result = await send(operation, permitId);
      if (operation?.operation === 'deductRecognition' && result !== null) await change();
      return result;
    });
  }

  function revoke() {
    manageImportPermit(['--revoke'], undefined, permit);
  }

  const actor = { sub: owner.uploaderId, sid: randomUUID(), email: 'fixture@example.invalid' };

  function formalIntake(client: ImportRecognizerClient) {
    const intake = new ImportIntakeService(staging, prisma, {
      staging: { root, generation, clock },
      recognition: { recognizer: client },
      tableSuggestion: { recognizer: client },
    });
    const finished = deferred();
    const drain = staging.drain.bind(staging);
    jest.spyOn(staging, 'drain').mockImplementation(async (...args) => {
      try {
        return await drain(...args);
      } finally {
        finished.resolve();
      }
    });
    return { intake, finished: finished.promise };
  }

  async function consentFormal(intake: ImportIntakeService, file: DocumentScope) {
    const first = await intake.page(file, actor, 1);
    const reviewedPages = Array.from({ length: first.pageCount }, (_, index) => index + 1);
    let { revision } = first;
    for (const page of reviewedPages) {
      if (page > 1) await intake.page(file, actor, page);
      ({ revision } = await checkPage(intake, file, page, revision));
    }
    await intake.consent(file, actor, { revision, consent: true, reviewedPages });
    return revision;
  }

  function checkPage(
    intake: ImportIntakeService,
    file: DocumentScope,
    page: number,
    revision: string,
  ) {
    return intake.page(file, actor, page, { revision, kind: 'check', value: true });
  }

  it.each(['遮蔽', '撤回'] as const)('%s後未重新檢查的頁不可同意', async (action) => {
    now += DAY;
    const delivered = deferred();
    const sends: number[][] = [];
    const service = await scriptRecognizer((socket) =>
      ready(socket, (value) => {
        const pages = (value as { pages: { page: number }[] }).pages.map(({ page }) => page);
        sends.push(pages);
        // 第 1 次外送保持未回覆，讓使用者在外送期間修改或撤回。
        if (sends.length === 1) delivered.resolve();
        else
          socket.end(
            encodeRecognizerFrame({
              kind: 'document',
              pages: pages.map((page) => ({ page, rows: [] })),
            }),
          );
      }),
    );
    const { client } = scriptedClient(service.path);
    const { intake, finished } = formalIntake(client);
    const channel = watchPublication();
    try {
      const file = await upload('PDF', 2);
      useFixturePreview(2);
      const revision = await consentFormal(intake, file);
      await delivered.promise;
      if (action === '遮蔽')
        await intake.page(file, actor, 1, {
          revision,
          kind: 'replace',
          rectangles: [{ left: 0, top: 0, right: 1, bottom: 1 }],
        });
      else await intake.consent(file, actor, { revision, consent: false, reviewedPages: [] });
      await finished;
      const reopened = await intake.page(file, actor, 1);
      expect(reopened).toMatchObject({ checked: false, allChecked: false });
      const approve = (current: string) =>
        intake.consent(file, actor, { revision: current, consent: true, reviewedPages: [1, 2] });
      await expect(approve(reopened.revision)).rejects.toMatchObject({
        status: 400,
        errorCode: 'VALIDATION_FAILED',
        message: '請先逐頁預覽並檢查',
      });
      await delay(50);
      expect(sends).toHaveLength(1);
      expect(channel.mock.calls.some(([operation]) => operation?.operation === 'publish')).toBe(
        false,
      );
      let current = (await intake.page(file, actor, 1)).revision;
      for (const page of [1, 2])
        ({ revision: current } = await checkPage(intake, file, page, current));
      await expect(approve(current)).resolves.toEqual({ consent: true });
      for (let attempt = 0; attempt < 300; attempt++) {
        if ((await document(file)).pagesDone === 2) break;
        await delay(10);
      }
      expect((await document(file)).pagesDone).toBe(2);
      expect(sends).toEqual([
        [1, 2],
        [1, 2],
      ]);
    } finally {
      intake.onModuleDestroy();
    }
  });

  it.each(['格式錯誤', '遮蔽中止'] as const)(
    '第 2 批%s且帳本查詢卡住時，仍釋放文件並保留前 2 頁',
    async (reason) => {
      now += DAY;
      const delivered = deferred();
      const reply = deferred();
      const lookup = deferred();
      const sends: number[][] = [];
      const service = await scriptRecognizer((socket) =>
        ready(socket, (value) => {
          const pages = (value as { pages: { page: number }[] }).pages.map(({ page }) => page);
          sends.push(pages);
          if (sends.length === 1) {
            socket.end(
              encodeRecognizerFrame({
                kind: 'document',
                pages: pages.map((page) => ({ page, rows: [] })),
              }),
            );
            return;
          }
          delivered.resolve();
          void reply.promise.then(() => {
            if (!socket.destroyed)
              socket.end(encodeRecognizerFrame({ kind: 'document', pages: 'invalid' }));
          });
        }),
      );
      const { client } = scriptedClient(service.path);
      const { intake, finished } = formalIntake(client);
      const channel = watchPublication();
      // 只卡住收尾時的帳本查詢。收尾不應發出這個查詢。
      const stagingChannel = staging as unknown as {
        sendAfterPosting(...args: unknown[]): Promise<unknown>;
      };
      const original = stagingChannel.sendAfterPosting.bind(staging);
      jest.spyOn(stagingChannel, 'sendAfterPosting').mockImplementation((...args) => {
        const operation = (args[1] as { operation?: string } | null)?.operation;
        if (args[2] && (operation === 'pause' || operation === 'fail')) {
          const ledger = database.ledger as { findUnique: () => unknown };
          jest
            .spyOn(ledger, 'findUnique')
            .mockImplementationOnce(() => lookup.promise.then(() => ({ archivedAt: null })));
        }
        return original(...args);
      });
      try {
        const file = await upload('PDF', 5);
        useFixturePreview(5);
        const revision = await consentFormal(intake, file);
        await delivered.promise;
        expect(await document(file)).toMatchObject({ status: 'PROCESSING', pagesDone: 2 });
        const stopped =
          reason === '格式錯誤'
            ? finished
            : intake.page(file, actor, 3, {
                revision,
                kind: 'replace',
                rectangles: [{ left: 0, top: 0, right: 1, bottom: 1 }],
              });
        if (reason === '格式錯誤') reply.resolve();
        expect(await Promise.race([stopped.then(() => true), delay(releaseLimitMs, false)])).toBe(
          true,
        );
        await finished;
        expect(await document(file)).toMatchObject({
          status: reason === '格式錯誤' ? 'FAILED' : 'PAUSED',
          pagesDone: 2,
        });
        await delay(50);
        expect(sends).toEqual([
          [1, 2],
          [3, 4],
        ]);
        expect(
          channel.mock.calls.filter(([operation]) => operation?.operation === 'publish'),
        ).toHaveLength(1);
      } finally {
        reply.resolve();
        lookup.resolve();
        intake.onModuleDestroy();
      }
    },
  );

  it.each(['遮蔽右界無效', '排程內版本過期'] as const)(
    '第 2 次修正：%s中止後，重開可用新版本同意且保留遮蔽',
    async (reason) => {
      now += DAY;
      const sends = jest.fn();
      const service = await scriptRecognizer((socket) =>
        ready(socket, (value) => {
          sends(value);
          socket.end(encodeRecognizerFrame({ kind: 'document', pages: [{ page: 1, rows: [] }] }));
        }),
      );
      const { client } = scriptedClient(service.path);
      const { intake, finished } = formalIntake(client);
      const debited = deferred();
      const unblock = deferred();
      let firstDebit = true;
      afterDebit(() => {
        if (!firstDebit) return;
        firstDebit = false;
        debited.resolve();
        return unblock.promise;
      });
      try {
        const file = await upload('PDF');
        useFixturePreview(1);
        const original = await intake.page(file, actor, 1);
        const masked = await intake.page(file, actor, 1, {
          revision: original.revision,
          kind: 'replace',
          rectangles: [{ left: 0, top: 0, right: 1, bottom: 1 }],
        });
        expect(masked.image.pngBase64).not.toBe(original.image.pngBase64);
        expect(masked.masked).toBe(true);
        const checked = await intake.page(file, actor, 1, {
          revision: masked.revision,
          kind: 'check',
          value: true,
        });
        await intake.consent(file, actor, {
          revision: checked.revision,
          consent: true,
          reviewedPages: [1],
        });
        await debited.promise;
        if (reason === '排程內版本過期') {
          const files = intake['files'];
          const preview = files.preview.bind(files);
          jest
            .spyOn(files, 'preview')
            .mockImplementationOnce((scope, doc, viewer, page, change) =>
              preview(scope, doc, viewer, page, change && { ...change, revision: randomUUID() }),
            );
        }
        await expect(
          intake.page(file, actor, 1, {
            revision: checked.revision,
            kind: 'replace',
            rectangles: [
              { left: 0, top: 0, right: reason === '遮蔽右界無效' ? 100_000 : 1, bottom: 1 },
            ],
          }),
        ).rejects.toMatchObject({
          errorCode: reason === '遮蔽右界無效' ? 'VALIDATION_FAILED' : 'IMPORT_VERSION_CONFLICT',
        });
        unblock.resolve();
        await finished;
        expect(sends).not.toHaveBeenCalled();
        const reopened = await intake.page(file, actor, 1);
        expect(reopened.revision).not.toBe(checked.revision);
        expect(reopened).toMatchObject({ masked: true, checked: false, image: masked.image });
        expect(sends).not.toHaveBeenCalled();
        await expect(
          intake.consent(file, actor, {
            revision: checked.revision,
            consent: true,
            reviewedPages: [1],
          }),
        ).rejects.toMatchObject({ errorCode: 'IMPORT_VERSION_CONFLICT' });
        const inspected = await intake.page(file, actor, 1, {
          revision: reopened.revision,
          kind: 'check',
          value: true,
        });
        expect(inspected.checked).toBe(true);
        await expect(
          intake.consent(file, actor, {
            revision: inspected.revision,
            consent: true,
            reviewedPages: [1],
          }),
        ).resolves.toEqual({ consent: true });
        for (let attempt = 0; !sends.mock.calls.length && attempt < 300; attempt++) await delay(10);
        expect(sends).toHaveBeenCalledTimes(1);
      } finally {
        unblock.resolve();
        intake.onModuleDestroy();
      }
    },
  );

  function watchPublication() {
    const stagingChannel = staging as unknown as {
      send(operation: Operation | null, permitId?: string): Promise<unknown>;
    };
    return jest.spyOn(stagingChannel, 'send');
  }

  function echoRecognition(sent: (value: unknown) => void) {
    return (socket: Socket) =>
      ready(socket, (value) => {
        sent(value);
        const { pages } = value as { pages: { page: number }[] };
        socket.end(
          encodeRecognizerFrame({
            kind: 'document',
            pages: pages.map(({ page }) => ({ page, rows: [] })),
          }),
        );
      });
  }

  it.each([0, 1, 2])(
    '第 2 次修正：發布驗權與遮蔽驗權相隔 %i 個 Promise 回呼時不寫入',
    async (callbacks) => {
      now += DAY;
      const service = await scriptRecognizer(echoRecognition(jest.fn()));
      const { client } = scriptedClient(service.path);
      const { intake, finished } = formalIntake(client);
      const channel = watchPublication();
      const publishing = deferred();
      const releasedLogin = deferred();
      const editing = deferred();
      const releasedEditor = deferred();
      const interrupted = deferred();
      const checked = deferred();
      const releaseWrite = deferred();
      const original = staging['publishAuthorized'].bind(staging);
      const schedule = staging['sendAfterPosting'].bind(staging);
      let preempting = false;
      let schedulingPublication = false;
      let didInterrupt = false;
      let publishedBeforeInterrupt: boolean | undefined;
      jest
        .spyOn(staging as unknown as { publishAuthorized: typeof original }, 'publishAuthorized')
        .mockImplementation((...args) => {
          schedulingPublication = true;
          jest
            .spyOn(
              database.authSession as {
                findUnique: () =>
                  | ReturnType<typeof database.authSession.findUnique>
                  | Promise<ReturnType<typeof database.authSession.findUnique>>;
              },
              'findUnique',
            )
            .mockImplementationOnce(() => {
              publishing.resolve();
              return releasedLogin.promise.then(() => ({
                userId: owner.uploaderId,
                revokedAt: null,
                expiresAt: new Date(now + DAY),
              }));
            });
          return original(...args);
        });
      jest
        .spyOn(staging as unknown as { sendAfterPosting: typeof schedule }, 'sendAfterPosting')
        .mockImplementation((scope, operation, check, permitId) => {
          if (!schedulingPublication || !check) return schedule(scope, operation, check, permitId);
          schedulingPublication = false;
          return schedule(
            scope,
            operation,
            async () => {
              await check();
              if (callbacks > 0) {
                checked.resolve();
                await releaseWrite.promise;
              }
            },
            permitId,
          );
        });
      const files = intake['files'];
      const interrupt = files.interruptApproval.bind(files);
      jest.spyOn(files, 'interruptApproval').mockImplementation((...args) => {
        interrupt(...args);
        didInterrupt = true;
        interrupted.resolve();
      });
      const send = channel.getMockImplementation()!;
      channel.mockImplementation((operation, permitId) => {
        if (operation?.operation === 'publish') publishedBeforeInterrupt = !didInterrupt;
        return send.call(staging, operation, permitId);
      });
      jest.spyOn(database.ledgerMember, 'findFirst').mockImplementation(() => {
        if (!preempting) return Promise.resolve({ userId: owner.uploaderId });
        editing.resolve();
        return releasedEditor.promise.then(() => ({ userId: owner.uploaderId }));
      });
      try {
        const file = await upload('PDF', 2);
        useFixturePreview(2);
        const revision = await consentFormal(intake, file);
        await publishing.promise;
        preempting = true;
        const change = intake
          .page(file, actor, 1, {
            revision,
            kind: 'replace',
            rectangles: [{ left: 0, top: 0, right: 1, bottom: 1 }],
          })
          .catch((error: unknown) => error);
        await editing.promise;
        if (callbacks === 0) {
          releasedEditor.resolve();
          await interrupted.promise;
          releasedLogin.resolve();
        } else {
          releasedLogin.resolve();
          await checked.promise;
          for (let index = 0; index < callbacks; index++) await Promise.resolve();
          releasedEditor.resolve();
          await interrupted.promise;
          releaseWrite.resolve();
        }
        await finished;
        expect(didInterrupt).toBe(true);
        expect(publishedBeforeInterrupt).toBeUndefined();
        expect(await change).toMatchObject({ masked: true });
        expect((await document(file)).pagesDone).toBe(0);
      } finally {
        releasedEditor.resolve();
        releasedLogin.resolve();
        releaseWrite.resolve();
        intake.onModuleDestroy();
      }
    },
  );

  it.each(['回覆後登入', '回覆後帳本', '發布時登入', '發布時帳本', '期限到'] as const)(
    '第 2 次修正：%s的查詢卡住時釋放工作，晚到不寫入',
    async (phase) => {
      now += DAY;
      const received = deferred();
      const nextReceived = deferred();
      const nextReply = deferred();
      let requests = 0;
      const service = await scriptRecognizer((socket) =>
        ready(socket, (value) => {
          const { pages } = value as { pages: { page: number }[] };
          const reply = () => {
            if (!socket.destroyed)
              socket.end(
                encodeRecognizerFrame({
                  kind: 'document',
                  pages: pages.map(({ page }) => ({ page, rows: [] })),
                }),
              );
          };
          if (++requests === 1) {
            received.resolve();
            reply();
          } else {
            nextReceived.resolve();
            void nextReply.promise.then(reply);
          }
        }),
      );
      const { client, close } = scriptedClient(service.path);
      const { intake, finished } = formalIntake(client);
      const channel = watchPublication();
      const waiting = deferred();
      const late = deferred();
      const published = () =>
        channel.mock.calls.filter(([operation]) => operation?.operation === 'publish');
      const invalidated = () =>
        channel.mock.calls.filter(([operation]) => operation?.operation === 'invalidate');
      const original = staging['publishAuthorized'].bind(staging);
      let publishing = false;
      let held = false;
      jest
        .spyOn(staging as unknown as { publishAuthorized: typeof original }, 'publishAuthorized')
        .mockImplementation((...args) => {
          publishing = true;
          return original(...args);
        });
      const expiresAt = now + (phase === '期限到' ? 1000 : DAY);
      jest
        .spyOn(
          database.authSession as {
            findUnique: () =>
              | ReturnType<typeof database.authSession.findUnique>
              | Promise<ReturnType<typeof database.authSession.findUnique>>;
          },
          'findUnique',
        )
        .mockImplementation(() => {
          const session = {
            userId: owner.uploaderId,
            revokedAt: null,
            expiresAt: new Date(expiresAt),
          };
          if (
            !held &&
            close.mock.calls.length &&
            ((phase === '發布時登入' && publishing) ||
              ((phase === '回覆後登入' || phase === '期限到') && !publishing))
          ) {
            held = true;
            waiting.resolve();
            return late.promise.then(() => {
              if (phase === '發布時登入') throw new Error('FIXTURE_LATE_REJECTION');
              return { ...session, revokedAt: new Date(now) };
            });
          }
          return session;
        });
      jest
        .spyOn(
          database.ledger as {
            findUnique: () => { archivedAt: Date | null } | Promise<{ archivedAt: Date | null }>;
          },
          'findUnique',
        )
        .mockImplementation(() => {
          if (
            !held &&
            close.mock.calls.length &&
            ((phase === '發布時帳本' && publishing) || (phase === '回覆後帳本' && !publishing))
          ) {
            held = true;
            waiting.resolve();
            return late.promise.then(() => ({ archivedAt: new Date(now) }));
          }
          return { archivedAt: null };
        });
      try {
        const file = await upload('PDF');
        useFixturePreview(1);
        const revision = await consentFormal(intake, file);
        await received.promise;
        await waiting.promise;
        if (phase === '期限到') {
          expect(
            await Promise.race([finished.then(() => true), delay(releaseLimitMs, false)]),
          ).toBe(true);
          expect(intake['files']['images']['reviews'].size).toBe(0);
        } else {
          const edit = intake
            .page(file, actor, 1, {
              revision,
              kind: 'replace',
              rectangles: [{ left: 0, top: 0, right: 1, bottom: 1 }],
            })
            .catch((error: unknown) => error);
          await expect(
            Promise.race([edit, delay(releaseLimitMs, undefined)]),
          ).resolves.toMatchObject({
            masked: true,
          });
          await finished;
        }
        expect(await document(file)).toMatchObject({ pagesDone: 0, status: 'PAUSED' });
        expect(published()).toHaveLength(0);
        // 重新領同一份文件時，舊帳本查詢失敗也不可作廢新的工作。
        const next = phase === '發布時帳本' ? file : await upload('PDF');
        await consentFormal(intake, next);
        await nextReceived.promise;
        const invalidationsBeforeReply = invalidated().length;
        late.resolve();
        await delay(25);
        expect(invalidated()).toHaveLength(invalidationsBeforeReply);
        expect(published()).toHaveLength(0);
        expect((await document(next)).status).toBe('PROCESSING');
        nextReply.resolve();
        for (let attempt = 0; published().length === 0 && attempt < 300; attempt++) await delay(10);
        expect(published()).toHaveLength(1);
        expect(published()[0]?.[0]).toMatchObject({ job: { documentId: next.documentId } });
        if (next !== file) expect((await document(file)).pagesDone).toBe(0);
      } finally {
        late.resolve();
        nextReply.resolve();
        intake.onModuleDestroy();
      }
    },
  );

  it('第 2 次修正：暫存執行緒強制終止後保留已提交的用量與草稿', async () => {
    now += DAY;
    recognize.mockImplementation(await pixelAnswers(1));
    const file = await upload('PDF');
    await approve(file);
    await review.drain();
    const list = () => staging.collection(file, 'drafts', { page: 1, limit: 10 });
    const before = await list();
    expect(before).toMatchObject({ total: 1 });
    expect(await staging.recognitionUsage(owner)).toBe(1);
    await staging['worker']!.terminate();
    await restart();
    expect(await staging.recognitionUsage(owner)).toBe(1);
    expect(await document(file)).toMatchObject({ status: 'REVIEW_READY', pagesDone: 1 });
    expect(await list()).toEqual(before);
    const next = await upload('PDF');
    await approve(next);
    await review.drain();
    expect(await staging.recognitionUsage(owner)).toBe(2);
    expect((await document(next)).pagesDone).toBe(1);
  });

  it('第 2 次修正：核可有效但回覆列序無效時仍記錄辨識失敗', async () => {
    now += DAY;
    const service = await scriptRecognizer((socket) =>
      ready(socket, () => {
        const rows = [
          {
            ...money,
            ordinal: 2,
            reference: '1',
            disposition: 'keep',
            positions: [{ page: 1, row: 1 }],
          },
        ];
        socket.end(encodeRecognizerFrame({ kind: 'document', pages: [{ page: 1, rows }] }));
      }),
    );
    const { client } = scriptedClient(service.path);
    const { intake, finished } = formalIntake(client);
    const channel = watchPublication();
    try {
      const file = await upload('PDF');
      useFixturePreview(1);
      await consentFormal(intake, file);
      await finished;
      expect(await document(file)).toMatchObject({ status: 'FAILED', pagesDone: 0 });
      expect(channel.mock.calls.some(([operation]) => operation?.operation === 'publish')).toBe(
        false,
      );
    } finally {
      intake.onModuleDestroy();
    }
  });

  it.each(['改遮蔽', '撤回同意'] as const)('正式入口在扣頁答覆送達前%s', async (action) => {
    now += DAY;
    const sends = jest.fn();
    const service = await scriptRecognizer((socket) => ready(socket, sends));
    const { client } = scriptedClient(service.path);
    const { intake, finished } = formalIntake(client);
    const debited = deferred();
    const answerDebit = deferred();
    afterDebit(async () => {
      debited.resolve();
      await answerDebit.promise;
    });
    try {
      const file = await upload('PDF');
      useFixturePreview(1);
      const revision = await consentFormal(intake, file);
      await debited.promise;
      const replay = intake
        .consent(file, actor, { revision, consent: true, reviewedPages: [1] })
        .catch((error: unknown) => error);
      const change =
        action === '改遮蔽'
          ? intake.page(file, actor, 1, {
              revision,
              kind: 'replace',
              rectangles: [{ left: 0, top: 0, right: 1, bottom: 1 }],
            })
          : intake.consent(file, actor, { revision, consent: false, reviewedPages: [] });
      const completedBeforeAnswer = await Promise.race([
        change.then(() => true),
        delay(releaseLimitMs, false),
      ]);
      answerDebit.resolve();
      await finished;
      expect(completedBeforeAnswer).toBe(true);
      expect(await replay).toMatchObject({ errorCode: 'IMPORT_VERSION_CONFLICT' });
      expect(sends).not.toHaveBeenCalled();
      expect((await document(file)).status).toBe('PAUSED');
      for (let attempt = 0; debitRecord()?.used && attempt < 300; attempt++) await delay(10);
      expect(debitRecord()?.used).toBe(0);
    } finally {
      answerDebit.resolve();
      intake.onModuleDestroy();
    }
  });

  it.each(['首批等回覆', '第二批未交付'] as const)('正式入口在%s時修改遮蔽', async (stage) => {
    now += DAY;
    const blocked = deferred();
    const late = deferred();
    const sends = jest.fn();
    const second = stage === '第二批未交付';
    const service = await scriptRecognizer((socket) =>
      ready(socket, (value) => {
        sends(value);
        const { pages } = value as { pages: { page: number }[] };
        const reply = () => {
          if (!socket.destroyed)
            socket.end(
              encodeRecognizerFrame({
                kind: 'document',
                pages: pages.map(({ page }) => ({ page, rows: [] })),
              }),
            );
        };
        if (second) reply();
        else {
          blocked.resolve();
          void late.promise.then(reply);
        }
      }),
    );
    const { client, close } = scriptedClient(service.path);
    const { intake, finished } = formalIntake(client);
    if (second) {
      let checks = 0;
      jest.spyOn(database.ledgerMember, 'findFirst').mockImplementation(async () => {
        if (++checks === 4) {
          blocked.resolve();
          await late.promise;
        }
        return { userId: owner.uploaderId };
      });
    }
    try {
      const file = await upload('PDF', second ? 3 : 1);
      useFixturePreview(second ? 3 : 1);
      const revision = await consentFormal(intake, file);
      await blocked.promise;
      const change = intake.page(file, actor, second ? 3 : 1, {
        revision,
        kind: 'replace',
        rectangles: [{ left: 0, top: 0, right: 1, bottom: 1 }],
      });
      await expect(Promise.race([change, delay(releaseLimitMs, undefined)])).resolves.toMatchObject(
        {
          masked: true,
        },
      );
      late.resolve();
      await finished;
      expect(await document(file)).toMatchObject({ status: 'PAUSED', pagesDone: second ? 2 : 0 });
      if (!second) {
        // 沒有已發布的頁時，頁碼不變。遮蔽成功後可直接檢查並同意，不必重開預覽。
        const inspected = await intake.page(file, actor, 1, {
          revision: (await change).revision,
          kind: 'check',
          value: true,
        });
        await expect(
          intake.consent(file, actor, {
            revision: inspected.revision,
            consent: true,
            reviewedPages: [1],
          }),
        ).resolves.toEqual({ consent: true });
        for (let attempt = 0; sends.mock.calls.length < 2 && attempt < 300; attempt++)
          await delay(10);
        expect(sends).toHaveBeenCalledTimes(2);
        return;
      }
      const preview = await intake.page(file, actor, 1);
      expect(preview.sourcePage).toBe(second ? 3 : 1);
      expect(preview.masked).toBe(true);
      expect(preview.canConsent).toBe(true);
      expect(sends).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(second ? 2 : 1);
      expect(debitRecord()?.used).toBe(second ? 2 : 1);
    } finally {
      late.resolve();
      intake.onModuleDestroy();
    }
  });

  it('未授權、過期版本與檢視請求都保留進行中的外送', async () => {
    now += DAY;
    const delivered = deferred();
    const reply = deferred();
    const received = jest.fn();
    const service = await scriptRecognizer((socket) =>
      ready(socket, (value) => {
        received(value);
        delivered.resolve();
        void reply.promise.then(() => {
          if (!socket.destroyed)
            socket.end(encodeRecognizerFrame({ kind: 'document', pages: [{ page: 1, rows: [] }] }));
        });
      }),
    );
    const { client, close } = scriptedClient(service.path);
    const { intake, finished } = formalIntake(client);
    try {
      const file = await upload('PDF');
      useFixturePreview(1);
      const revision = await consentFormal(intake, file);
      await delivered.promise;
      await expect(
        intake.consent(
          file,
          { ...actor, sub: randomUUID() },
          {
            revision,
            consent: false,
            reviewedPages: [],
          },
        ),
      ).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
      const stale = intake
        .page(file, actor, 1, { revision: randomUUID(), kind: 'check', value: false })
        .catch(() => undefined);
      const view = intake.page(file, actor, 1).catch(() => undefined);
      expect(
        await Promise.race([stale.then(() => true), view.then(() => true), delay(50, false)]),
      ).toBe(false);
      expect(close).not.toHaveBeenCalled();
      reply.resolve();
      await Promise.all([stale, view, finished]);
      expect(received).toHaveBeenCalledTimes(1);
      expect((await document(file)).pagesDone).toBe(1);
    } finally {
      reply.resolve();
      intake.onModuleDestroy();
    }
  });

  it('正式欄位建議在並送、成功後重送及換工作表後各只領用同意 1 次', async () => {
    now += DAY;
    const sent = deferred();
    const answerSuggestion = deferred();
    const sends = jest.fn();
    const service = await scriptRecognizer((socket, call) =>
      ready(socket, (value) => {
        sends(value);
        sent.resolve();
        void (call === 1 ? answerSuggestion.promise : Promise.resolve()).then(() =>
          socket.end(encodeRecognizerFrame({ kind: 'tableSuggestion', suggestion: tableMapping })),
        );
      }),
    );
    const { client } = scriptedClient(service.path);
    const { intake } = formalIntake(client);
    const rows =
      xlsxRow(1, xlsxTexts(1, 'Day', 'Value', 'Note')) +
      xlsxRow(2, xlsxTexts(2, '2026-12-22', '-1.25', '虛構')) +
      xlsxRow(3, xlsxTexts(3, '2026-12-23', '-2.50', '虛構'));
    try {
      const file = await upload(
        'XLSX',
        1,
        zipFixture(
          xlsxFixtureParts([
            { name: '甲', rows },
            { name: '乙', rows },
          ]),
        ),
      );
      const first = await intake.columns(file, actor, { sheet: '甲', headerRow: 1 });
      const suggest = (revision: string) =>
        intake.columns(file, actor, { suggestRevision: revision });
      expect(first.canSuggest).toBe(true);
      const parallel = suggest(first.revision);
      await sent.promise;
      await expect(suggest(first.revision)).rejects.toMatchObject({
        errorCode: 'IMPORT_RECOGNITION_BUSY',
      });
      answerSuggestion.resolve();
      await expect(parallel).resolves.toMatchObject({ suggested: true });
      await expect(suggest(first.revision)).rejects.toBeDefined();
      const second = await intake.columns(file, actor, { sheet: '乙', headerRow: 1 });
      await expect(suggest(first.revision)).rejects.toBeDefined();
      await expect(suggest(second.revision)).resolves.toMatchObject({ suggested: true });
      await expect(suggest(second.revision)).rejects.toBeDefined();
      expect(sends).toHaveBeenCalledTimes(2);
      expect(debitRecord()?.used).toBe(2);
    } finally {
      answerSuggestion.resolve();
      intake.onModuleDestroy();
    }
  });

  it.each(['台灣午夜', '登入到期'] as const)(
    '編碼經過%s時扣頁與交付皆為 0 次',
    async (boundary) => {
      now += DAY;
      const expiresAt = now + 5000;
      const sends = jest.fn();
      const service = await scriptRecognizer((socket) => ready(socket, sends));
      const { close } = scriptedClient(service.path);
      const file = await upload('PDF');
      useFixturePreview(1);
      await approve(file, authorized(boundary === '登入到期' ? expiresAt : now + DAY));
      let encoded = false;
      const encode = wire.encodeRecognizerFrame;
      jest.spyOn(wire, 'encodeRecognizerFrame').mockImplementation((value) => {
        if ((value as { kind?: string }).kind === 'document') {
          encoded = true;
          now = boundary === '登入到期' ? expiresAt : now + 120_000;
        }
        return encode(value);
      });
      await review.drain();
      expect(encoded).toBe(true);
      expect(sends).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(1);
      expect(debitRecord()?.used).toBe(0);
    },
  );

  it('扣頁後跨台灣午夜時退回原日的扣頁', async () => {
    now += DAY;
    const sends = jest.fn();
    const service = await scriptRecognizer((socket) => ready(socket, sends));
    scriptedClient(service.path);
    const file = await upload('IMAGE');
    useFixturePreview(1);
    await approve(file, authorized());
    afterDebit(() => {
      expect(debitRecord()?.used).toBe(1);
      now += 120_000;
    });
    await review.drain();
    expect(sends).not.toHaveBeenCalled();
    expect(debitRecord()?.used).toBe(0);
    expect(await staging.recognitionUsage(owner)).toBe(0);
  });

  it.each(['扣頁前驗權', '扣頁答覆', '扣頁後驗權'] as const)(
    '單次期限中止%s，下一位取得程序內名額',
    async (stage) => {
      now += DAY;
      const sends = jest.fn();
      const service = await scriptRecognizer((socket) =>
        ready(socket, (value) => {
          sends(value);
          socket.end(encodeRecognizerFrame({ kind: 'tableSuggestion', suggestion: tableMapping }));
        }),
      );
      const { client, close } = scriptedClient(service.path);
      const claim = client.claim.bind(client);
      const fastClaim = jest
        .spyOn(client, 'claim')
        .mockImplementationOnce((input) => claim({ ...input, deadlineAtMs: Date.now() + 200 }));
      const blocked = deferred();
      const release = deferred();
      let heldDebit = false;
      if (stage === '扣頁答覆')
        afterDebit(() => {
          if (heldDebit) return;
          heldDebit = true;
          blocked.resolve();
          return release.promise;
        });
      let checks = 0;
      const login = Object.assign(
        async () => {
          checks++;
          if (checks === (stage === '扣頁前驗權' ? 1 : stage === '扣頁後驗權' ? 2 : 0)) {
            blocked.resolve();
            await release.promise;
          }
          return true;
        },
        { sessionExpiresAt: now + DAY },
      );
      const file = await upload('PDF');
      useFixturePreview(1);
      await approve(file, login);
      const run = review.drain();
      try {
        await blocked.promise;
        const finished = await Promise.race([run.then(() => true), delay(releaseLimitMs, false)]);
        expect(finished).toBe(true);
        expect(sends).not.toHaveBeenCalled();
        expect(close).toHaveBeenCalledTimes(1);
      } finally {
        release.resolve();
        await run;
      }
      for (let attempt = 0; debitRecord()?.used && attempt < 300; attempt++) await delay(10);
      expect(debitRecord()?.used).toBe(0);
      fastClaim.mockRestore();
      const other = await table(await upload('CSV', 1, tableBytes, nextOwner));
      await expect(suggestColumns(other, authorized())).resolves.toMatchObject({ suggested: true });
      expect(sends).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(2);
      expect(await staging.recognitionUsage(nextOwner)).toBe(1);
      expect(await staging.recognitionUsage(owner)).toBe(0);
    },
  );

  it('正式背景工作只以固定碼記錄辨識失敗', async () => {
    now += DAY;
    const service = await scriptRecognizer((socket) =>
      ready(socket, () => {
        socket.end(encodeRecognizerFrame({ kind: 'error', code: 'subscription_limit' }));
      }),
    );
    const { client } = scriptedClient(service.path);
    const { intake, finished } = formalIntake(client);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const file = await upload('PDF');
      useFixturePreview(1);
      await consentFormal(intake, file);
      await finished;
      expect(warn).toHaveBeenCalledWith('IMPORT_RECOGNITION_QUOTA_EXHAUSTED');
    } finally {
      intake.onModuleDestroy();
    }
  });

  it.each(['PDF', 'CSV'] as const)('%s 登出與成員權限由同一個查詢判定', async (type) => {
    now += DAY;
    const sends = jest.fn();
    const service = await scriptRecognizer((socket) =>
      ready(socket, (value) => {
        sends(value);
        socket.end(encodeRecognizerFrame({ kind: 'error', code: 'auth_failed' }));
      }),
    );
    const { client } = scriptedClient(service.path);
    const { intake, finished } = formalIntake(client);
    let debited = false;
    let checkedSession = false;
    let revoked = false;
    afterDebit(() => {
      debited = true;
    });
    jest.spyOn(database.authSession, 'findUnique').mockImplementation(() => {
      if (debited) checkedSession = true;
      return {
        userId: owner.uploaderId,
        revokedAt: revoked ? new Date(now) : null,
        expiresAt: new Date(now + DAY),
      };
    });
    jest.spyOn(database.ledger, 'findUnique').mockImplementation(() => {
      if (checkedSession) revoked = true;
      return { archivedAt: null };
    });
    const combined = jest.spyOn(database.ledgerMember, 'findFirst').mockImplementation((query) => {
      if (!debited) return Promise.resolve({ userId: owner.uploaderId });
      revoked = true;
      const where = query?.where;
      expect(where).toMatchObject({
        ledgerId: owner.ledgerId,
        userId: owner.uploaderId,
        updatedAt: new Date(1),
        role: { in: ['OWNER', 'EDITOR'] },
        ledger: { archivedAt: null },
        user: {
          authSessions: {
            some: { id: actor.sid, revokedAt: null, expiresAt: { gt: new Date(now) } },
          },
        },
      });
      return Promise.resolve(null);
    });
    try {
      const file = await upload(type, 1, tableBytes);
      if (type === 'PDF') {
        useFixturePreview(1);
        await consentFormal(intake, file);
        await finished;
      } else {
        const preview = await intake.columns(file, actor, {});
        await intake
          .columns(file, actor, { suggestRevision: preview.revision })
          .catch(() => undefined);
      }
      expect(combined).toHaveBeenCalled();
      expect(revoked).toBe(true);
      expect(role).toBe('EDITOR');
      expect(sends).not.toHaveBeenCalled();
      expect(debitRecord()?.used).toBe(0);
    } finally {
      intake.onModuleDestroy();
    }
  });

  it('退回答覆卡住時以固定碼結束工作，晚到回覆只處理 1 次', async () => {
    now += DAY;
    const service = await scriptRecognizer((socket) => ready(socket, jest.fn()));
    scriptedClient(service.path);
    const file = await upload('PDF');
    useFixturePreview(1);
    const login = authorized(now + 10_000);
    await approve(file, login);
    const channel = staging['send'].bind(staging);
    const settle = deferred();
    const intercepted = jest
      .spyOn(
        staging as unknown as {
          send(operation: Operation | null, permitId?: string): Promise<unknown>;
        },
        'send',
      )
      .mockImplementation(async (operation, permitId) => {
        if (operation?.operation === 'settleRecognitionDebit') await settle.promise;
        const result = await channel(operation, permitId);
        if (operation?.operation === 'deductRecognition') now = login.sessionExpiresAt;
        return result;
      });
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const run = review.drain();
    try {
      // 退回最多等 5 秒。留足餘裕給忙碌的測試主機，仍可分辨一直卡住的情況。
      expect(await Promise.race([run.then(() => true), delay(12_000, false)])).toBe(true);
      expect(warn).toHaveBeenCalledWith('IMPORT_RECOGNITION_REFUND_TIMEOUT');
      expect(debitRecord()?.used).toBe(1);
    } finally {
      settle.resolve();
      await run;
    }
    expect(
      intercepted.mock.calls.filter(
        ([operation]) => operation?.operation === 'settleRecognitionDebit',
      ),
    ).toHaveLength(1);
  });

  it.each(['CSV', 'IMAGE'] as const)('%s 真正重送到額度切斷為止', async (type) => {
    now += DAY;
    const fixture = await realRecognizer(type === 'CSV' ? 'retryTableUpload' : 'retryImageUpload');
    const file = await upload(type);
    if (type === 'CSV') {
      const columns = await table(file);
      await suggestColumns(columns, authorized()).catch(() => undefined);
    } else {
      useFixturePreview(1);
      await approve(file, authorized());
      await review.drain();
    }
    await fixture.settled();
    const attempts = (await fixture.events()).filter((entry) => 'uploadAttempt' in entry);
    expect(attempts.length).toBeGreaterThan(1);
    expect(await fixture.events()).toContainEqual({ uploadCut: attempts.length });
    const bytes = fixture.received.reduce((sum, request) => sum + request.length, 0);
    const complete = fixture.received.filter(
      (request) => request.subarray(-13).toString() === 'FIXTURE_END\r\n',
    );
    const limit =
      type === 'CSV'
        ? tableSuggestionUploadLimit(' '.repeat(4096))
        : prepareRecognitionDocument({ sourceType: 'IMAGE', pages: [{ page: 1, png: fixturePng }] })
            .limitBytes;
    expect(bytes).toBeLessThanOrEqual(limit);
    expect(fixture.grantLimits).toEqual([limit]);
    expect(fixture.service.connections()).toBe(1);
    expect(fixture.gateLog).toHaveBeenCalledWith('GATE_LIMIT', expect.any(Number));
    expect(complete.length).toBeGreaterThan(0);
    expect(complete.length).toBeLessThanOrEqual(type === 'CSV' ? 3 : 1);
    if (type === 'CSV') {
      const body = complete[0]!.toString().split('\r\n\r\n')[1]!.split('\n')[0]!;
      const input = JSON.parse(body) as { message: { content: { text: string }[] } };
      expect(Buffer.byteLength(input.message.content[0]!.text)).toBe(4096);
    }
    process.stdout.write(
      `T15c ${type} uploads=${attempts.length} complete=${complete.length} bytes=${bytes} limit=${limit}\n`,
    );
    expect(debitRecord()?.used).toBe(1);
  });

  it('不合格大圖在開額度與扣頁前拒絕', async () => {
    now += DAY;
    const service = await scriptRecognizer((socket) => ready(socket, jest.fn()));
    const { grant } = scriptedClient(service.path);
    const file = await upload('IMAGE');
    useFixturePreview(1);
    await approve(file, authorized());
    const oversized = Buffer.alloc(wire.recognizerPngBytes + 1);
    const end = fixturePng.length - 12;
    const added = oversized.length - fixturePng.length;
    fixturePng.copy(oversized, 0, 0, end);
    oversized.writeUInt32BE(added - 12, end);
    oversized.write('paDd', end + 4, 'ascii');
    const checksum = end + added - 4;
    oversized.writeUInt32BE(crc32(oversized.subarray(end + 4, checksum)), checksum);
    fixturePng.copy(oversized, end + added, end);
    jest
      .spyOn(ImportPreview.prototype, 'simulateSend')
      .mockImplementation((_scope, _copy, accept) => {
        accept([oversized]);
        return Promise.resolve(true);
      });
    await review.drain();
    expect(grant).not.toHaveBeenCalled();
    expect(service.connections()).toBe(0);
    expect(debitRecord()?.used).toBe(0);
  });

  it.each(['同步寫入丟錯', '交付前接收端斷線', '交付後接收端斷線'] as const)(
    '%s 時只退回確定未交付的扣頁',
    async (condition) => {
      now += DAY;
      const received = jest.fn();
      const service = await scriptRecognizer((socket) =>
        ready(socket, (value) => {
          received(value);
          socket.destroy();
        }),
      );
      const { close } = scriptedClient(service.path);
      const file = await upload('IMAGE');
      useFixturePreview(1);
      await approve(file, authorized());
      const connect = net.createConnection;
      let apiSocket: Socket | undefined;
      if (condition === '同步寫入丟錯')
        jest.spyOn(net, 'createConnection').mockImplementation((options) => {
          apiSocket = connect(options);
          return apiSocket;
        });
      afterDebit(async () => {
        if (condition === '交付前接收端斷線') {
          for (const socket of service.peers) socket.destroy();
          for (let attempt = 0; !close.mock.calls.length && attempt < 300; attempt++)
            await delay(5);
        }
        if (condition === '同步寫入丟錯') {
          if (!apiSocket) throw new Error('FIXTURE_SOCKET');
          jest.spyOn(apiSocket, 'write').mockImplementationOnce(() => {
            throw new Error('FIXTURE_WRITE');
          });
        }
      });
      await review.drain();
      for (
        let attempt = 0;
        condition !== '交付後接收端斷線' && debitRecord()?.used && attempt < 300;
        attempt++
      )
        await delay(10);
      expect(debitRecord()?.used).toBe(condition === '交付後接收端斷線' ? 1 : 0);
      expect(received).toHaveBeenCalledTimes(condition === '交付後接收端斷線' ? 1 : 0);
      expect(close).toHaveBeenCalledTimes(1);
    },
  );

  it('並行扣頁及退回只調整未交付的一筆', async () => {
    now += DAY;
    const files = await Promise.all([upload('CSV'), upload('CSV')]);
    const targets = await Promise.all(
      files.map(async (scope) => ({
        scope,
        contentVersion: (await document(scope)).contentVersion,
      })),
    );
    const bothDebited = deferred();
    let debits = 0;
    afterDebit(() => {
      if (++debits === 2) bothDebited.resolve();
      return bothDebited.promise;
    });
    const received = jest.fn();
    await Promise.all(
      targets.map((target, index) =>
        staging.deliverRecognition(
          target,
          100,
          () => true,
          authorized(),
          () => {
            if (index === 0) received();
          },
          undefined,
          () => index === 0,
        ),
      ),
    );
    expect(debits).toBe(2);
    expect(received).toHaveBeenCalledTimes(1);
    expect(debitRecord()?.used).toBe(1);
    expect(await staging.recognitionUsage(owner)).toBe(1);
  });

  it.each(['用量毀損', '執行緒退出', '執行緒無回覆'] as const)(
    '關閉有界並處理%s',
    async (fault) => {
      now += DAY;
      const service = await scriptRecognizer((socket) => ready(socket, jest.fn()));
      const { close } = scriptedClient(service.path);
      const file = await upload('IMAGE');
      useFixturePreview(1);
      const login = authorized(now + 30_000);
      await approve(file, login);
      const worker = staging['worker']!;
      const exited = deferred();
      worker.once('exit', exited.resolve);
      const post = worker.postMessage.bind(worker);
      const terminate = jest.spyOn(worker, 'terminate');
      const settling = deferred();
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      jest
        .spyOn(worker, 'postMessage')
        .mockImplementation((message: { request?: Operation | null }) => {
          if (message.request?.operation === 'settleRecognitionDebit') {
            settling.resolve();
            if (fault === '用量毀損') sql("UPDATE recognition_usage SET perUser = 'broken'");
            if (fault === '執行緒退出') {
              void worker.terminate();
              return;
            }
            if (fault === '執行緒無回覆') return;
          }
          if (fault === '執行緒無回覆' && message.request === null) return;
          post(message);
        });
      afterDebit(() => {
        now = login.sessionExpiresAt;
      });
      const run = review.drain().catch(() => undefined);
      await settling.promise;
      const began = performance.now();
      await Promise.all([staging.onModuleDestroy(), run]);
      expect(performance.now() - began).toBeLessThan(8500);
      expect(close).toHaveBeenCalledTimes(1);
      expect(terminate).toHaveBeenCalled();
      // 關閉期限涵蓋發出終止指令。讀取磁碟前仍須等工作執行緒退出。
      await exited.promise;
      expect(debitRecord()?.used).toBe(1);
      expect(warn).toHaveBeenCalledWith(
        fault === '執行緒無回覆'
          ? 'IMPORT_RECOGNITION_REFUND_TIMEOUT'
          : 'IMPORT_STORAGE_UNAVAILABLE',
      );
      if (fault === '執行緒無回覆')
        expect(warn).toHaveBeenCalledWith('IMPORT_STAGING_SHUTDOWN_TIMEOUT');
    },
  );

  it.each(['撤權', '登入到期'] as const)(
    '真用戶端完成後等發布時%s，草稿及殘留皆為 0',
    async (reason) => {
      now += DAY;
      const fixture = await realRecognizer('document');
      const { intake, finished } = formalIntake(fixture.client);
      const expiresAt = now + 60_000;
      jest.spyOn(database.authSession, 'findUnique').mockImplementation(() => ({
        userId: owner.uploaderId,
        revokedAt: null,
        expiresAt: new Date(expiresAt),
      }));
      const waiting = deferred();
      const unblocked = deferred();
      const original = staging['publishAuthorized'].bind(staging);
      jest
        .spyOn(
          staging as unknown as {
            publishAuthorized: typeof original;
          },
          'publishAuthorized',
        )
        .mockImplementation((job, pages, check, guard) => {
          const lock = staging.serializeWithPosting(job, () => unblocked.promise);
          waiting.resolve();
          return original(job, pages, check, guard).finally(() => lock);
        });
      try {
        const file = await upload('IMAGE');
        useFixturePreview(1);
        await consentFormal(intake, file);
        await waiting.promise;
        await fixture.settled();
        if (reason === '撤權') role = 'VIEWER';
        else now = expiresAt;
        unblocked.resolve();
        await finished;
        role = 'EDITOR';
        expect(await staging.collection(file, 'drafts', { page: 1, limit: 10 })).toMatchObject({
          total: 0,
        });
        expect(intake['files']['images']['reviews'].size).toBe(0);
        expect(fixture.service.peers.size).toBe(0);
        expect(debitRecord()?.used).toBe(1);
        expect(fixture.received).toHaveLength(1);
        for (const { cwd, pid } of await fixture.events()) {
          if (cwd) expect(existsSync(cwd)).toBe(false);
          if (pid) expect(() => process.kill(pid, 0)).toThrow();
        }
      } finally {
        unblocked.resolve();
        intake.onModuleDestroy();
      }
    },
  );

  async function reopen() {
    revoke();
    await staging.sweep();
    manageImportPermit([IMPORT_RELEASE_CONFIRMATION], { root, generation }, permit);
    await staging.sweep();
  }

  function controlSuggestionTime() {
    let elapsed = 0;
    let onDeadline: (() => void) | undefined;
    jest.spyOn(performance, 'now').mockImplementation(() => elapsed);
    const schedule = global.setTimeout;
    jest.spyOn(global, 'setTimeout').mockImplementation(((run: () => void, delay: number) => {
      if (delay === 60_000) onDeadline = run;
      return schedule(run, delay);
    }) as typeof setTimeout);
    return (ms: number, fireTimer = true) => {
      elapsed += ms;
      if (fireTimer && elapsed >= 60_000) onDeadline?.();
    };
  }

  it.each(['PDF', 'CSV'] as const)(
    '%s 登入在扣頁後最後一次資料庫查詢到期，保留扣款但不交付',
    async (type) => {
      now += DAY;
      const expiresAt = now + 1;
      let debited = false;
      let checkedSession = false;
      let crossedDeadline = false;
      const actor = { sub: owner.uploaderId, sid: randomUUID(), email: 'fixture@example.invalid' };
      jest.spyOn(database.authSession, 'findUnique').mockImplementation(() => {
        if (debited) checkedSession = true;
        return { userId: owner.uploaderId, revokedAt: null, expiresAt: new Date(expiresAt) };
      });
      // 最後一次成員驗證尚未返回時，登入的固定期限剛好到期。
      jest.spyOn(database.ledger, 'findUnique').mockImplementation(() => {
        if (checkedSession) {
          now = expiresAt;
          crossedDeadline = true;
        }
        return { archivedAt: null };
      });
      afterDebit(() => {
        debited = true;
      });
      const intake = new ImportIntakeService(staging, prisma, {
        staging: { root, generation, clock },
        recognition: { recognize },
        tableSuggestion: { transport: { suggest } },
      });
      try {
        const scope = await upload(type);
        if (type === 'PDF') {
          const preview = await intake.page(scope, actor, 1);
          // 這裡使用另一個登入身分，檢查與同意須用同一個。
          const page = await intake.page(scope, actor, 1, {
            revision: preview.revision,
            kind: 'check',
            value: true,
          });
          const finished = deferred();
          const drain = staging.drain.bind(staging);
          jest.spyOn(staging, 'drain').mockImplementation(async (...args) => {
            try {
              return await drain(...args);
            } finally {
              finished.resolve();
            }
          });
          await intake.consent(scope, actor, {
            revision: page.revision,
            consent: true,
            reviewedPages: [1],
          });
          await finished.promise;
        } else {
          const preview = await intake.columns(scope, actor, {});
          expect(preview.canSuggest).toBe(true);
          const result = await intake
            .columns(scope, actor, { suggestRevision: preview.revision })
            .catch(() => undefined);
          expect(result).toBeUndefined();
        }
        expect(crossedDeadline).toBe(true);
        expect(recognize).not.toHaveBeenCalled();
        expect(suggest).not.toHaveBeenCalled();
        expect(debitRecord()?.used).toBe(1);
      } finally {
        intake.onModuleDestroy();
      }
    },
  );

  it('第 59,999.99 毫秒採用建議，更新後跨過 60 秒仍回報成功', async () => {
    now += DAY;
    const columns = await table();
    const pending = [...review['columns'].values()][0]!;
    const tick = controlSuggestionTime();
    let revision = pending.revision;
    Object.defineProperty(pending, 'revision', {
      get: () => revision,
      set: (next: string) => {
        revision = next;
        // 時鐘跨過期限時，同步採用仍在同一個執行步驟。
        tick(0.01, false);
      },
    });
    suggest.mockImplementationOnce(() => {
      tick(59_999.99, false);
      return Promise.resolve(tableMapping);
    });
    await expect(suggestColumns(columns)).resolves.toMatchObject({ suggested: true });
    expect(revision).not.toBe(columns.view.revision);
  });

  it('採用欄位建議前已到 60 秒，仍可用原版本人工對應', async () => {
    now += DAY;
    const columns = await table();
    const tick = controlSuggestionTime();
    suggest.mockImplementationOnce(() => {
      tick(60_000, false);
      return Promise.resolve(tableMapping);
    });
    await expect(suggestColumns(columns)).rejects.toBeDefined();
    await expect(
      review.applyColumns(columns.file, columns.doc, 'session', {
        revision: columns.view.revision,
        fields: {
          date: 'Day',
          amount: 'Value',
          title: 'Note',
          direction: '',
          currency: '',
          transfer: '',
        },
      }),
    ).resolves.toBeUndefined();
  });

  const interruptions = ['撤銷放行', '移出名單', '失去編輯權', '登入撤銷', '到期', '取消'] as const;
  const interruptedCalls = interruptions.flatMap(
    (state) =>
      [
        ['PDF', '扣頁答覆期間', state],
        ['CSV', '扣頁答覆期間', state],
        ['CSV', '扣頁前', state],
      ] as const,
  );

  it.each(interruptedCalls)('%s %s%s，替身沒收到呼叫', async (type, timing, state) => {
    now += DAY;
    let loggedIn = true;
    const scope = await upload(type);
    const change = async () => {
      if (state === '撤銷放行') revoke();
      if (state === '移出名單') allowList.length = 0;
      if (state === '失去編輯權') role = 'VIEWER';
      if (state === '登入撤銷') loggedIn = false;
      if (state === '到期') now += DAY;
      if (state === '取消') {
        const { version } = (await staging.batch(scope)) as { version: number };
        await staging.mutate(
          { action: 'cancel', scope, version, documentVersion: 1 },
          randomUUID(),
        );
        review.invalidate(scope);
      }
    };
    let changed = false;
    const interrupt = async () => {
      if (changed) return;
      changed = true;
      await change();
    };
    const authorized = async () => {
      if (timing === '扣頁前') await interrupt();
      return loggedIn;
    };
    if (timing === '扣頁答覆期間') afterDebit(interrupt);
    if (type === 'PDF') {
      await approve(scope, authorized);
      const drain = review.drain();
      if (state === '撤銷放行' || state === '移出名單')
        await expect(drain).rejects.toMatchObject({ errorCode: 'IMPORT_NOT_OPEN' });
      else await drain;
    } else {
      const columns = await table(scope);
      await expect(suggestColumns(columns, authorized)).rejects.toBeDefined();
    }
    expect(changed).toBe(true);
    expect(recognize).not.toHaveBeenCalled();
    expect(suggest).not.toHaveBeenCalled();
    expect(debitRecord()?.used).toBe(timing === '扣頁答覆期間' ? 1 : 0);
  });

  it('台灣午夜前扣頁不跨日交付，隔天仍可用完整 1 頁', async () => {
    now = initial + DAY + 119_999;
    const oldDay = now;
    await restart(1);
    const old = await table();
    const intercepted = afterDebit(() => {
      now += 1;
    });
    const result = await suggestColumns(old).catch(() => undefined);
    expect(suggest).not.toHaveBeenCalled();
    expect(result).toBeUndefined();
    expect(await staging.recognitionUsage(owner)).toBe(0);
    expect(debitRecord()).toEqual({ lastSeen: oldDay, used: 1 });
    intercepted.mockRestore();
    await expect(suggestColumns(await table())).resolves.toMatchObject({ suggested: true });
    expect(suggest).toHaveBeenCalledTimes(1);
    expect(await staging.recognitionUsage(owner)).toBe(1);
  });

  it('扣頁後驗權期間時間倒退，替身沒收到呼叫', async () => {
    now += DAY;
    const columns = await table();
    let charged = false;
    afterDebit(() => {
      charged = true;
      now += 2;
    });
    await expect(
      suggestColumns(columns, () => {
        if (charged) now -= 1;
        return Promise.resolve(true);
      }),
    ).rejects.toBeDefined();
    expect(suggest).not.toHaveBeenCalled();
    expect(debitRecord()?.used).toBe(1);
  });

  it('欄位建議重讀期間重新放行，舊請求不交付也不採用', async () => {
    now += DAY;
    const old = await table();
    const reopened = deferred();
    const read = staging.readPreviewOriginal.bind(staging);
    const intercepted = jest
      .spyOn(staging, 'readPreviewOriginal')
      .mockImplementationOnce(async (...args) => {
        const original = await read(...args);
        try {
          await reopen();
        } finally {
          reopened.resolve();
        }
        return original;
      });
    const result = await suggestColumns(old).catch(() => undefined);
    expect(suggest).not.toHaveBeenCalled();
    expect(result).toBeUndefined();
    await reopened.promise;
    intercepted.mockRestore();
    await expect(suggestColumns(await table(old.file))).resolves.toMatchObject({ suggested: true });
    expect(suggest).toHaveBeenCalledTimes(1);
  });

  it('撤銷放行會中止欄位建議，重新放行後捨棄舊回覆', async () => {
    now += DAY;
    const columns = await table();
    const started = deferred();
    const finish = deferred();
    suggest.mockImplementationOnce(async () => {
      started.resolve();
      await finish.promise;
      return tableMapping;
    });
    const pending = suggestColumns(columns).catch(() => undefined);
    await started.promise;
    try {
      await reopen();
      expect(suggest.mock.calls[0]?.[1].aborted).toBe(true);
    } finally {
      finish.resolve();
      await pending;
    }
    expect(await pending).toBeUndefined();
    await expect(suggestColumns(await table(columns.file))).resolves.toMatchObject({
      suggested: true,
    });
    expect(suggest).toHaveBeenCalledTimes(2);
  });

  it('欄位建議驗權花 61 秒，逾時釋放名額且不交付', async () => {
    now += DAY;
    const columns = await table();
    const other = await table();
    const tick = controlSuggestionTime();
    const checking = deferred();
    const resume = deferred();
    const pending = suggestColumns(columns, async () => {
      checking.resolve();
      await resume.promise;
      return true;
    }).catch(() => undefined);
    await checking.promise;
    tick(61_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      await expect(suggestColumns(other)).resolves.toMatchObject({ suggested: true });
    } finally {
      resume.resolve();
      await pending;
    }
    expect(await pending).toBeUndefined();
    expect(suggest).toHaveBeenCalledTimes(1);
    expect(await staging.recognitionUsage(owner)).toBe(1);
  });

  it('欄位建議在 59 秒回覆，回覆後驗權再等 2 秒則不採用', async () => {
    now += DAY;
    const columns = await table();
    const tick = controlSuggestionTime();
    const checking = deferred();
    const resume = deferred();
    let replied = false;
    suggest.mockImplementationOnce(() => {
      tick(59_000);
      replied = true;
      return Promise.resolve(tableMapping);
    });
    const pending = suggestColumns(columns, async () => {
      if (replied) {
        checking.resolve();
        await resume.promise;
      }
      return true;
    }).catch(() => undefined);
    await checking.promise;
    tick(2_000);
    resume.resolve();
    expect(await pending).toBeUndefined();
    expect(suggest).toHaveBeenCalledTimes(1);
    expect(suggest.mock.calls[0]?.[1].aborted).toBe(true);
  });

  const sent = () => recognize.mock.calls.map(([input]) => input.pages.map(({ page }) => page));

  it('33 頁送 17 次且兩種替身共用固定模型與告知', async () => {
    now += DAY;
    const pdf = await upload('PDF', 33);
    recognize.mockImplementation(await pixelAnswers(33));
    const first = await approve(pdf);
    expect(first.disclosure.fields).toContain('這次送 33 頁，每次最多 2 頁');
    await review.drain();
    expect(sent().map((pages) => pages.length)).toEqual([
      ...Array.from({ length: 16 }, () => 2),
      1,
    ]);
    expect(sent().flat()).toEqual(Array.from({ length: 33 }, (_, i) => i + 1));
    const columns = await table();
    expect(first.disclosure).toMatchObject({
      recipient: columns.view.disclosure!.recipient,
      purpose: columns.view.disclosure!.purpose,
      retention: columns.view.disclosure!.retention,
    });
    await suggestColumns(columns);
    for (const [input] of [...recognize.mock.calls, ...suggest.mock.calls])
      expect(input).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'medium' });
  });

  it('第 5 次失敗後從原第 9 頁重新同意，已完成的頁及草稿只保留 1 份', async () => {
    now += DAY;
    const [pdf, byPixels] = await Promise.all([upload('PDF', 13), pixelAnswers(13)]);
    recognize.mockImplementation((input) => {
      const result = byPixels(input);
      if (recognize.mock.calls.length === 5) throw new ImportRecognitionFailure('OTHER');
      return result;
    });
    const prior = await approve(pdf);
    await review.drain();
    await retry(pdf);
    await review.drain();
    expect(sent()).toEqual([
      [1, 2],
      [3, 4],
      [5, 6],
      [7, 8],
      [9, 10],
    ]);
    await expect(
      review.consent(pdf, 'session', { consent: true, revision: prior.revision }),
    ).rejects.toBeDefined();
    const next = await approve(pdf);
    expect(next).toMatchObject({ sourcePage: 9, pageCount: 5 });
    expect(next.revision).not.toBe(prior.revision);
    await review.drain();
    expect(sent().slice(5)).toEqual([[9, 10], [11, 12], [13]]);
    const drafts = (await staging.collection(pdf, 'drafts', { page: 1, limit: 100 })) as {
      items: { sourceOrdinals: number[] }[];
    };
    expect(
      drafts.items.map(({ sourceOrdinals }) => sourceOrdinals[0]).sort((a, b) => a! - b!),
    ).toEqual(Array.from({ length: 13 }, (_, i) => i + 1));
  });

  it('交易跨第 4 與第 5 頁時只保留 1 筆草稿及 2 處來源', async () => {
    now += DAY;
    const pdf = await upload('PDF', 5);
    recognize.mockImplementation(({ pages }) =>
      pages.map(({ page }): ImportPage => {
        if (page < 4) return { page, rows: [] };
        const values: DraftValues = {
          currency: 'TWD',
          ...(page === 4 ? { date: '2026-12-22' } : { amountMinor: '-125' }),
        };
        return {
          page,
          rows: [
            {
              ordinal: 1,
              disposition: 'continuation',
              reference: page === 4 ? 'DEMO' : 'DEMO+',
              currency: values.currency,
              amountMinor: values.amountMinor,
              positions: [{ page, row: 1 }],
            },
          ],
          drafts: [{ ...values, rowOrdinals: [1], issueCodes: [] }],
        };
      }),
    );
    await approve(pdf);
    await review.drain();
    expect(sent()).toEqual([[1, 2], [3, 4], [5]]);
    const drafts = (await staging.collection(pdf, 'drafts', { page: 1, limit: 100 })) as {
      items: { sourceOrdinals: number[] }[];
    };
    const rows = (await staging.collection(pdf, 'source-rows', { page: 1, limit: 100 })) as {
      items: { ordinal: number; positions: { page: number }[] }[];
    };
    expect(drafts.items).toHaveLength(1);
    const positions = rows.items
      .filter(({ ordinal }) => drafts.items[0]?.sourceOrdinals.includes(ordinal))
      .flatMap(({ positions }) => positions);
    expect(positions).toEqual([
      { page: 4, row: 1 },
      { page: 5, row: 1 },
    ]);
  });

  it('逾時、輸出過長與格式錯誤依序降至 1、1、1，重啟仍有效', async () => {
    now += DAY;
    const pdf = await upload('PDF', 4);
    const failures: ImportRecognitionFailureKind[] = [
      'TIMEOUT',
      'OUTPUT_TOO_LONG',
      'INVALID_FORMAT',
    ];
    for (const [index, kind] of failures.entries()) {
      useFixturePreview(4);
      const max = [2, 1, 1][index]!;
      expect((await approve(pdf)).disclosure.fields).toContain(`每次最多 ${max} 頁`);
      recognize.mockRejectedValueOnce(new ImportRecognitionFailure(kind));
      await review.drain();
      await restart();
      await retry(pdf);
      expect((await staging.recognitionDocument(pdf))?.recognitionMaxPages).toBe([1, 1, 1][index]);
    }
    expect(sent()).toEqual([[1, 2], [1], [1]]);
    useFixturePreview(4);
    expect(
      (await review.preview(pdf, await document(pdf), 'session', 1)).disclosure.fields,
    ).toContain('每次最多 1 頁');
  });

  it.each(['TIMEOUT', 'OUTPUT_TOO_LONG', 'INVALID_FORMAT'] as const)(
    '%s 各自從上限 2 降為 1，重啟後逐頁送',
    async (kind) => {
      now += DAY;
      const pdf = await upload('PDF', 4);
      expect((await approve(pdf)).disclosure.fields).toContain('每次最多 2 頁');
      recognize.mockRejectedValueOnce(new ImportRecognitionFailure(kind));
      await review.drain();
      await restart();
      await retry(pdf);
      expect((await approve(pdf)).disclosure.fields).toContain('每次最多 1 頁');
      await review.drain();
      expect(sent()).toEqual([[1, 2], [1], [2], [3], [4]]);
    },
  );

  it.each(['LOGIN_EXPIRED', 'QUOTA_EXHAUSTED'] as const)(
    '%s 後仍維持每次 2 頁',
    async (failure) => {
      now += DAY;
      const pdf = await upload('PDF', 4);
      await approve(pdf);
      recognize.mockRejectedValueOnce(new ImportRecognitionFailure(failure));
      await review.drain();
      await restart();
      await retry(pdf);
      expect((await approve(pdf)).disclosure.fields).toContain('每次最多 2 頁');
      await review.drain();
      expect(sent()).toEqual([
        [1, 2],
        [1, 2],
        [3, 4],
      ]);
    },
  );

  it('每天最多 100 頁且重啟保留用量，兩次同時扣除只允許 1 次', async () => {
    now += DAY;
    recognize.mockImplementation(({ pages }) => pages.map(({ page }) => ({ page, rows: [] })));
    for (const count of [64, 35]) {
      const pdf = await upload('PDF', count);
      const preview = useFixturePreview(count);
      await approveCopy(pdf);
      await review.drain();
      preview.mockRestore();
    }
    expect(await staging.recognitionUsage(owner)).toBe(99);
    await restart();
    expect(await staging.recognitionUsage(owner)).toBe(99);
    const file = await upload('CSV');
    const send = jest.fn();
    const deliver = () =>
      staging.deliverRecognition(
        { scope: file, contentVersion: 1 },
        100,
        () => true,
        undefined,
        send,
      );
    await Promise.all([deliver(), deliver()]);
    expect(send).toHaveBeenCalledTimes(1);
    const pdf = await upload('PDF');
    await approve(pdf);
    await review.drain();
    await expect(suggestColumns(await table())).rejects.toBeDefined();
    expect(sent().flat()).toHaveLength(99);
    expect(suggest).not.toHaveBeenCalled();
    expect(await staging.recognitionUsage(owner)).toBe(100);
  });

  it('台灣 23:59 與 00:00 分天，UTC 換日時仍沿用用量', async () => {
    now = initial + DAY + 60_000;
    await suggestColumns(await table());
    expect(await staging.recognitionUsage(owner)).toBe(1);
    now += 60_000;
    expect(await staging.recognitionUsage(owner)).toBe(0);
    await suggestColumns(await table());
    now += 8 * 60 * 60_000;
    expect(await staging.recognitionUsage(owner)).toBe(1);
    await suggestColumns(await table());
    expect(suggest).toHaveBeenCalledTimes(3);
    expect(await staging.recognitionUsage(owner)).toBe(2);
  });

  it.each(['新世代', '既有暫存庫補表'])(
    '%s 當天與重啟後不外送，隔天開放且可人工對應',
    async (scenario) => {
      if (scenario === '既有暫存庫補表') {
        review.close();
        await staging.onModuleDestroy();
        sql(
          'DROP TABLE recognition_usage; ALTER TABLE documents DROP COLUMN recognitionMaxPages; PRAGMA user_version = 0',
        );
        await start();
      }
      useFixturePreview(1);
      const pdf = await upload('PDF');
      await approve(pdf);
      await review.drain();
      const beforeRestart = await table();
      await expect(suggestColumns(beforeRestart)).rejects.toBeDefined();
      await restart();
      useFixturePreview(1);
      await approve(pdf);
      await review.drain();
      const manual = await table(beforeRestart.file);
      await expect(suggestColumns(manual)).rejects.toBeDefined();
      await review.applyColumns(manual.file, manual.doc, 'session', {
        revision: manual.view.revision,
        fields: {
          date: 'Day',
          amount: 'Value',
          title: 'Note',
          direction: '',
          currency: '',
          transfer: '',
        },
      });
      expect(recognize).not.toHaveBeenCalled();
      expect(suggest).not.toHaveBeenCalled();
      now += 120_000;
      await approve(pdf);
      await review.drain();
      await suggestColumns(await table());
      expect(sent()).toEqual([[1]]);
      expect(suggest).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['寫入失敗', '紀錄毀損', '讀不到紀錄', '時間倒退'])(
    '%s 時兩種替身都不呼叫',
    async (scenario) => {
      now += DAY;
      const pdf = await upload('PDF');
      const columns = await table();
      if (scenario === '寫入失敗')
        sql(
          "CREATE TRIGGER stop_usage BEFORE UPDATE ON recognition_usage BEGIN SELECT RAISE(ABORT, 'fault'); END",
        );
      if (scenario === '紀錄毀損') sql("UPDATE recognition_usage SET perUser = '{'");
      if (scenario === '讀不到紀錄') {
        sql('DROP TABLE recognition_usage');
        await restart();
      }
      if (scenario === '時間倒退') {
        now += 120_000;
        await suggestColumns(columns);
        now -= 1;
        suggest.mockClear();
      }
      await approve(pdf);
      await review.drain();
      await expect(suggestColumns(await table())).rejects.toBeDefined();
      expect(recognize).not.toHaveBeenCalled();
      expect(suggest).not.toHaveBeenCalled();
      if (scenario === '時間倒退') {
        now += 1;
        await approve(pdf);
        await review.drain();
        await suggestColumns(await table());
        expect(sent()).toEqual([[1]]);
        expect(suggest).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.each(['撤銷放行', '移出名單', '失去編輯權', '登入失效', '到期', '取消'])(
    '%s 後不交付下一次',
    async (scenario) => {
      now += DAY;
      const pdf = await upload('PDF', 5);
      let checks = 0;
      await approve(pdf, async () => {
        if (++checks !== 5) return true;
        if (scenario === '撤銷放行') manageImportPermit(['--revoke'], undefined, permit);
        if (scenario === '移出名單') allowList.length = 0;
        if (scenario === '失去編輯權') role = 'VIEWER';
        if (scenario === '登入失效') return false;
        if (scenario === '到期') now += DAY;
        if (scenario === '取消') {
          const { version } = (await staging.batch(pdf)) as { version: number };
          await staging.mutate(
            { action: 'cancel', scope: pdf, version, documentVersion: 1 },
            randomUUID(),
          );
          review.invalidate(pdf);
        }
        return true;
      });
      const draining = review.drain();
      if (scenario === '撤銷放行' || scenario === '移出名單')
        await expect(draining).rejects.toMatchObject({ errorCode: 'IMPORT_NOT_OPEN' });
      else await draining;
      expect(checks).toBe(5);
      expect(sent()).toEqual([[1, 2]]);
    },
  );

  it('核可後每次上限變更時不交付，重建預覽後使用新計畫', async () => {
    now += DAY;
    const pdf = await upload('PDF', 7);
    await approve(pdf);
    sql('UPDATE documents SET recognitionMaxPages = 2');
    await review.drain();
    expect(sent()).toEqual([]);
    expect((await approve(pdf)).disclosure.fields).toContain('每次最多 2 頁');
    await review.drain();
    expect(sent()).toEqual([[1, 2], [3, 4], [5, 6], [7]]);
  });

  it('文件呼叫中欄位建議立刻忙碌，同意與用量保留', async () => {
    now += DAY;
    const pdf = await upload('PDF');
    const columns = await table();
    const started = deferred();
    const finish = deferred();
    recognize.mockImplementationOnce(async (input) => {
      started.resolve();
      await finish.promise;
      return answer(input);
    });
    await approve(pdf);
    const processing = review.drain();
    await started.promise;
    try {
      await expect(suggestColumns(columns)).rejects.toMatchObject({
        errorCode: 'IMPORT_RECOGNITION_BUSY',
      });
      expect(suggest).not.toHaveBeenCalled();
      expect(await staging.recognitionUsage(owner)).toBe(1);
    } finally {
      finish.resolve();
      await processing;
    }
    await expect(suggestColumns(columns)).resolves.toMatchObject({ suggested: true });
    expect(suggest).toHaveBeenCalledTimes(1);
    expect(await staging.recognitionUsage(owner)).toBe(2);
  });

  it('欄位建議限 60 秒，捨棄晚到結果，文件等名額後成功', async () => {
    now += DAY;
    const pdf = await upload('PDF');
    const columns = await table();
    const other = await table();
    await review.drain();
    const started = deferred();
    const finish = deferred();
    let stopTimeout: (() => void) | undefined;
    const originalTimer = global.setTimeout;
    const timer = jest.spyOn(global, 'setTimeout').mockImplementation(((
      run: () => void,
      delay: number,
    ) => {
      if (delay === 60_000) stopTimeout = run;
      return originalTimer(run, delay);
    }) as typeof setTimeout);
    suggest.mockImplementationOnce(async () => {
      started.resolve();
      await finish.promise;
      return tableMapping;
    });
    const suggestion = suggestColumns(columns);
    const manual = expect(suggestion).rejects.toBeDefined();
    let processing: Promise<number> | undefined;
    try {
      await started.promise;
      await expect(suggestColumns(other)).rejects.toMatchObject({
        errorCode: 'IMPORT_RECOGNITION_BUSY',
      });
      await approve(pdf);
      processing = review.drain();
      expect(stopTimeout).toBeDefined();
      stopTimeout!();
      await manual;
      expect(suggest.mock.calls[0]?.[1].aborted).toBe(true);
      expect(suggest).toHaveBeenCalledTimes(1);
      await expect(suggestColumns(other)).rejects.toMatchObject({
        errorCode: 'IMPORT_RECOGNITION_BUSY',
      });
      expect(recognize).not.toHaveBeenCalled();
      await review.applyColumns(columns.file, columns.doc, 'session', {
        revision: columns.view.revision,
        fields: {
          date: 'Day',
          amount: 'Value',
          title: 'Note',
          direction: '',
          currency: '',
          transfer: '',
        },
      });
    } finally {
      timer.mockRestore();
      finish.resolve();
      await processing;
    }
    expect(sent()).toEqual([[1]]);
    await expect(suggestColumns(other)).resolves.toMatchObject({ suggested: true });
  });
});
