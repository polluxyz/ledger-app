/** 在隔離 SQLite 中驗證正式路由。只替換正式資料查詢與辨識。 */
import { initializeGenerationMarker } from '../src/imports/import-staging-disk';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Module, ValidationPipe, type INestApplication } from '@nestjs/common';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import request, { type Response } from 'supertest';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import type { ImportIntakeService } from '../src/imports/import-intake.service';
import { ImportIntakeModule } from '../src/imports/import-intake.module';
import { ImportPostingService } from '../src/imports/import-posting.service';
import { ImportStagingService } from '../src/imports/import-staging.service';
import type { ImportPage, SourceRow } from '../src/imports/import-staging.types';
import { PrismaService } from '../src/prisma/prisma.service';
import { receiptSourceFixture } from './import-desktop-source-fixtures';

type Result<M extends keyof ImportIntakeService> = ImportIntakeService[M] extends (
  ...args: never[]
) => infer R
  ? Awaited<R>
  : never;
type Review = Result<'review'>;
type Matching = Result<'matching'>;
type Columns = Result<'columns'>;
type Page = Result<'page'>;
type Batch = { id: string; version: number };
type Upload = { documentId: string; contentVersion: number; version: number };
type Documents = { items: { status: string }[] };

async function json<T>(call: PromiseLike<Response>): Promise<T> {
  return JSON.parse((await call).text) as T;
}

const owner = randomUUID();
const editor = randomUUID();
const ledger: string = randomUUID();
const otherLedger: string = randomUUID();
const generation = randomUUID();
const secret = 'synthetic-import-intake-test-key';
const csv = Buffer.from('Ref,Date,Details,CCY,Debit,Credit\nsample,2026-01-01,樣本,TWD,20,\n');
const account = randomUUID();
const category = randomUUID();
const supplies = randomUUID();
const otherCategory = randomUUID();
const incomeCategory = randomUUID();
const withKey = () => ({ 'Idempotency-Key': randomUUID() });
const version = (v: number) => ({ 'Import-Batch-Version': String(v) });
const fixture = (...path: string[]) => join(__dirname, '../src/imports/fixtures', ...path);

function receiptPage(adjusted: boolean): ImportPage {
  const values: [string, number][] = [
    ['牛奶', adjusted ? 11000 : 10000],
    ['雞蛋', 8000],
    ['衛生紙', 12000],
    ['洗衣精', 20000],
  ];
  if (adjusted) values.push(['Discount on 牛奶', -2000], ['Tax on 牛奶', 1000]);
  values.push(['Paid', 50000]);
  const rows = values.map(([reference, minor], index): SourceRow => ({
    ordinal: index + 1,
    reference,
    positions: [{ page: 1, region: { x: 24, y: 96 + index * 24, width: 200, height: 24 } }],
    disposition: reference === 'Paid' ? 'subtotal' : 'receipt-component',
    currency: 'TWD',
    minorUnitDigits: 2,
    amountMinor: String(minor),
  }));
  return {
    page: 1,
    rows,
    drafts: [
      {
        rowOrdinals: rows.map(({ ordinal }) => ordinal),
        issueCodes: [],
        date: '2026-12-18',
        currency: 'TWD',
        minorUnitDigits: 2,
        amountMinor: '-50000',
      },
    ],
  };
}

/** JWT 守衛以實際簽章與登入紀錄驗證請求。目錄與候選使用可變的虛構資料。 */
describe('正式匯入暫存及審核', () => {
  let app: INestApplication<Server>;
  let root: string;
  let now: number;
  let role: 'EDITOR' | 'VIEWER' | null;
  let membershipAt: number;
  let accountName: string;
  const sessions = new Map<string, { userId: string; revokedAt: Date | null; expiresAt: Date }>();
  const recognize = jest.fn<ImportPage[], [{ pages: { page: number }[] }]>(({ pages }) =>
    pages.map(({ page }) => ({ page, rows: [] })),
  );
  const postedDocuments = new Set<string>();
  const base = `/api/ledgers/${ledger}/import-batches`;
  let auth: { Authorization: string };
  let secondAuth: typeof auth;
  const prisma = {
    $queryRaw: () => [],
    authSession: { findUnique: ({ where }: { where: { id: string } }) => sessions.get(where.id) },
    ledgerMember: {
      findUnique: ({
        where: { ledgerId_userId: ids },
      }: {
        where: { ledgerId_userId: { ledgerId: string; userId: string } };
      }) => {
        if (![ledger, otherLedger].includes(ids.ledgerId)) return null;
        const active = ids.userId === owner ? role : ids.userId === editor ? 'EDITOR' : null;
        return active
          ? { role: active, updatedAt: new Date(membershipAt), ledger: { archivedAt: null } }
          : null;
      },
    },
    ledger: { findUnique: () => ({ archivedAt: null, currency: 'TWD' }) },
    account: {
      findMany: () => [
        { id: account, userId: owner, isTemporary: false, type: 'CASH', name: accountName },
      ],
    },
    category: {
      findMany: () => [
        { id: category, ledgerId: ledger, type: 'EXPENSE', name: '餐飲' },
        { id: supplies, ledgerId: ledger, type: 'EXPENSE', name: '日用品' },
        { id: incomeCategory, ledgerId: ledger, type: 'INCOME', name: '收入' },
        { id: otherCategory, ledgerId: otherLedger, type: 'EXPENSE', name: '他帳分類' },
      ],
    },
    importProposalResolution: { findMany: () => [] },
    importBatch: { findUnique: () => null },
    importSourceClaim: { findMany: () => [] },
    importSourceRow: {
      findFirst: ({ where }: { where: { documentId: string } }) =>
        postedDocuments.has(where.documentId) ? { id: where.documentId } : null,
    },
    transaction: { findMany: () => [] },
  };

  @Module({ providers: [{ provide: PrismaService, useValue: prisma }], exports: [PrismaService] })
  class DataModule {}

  async function login(userId: string, active = true) {
    const sid = randomUUID();
    if (active)
      sessions.set(sid, { userId, revokedAt: null, expiresAt: new Date(Date.now() + 60000) });
    const token = await app
      .get(JwtService)
      .signAsync({ sid, sub: userId, email: 'test@example.invalid' });
    return { Authorization: `Bearer ${token}` };
  }

  async function start(withProvider = true, withTableSuggestion = false) {
    const module = await Test.createTestingModule({
      imports: [
        ImportIntakeModule.register({
          imports: [DataModule, JwtModule.register({ secret, signOptions: { expiresIn: '1m' } })],
          staging: { root, generation, clock: () => now },
          recognition: withProvider
            ? {
                recognize,
                dailyPageLimit: 64,
              }
            : undefined,
          tableSuggestion: withTableSuggestion
            ? {
                transport: { suggest },
              }
            : undefined,
        }),
      ],
    }).compile();
    app = module.createNestApplication<INestApplication<Server>>();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
    auth = await login(owner);
    secondAuth = await login(editor);
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'import-intake-'));
    initializeGenerationMarker({ root, generation });
    now = Date.now() - 86_400_000;
    membershipAt = now;
    role = 'EDITOR';
    accountName = '錢包';
    recognize.mockClear();
    postedDocuments.clear();
    await start();
    now += 86_400_000;
  });

  const suggest = jest.fn<Promise<string>, [{ copy: string }]>().mockResolvedValue(
    JSON.stringify({
      status: 'MAPPING',
      mapping: {
        dates: { column: 1, format: 'ISO' },
        amount: { signed: 2, positive: 'CREDIT' },
        currency: { fixed: 'TWD' },
        numberFormat: { decimal: 'DOT', grouping: false },
      },
    }),
  );
  afterEach(async () => {
    await app?.close();
    sessions.clear();
    await rm(root, { recursive: true, force: true });
  });

  function create() {
    return json<Batch>(
      request(app.getHttpServer()).post(base).set(auth).set(withKey()).send({}).expect(201),
    );
  }

  function upload(
    batch: Awaited<ReturnType<typeof create>>,
    bytes: Buffer,
    sourceType: string,
    headers = withKey(),
  ) {
    return request(app.getHttpServer())
      .post(`${base}/${batch.id}/documents`)
      .set(auth)
      .set(headers)
      .set(version(batch.version))
      .field('sourceType', sourceType)
      .attach('file', bytes, 'sample');
  }

  async function untilDocument(batchId: string, status: string) {
    const client = request(app.getHttpServer());
    for (let attempt = 0; attempt < 80; attempt++) {
      const result = await json<Documents>(
        client.get(`${base}/${batchId}/documents`).set(auth).expect(200),
      );
      if (result.items[0]?.status === status) return result;
      await delay(10);
    }
    throw new Error(`文件沒有進入 ${status}`);
  }

  /** 同意前須由後端記錄每頁已檢查。每次檢查都會換版號。 */
  function checkPage(documentUrl: string, revision: string) {
    return json<Page>(
      request(app.getHttpServer())
        .post(`${documentUrl}/redactions`)
        .set(auth)
        .send({ page: 1, change: { kind: 'check', value: true, revision } })
        .expect(200),
    );
  }

  async function recognizedReceipt(source: ImportPage) {
    const batch = await create();
    recognize.mockReturnValueOnce([source]);
    const bytes = await readFile(fixture('files', 'receipt.png'));
    const { documentId } = await json<Upload>(upload(batch, bytes, 'IMAGE').expect(201));
    const client = request(app.getHttpServer());
    const url = `${base}/${batch.id}`;
    const doc = `${url}/documents/${documentId}`;
    const preview = await json<Page>(client.get(`${doc}/pages`).set(auth).expect(200));
    const page = await checkPage(doc, preview.revision);
    await client
      .post(`${doc}/consents`)
      .set(auth)
      .send({
        purpose: 'PAGE_RECOGNITION',
        consent: true,
        revision: page.revision,
        reviewedPages: [1],
      })
      .expect(200);
    await untilDocument(batch.id, 'REVIEW_READY');
    const review = () => json<Review>(client.get(`${url}/reviews`).set(auth).expect(200));
    return {
      client,
      url,
      review,
      documentId,
      scope: { batchId: batch.id, ledgerId: ledger, uploaderId: owner },
    };
  }

  function receiptRow(view: Review) {
    const rows = view.rows.filter((row) => 'receipt' in row);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    return { ...row, receipt: row.receipt! };
  }

  function receiptAction(row: ReturnType<typeof receiptRow>, mode: string) {
    return {
      kind: 'receipt',
      id: row.draftId,
      mode,
      paid: row.receipt.paid?.id,
      items: row.receipt.items.map(({ id, categoryId }, index) => ({
        id,
        categoryId: categoryId ?? (index < 2 ? category : supplies),
      })),
      adjustments: row.receipt.adjustments.map(({ id, itemId, kind }) => ({ id, itemId, kind })),
    };
  }

  test.each([false, true])('收據反覆切換 1、4、2 筆各 500 元，含調整：%s', async (adjusted) => {
    const { client, url, review, scope } = await recognizedReceipt(receiptPage(adjusted));
    let view = await review();
    const initial = receiptRow(view);
    expect(initial.draftId).not.toBe(initial.id);
    expect(initial.receipt).toMatchObject({
      mode: null,
      canEdit: true,
      plannedEntries: 0,
      difference: { minor: '0' },
      paid: { title: 'Paid', money: { minor: '50000' } },
    });
    expect(initial.receipt.categories).toHaveLength(2);
    expect(initial.receipt.categories).toContainEqual({ id: category, name: '餐飲' });
    expect(initial.receipt.categories).toContainEqual({ id: supplies, name: '日用品' });
    expect(initial.receipt.items.map(({ title }) => title)).toEqual([
      '牛奶',
      '雞蛋',
      '衛生紙',
      '洗衣精',
    ]);
    expect(initial.receipt.paid?.positions).toHaveLength(1);
    expect(new Set(initial.receipt.items.flatMap(({ positions }) => positions)).size).toBe(4);
    expect(
      initial.receipt.adjustments.map(({ kind, itemId, money }) => [kind, itemId, money?.minor]),
    ).toEqual(
      adjusted
        ? [
            ['DISCOUNT', initial.receipt.items[0]?.id, '-2000'],
            ['TAX', initial.receipt.items[0]?.id, '1000'],
          ]
        : [],
    );
    const matching = await json<Matching>(
      client.get(`${url}/matching`).query({ version: view.version }).set(auth).expect(200),
    );
    view = await json<Review>(
      client
        .post(`${url}/matching`)
        .set(auth)
        .send({
          scope: view.scope,
          version: view.version,
          action: {
            kind: 'match',
            revision: matching.revision,
            ids: matching.suggestedIds,
            account: '錢包',
            category: '餐飲',
          },
        })
        .expect(200),
    );
    const posting = new ImportPostingService(
      prisma as unknown as PrismaService,
      app.get(ImportStagingService),
      { clock: () => now },
    );
    for (const [mode, expected] of [
      ['TOTAL', 1],
      ['ITEMS', 4],
      ['CATEGORY', 2],
      ['TOTAL', 1],
      ['ITEMS', 4],
    ] as const) {
      const action = receiptAction(receiptRow(view), mode);
      if (mode === 'CATEGORY') action.items[1]!.categoryId = supplies;
      const previousVersion = view.version;
      view = await json<Review>(
        client
          .post(`${url}/decisions`)
          .set(auth)
          .send({
            scope: view.scope,
            version: view.version,
            action,
          })
          .expect(200),
      );
      expect(view.version).not.toBe(previousVersion);
      expect(receiptRow(view).receipt).toMatchObject({
        mode,
        plannedEntries: expected,
        difference: { minor: '0' },
      });
      expect(receiptRow(view).receipt.items[1]?.categoryId).toBe(action.items[1]?.categoryId);
      expect(view.selection.expected).toBe(0);
      view = await json<Review>(
        client
          .post(`${url}/selections`)
          .set(auth)
          .send({
            scope: view.scope,
            version: view.version,
            action: { kind: 'selectScope' },
          })
          .expect(200),
      );
      expect(view.selection.expected).toBe(expected);
      expect(view.selection.sourceRows).toBe(adjusted ? 7 : 5);
      expect(view.selection.totals[0]?.expense.minor).toBe('50000');
      const preview = await posting.preview(owner, scope, view.reviewVersion);
      expect(preview.summary.entries).toHaveLength(expected);
      if (mode === 'CATEGORY')
        expect(
          preview.summary.entries.map(({ amountMinor, categoryId }) => [amountMinor, categoryId]),
        ).toEqual([
          ['10000', category],
          ['40000', supplies],
        ]);
    }
  });

  test('收據嚴格驗證來源、權限與版本，更正品項後重新核對', async () => {
    const source = receiptPage(true);
    source.rows[0]!.amountMinor = '11100';
    const { client, url, review, scope, documentId } = await recognizedReceipt(source);
    let view = await review();
    let row = receiptRow(view);
    const other = await recognizedReceipt(receiptPage(true));
    const otherRow = receiptRow(await other.review());
    const decide = (action: object, status: number, authorization = auth) =>
      client
        .post(`${url}/decisions`)
        .set(authorization)
        .send({
          scope: view.scope,
          version: view.version,
          action,
        })
        .expect(status);
    const receipt = receiptAction(row, 'ITEMS');
    const item = receipt.items[0]!;
    const adjust = receipt.adjustments[0]!;
    for (const invalid of [
      { ...receipt, paid: item.id },
      { ...receipt, id: row.id },
      { ...receipt, id: otherRow.draftId },
      {
        ...receipt,
        items: [{ ...item, id: otherRow.receipt.items[0]!.id }, ...receipt.items.slice(1)],
      },
      { ...receipt, items: [{ ...item, id: `${documentId}:999` }, ...receipt.items.slice(1)] },
      { ...receipt, items: [item, ...receipt.items] },
      { ...receipt, items: receipt.items.slice(1) },
      { ...receipt, items: [{ ...item, categoryId: otherCategory }, ...receipt.items.slice(1)] },
      { ...receipt, items: [{ ...item, categoryId: incomeCategory }, ...receipt.items.slice(1)] },
      { ...receipt, items: [{ ...item, amount: '110' }, ...receipt.items.slice(1)] },
      { ...receipt, adjustments: receipt.adjustments.slice(1) },
      { ...receipt, adjustments: [adjust, ...receipt.adjustments] },
      { ...receipt, adjustments: [{ ...adjust, kind: 'TAX' }, ...receipt.adjustments.slice(1)] },
      {
        ...receipt,
        adjustments: [{ ...adjust, itemId: receipt.items[1]!.id }, ...receipt.adjustments.slice(1)],
      },
      {
        ...receipt,
        adjustments: [
          { ...adjust, itemId: otherRow.receipt.items[0]!.id },
          ...receipt.adjustments.slice(1),
        ],
      },
      { ...receipt, adjustments: [{ ...adjust, amount: '-20' }, ...receipt.adjustments.slice(1)] },
      { ...receipt, amount: '500' },
      { ...receipt, items: [null, ...receipt.items.slice(1)] },
      { ...receipt, items: [[item], ...receipt.items.slice(1)] },
    ])
      await decide(invalid, 400);
    await decide(receipt, 404, secondAuth);
    role = 'VIEWER';
    await decide(receipt, 403);
    role = 'EDITOR';
    const edit = {
      kind: 'edit',
      id: row.id,
      fields: {
        title: '繞過',
        date: '',
        amount: '500',
        direction: '支出',
        account: '',
        category: '',
        keepDuplicate: false,
        statementTotal: '500',
        statementReason: '繞過',
      },
    };
    await decide(edit, 400);
    await decide({ kind: 'reviewIndividually', id: row.id }, 400);
    const previous = view;
    view = await json<Review>(decide(receipt, 200));
    row = receiptRow(view);
    expect(row.receipt).toMatchObject({ difference: { minor: '100' }, plannedEntries: 0 });
    expect(row.receipt.issues.length).toBeGreaterThan(0);
    await client
      .post(`${url}/decisions`)
      .set(auth)
      .send({ scope: previous.scope, version: previous.version, action: receipt })
      .expect(409);
    await client
      .post(`${url}/selections`)
      .set(auth)
      .send({
        scope: view.scope,
        version: view.version,
        action: { kind: 'selectGroup', id: row.id, selected: true },
      })
      .expect(400);
    const posting = new ImportPostingService(
      prisma as unknown as PrismaService,
      app.get(ImportStagingService),
      { clock: () => now },
    );
    await expect(posting.preview(owner, scope, view.reviewVersion)).rejects.toMatchObject({
      errorCode: 'IMPORT_SNAPSHOT_CHANGED',
    });
    const fix = {
      kind: 'correctRow',
      id: row.draftId,
      itemId: item.id,
      amount: '110',
      reason: '回查原圖',
    };
    for (const invalid of [
      { ...fix, itemId: row.receipt.paid?.id },
      { ...fix, itemId: adjust.id },
      { ...fix, itemId: otherRow.receipt.items[0]!.id },
      { ...fix, amount: 110 },
      { ...fix, amount: '110.001' },
      { ...fix, amount: '0' },
      { ...fix, reason: '  ' },
      { ...fix, currency: 'TWD' },
    ])
      await decide(invalid, 400);
    const stale = view;
    view = await json<Review>(decide(fix, 200));
    expect(receiptRow(view).receipt).toMatchObject({
      mode: 'ITEMS',
      difference: { minor: '0' },
      items: [
        expect.objectContaining({ money: { currency: 'TWD', minor: '11000', decimalPlaces: 2 } }),
        ...row.receipt.items.slice(1),
      ],
    });
    expect(view.version).not.toBe(stale.version);
    await expect(posting.preview(owner, scope, stale.reviewVersion)).rejects.toMatchObject({
      errorCode: 'IMPORT_SNAPSHOT_CHANGED',
    });
    postedDocuments.add(documentId);
    view = await review();
    expect(receiptRow(view).receipt.canEdit).toBe(false);
    await decide(fix, 409);
    await decide(receipt, 409);
  });

  test('調整歸屬及品項分類不明時保留待核對，手動補齊後可選取', async () => {
    const source = receiptPage(true);
    source.rows[5]!.reference = 'Tax';
    const { client, url, review } = await recognizedReceipt(source);
    let view = await review();
    const matching = await json<Matching>(
      client.get(`${url}/matching`).query({ version: view.version }).set(auth).expect(200),
    );
    const { id: groupId, drafts } = matching.groups.find(({ role }) => role === 'ACCOUNT')!;
    view = await json<Review>(
      client
        .post(`${url}/matching`)
        .set(auth)
        .send({
          scope: view.scope,
          version: view.version,
          selections: [
            {
              groupId,
              draftIds: drafts.map(({ draftId }) => draftId),
              choice: { kind: 'EXISTING', id: account },
            },
          ],
        })
        .expect(200),
    );
    const row = receiptRow(view);
    const action = receiptAction(row, 'CATEGORY');
    const incomplete = {
      ...action,
      items: action.items.map((item, index) =>
        index === 0 ? { ...item, categoryId: null } : item,
      ),
    };
    const decide = (choice: object) =>
      json<Review>(
        client
          .post(`${url}/decisions`)
          .set(auth)
          .send({ scope: view.scope, version: view.version, action: choice })
          .expect(200),
      );
    view = await decide(incomplete);
    expect(receiptRow(view).receipt).toMatchObject({
      mode: 'CATEGORY',
      plannedEntries: 0,
      difference: null,
      adjustments: [expect.anything(), expect.objectContaining({ kind: 'TAX', itemId: null })],
      issues: ['請指定折扣或稅額所屬的品項', '請核對每個品項的分類'],
    });
    expect(view.bulkCount).toBe(0);
    view = await decide({
      ...action,
      adjustments: action.adjustments.map((adjustment) =>
        adjustment.kind === 'TAX' ? { ...adjustment, itemId: action.items[0]!.id } : adjustment,
      ),
    });
    expect(receiptRow(view).receipt).toMatchObject({
      plannedEntries: 2,
      difference: { minor: '0' },
      issues: [],
    });
    expect(view.bulkCount).toBe(7);
  });

  test('收據表頭可保留，已辨別的折扣及稅額仍須指定所屬品項', async () => {
    const { pages } = await receiptSourceFixture();
    const source = pages[0]!;
    const discount = source.rows.find(({ reference }) => reference === 'Discount on milk')!;
    const tax = source.rows.find(({ reference }) => reference === 'Tax on milk')!;
    discount.reference = 'Discount';
    tax.reference = 'Tax';
    const { client, url, review } = await recognizedReceipt(source);
    const view = await review();
    const row = receiptRow(view);
    expect(row.receipt).toMatchObject({
      mode: null,
      canEdit: true,
      difference: null,
      plannedEntries: 0,
      issues: ['請指定折扣或稅額所屬的品項'],
      adjustments: [
        { kind: 'DISCOUNT', itemId: null },
        { kind: 'TAX', itemId: null },
      ],
    });
    expect(view.bulkCount).toBe(0);
    const action = receiptAction(row, 'ITEMS');
    const assigned = action.adjustments.map((adjustment) => ({
      ...adjustment,
      itemId: row.receipt.items[0]!.id,
    }));
    const saved = await json<Review>(
      client
        .post(`${url}/decisions`)
        .set(auth)
        .send({
          scope: view.scope,
          version: view.version,
          action: { ...action, adjustments: assigned },
        })
        .expect(200),
    );
    expect(receiptRow(saved).receipt).toMatchObject({
      mode: 'ITEMS',
      difference: { minor: '0' },
      adjustments: assigned,
      issues: [],
    });
  });

  test.each(['missing', 'opaque', 'multiple'])('收據辨識未確定：%s', async (reason) => {
    const source = receiptPage(true);
    if (reason === 'missing') source.rows.at(-1)!.reference = 'Grand total';
    if (reason === 'opaque')
      source.rows.slice(0, 6).forEach((row, index) => {
        row.reference = `R0${index + 1}`;
      });
    if (reason === 'multiple')
      source.rows.push({
        ...source.rows.at(-1)!,
        ordinal: 8,
        positions: [{ page: 1, region: { x: 24, y: 264, width: 200, height: 24 } }],
      });
    const { client, url, review } = await recognizedReceipt(source);
    const view = await review();
    const row = receiptRow(view);
    expect(row.receipt).toMatchObject({ mode: null, canEdit: false, plannedEntries: 0 });
    expect(row.receipt.issues.length).toBeGreaterThan(0);
    if (reason === 'missing' || reason === 'multiple') expect(row.receipt.paid).toBeNull();
    await client
      .post(`${url}/decisions`)
      .set(auth)
      .send({
        scope: view.scope,
        version: view.version,
        action: receiptAction(row, 'TOTAL'),
      })
      .expect(400);
    expect(view.bulkCount).toBe(0);
  });

  test('JWT、帳本角色、上傳者和驗證白名單', async () => {
    const client = request(app.getHttpServer());
    await client.get(base).expect(401);
    await client
      .get(base)
      .set(await login(owner, false))
      .expect(401);
    const { id } = await create();
    await client.get(`${base}/${id}/reviews`).set(secondAuth).expect(404);
    await client
      .get(`${base.replace(ledger, otherLedger)}/${id}/reviews`)
      .set(auth)
      .expect(404);
    await client.get(`${base}/${id}/reviews?uploaderId=${editor}`).set(auth).expect(400);
    role = 'VIEWER';
    await client.get(`${base}/${id}/reviews`).set(auth).expect(403);
    await expect(
      app.get(ImportStagingService).batch({ batchId: id, ledgerId: ledger, uploaderId: owner }),
    ).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    role = null;
    await client.get(`${base}/${id}/documents`).set(auth).expect(404);
  });

  test('上傳防重、文件進度及 T10 使用相同審核版本', async () => {
    const batch = await create();
    const headers = withKey();
    const response = await json<Upload>(
      upload(batch, csv, 'CSV', headers).expect(201).expect('Cache-Control', 'private, no-store'),
    );
    const replay = await json<Upload>(upload(batch, csv, 'CSV', headers).expect(201));
    expect(replay).toEqual(response);
    await upload(batch, Buffer.concat([csv, csv]), 'CSV', headers).expect(409);
    const client = request(app.getHttpServer());
    const rootUrl = `${base}/${batch.id}`;
    await untilDocument(batch.id, 'REVIEW_READY');
    const view = await json<Review>(client.get(`${rootUrl}/reviews`).set(auth).expect(200));
    expect(view.documents).toEqual([
      expect.objectContaining({ state: 'ready', pagesDone: 1, draftCount: 1 }),
    ]);
    expect(view.rows).toHaveLength(1);
    const staging = app.get(ImportStagingService);
    const posting = new ImportPostingService(prisma as unknown as PrismaService, staging, {
      clock: () => now,
    });
    const scope = { batchId: batch.id, uploaderId: owner, ledgerId: ledger };
    const reference = await posting.reviewSession().preview(scope, {
      filter: 'ALL',
      page: 1,
      limit: 12,
    });
    expect(view.reviewVersion).toEqual({ version: reference.version, filter: 'ALL' });
    accountName = '改名後的錢包';
    await client
      .post(`${rootUrl}/selections`)
      .set(auth)
      .send({
        scope: view.scope,
        version: view.version,
        action: { kind: 'selectScope' },
      })
      .expect(409);
  });

  test('遮蔽版本、程序重啟與外送到期', async () => {
    const batch = await create();
    const bytes = await readFile(fixture('preview-files', 'transparent.png'));
    const uploaded = await json<Upload>(upload(batch, bytes, 'IMAGE').expect(201));
    const url = `${base}/${batch.id}/documents/${uploaded.documentId}`;
    const client = () => request(app.getHttpServer());
    const page = () => client().get(`${url}/pages?page=1`).set(auth).expect(200);
    const first = await json<Page>(page());
    const masked = await json<Page>(
      client()
        .post(`${url}/redactions`)
        .set(auth)
        .send({
          page: 1,
          change: {
            kind: 'mask',
            value: true,
            revision: first.revision,
            rectangle: { left: 0, top: 0, right: 1, bottom: 1 },
          },
        })
        .expect(200),
    );
    expect(masked.image.pngBase64).not.toBe(first.image.pngBase64);
    await client()
      .post(`${url}/consents`)
      .set(auth)
      .send({
        purpose: 'PAGE_RECOGNITION',
        consent: true,
        revision: first.revision,
        reviewedPages: [1],
      })
      .expect(409);
    await app.close();
    await start();
    const rebuilt = await json<Page>(page());
    expect(rebuilt.revision).not.toBe(masked.revision);
    await client()
      .post(`${url}/consents`)
      .set(auth)
      .send({
        purpose: 'PAGE_RECOGNITION',
        consent: true,
        revision: rebuilt.revision,
        reviewedPages: [],
      })
      .expect(400);
    now += 24 * 60 * 60 * 1000;
    await client()
      .post(`${url}/consents`)
      .set(auth)
      .send({
        purpose: 'PAGE_RECOGNITION',
        consent: true,
        revision: rebuilt.revision,
        reviewedPages: [1],
      })
      .expect(409);
    expect(recognize).toHaveBeenCalledTimes(0);
  });

  test('配對、修正與選取共用 T10 候選及版本', async () => {
    const batch = await create();
    await upload(batch, csv, 'CSV').expect(201);
    await untilDocument(batch.id, 'REVIEW_READY');
    const rootUrl = `${base}/${batch.id}`;
    const client = request(app.getHttpServer());
    const preview = await json<Review>(client.get(`${rootUrl}/reviews`).set(auth).expect(200));
    const matching = await json<Matching>(
      client.get(`${rootUrl}/matching`).query({ version: preview.version }).set(auth).expect(200),
    );
    expect(matching.suggestedIds).toHaveLength(1);
    const matched = await json<Review>(
      client
        .post(`${rootUrl}/matching`)
        .set(auth)
        .send({
          scope: preview.scope,
          version: preview.version,
          action: {
            kind: 'match',
            revision: matching.revision,
            ids: matching.suggestedIds,
            account: '錢包',
            category: '餐飲',
          },
        })
        .expect(200),
    );
    const row = matched.rows[0]!;
    expect(row).toMatchObject({ account: '錢包', category: '餐飲' });
    const corrected = await json<Review>(
      client
        .post(`${rootUrl}/decisions`)
        .set(auth)
        .send({
          scope: matched.scope,
          version: matched.version,
          action: {
            kind: 'edit',
            id: row.id,
            fields: {
              title: '更正後摘要',
              date: '2026-01-03',
              amount: '19.50',
              direction: '支出',
              account: '錢包',
              category: '餐飲',
              keepDuplicate: false,
            },
          },
        })
        .expect(200),
    );
    expect(corrected.rows[0]).toMatchObject({
      title: '更正後摘要',
      date: '2026-01-03',
      money: { minor: '-1950' },
    });
    const decision = {
      scope: corrected.scope,
      version: corrected.version,
      action: { kind: 'reviewIndividually', id: row.id },
    };
    await client
      .post(`${rootUrl}/decisions`)
      .set(auth)
      .send({
        ...decision,
        action: { ...decision.action, unexpected: true },
      })
      .expect(400);
    const reviewed = await json<Review>(
      client.post(`${rootUrl}/decisions`).set(auth).send(decision).expect(200),
    );
    await client.post(`${rootUrl}/decisions`).set(auth).send(decision).expect(409);
    const selected = await json<Review>(
      client
        .post(`${rootUrl}/selections`)
        .set(auth)
        .send({
          scope: reviewed.scope,
          version: reviewed.version,
          action: { kind: 'select', id: row.id, selected: true },
        })
        .expect(200),
    );
    const posting = new ImportPostingService(
      prisma as unknown as PrismaService,
      app.get(ImportStagingService),
      { clock: () => now },
    );
    const result = await posting.preview(
      owner,
      { batchId: batch.id, ledgerId: ledger, uploaderId: owner },
      selected.reviewVersion,
    );
    expect(result.summary.counts).toMatchObject({ drafts: 1, plannedEntries: 1, linkOnly: 0 });
    expect(result.summary.entries[0]).toMatchObject({
      date: '2026-01-03',
      amountMinor: '1950',
      categoryId: category,
      movements: [{ accountId: account, amountMinor: '-1950' }],
    });
  });

  test('未知欄位保留人工對應，欄位與影像同意用途不能混用', async () => {
    const source = Buffer.from(
      'Recorded,Amount,Memo\n2026-01-01,-2,private-sample\n2026-01-02,-3,secret-other-row\n',
    );
    const batch = await create();
    const uploadResponse = await json<Upload>(upload(batch, source, 'CSV').expect(201));
    await untilDocument(batch.id, 'PAUSED');
    const url = `${base}/${batch.id}/documents/${uploadResponse.documentId}`;
    const client = request(app.getHttpServer());
    const columns = await json<Columns>(
      client
        .get(`${url}/columns`)
        .set(auth)
        .expect(200)
        .expect('Cache-Control', 'private, no-store'),
    );
    expect(columns.columns).toEqual(['Recorded', 'Amount', 'Memo']);
    expect(JSON.stringify(columns)).not.toContain('private-sample');
    expect(columns.canSuggest).toBe(false);
    await client
      .post(`${url}/columns`)
      .set(auth)
      .send({
        action: {
          kind: 'suggest',
          purpose: 'PAGE_RECOGNITION',
          consent: true,
          revision: columns.revision,
        },
      })
      .expect(400);
    await client
      .post(`${url}/columns`)
      .set(auth)
      .send({
        action: {
          kind: 'suggest',
          purpose: 'TABLE_COLUMNS',
          consent: true,
          revision: columns.revision,
        },
      })
      .expect(503);
    const command = {
      action: {
        kind: 'applyColumns',
        revision: columns.revision,
        fields: {
          date: 'Recorded',
          amount: 'Amount',
          title: 'Memo',
          direction: '',
          currency: '',
          transfer: '',
        },
      },
    };
    await client.post(`${url}/columns`).set(auth).send(command).expect(200, { published: true });
    await untilDocument(batch.id, 'REVIEW_READY');
    const view = await json<Review>(
      client.get(`${base}/${batch.id}/reviews`).set(auth).expect(200),
    );
    expect(view.rows.map((row) => row.money?.minor)).toEqual(['-200', '-300']);
    expect(view.rows.map(({ title }) => title)).toEqual(['private-sample', 'secret-other-row']);
  });

  test('欄位建議只送出核可副本，套用前不發布草稿', async () => {
    await app.close();
    await start(true, true);
    const source = Buffer.from(
      'Recorded,Amount,Private Memo\n2026-01-01,-22,marker-one\n2026-01-02,-33,marker-two\n',
    );
    const batch = await create();
    const uploaded = await json<Upload>(upload(batch, source, 'CSV').expect(201));
    await untilDocument(batch.id, 'PAUSED');
    const url = `${base}/${batch.id}/documents/${uploaded.documentId}/columns`;
    const client = request(app.getHttpServer());
    const preview = await json<Columns>(client.get(url).set(auth).expect(200));
    expect(preview.sample).toEqual([['0000-00-00', '-00']]);
    expect(preview.canSuggest).toBe(true);
    expect(suggest).toHaveBeenCalledTimes(0);
    const command = {
      action: {
        kind: 'suggest',
        purpose: 'TABLE_COLUMNS',
        consent: true,
        revision: preview.revision,
      },
    };
    const approved = await json<Columns>(client.post(url).set(auth).send(command).expect(200));
    expect(suggest).toHaveBeenCalledTimes(1);
    const sent = suggest.mock.calls[0]?.[0].copy ?? '';
    expect(sent).toContain('0000-00-00');
    expect(sent).not.toMatch(/2026|marker|Private Memo/);
    await client.post(url).set(auth).send(command).expect(409);
    const pending = await json<Review>(
      client.get(`${base}/${batch.id}/reviews`).set(auth).expect(200),
    );
    expect(pending.batchTotals.drafts).toBe(0);
    await client
      .post(url)
      .set(auth)
      .send({
        action: {
          kind: 'applyColumns',
          revision: approved.revision,
          fields: approved.fields,
        },
      })
      .expect(200, { published: true });
    const final = await json<Review>(
      client.get(`${base}/${batch.id}/reviews`).set(auth).expect(200),
    );
    expect(final.batchTotals.drafts).toBe(2);
  });

  test('補件及失權使舊影像同意失效，新同意僅辨識一次', async () => {
    const batch = await create();
    const bytes = await readFile(fixture('preview-files', 'transparent.png'));
    const uploaded = await json<Upload>(upload(batch, bytes, 'IMAGE').expect(201));
    const url = `${base}/${batch.id}/documents/${uploaded.documentId}`;
    const client = request(app.getHttpServer());
    const old = await json<Page>(client.get(`${url}/pages`).set(auth).expect(200));
    const current = await json<Batch>(client.get(`${base}/${batch.id}`).set(auth).expect(200));
    await client
      .post(`${base}/${batch.id}/documents`)
      .set(auth)
      .set(withKey())
      .set(version(current.version))
      .set('Import-Document-Version', '1')
      .field('sourceType', 'IMAGE')
      .field('documentId', uploaded.documentId)
      .attach('file', bytes, 'replacement.png')
      .expect(201);
    const approve = (revision: string) =>
      client
        .post(`${url}/consents`)
        .set(auth)
        .send({
          purpose: 'PAGE_RECOGNITION',
          consent: true,
          revision,
          reviewedPages: [1],
        });
    await approve(old.revision).expect(409);
    const newPreview = await json<Page>(client.get(`${url}/pages`).set(auth).expect(200));
    role = 'VIEWER';
    await approve(newPreview.revision).expect(403);
    role = 'EDITOR';
    membershipAt++;
    await approve(newPreview.revision).expect(409);
    expect(recognize).toHaveBeenCalledTimes(0);
    const unchecked = await json<Page>(client.get(`${url}/pages`).set(auth).expect(200));
    await approve(unchecked.revision).expect(400);
    // 離線替身每次收到同意都會換版號，須重新讀取才能檢查。
    const reopened = await json<Page>(client.get(`${url}/pages`).set(auth).expect(200));
    const latest = await checkPage(url, reopened.revision);
    await approve(latest.revision).expect(200, { consent: true });
    await untilDocument(batch.id, 'REVIEW_READY');
    await approve(latest.revision).expect(409);
    expect(recognize).toHaveBeenCalledTimes(1);
  });

  test('審核分頁拒絕以另一頁的來源列下決定', async () => {
    const batch = await create();
    const bytes = Buffer.from(
      'Ref,Date,Details,CCY,Debit,Credit\n' +
        Array.from(
          { length: 13 },
          (_, index) =>
            `r${index},2026-01-${String(index + 1).padStart(2, '0')},列,TWD,${index + 1},`,
        ).join('\n') +
        '\n',
    );
    await upload(batch, bytes, 'CSV').expect(201);
    await untilDocument(batch.id, 'REVIEW_READY');
    const url = `${base}/${batch.id}`;
    const client = request(app.getHttpServer());
    const first = await json<Review>(client.get(`${url}/reviews?page=1`).set(auth).expect(200));
    const second = await json<Review>(client.get(`${url}/reviews?page=2`).set(auth).expect(200));
    expect([first.rows.length, second.rows.length]).toEqual([12, 1]);
    expect(first.version).toBe(second.version);
    const change = { kind: 'skip', id: second.rows[0]!.id, skipped: true };
    await client
      .post(`${url}/decisions`)
      .set(auth)
      .send({
        scope: first.scope,
        version: first.version,
        action: change,
      })
      .expect(400);
    await client
      .post(`${url}/decisions`)
      .set(auth)
      .send({
        scope: second.scope,
        version: second.version,
        action: change,
      })
      .expect(200);
    const response = await json<Review>(
      client.get(`${url}/reviews?filter=skipped`).set(auth).expect(200),
    );
    expect(response.rows).toHaveLength(1);
    expect(response.rows[0]!.id).toBe(change.id);
  });

  test('缺辨識能力時仍能本機讀表，影像外送停用', async () => {
    await app.close();
    await start(false);
    const table = await create();
    await upload(table, csv, 'CSV').expect(201);
    await untilDocument(table.id, 'REVIEW_READY');

    const client = request(app.getHttpServer());
    for (const [file, type] of [
      ['transparent.png', 'IMAGE'],
      ['hidden-text.pdf', 'PDF'],
    ] as const) {
      const batch = await create();
      const uploaded = await json<Upload>(
        upload(batch, await readFile(fixture('preview-files', file)), type).expect(201),
      );
      await untilDocument(batch.id, 'PAUSED');
      const url = `${base}/${batch.id}/documents/${uploaded.documentId}`;
      const preview = await json<Page>(client.get(`${url}/pages?page=1`).set(auth).expect(200));
      expect(preview.canConsent).toBe(false);
      await client
        .post(`${url}/consents`)
        .set(auth)
        .send({
          purpose: 'PAGE_RECOGNITION',
          consent: true,
          revision: preview.revision,
          reviewedPages: [1],
        })
        .expect(503)
        .expect(({ body }) =>
          expect(body).toMatchObject({ errorCode: 'IMPORT_PROVIDER_UNAVAILABLE' }),
        );
    }
    expect(recognize).toHaveBeenCalledTimes(0);
  });

  test('OpenAPI（介面說明文件）只公開正式路徑', () => {
    const docs = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().addBearerAuth({ type: 'http', scheme: 'bearer' }, 'jwt').build(),
    );
    const routes = Object.keys(docs.paths);
    expect(routes).toHaveLength(16);
    expect(Object.values(docs.paths).flatMap((path) => Object.keys(path ?? {}))).toHaveLength(21);
    expect(routes.some((path) => path.includes('desktop-review'))).toBe(false);
    expect(
      docs.paths['/api/ledgers/{ledgerId}/import-batches/{id}/selections']?.post?.security,
    ).toEqual([{ jwt: [] }]);
    const decision = docs.components?.schemas?.DecisionDto;
    const action = decision && 'properties' in decision ? decision.properties?.action : undefined;
    expect(action && 'oneOf' in action ? action.oneOf : undefined).toEqual([
      { $ref: '#/components/schemas/EditActionDto' },
      { $ref: '#/components/schemas/SetTypeActionDto' },
      { $ref: '#/components/schemas/SkipActionDto' },
      { $ref: '#/components/schemas/ReviewActionDto' },
      { $ref: '#/components/schemas/ReceiptActionDto' },
      { $ref: '#/components/schemas/CorrectRowActionDto' },
      { $ref: '#/components/schemas/PairTransferActionDto' },
      { $ref: '#/components/schemas/LinkTransferActionDto' },
      { $ref: '#/components/schemas/UnlinkTransferActionDto' },
      {
        allOf: [
          { $ref: '#/components/schemas/ReceiptDetailsActionDto' },
          {
            type: 'object',
            properties: { kind: {}, id: {}, date: {}, merchant: {} },
            additionalProperties: false,
            anyOf: [{ required: ['date'] }, { required: ['merchant'] }],
          },
        ],
      },
    ]);
    expect(docs.components?.schemas?.ReceiptDetailsActionDto).toEqual({
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['receiptDetails'] },
        id: { type: 'string', format: 'uuid' },
        date: { type: 'string', format: 'date', pattern: '^(?!0000-)\\d{4}-\\d{2}-\\d{2}$' },
        merchant: { type: 'string', maxLength: 300 },
      },
      required: ['kind', 'id'],
    });
    const setTypeSchema = docs.components?.schemas?.SetTypeActionDto;
    expect(
      setTypeSchema && 'required' in setTypeSchema ? setTypeSchema.required?.toSorted() : undefined,
    ).toEqual(['flow', 'id', 'kind', 'type']);
    expect(setTypeSchema).toMatchObject({
      properties: {
        kind: { enum: ['setType'] },
        type: { enum: ['EXPENSE', 'INCOME', 'REFUND', 'FEE', 'TRANSFER'] },
        flow: { enum: ['IN', 'OUT'] },
        categoryId: { format: 'uuid' },
        transferAccountId: { format: 'uuid' },
      },
    });
    expect(docs.components?.schemas?.ReceiptItemDto).toMatchObject({
      properties: { categoryId: { type: 'string', format: 'uuid', nullable: true } },
    });
    expect(
      docs.paths['/api/ledgers/{ledgerId}/import-batches/{id}/reviews']?.get?.responses?.[200],
    ).toMatchObject({
      content: {
        'application/json': {
          schema: {
            properties: {
              categoryOptions: {
                items: {
                  properties: { id: { format: 'uuid' }, type: { enum: ['EXPENSE', 'INCOME'] } },
                },
              },
              rows: {
                items: {
                  properties: {
                    type: {
                      enum: ['EXPENSE', 'INCOME', 'REFUND', 'FEE', 'TRANSFER', null],
                      nullable: true,
                    },
                    flow: { enum: ['IN', 'OUT', null], nullable: true },
                    canSetType: { type: 'boolean' },
                    refundReferences: {
                      items: {
                        properties: {
                          id: { format: 'uuid' },
                          extent: { enum: ['FULL', 'PARTIAL'] },
                        },
                      },
                    },
                    draftId: { format: 'uuid' },
                    receipt: {
                      properties: {
                        mode: { enum: ['TOTAL', 'ITEMS', 'CATEGORY', null], nullable: true },
                        difference: { type: 'object', nullable: true },
                        adjustments: {
                          items: {
                            properties: {
                              itemId: { nullable: true },
                              kind: { enum: ['DISCOUNT', 'TAX'] },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
  });
});
