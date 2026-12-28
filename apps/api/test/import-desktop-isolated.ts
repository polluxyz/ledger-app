/** 啟動單獨測試模組。只允許暫存目錄、回環隨機埠與虛構成員。 */
import 'reflect-metadata';
import { batchFixturePages } from './import-batch-fixtures';
import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { mock } from 'node:test';
import { Readable } from 'node:stream';
import { ValidationPipe, type ExecutionContext, type INestApplication } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { LLM_PROVIDER } from '../src/ai/llm-provider';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import { validateEnv } from '../src/config/env.validation';
import { ImportStagingTestModule } from '../src/imports/import-staging-test.module';
import { ImportStagingService } from '../src/imports/import-staging.service';
import { initializeGenerationMarker } from '../src/imports/import-staging-disk';
import { createStagedReviewSession } from '../src/imports/import-review-staging';
import type { ImportPage } from '../src/imports/import-staging.types';
import {
  fixtureRecognizer,
  receiptPng,
  refundStatementPdf,
  statementPdf,
  fixtureDate,
} from './import-desktop-fixtures';
import { xlsxAppRows, xlsxFixtureParts, zipFixture } from '../src/imports/import-xlsx.fixture-spec';
import { PrismaService } from '../src/prisma/prisma.service';

const ledgerId = '3dda6fdf-2263-4cc2-9448-cdd5d77eacfa';
const secondLedger = 'b99eb209-20ea-4ea9-8795-b50325e63422';
const ids = {
  a: '5eb98a88-2961-4a45-ab39-d2db9ae4d69f',
  b: 'e7905f39-14c8-4b4b-8541-946ced9f8989',
};
const cashId = '89e3e646-5f15-4423-833b-12cf858b4be3';
const cardId = '89e3e646-5f15-4423-833b-12cf858b4be4';
const categoryId = '613c7a62-54ce-4a9e-8ffa-bc4910216e68';
const incomeCategoryId = '613c7a62-54ce-4a9e-8ffa-bc4910216e69';
const suppliesCategoryId = '613c7a62-54ce-4a9e-8ffa-bc4910216e70';

async function serve(
  app: INestApplication,
  prefix: string,
  report: object,
  fixtures?: Record<string, string>,
  initialized?: () => void | Promise<void>,
) {
  app.setGlobalPrefix(prefix);
  app.useGlobalPipes(
    new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());
  if (initialized) {
    await app.init();
    try {
      await initialized();
    } catch (error) {
      await app.close();
      throw error;
    }
  }
  await app.listen(0, '127.0.0.1');
  process.stdout.write(JSON.stringify({ url: await app.getUrl(), fixtures }) + '\n');
  process.stdin.once('data', () => {
    void app.close().then(() => {
      process.stdout.write(JSON.stringify(report) + '\n');
      process.stdin.destroy();
    });
  });
}

/** 預先保存虛構收據來源，讓核對測試從已準備的草稿開始。 */
async function seedReceipts(staging: ImportStagingService, image: Buffer) {
  const owner = { ledgerId, uploaderId: ids.a };
  const batch = (await staging.mutate({ action: 'create', scope: owner }, randomUUID())) as {
    id: string;
    version: number;
  };
  const scope = { ...owner, batchId: batch.id };
  let { version } = batch;
  for (const hasItems of [false, true]) {
    const bytes = hasItems ? await receiptPng('#305b75') : image;
    const file = await staging.receive(scope, Readable.from([bytes]));
    const uploaded = (await staging.upload(scope, version, 'IMAGE', file, randomUUID())) as {
      documentId: string;
      version: number;
    };
    const document = { ...scope, documentId: uploaded.documentId };
    const rows: ImportPage['rows'] = (
      hasItems
        ? [
            ['牛奶', '10000'],
            ['雞蛋', '8000'],
            ['衛生紙', '12000'],
            ['洗衣精', '20000'],
          ]
        : []
    ).map(([reference, amountMinor], index) => ({
      ordinal: index + 2,
      reference: reference!,
      positions: [{ page: 1, region: { x: 10, y: 35 + index * 25, width: 180, height: 20 } }],
      disposition: 'receipt-item',
      currency: 'TWD',
      amountMinor,
    }));
    await staging.publishPage(await staging.claim(document), {
      page: 1,
      rows: [
        {
          ordinal: 1,
          reference: '實付',
          positions: [{ page: 1, region: { x: 10, y: 10, width: 180, height: 20 } }],
          disposition: 'receipt-paid',
          currency: 'TWD',
          amountMinor: '50000',
        },
        ...rows,
      ],
      drafts: [
        {
          date: hasItems ? '2026-12-19' : undefined,
          amountMinor: '-50000',
          currency: 'TWD',
          rowOrdinals: [1],
          issueCodes: [],
        },
      ],
    });
    version = ((await staging.batch(scope)) as { version: number }).version;
  }
}

const transferDate = '2026-12-10';
const transferReferences = [
  { id: 'a4c6d3e0-400b-4ebd-9a37-0f0c986d1c51', amount: 50000, title: '虛構既有繳款' },
  { id: 'a4c6d3e0-400b-4ebd-9a37-0f0c986d1c52', amount: 60000, title: '虛構本批已入帳' },
  { id: 'a4c6d3e0-400b-4ebd-9a37-0f0c986d1c53', amount: 80000, title: '虛構比對交易' },
] as const;

function transferCatalog(uploaderId: string) {
  return {
    accounts: [
      { id: cashId, name: '虛構錢包', type: 'CASH' as const },
      { id: cardId, name: '虛構信用卡', type: 'CREDIT_CARD' as const },
    ].map((item) => ({ ...item, ownerId: uploaderId, institutionId: null, isTemporary: false })),
    categories: [
      { id: categoryId, ledgerId, name: '旅遊花費', type: 'EXPENSE' as const },
      { id: incomeCategoryId, ledgerId, name: '其他收入', type: 'INCOME' as const },
      { id: suppliesCategoryId, ledgerId, name: '日常用品', type: 'EXPENSE' as const },
    ],
  };
}

/** 直接保存虛構帳單的核對資料，整套瀏覽器操作都不送辨識。 */
async function seedTransfers(staging: ImportStagingService) {
  const owner = { ledgerId, uploaderId: ids.a };
  const batch = (await staging.mutate({ action: 'create', scope: owner }, randomUUID())) as {
    id: string;
    version: number;
  };
  const scope = { ...owner, batchId: batch.id };
  const session = createStagedReviewSession(staging, {
    canEdit: () => true,
    readLedgerCurrency: () => 'TWD',
    readCatalog: () => transferCatalog(ids.a),
  });
  let { version } = batch;
  for (const entries of [
    [
      ['同頁扣款', -10000, false],
      ['同頁繳款', 10000, false],
      ['跨文件扣款', -20000, true],
      ['單列轉出', -30000, false],
      ['單列轉入', 40000, false],
      ['可連結繳款', 50000, false],
      ['本批重複繳款', 60000, false],
      ['另筆繳款', 80000, false],
    ],
    [['跨文件繳款', 20000, false]],
    [['分期繳款', -100, true]],
  ] as const) {
    const file = await staging.receive(scope, Readable.from(['title,amount\nfiction,1\n']));
    const uploaded = (await staging.upload(scope, version, 'CSV', file, randomUUID())) as {
      documentId: string;
    };
    const document = { ...scope, documentId: uploaded.documentId };
    const rows: ImportPage['rows'] = entries.map(([title, amount], index) => ({
      ordinal: index + 1,
      reference: title,
      description: title,
      currency: 'TWD',
      amountMinor: String(amount),
      disposition: 'keep',
      positions: [{ sheet: '虛構帳單', row: index + 1 }],
    }));
    if (entries[0][0] === '分期繳款')
      rows.push({
        ordinal: 2,
        reference: '分期 2/1',
        disposition: 'non-transaction',
        positions: [{ sheet: '虛構帳單', row: 1 }],
      });
    await staging.publishPage(await staging.claim(document), {
      page: 1,
      rows,
      drafts: entries.map(([title, amount, transfer], index) => ({
        date: amount === 20000 ? '2026-12-13' : transferDate,
        currency: 'TWD',
        amountMinor: title === '分期繳款' ? undefined : String(amount),
        rowOrdinals: [index + 1],
        issueCodes: transfer ? ['RECOGNIZED_PAYMENT_MATCH'] : [],
        candidateGroups: [
          {
            role: 'ACCOUNT',
            candidates: [
              {
                target: {
                  kind: 'ACCOUNT',
                  id: amount < 0 ? cashId : cardId,
                  ownerId: ids.a,
                },
                reason: '虛構已核對帳戶',
              },
            ],
            selection: { candidateIndex: 0, reason: '虛構已核對' },
          },
          {
            role: 'CATEGORY',
            candidates: [
              {
                target: {
                  kind: 'CATEGORY',
                  id: amount < 0 ? categoryId : incomeCategoryId,
                  ledgerId,
                },
                reason: '虛構已核對分類',
              },
            ],
            selection: { candidateIndex: 0, reason: '虛構已核對' },
          },
        ],
      })),
    });
    const query = { filter: 'ALL' } as const;
    await session.setDecision(scope, {
      ...query,
      version: (await session.preview(scope, query)).version,
      decision: {
        kind: 'CONTROL',
        documentId: document.documentId,
        origin: 'MANUAL',
        reason: '虛構帳單淨額',
        control: {
          kind: 'NET',
          currency: 'TWD',
          expectedMinor: String(entries.reduce((total, [, amount]) => total + amount, 0)),
        },
      },
    });
    version = ((await staging.batch(scope)) as { version: number }).version;
  }
}

async function startOrdinary(outbound: { outgoing: number }) {
  // 用一般根模組註冊路由。換掉設定、資料庫及模型，避免載入開發環境或發出請求。
  mock.method(ConfigModule, 'forRoot', () =>
    Promise.resolve({ module: ConfigModule, global: true }),
  );
  mock.method(ImportStagingService.prototype, 'onModuleInit', () => {
    throw new Error('一般啟動建立了匯入暫存');
  });
  const load = createRequire(__filename);
  const { AppModule } = load('../src/app.module.ts') as typeof import('../src/app.module');
  const result = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService)
    .useValue({})
    .overrideProvider(LLM_PROVIDER)
    .useValue({})
    .overrideProvider(ConfigService)
    .useValue(
      new ConfigService(
        validateEnv({
          DATABASE_URL: 'unused-test-only',
          JWT_SECRET: 'test-seed-only-not-a-real-secret',
        }),
      ),
    )
    .compile();
  await serve(result.createNestApplication({ logger: false }), 'api', outbound);
}

async function start() {
  if (process.env.NODE_ENV === 'production') throw new Error('正式環境禁止啟用匯入測試');
  const input = process.argv[2];
  if (!input) throw new Error('缺少專用暫存目錄');
  const sandbox = await realpath(input);
  if (
    dirname(sandbox) !== (await realpath(tmpdir())) ||
    !/^ledger-import-browser-[a-zA-Z0-9]{6}$/.test(basename(sandbox))
  )
    throw new Error('匯入測試須使用本次建立的專用暫存目錄');
  const root = join(sandbox, 'staging');
  if ((await realpath(root)) !== root) throw new Error('暫存目錄不能連至其他位置');
  const counts = { recognized: 0, suggested: 0, writes: 0, outgoing: 0 };
  // 後端只接收請求。連向任何服務都算一次失敗的對外嘗試。
  mock.method(Socket.prototype, 'connect', () => {
    counts.outgoing++;
    throw new Error('桌機測試禁止後端發起網路連線');
  });
  if (process.argv[3] === 'ordinary') {
    await startOrdinary(counts);
    return;
  }
  if (!lstatSync(join(root, 'generation'), { throwIfNoEntry: false })) {
    initializeGenerationMarker({ root, generation: 'desktop-isolated' });
  }
  const statement = statementPdf();
  const receipt = await receiptPng();
  const refund = refundStatementPdf();
  const recognize = fixtureRecognizer(statement, receipt, refund);
  function denyWrite(): never {
    counts.writes++;
    throw new Error('桌機測試不允許正式寫入');
  }
  const role = (ledger: string, uploader: string) => {
    if (ledger === ledgerId && uploader === ids.a) return 'OWNER';
    if (ledger === ledgerId && uploader === ids.b) return 'EDITOR';
    if (ledger === secondLedger && uploader === ids.b) return 'OWNER';
  };
  const membership = {
    ledger: { findUnique: () => ({ archivedAt: null }) },
    ledgerMember: {
      findUnique: ({
        where: {
          ledgerId_userId: { ledgerId: ledger, userId },
        },
      }: {
        where: { ledgerId_userId: { ledgerId: string; userId: string } };
      }) => {
        const value = role(ledger, userId);
        return value ? { role: value } : null;
      },
    },
    account: { create: denyWrite },
    category: { create: denyWrite },
    transaction: { create: denyWrite },
  };
  let initializingUsage = true;
  const transfers = process.argv[3] === 'transfers';
  const clock = () => Date.now() - (initializingUsage ? 86_400_000 : 0);
  const result = await Test.createTestingModule({
    imports: [
      ImportStagingTestModule.register(root, clock, membership, 'desktop-isolated', undefined, {
        clock,
        canEdit: ({ ledgerId, uploaderId }) => Boolean(role(ledgerId, uploaderId)),
        accessVersion: ({ ledgerId, uploaderId }) =>
          Promise.resolve(role(ledgerId, uploaderId) ? 1 : undefined),
        readLedgerCurrency: () => 'TWD',
        // 只補虛構配對線索。來源的方向及金額仍由草稿提供。
        hints: (_scope, documents) =>
          documents.flatMap(({ documentId, rows }) =>
            rows[0]?.positions.some((position) => 'page' in position)
              ? [
                  {
                    documentId,
                    direction: 'EXPENSE',
                    account: { name: '虛構錢包', type: 'CASH' },
                    categoryName: '旅遊花費',
                  },
                ]
              : [],
          ),
        readCatalog: ({ ledgerId, uploaderId }) =>
          transfers
            ? transferCatalog(uploaderId)
            : {
                accounts: [
                  {
                    id: cashId,
                    ownerId: uploaderId,
                    name: '虛構錢包',
                    type: 'CASH',
                    institutionId: null,
                    isTemporary: false,
                  },
                ],
                categories: [
                  { id: categoryId, ledgerId, name: '旅遊花費', type: 'EXPENSE' },
                  { id: incomeCategoryId, ledgerId, name: '其他收入', type: 'INCOME' },
                  { id: suppliesCategoryId, ledgerId, name: '日常用品', type: 'EXPENSE' },
                ],
              },
        references: ({ ledgerId, uploaderId }) => [
          {
            id: 'existing-demo',
            origin: 'EXISTING',
            ledgerId,
            uploaderId,
            visibleTo: uploaderId,
            accountId: cashId,
            date: fixtureDate(34),
            amountMinor: '-15500',
            currency: 'TWD',
            minorUnitDigits: 2,
            merchant: '松丘咖啡',
            reference: '松丘咖啡',
          },
          ...(transfers
            ? transferReferences.map(({ id, amount, title }, index) => ({
                id,
                origin: 'EXISTING' as const,
                ledgerId,
                visibleTo: uploaderId,
                accountId: cashId,
                transferAccountId: cardId,
                transactionType: 'TRANSFER' as const,
                currency: 'TWD',
                amountMinor: String(-amount),
                date: transferDate,
                merchant: title,
                transferEvidence: {
                  cents: amount,
                  at: new Date(transferDate),
                  ...(index === 1 && { batchDisposition: 'CREATED' as const }),
                },
              }))
            : []),
        ],
        recognize: async ({ pages, ...settings }) => {
          counts.recognized += pages.length;
          const replies = [];
          for (const page of pages) replies.push(await recognize({ ...settings, ...page }));
          return batchFixturePages(replies);
        },
        transport: {
          suggest: ({ copy }) => {
            counts.suggested++;
            // 只從 S3 遮蔽副本讀欄位，無法取得原始表格。
            const { headers } = JSON.parse(copy) as {
              headers: { column: number; label: string }[];
            };
            const find = (label: string) =>
              headers.find((header) => header.label === label)?.column;
            const date = find('Day');
            const amount = find('Value');
            const currency = find('Currency');
            return Promise.resolve(
              JSON.stringify(
                date && amount && currency
                  ? {
                      status: 'MAPPING',
                      mapping: {
                        dates: { column: date, format: 'ISO' },
                        amount: { signed: amount, positive: 'CREDIT' },
                        currency: { column: currency },
                        numberFormat: { decimal: 'DOT', grouping: false },
                      },
                    }
                  : { status: 'UNSURE' },
              ),
            );
          },
        },
      }),
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue({
      canActivate(context: ExecutionContext) {
        const request = context.switchToHttp().getRequest<{
          headers: Record<string, unknown>;
          user?: { sub: string };
        }>();
        const name = request.headers['x-import-test-identity'];
        if (name !== 'a' && name !== 'b') return false;
        request.user = { sub: ids[name] };
        return true;
      },
    })
    .compile();
  const app = result.createNestApplication({ logger: false });
  await serve(
    app,
    'test-api',
    counts,
    {
      statement: statement.toString('base64'),
      receipt: receipt.toString('base64'),
      refund: refund.toString('base64'),
      workbook: zipFixture(
        xlsxFixtureParts([
          { name: '匯出', rows: xlsxAppRows(3) },
          { name: '另一份匯出', rows: xlsxAppRows(1) },
        ]),
      ).toString('base64'),
    },
    async () => {
      initializingUsage = false;
      if (process.argv[3] === 'receipts')
        await seedReceipts(result.get(ImportStagingService), receipt);
      if (transfers) await seedTransfers(result.get(ImportStagingService));
    },
  );
}

void start().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
