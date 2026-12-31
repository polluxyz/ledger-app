/** 用隔離暫存、虛構文件及可控制時鐘驗證核對決定的生命週期。 */
import { initializeGenerationMarker } from './import-staging-disk';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../prisma/prisma.service';
import { IMPORT_STAGING_OPTIONS, ImportStagingService } from './import-staging.service';
import { makePdf } from './import-test-pdf.fixture-spec';
import { DAY, type BatchScope, type ReviewDecision } from './import-staging.types';

const owner = { ledgerId: randomUUID(), uploaderId: randomUUID() };
const initial = Date.UTC(2026, 11, 18);
const generation = 'review-fixture';
const csv = 'name,amount\nsynthetic,50\n';
const source = (ordinal: number, pdf = false) => ({
  ordinal,
  reference: 'fixture-' + ordinal,
  disposition: 'KEEP',
  positions: [pdf ? { page: 1, row: ordinal } : { sheet: 'CSV', row: ordinal }],
  currency: 'TWD',
  amountMinor: '50',
});
const draft = (ordinal: number) => ({
  issueCodes: [],
  rowOrdinals: [ordinal],
  date: '2026-12-18',
  currency: 'TWD',
  amountMinor: '50',
});

// 透過服務驗權及寫入。重啟後以唯讀連線查驗清除結果。
describe('匯入核對儲存', () => {
  let root: string;
  let now: number;
  let service: ImportStagingService;
  let close: (() => Promise<void>) | undefined;
  let role: string;

  async function start(epoch = generation): Promise<void> {
    const module = await Test.createTestingModule({
      providers: [
        ImportStagingService,
        {
          provide: IMPORT_STAGING_OPTIONS,
          useValue: { root, generation: epoch, clock: () => now },
        },
        {
          provide: PrismaService,
          useValue: {
            ledgerMember: { findUnique: () => ({ role }) },
            ledger: { findUnique: () => ({ archivedAt: null }) },
          },
        },
      ],
    }).compile();
    service = module.get(ImportStagingService);
    const instance = service;
    close = () => instance.onModuleDestroy();
    await instance.onModuleInit();
  }

  async function stop(): Promise<void> {
    await close?.();
    close = undefined;
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'ledger-t09a-'));
    now = initial;
    role = 'OWNER';
    initializeGenerationMarker({ root, generation });
    await start();
  });

  afterEach(async () => {
    await stop();
    await rm(root, { recursive: true, force: true });
  });

  async function create(): Promise<BatchScope> {
    const result = (await service.mutate({ action: 'create', scope: owner }, randomUUID())) as {
      id: string;
    };
    return { ...owner, batchId: result.id };
  }

  async function upload(
    scope: BatchScope,
    content: string | Buffer = csv,
    replacement?: { id: string; version: number },
  ) {
    const { version } = (await service.batch(scope)) as { version: number };
    const file = await service.receive(scope, Readable.from([Buffer.from(content)]));
    const { documentId } = (await service.upload(
      scope,
      version,
      Buffer.isBuffer(content) ? 'PDF' : 'CSV',
      file,
      randomUUID(),
      replacement,
    )) as { documentId: string };
    return { ...scope, documentId };
  }

  async function drafts(scope: BatchScope) {
    return (await service.collection(scope, 'drafts', { page: 1, limit: 100 })) as {
      items: { id: string; documentId: string; groupId: string }[];
    };
  }

  async function stage(scope: BatchScope, count = 1) {
    const doc = await upload(scope);
    const ordinals = Array.from({ length: count }, (_, index) => index + 1);
    await service.publishPage(await service.claim(doc), {
      page: 1,
      rows: ordinals.map((ordinal) => source(ordinal)),
      drafts: ordinals.map(draft),
    });
    return doc;
  }

  function correction(item: {
    id: string;
    documentId: string;
  }): Extract<ReviewDecision, { decisionKind: 'CORRECTION' }> {
    return {
      documentId: item.documentId,
      subjectKind: 'DRAFT',
      subjectId: item.id,
      decisionKind: 'CORRECTION',
      value: { amountMinor: '55' },
    };
  }

  function counts(): number[] {
    const db = new DatabaseSync(join(root, 'staging.sqlite'), { readOnly: true });
    try {
      return ['review_state', 'review_decisions', 'review_selections'].map((table) =>
        Number(db.prepare(`SELECT count(*) AS total FROM ${table}`).get()?.total),
      );
    } finally {
      db.close();
    }
  }

  it('重啟續辦 36 選 30 留 6，保留配對與修正，拒絕外傳同意', async () => {
    const scope = await create();
    await stage(scope, 36);
    const { items } = await drafts(scope);
    const first = items[0]!;
    const initialState = await service.readReviewState(scope);
    const edit = correction(first);
    const account = {
      documentId: first.documentId,
      subjectKind: 'DRAFT',
      subjectId: first.id,
      decisionKind: 'MATCH',
      role: 'ACCOUNT',
      value: { kind: 'EXISTING', id: randomUUID() },
    } as const;
    await expect(
      service.saveReviewState(scope, {
        expected: initialState.version,
        decisions: [
          {
            ...edit,
            value: { ...edit.value, consent: 'SYNTHETIC_CONSENT_MARKER' },
          } as ReviewDecision,
        ],
      }),
    ).rejects.toMatchObject({ errorCode: 'VALIDATION_FAILED' });
    const saved = await service.saveReviewState(scope, {
      expected: initialState.version,
      decisions: [edit, account],
      selections: items
        .slice(0, 30)
        .map(({ id, groupId }) => ({ draftId: id, groupId, mode: 'EXPLICIT' })),
    });
    expect(saved.version.decisionVersion).toBe(initialState.version.decisionVersion + 1);
    expect(saved.version.sourceVersion).toBe(initialState.version.sourceVersion);
    await stop();
    expect(counts()).toEqual([1, 2, 30]);
    expect(
      (await readFile(join(root, 'staging.sqlite'))).includes('SYNTHETIC_CONSENT_MARKER'),
    ).toBe(false);
    await start();
    const restored = await service.readReviewState(scope);
    expect(restored).toEqual(saved);
    expect(restored.decisions).toEqual(
      expect.arrayContaining([expect.objectContaining(edit), expect.objectContaining(account)]),
    );
    expect(restored.selections).toHaveLength(30);
    expect(
      items.filter(({ id }) => !restored.selections.some(({ draftId }) => draftId === id)),
    ).toHaveLength(6);
  });

  it('兩頁只能一方寫入，異批參照與來源版本衝突皆不留下部分決定', async () => {
    const scope = await create();
    await stage(scope);
    const entry = (await drafts(scope)).items[0]!;
    const other = await create();
    await stage(other);
    const foreign = (await drafts(other)).items[0]!;
    const before = await service.readReviewState(scope);
    await expect(
      service.saveReviewState(scope, {
        expected: before.version,
        decisions: [correction(entry), correction(foreign)],
      }),
    ).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
    expect(await service.readReviewState(scope)).toEqual(before);
    const attempts = await Promise.allSettled(
      [true, false].map((value) =>
        service.saveReviewState(scope, {
          expected: before.version,
          decisions: [
            correction(entry),
            {
              documentId: entry.documentId,
              subjectKind: 'DRAFT',
              subjectId: entry.id,
              decisionKind: 'SKIP',
              value,
            },
          ],
          selections: value
            ? [{ draftId: entry.id, groupId: entry.groupId, mode: 'EXPLICIT' }]
            : [],
        }),
      ),
    );
    expect(attempts.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    const rejected = attempts.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    expect(rejected?.reason as unknown).toMatchObject({ errorCode: 'IMPORT_VERSION_CONFLICT' });
    const won = await service.readReviewState(scope);
    const skip = won.decisions.find(({ decisionKind }) => decisionKind === 'SKIP');
    expect(won.selections).toHaveLength(skip?.value === true ? 1 : 0);
    await stage(scope);
    await expect(
      service.saveReviewState(scope, {
        expected: won.version,
        selections: [],
      }),
    ).rejects.toMatchObject({ errorCode: 'IMPORT_VERSION_CONFLICT' });
    const changed = await service.readReviewState(scope);
    expect(changed.version.sourceVersion).toBeGreaterThan(won.version.sourceVersion);
    expect(changed.version.decisionVersion).toBe(won.version.decisionVersion);
  });

  it('拒絕跨人、跨帳、失權及不同世代的讀寫', async () => {
    const scope = await create();
    await stage(scope);
    const { version } = await service.readReviewState(scope);
    for (const wrong of [
      { ...scope, uploaderId: randomUUID() },
      { ...scope, ledgerId: randomUUID() },
    ]) {
      await expect(service.readReviewState(wrong)).rejects.toMatchObject({
        errorCode: 'NOT_FOUND',
      });
      await expect(service.saveReviewState(wrong, { expected: version })).rejects.toMatchObject({
        errorCode: 'NOT_FOUND',
      });
    }
    role = 'VIEWER';
    await expect(service.readReviewState(scope)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    await expect(service.saveReviewState(scope, { expected: version })).rejects.toMatchObject({
      errorCode: 'FORBIDDEN',
    });
    role = 'OWNER';
    await expect(
      service.saveReviewState(scope, { expected: { ...version, generation: 'old' } }),
    ).rejects.toMatchObject({ errorCode: 'IMPORT_VERSION_CONFLICT' });
    const item = (await drafts(scope)).items[0]!;
    await service.saveReviewState(scope, { expected: version, decisions: [correction(item)] });
    await stop();
    await expect(start('restore-new-generation')).rejects.toMatchObject({
      errorCode: 'IMPORT_STORAGE_UNAVAILABLE',
    });
    await stop();
    expect(counts()).toEqual([1, 1, 0]);
  });

  it.each(['cancel', 'expiry'])(
    '共用提案的首份文件 %s 後保有另一份引用，最後清除',
    async (action) => {
      const scope = await create();
      const first = await stage(scope);
      now += DAY;
      const second = await stage(scope);
      const { items } = await drafts(scope);
      const proposalId = createHash('sha256').update('virtual-account-proposal').digest('hex');
      const decisions = items.flatMap((item): ReviewDecision[] => [
        {
          documentId: item.documentId,
          subjectKind: 'PROPOSAL',
          subjectId: proposalId,
          decisionKind: 'PROPOSAL',
          value: {
            kind: 'ACCOUNT',
            name: '虛構帳戶',
            type: 'CASH',
            draftIds: [item.id],
          },
        },
        {
          documentId: item.documentId,
          subjectKind: 'DRAFT',
          subjectId: item.id,
          decisionKind: 'MATCH',
          role: 'ACCOUNT',
          value: { kind: 'PROPOSAL', id: proposalId },
        },
      ]);
      const before = await service.readReviewState(scope);
      const saved = await service.saveReviewState(scope, { expected: before.version, decisions });
      expect(saved.decisions.map(({ expiresAt }) => expiresAt).sort()).toEqual([
        initial + 30 * DAY,
        initial + 30 * DAY,
        initial + 31 * DAY,
        initial + 31 * DAY,
      ]);
      if (action === 'cancel') {
        const { version } = (await service.batch(scope)) as { version: number };
        await service.mutate(
          { action: 'cancel', scope: first, version, documentVersion: 1 },
          randomUUID(),
        );
      } else {
        now = initial + 30 * DAY;
        await stop();
        await start();
      }
      const remaining = await service.readReviewState(scope);
      expect(remaining.decisions).toHaveLength(2);
      expect(
        remaining.decisions.every(
          ({ documentId, requiresReview }) => documentId === second.documentId && !requiresReview,
        ),
      ).toBe(true);
      await expect(
        service.saveReviewState(scope, { expected: saved.version, selections: [] }),
      ).rejects.toMatchObject({ errorCode: 'IMPORT_VERSION_CONFLICT' });
      now = initial + 31 * DAY;
      await service.sweep();
      await expect(service.readReviewState(scope)).rejects.toMatchObject({
        errorCode: 'NOT_FOUND',
      });
      await stop();
      expect(counts()).toEqual([0, 0, 0]);
    },
  );

  it('沿用既有提案的較早期限，取消原文件後保留有效引用', async () => {
    const scope = await create();
    const origin = await upload(scope);
    await service.publishPage(await service.claim(origin), {
      page: 1,
      rows: [],
      proposals: [{ kind: 'ACCOUNT', name: '辨識帳戶' }],
    });
    const proposals = () =>
      service.collection(scope, 'proposals', { page: 1, limit: 10 }) as Promise<{
        items: { id: string; documentId: string }[];
      }>;
    const proposal = (await proposals()).items[0]!;
    now += DAY;
    const active = await stage(scope);
    const item = (await drafts(scope)).items[0]!;
    const base = { documentId: item.documentId, subjectKind: 'DRAFT', subjectId: item.id } as const;
    const before = await service.readReviewState(scope);
    const saved = await service.saveReviewState(scope, {
      expected: before.version,
      decisions: [
        {
          ...base,
          decisionKind: 'MATCH',
          role: 'ACCOUNT',
          value: { kind: 'STAGED_PROPOSAL', id: proposal.id },
        },
        { ...base, decisionKind: 'REVIEWED', value: true },
      ],
      selections: [
        { draftId: item.id, groupId: item.groupId, mode: 'ALL_FILTERED', filter: 'ALL' },
      ],
    });
    expect(saved.decisions.map(({ expiresAt }) => expiresAt)).toEqual([
      initial + 30 * DAY,
      initial + 30 * DAY,
    ]);
    expect(saved.selections).toEqual([
      expect.objectContaining({ expiresAt: initial + 30 * DAY, requiresReview: false }),
    ]);
    const { version } = (await service.batch(scope)) as { version: number };
    await service.mutate(
      { action: 'cancel', scope: origin, version, documentVersion: 1 },
      randomUUID(),
    );
    expect((await proposals()).items).toEqual([
      expect.objectContaining({ id: proposal.id, documentId: active.documentId }),
    ]);
    const afterCancel = await service.readReviewState(scope);
    expect(afterCancel.decisions).toEqual(saved.decisions);
    expect(afterCancel.selections).toEqual(saved.selections);
    now = initial + 30 * DAY - 1;
    expect((await service.readReviewState(scope)).selections).toHaveLength(1);
    now += 1;
    await stop();
    await start();
    expect((await proposals()).items).toEqual([]);
    expect((await drafts(scope)).items).toHaveLength(1);
    expect(await service.readReviewState(scope)).toMatchObject({ decisions: [], selections: [] });
  });

  it('保存收據模式、手續費與帳單控制值，拒絕其他來源並使舊複核結果失效', async () => {
    const scope = await create();
    const doc = await stage(scope, 2);
    const { items } = await drafts(scope);
    const [first, second] = items;
    const base = {
      documentId: doc.documentId,
      subjectKind: 'DRAFT',
      subjectId: first!.id,
    } as const;
    const receipt = {
      ...base,
      decisionKind: 'RECEIPT',
      value: { mode: 'ITEMS', paidOrdinal: 1, items: [{ ordinal: 2 }] },
    } as const;
    const before = await service.readReviewState(scope);
    await expect(
      service.saveReviewState(scope, {
        expected: before.version,
        decisions: [
          correction(first!),
          { ...receipt, value: { ...receipt.value, paidOrdinal: 3 } },
        ],
      }),
    ).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
    expect(await service.readReviewState(scope)).toEqual(before);
    const saved = await service.saveReviewState(scope, {
      expected: before.version,
      decisions: [
        receipt,
        {
          ...base,
          decisionKind: 'DETAIL',
          value: {
            merchant: '虛構商家',
            fee: { currency: 'TWD', amountMinor: '50', included: true, draftId: second!.id },
            settlement: { currency: 'TWD', amountMinor: '50' },
          },
        },
        { ...base, decisionKind: 'REVIEWED', value: true },
        {
          documentId: doc.documentId,
          subjectKind: 'DOCUMENT',
          subjectId: randomUUID(),
          decisionKind: 'STATEMENT_CONTROL',
          value: { kind: 'BANK', currency: 'TWD', openingOrdinal: 1, closingOrdinal: 2 },
        },
      ],
    });
    expect(saved.decisions).toHaveLength(4);
    expect(saved.decisions.every(({ requiresReview }) => !requiresReview)).toBe(true);
    const edited = await service.saveReviewState(scope, {
      expected: saved.version,
      decisions: [correction(first!)],
    });
    expect(
      edited.decisions.find(({ decisionKind }) => decisionKind === 'REVIEWED')?.requiresReview,
    ).toBe(true);
  });

  it('讀回新舊單列轉帳決定，拒絕一般收支夾帶對方帳戶', async () => {
    const scope = await create();
    await stage(scope, 2);
    const [first, second] = (await drafts(scope)).items;
    const legacy = {
      documentId: first!.documentId,
      subjectKind: 'DRAFT',
      subjectId: first!.id,
      decisionKind: 'SINGLE_TRANSFER',
      value: true,
    } as const;
    const detail = {
      ...legacy,
      subjectId: second!.id,
      decisionKind: 'DETAIL',
      value: { kind: 'TRANSFER', transferAccountId: randomUUID() },
    } as const;
    const { version } = await service.readReviewState(scope);
    const { version: updated } = await service.saveReviewState(scope, {
      expected: version,
      decisions: [legacy, detail],
    });
    const restored = await service.readReviewState(scope);
    expect(restored.decisions).toEqual(
      expect.arrayContaining([expect.objectContaining(legacy), expect.objectContaining(detail)]),
    );
    await expect(
      service.saveReviewState(scope, {
        expected: updated,
        decisions: [{ ...detail, value: { ...detail.value, kind: 'EXPENSE' } }],
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(await service.readReviewState(scope)).toEqual(restored);
  });

  it('保留核對服務的摘要與較短期限，超過預覽期限時拒絕更新', async () => {
    const scope = await create();
    await stage(scope);
    const item = (await drafts(scope)).items[0]!;
    const before = await service.readReviewState(scope);
    const validUntil = initial + 10;
    const basisDigest = createHash('sha256').update('review-session-test').digest('hex');
    const expiresAt = initial + DAY;
    const saved = await service.saveReviewState(scope, {
      expected: { ...before.version, validUntil },
      decisions: [{ ...correction(item), basisDigest, expiresAt }],
      selections: [
        {
          draftId: item.id,
          groupId: item.groupId,
          mode: 'EXPLICIT',
          filter: 'ALL',
          basisDigest,
          expiresAt,
        },
      ],
    });
    expect(saved.decisions[0]).toMatchObject({ basisDigest, expiresAt, requiresReview: false });
    expect(saved.selections[0]).toMatchObject({ basisDigest, expiresAt, requiresReview: false });
    now = validUntil;
    await expect(
      service.saveReviewState(scope, {
        expected: { ...saved.version, validUntil },
        selections: [],
      }),
    ).rejects.toMatchObject({ errorCode: 'IMPORT_VERSION_CONFLICT' });
    expect(await service.readReviewState(scope)).toEqual(saved);
  });

  it('重辨識保留人工修正並標出需要重核，取消跨文件參照時清除連結決定', async () => {
    const scope = await create();
    const later = await stage(scope);
    const pdf = makePdf([{}, {}]);
    const target = await upload(scope, pdf);
    const job = await service.claim(target);
    await service.publishPage(job, { page: 1, rows: [source(1, true)], drafts: [draft(1)] });
    const { items } = await drafts(scope);
    const primary = items.find(({ documentId }) => documentId === target.documentId)!;
    const opposite = items.find(({ documentId }) => documentId === later.documentId)!;
    const before = await service.readReviewState(scope);
    const base = {
      documentId: primary.documentId,
      subjectKind: 'DRAFT',
      subjectId: primary.id,
    } as const;
    await service.saveReviewState(scope, {
      expected: before.version,
      decisions: [
        correction(primary),
        { ...base, decisionKind: 'REVIEWED', value: true },
        { ...base, decisionKind: 'TRANSFER', value: { toDraftId: opposite.id } },
      ],
      selections: [primary, opposite].map(({ id: draftId }) => ({
        draftId,
        groupId: primary.groupId,
        mode: 'EXPLICIT',
      })),
    });
    now += DAY;
    await upload(scope, pdf, { id: target.documentId, version: 1 });
    await service.publishPage(await service.claim(target), {
      page: 2,
      rows: [],
      drafts: [{ ...draft(1), draftId: primary.id, amountMinor: '52' }],
    });
    const changed = await service.readReviewState(scope);
    expect(changed.decisions).toContainEqual(
      expect.objectContaining({
        ...correction(primary),
        requiresReview: true,
        expiresAt: initial + 30 * DAY,
      }),
    );
    expect(
      changed.decisions.find(({ decisionKind }) => decisionKind === 'REVIEWED')?.requiresReview,
    ).toBe(true);
    expect(changed.selections.map(({ requiresReview }) => requiresReview)).toEqual([true, true]);
    const { version } = (await service.batch(scope)) as { version: number };
    await service.mutate(
      { action: 'cancel', scope: later, version, documentVersion: 1 },
      randomUUID(),
    );
    const partial = await service.readReviewState(scope);
    expect(partial.decisions.map(({ decisionKind }) => decisionKind)).toEqual([
      'CORRECTION',
      'REVIEWED',
    ]);
    expect(partial.selections).toEqual([]);
    const current = (await service.batch(scope)) as { version: number };
    await service.mutate({ action: 'removeBatch', scope, version: current.version }, randomUUID());
    await stop();
    expect(counts()).toEqual([0, 0, 0]);
  });
});

// 儲存模組是 ESM，Jest 無法直接載入。改用另一個 Node 程序執行，並取回觀察結果。
describe('重用已準備的查詢', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'ledger-statement-'));
  });

  afterEach(() => rm(root, { recursive: true, force: true }));

  function observe(body: string): unknown {
    const script = `
      const { DatabaseSync } = await import('node:sqlite');
      const { statement } = await import(process.env.STORE_URL);
      const open = () => new DatabaseSync(process.env.DATABASE_PATH);
      const sql = 'SELECT id FROM items WHERE id >= ? ORDER BY id';
      const ids = (rows) => rows.map(({ id }) => id);
      const db = open();
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1), (2), (3)');
      const report = (value) => console.log(JSON.stringify(value));
      ${body}
    `;
    return JSON.parse(
      execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          DATABASE_PATH: join(root, 'fixture.sqlite'),
          STORE_URL: pathToFileURL(join(__dirname, 'import-review-store.mts')).href,
        },
      }),
    );
  }

  it('同一連線重用查詢，關閉後重開的連線使用新查詢', () => {
    expect(
      observe(`
        const first = statement(db, sql);
        const reused = statement(db, sql) === first;
        const before = ids(first.all(1));
        db.close();
        let closed = false;
        try { first.all(1); } catch { closed = true; }
        const next = open();
        next.exec('INSERT INTO items VALUES (4)');
        const fresh = statement(next, sql) !== first;
        report({ reused, before, closed, fresh, after: ids(statement(next, sql).all(1)) });
        next.close();
      `),
    ).toEqual({ reused: true, before: [1, 2, 3], closed: true, fresh: true, after: [1, 2, 3, 4] });
  });

  it('不提供逐列讀取，也不影響另一個讀到一半的相同查詢', () => {
    expect(
      observe(`
        const shared = statement(db, sql);
        const reading = db.prepare(sql).iterate(1);
        const read = [reading.next().value.id];
        const nested = ids(shared.all(2));
        const single = shared.get(3).id;
        for (const { id } of reading) read.push(id);
        report({ methods: Object.keys(shared).sort(), read, nested, single });
        db.close();
      `),
    ).toEqual({ methods: ['all', 'get', 'run'], read: [1, 2, 3], nested: [2, 3], single: 3 });
  });

  it('寫入失敗並還原後，同一查詢仍可再用', () => {
    expect(
      observe(`
        const insert = statement(db, 'INSERT INTO items VALUES (?)');
        db.exec('BEGIN IMMEDIATE');
        insert.run(4);
        let failed = false;
        try { insert.run(1); } catch { failed = true; }
        db.exec('ROLLBACK');
        insert.run(5);
        report({ failed, stored: ids(statement(db, sql).all(1)) });
        db.close();
      `),
    ).toEqual({ failed: true, stored: [1, 2, 3, 5] });
  });
});
