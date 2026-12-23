/** 使用虛構來源、S3 草稿及 S2 快照形狀驗證集中配對。 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PrismaService } from '../prisma/prisma.service';
import { selectionCardAnswer, selectionOutcome } from './fixtures/answers.fixture-spec';
import { documents } from './fixtures/sources.fixture-spec';
import { ImportDocumentService, type OfflineDocumentRecognizer } from './import-document.service';
import {
  ImportMatchingService,
  matchingPage,
  type ImportMatchingCatalog,
  type ImportMatchingSnapshot,
} from './import-matching.service';
import type { ImportStagingService, OfflineProcessor } from './import-staging.service';
import { DAY, type BatchScope, type ImportJob, type ImportPage } from './import-staging.types';
import { applyImportTableAssistMapping } from './import-table-assist-mapping';
import { readImportTable } from './import-table-reader';

const scope: BatchScope = { ledgerId: 'ledger', uploaderId: 'owner', batchId: 'batch' };
const now = Date.UTC(2026, 11, 17);
const expiresAt = now + DAY;
const card = { name: '旅遊卡', type: 'CREDIT_CARD', institutionId: 'taishin' } as const;
const category = { name: '旅行', type: 'EXPENSE' } as const;
const propose = { kind: 'PROPOSAL' } as const;

function offline(
  snapshot: ImportMatchingSnapshot,
  initial?: ImportMatchingCatalog,
  clock: () => number = () => now,
) {
  let current: ImportMatchingSnapshot | undefined = snapshot;
  let editable = true;
  let catalog: ImportMatchingCatalog = initial ?? { accounts: [], categories: [] };
  const readSnapshot = jest.fn<
    ImportMatchingSnapshot | undefined | Promise<ImportMatchingSnapshot | undefined>,
    []
  >(() => current);
  const formalWrites = [jest.fn(), jest.fn(), jest.fn()];
  const inputs = {
    canEdit: () => editable,
    readSnapshot,
    readCatalog: () => catalog,
    clock,
    createAccount: formalWrites[0],
    createCategory: formalWrites[1],
    createTransaction: formalWrites[2],
  };
  const service = new ImportMatchingService(inputs);
  return {
    service,
    readSnapshot,
    setSnapshot: (next: ImportMatchingSnapshot | undefined) => (current = next),
    setAccess: (allowed: boolean) => (editable = allowed),
    setCatalog: (next: ImportMatchingCatalog) => (catalog = next),
    formalCounts: () => formalWrites.map(({ mock }) => mock.calls.length),
  };
}

function oneDraft(hints: ImportMatchingSnapshot['hints'] = []): ImportMatchingSnapshot {
  const page: ImportPage = {
    page: 1,
    rows: [{ ordinal: 1, reference: 'D1', positions: [{ page: 1, row: 2 }], disposition: 'keep' }],
    drafts: [{ rowOrdinals: [1], issueCodes: [], amountMinor: '-100', currency: 'TWD' }],
  };
  return { scope, version: 1, ...matchingPage('doc', page, expiresAt), hints };
}

/** 讓 S3 走過預覽與核可。以記憶體收集實際交付的草稿。 */
async function recognizeCard(lastFour: '0007' | '0008'): Promise<ImportPage> {
  const file = `selection-${lastFour}.pdf`;
  const input = documents().find((item) => item.file === file)!;
  const rows = input.pages[0]!.slice(1).map(
    ([reference, purchase, posted, , currency, amount]) => ({
      reference: reference!,
      purchaseDate: purchase!,
      postingDate: posted!,
      currency: currency!,
      amountMinor: String(BigInt(amount!) * 100n),
    }),
  );
  const recognize: OfflineDocumentRecognizer = ({ page }) => ({
    page,
    rows: rows.map(({ reference, currency, amountMinor }, index) => ({
      ordinal: index + 2,
      reference,
      currency,
      amountMinor,
      positions: [{ page, row: index + 2 }],
      disposition: 'keep',
    })),
    drafts: rows.map(({ purchaseDate, postingDate, currency, amountMinor }, index) => ({
      purchaseDate,
      postingDate,
      currency,
      amountMinor,
      date: purchaseDate,
      rowOrdinals: [index + 2],
      issueCodes: [],
    })),
  });
  const job: ImportJob = {
    ...scope,
    documentId: file,
    pageCount: 1,
    pagesDone: 0,
    contentVersion: 1,
    originalPageOffset: 0,
    executionId: 'execution',
    generation: 'test',
  };
  const original = await readFile(join(__dirname, 'fixtures', 'files', file));
  const result: ImportPage[] = [];
  let status = 'QUEUED';
  const staging = {
    drain: async (process: OfflineProcessor): Promise<number> => {
      status = 'PROCESSING';
      try {
        for await (const page of process({ job, original, signal: new AbortController().signal })) {
          result.push(page);
        }
      } finally {
        status = 'QUEUED';
      }
      return 1;
    },
    recognitionDocument: () => ({
      ...job,
      status,
      sourceType: 'PDF',
      uploadedAt: now,
      expiresAt,
      recognitionMaxPages: 4,
    }),
    deliverRecognition: (
      _target: unknown,
      _limit: unknown,
      current: () => boolean,
      _authorized: unknown,
      send: () => unknown,
    ) => Promise.resolve(current() ? { result: send() } : undefined),
    collection: () => ({
      total: 1,
      items: [{ ...job, status, sourceType: 'PDF', uploadedAt: now, expiresAt }],
    }),
  } as unknown as ImportStagingService;
  const permission = {
    ledgerMember: { findUnique: () => ({ role: 'EDITOR' }) },
    ledger: { findUnique: () => ({ archivedAt: null }) },
  } as unknown as PrismaService;
  const document = new ImportDocumentService(staging, permission, recognize, 1, () => now);
  try {
    await document.drain();
    const preview = (await document.preview(job))!;
    expect(await document.confirm(job, preview.version, [0], true)).toBe(true);
    await document.drain();
    expect(result).toHaveLength(1);
    return result[0]!;
  } finally {
    document.close();
  }
}

// 驗證只套用明確選取的草稿，並在重送及權限變更後重新檢查。
describe('T07 集中配對', () => {
  it('從 2 份 S3 文件共 36 筆選 30 筆，只暫存 2 個共用提案', async () => {
    const first = await recognizeCard('0007');
    const second = await recognizeCard('0008');
    for (const [page, number] of [
      [first, '0007'],
      [second, '0008'],
    ] as const) {
      expect(page.rows.map(({ reference, amountMinor }) => [reference, amountMinor])).toEqual(
        selectionCardAnswer(number)[0]!
          .slice(1)
          .map(([reference, , amount]) => [reference, String(amount)]),
      );
    }
    const left = matchingPage('card-7', first, expiresAt);
    const right = matchingPage('card-8', second, expiresAt);
    const snapshot: ImportMatchingSnapshot = {
      scope,
      version: 1,
      drafts: [...left.drafts, ...right.drafts],
      sourceRows: [...left.sourceRows, ...right.sourceRows],
      proposals: [],
      hints: [
        { documentId: 'card-7', account: card, direction: 'EXPENSE', categoryName: category.name },
        {
          documentId: 'card-8',
          account: { ...card, name: '日常卡' },
          direction: 'EXPENSE',
          categoryName: category.name,
        },
      ],
    };
    const before = structuredClone(snapshot);
    const { service, formalCounts } = offline(snapshot);
    const preview = await service.preview(scope);
    expect(preview.pendingDraftIds).toHaveLength(36);
    const accountGroup = preview.groups.find((group) => group.proposal?.name === card.name)!;
    const categoryGroup = preview.groups.find((group) => group.role === 'CATEGORY')!;
    expect(accountGroup.drafts).toHaveLength(30);
    expect(categoryGroup.drafts).toHaveLength(36);
    expect(accountGroup.drafts[0]!.sources[0]!.positions).toEqual([{ page: 1, row: 2 }]);
    const draftIds = left.drafts.map(({ id }) => id);
    const command = {
      version: preview.version,
      selections: [accountGroup, categoryGroup].map(({ id }) => ({
        groupId: id,
        draftIds,
        choice: propose,
      })),
    };
    expect((await service.apply(scope, command)).preview.pendingDraftIds).toEqual(
      right.drafts.map(({ id }) => id),
    );
    const selected = await service.review(scope, draftIds);
    expect(selected).toMatchObject({ status: 'MATCHED', pendingDraftIds: [] });
    expect(selected.proposals).toEqual([
      expect.objectContaining({ kind: 'ACCOUNT', ...card }),
      expect.objectContaining({ kind: 'CATEGORY', ...category }),
    ]);
    expect(
      (
        await service.review(
          scope,
          right.drafts.map(({ id }) => id),
        )
      ).proposals,
    ).toEqual([]);
    expect(snapshot).toEqual(before);
    expect(formalCounts()).toEqual(selectionOutcome.before);
    expect(right.drafts).toHaveLength(selectionOutcome.pending);
  });

  it('同機構 2 張卡只列本人候選，缺機構時無法套用新帳戶', async () => {
    const snapshot = oneDraft([
      { documentId: 'doc', account: { type: 'CREDIT_CARD', institution: '台新' } },
    ]);
    const { service } = offline(snapshot, {
      accounts: [
        { id: 'card1', ...card, name: '甲卡', ownerId: scope.uploaderId, isTemporary: false },
        { id: 'card2', ...card, name: '乙卡', ownerId: scope.uploaderId, isTemporary: false },
        { id: 'other', ...card, ownerId: 'other', isTemporary: false },
        { id: 'temporary', ...card, ownerId: scope.uploaderId, isTemporary: true },
      ],
      categories: [],
    });
    const group = (await service.preview(scope)).groups.find(({ role }) => role === 'ACCOUNT')!;
    expect(group.candidates.map(({ id }) => id)).toEqual(['card1', 'card2']);
    expect(group.recommendedId).toBeUndefined();
    expect(group.issue).toBe('AMBIGUOUS');

    const missing = offline(
      oneDraft([{ documentId: 'doc', account: { name: '缺機構', type: 'BANK' } }]),
    );
    const preview = await missing.service.preview(scope);
    const account = preview.groups.find(({ role }) => role === 'ACCOUNT')!;
    expect(account.issue).toBe('MISSING_INSTITUTION');
    const draftIds = account.drafts.map(({ draftId }) => draftId);
    const applied = await missing.service.apply(scope, {
      version: preview.version,
      selections: [{ groupId: account.id, draftIds, choice: propose }],
    });
    expect(applied.status).toBe('NEEDS_MATCHING');
    expect(applied.preview.pendingDraftIds).toEqual(draftIds);
    expect((await missing.service.review(scope, draftIds)).proposals).toEqual([]);
  });

  it('讀取 S3 真實表格輸出，優先選帳本同方向分類並略過轉帳分類', async () => {
    const data = await readFile(join(__dirname, 'fixtures', 'files', 'app-export.json'));
    const table = readImportTable(data, 'JSON');
    const column = (label: string): number => table.headers.indexOf(label) + 1;
    const converted = applyImportTableAssistMapping(table, [], {
      dates: { column: column('date'), format: 'ISO' },
      currency: { column: column('currency') },
      amount: { signed: column('signedAmount'), positive: 'CREDIT' },
      numberFormat: { decimal: 'DOT', grouping: false },
      reference: column('id'),
      account: column('account'),
      category: column('category'),
      transferAccount: column('toAccount'),
    });
    const tableSnapshot = matchingPage('table', converted.page, expiresAt);
    const document = oneDraft([
      {
        documentId: 'doc',
        account: { name: 'Cash', type: 'CASH' },
        direction: 'EXPENSE',
        categoryName: 'Food',
      },
    ]);
    const snapshot = {
      ...document,
      ...tableSnapshot,
      drafts: [...tableSnapshot.drafts, ...document.drafts],
      sourceRows: [...tableSnapshot.sourceRows, ...document.sourceRows],
    };
    const { service } = offline(snapshot, {
      accounts: [
        {
          id: 'cash',
          ownerId: scope.uploaderId,
          isTemporary: false,
          name: 'Cash',
          type: 'CASH',
          institutionId: null,
        },
      ],
      categories: [
        { id: 'food', ledgerId: scope.ledgerId, name: 'Food', type: 'EXPENSE' },
        { id: 'income', ledgerId: scope.ledgerId, name: 'Food', type: 'INCOME' },
        { id: 'foreign', ledgerId: 'other', name: 'Food', type: 'EXPENSE' },
      ],
    });
    const preview = await service.preview(scope);
    const food = preview.groups.find(({ recommendedId }) => recommendedId === 'food')!;
    expect(food.candidates.map(({ id }) => id)).toEqual(['food']);
    expect(food.proposal).toBeUndefined();
    expect(food.drafts.map(({ sources }) => sources[0]!.reference)).toEqual(['A01', 'D1']);
    const applied = await service.apply(scope, {
      version: preview.version,
      selections: [
        {
          groupId: food.id,
          choice: { kind: 'EXISTING', id: 'food' },
          draftIds: [document.drafts[0]!.id],
        },
      ],
    });
    const after = applied.preview.groups.find(({ id }) => id === food.id)!;
    expect(after.drafts.map(({ selection }) => selection)).toEqual([
      undefined,
      { kind: 'CATEGORY', id: 'food', ledgerId: scope.ledgerId },
    ]);
    expect(
      preview.groups.find(({ role }) => role === 'TRANSFER_ACCOUNT')?.drafts[0]?.sources[0]
        ?.reference,
    ).toBe('A02');
    expect(
      preview.groups
        .filter(({ role }) => role === 'CATEGORY')
        .flatMap(({ drafts }) => drafts.map(({ sources }) => sources[0]!.reference)),
    ).toEqual(['A01', 'D1', 'A03']);
    expect(
      preview.groups.find(
        ({ role, recommendedId }) => role === 'ACCOUNT' && recommendedId === 'cash',
      )?.drafts,
    ).toHaveLength(2);
  });

  it('同時重送只保留一份選擇，跨人與失去權限時拒絕讀取及重送', async () => {
    const { service, setAccess, readSnapshot } = offline(
      oneDraft([{ documentId: 'doc', account: card }]),
    );
    const preview = await service.preview(scope);
    const group = preview.groups.find(({ role }) => role === 'ACCOUNT')!;
    const draftIds = group.drafts.map(({ draftId }) => draftId);
    const command = {
      version: preview.version,
      selections: [{ groupId: group.id, draftIds, choice: propose }],
    };
    const [first, replay] = await Promise.all([
      service.apply(scope, command),
      service.apply(scope, command),
    ]);
    expect(first.status).toBe('APPLIED');
    expect(replay).toEqual(first);
    expect((await service.review(scope, draftIds)).proposals).toHaveLength(1);
    await expect(service.preview({ ...scope, uploaderId: 'other' })).rejects.toMatchObject({
      errorCode: 'NOT_FOUND',
    });
    await expect(service.apply({ ...scope, ledgerId: 'other' }, command)).rejects.toMatchObject({
      errorCode: 'NOT_FOUND',
    });
    readSnapshot.mockClear();
    setAccess(false);
    await expect(service.preview(scope)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    await expect(service.apply(scope, command)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    expect(readSnapshot).not.toHaveBeenCalled();
  });

  it('新增同名帳戶後退回配對，並在改選既有帳戶後拒絕舊重送', async () => {
    const { service, setCatalog } = offline(oneDraft([{ documentId: 'doc', account: card }]));
    const preview = await service.preview(scope);
    const group = preview.groups.find(({ role }) => role === 'ACCOUNT')!;
    const draftIds = group.drafts.map(({ draftId }) => draftId);
    const command = {
      version: preview.version,
      selections: [{ groupId: group.id, draftIds, choice: propose }],
    };
    expect((await service.apply(scope, command)).status).toBe('APPLIED');
    setCatalog({
      accounts: [{ ...card, id: 'new', ownerId: scope.uploaderId, isTemporary: false }],
      categories: [],
    });
    const review = await service.review(scope, draftIds);
    expect(review).toMatchObject({
      status: 'NEEDS_MATCHING',
      pendingDraftIds: draftIds,
      proposals: [],
    });
    const latest = await service.preview(scope);
    const updated = latest.groups.find(({ role }) => role === 'ACCOUNT')!;
    expect(updated.recommendedId).toBe('new');
    expect(updated.drafts[0]?.issue).toBe('CONFLICT');
    expect(
      (
        await service.apply(scope, {
          version: latest.version,
          selections: [{ groupId: updated.id, draftIds, choice: { kind: 'EXISTING', id: 'new' } }],
        })
      ).status,
    ).toBe('APPLIED');
    expect((await service.apply(scope, command)).status).toBe('NEEDS_MATCHING');
    const next = await service.preview(scope);
    expect(next.groups.find(({ role }) => role === 'ACCOUNT')?.drafts[0]?.selection).toEqual({
      kind: 'ACCOUNT',
      id: 'new',
      ownerId: scope.uploaderId,
    });
  });

  it('不同卡片的同名提案整批退回，改名後各自保留', async () => {
    const first = oneDraft([{ documentId: 'doc', account: card }]);
    const secondId = 'other-card-draft';
    const { service } = offline({
      ...first,
      drafts: [...first.drafts, { ...first.drafts[0]!, id: secondId, documentId: 'other-card' }],
      sourceRows: [...first.sourceRows, { ...first.sourceRows[0]!, documentId: 'other-card' }],
      hints: [...first.hints!, { documentId: 'other-card', account: card }],
    });
    const preview = await service.preview(scope);
    const groups = preview.groups.filter(({ role }) => role === 'ACCOUNT');
    expect(groups).toHaveLength(2);
    const selections = groups.map(({ id, drafts }) => ({
      groupId: id,
      draftIds: [drafts[0]!.draftId],
      choice: propose,
    }));
    expect(await service.apply(scope, { version: preview.version, selections })).toEqual({
      status: 'NEEDS_MATCHING',
      reason: 'CONFLICT',
      preview,
    });
    expect((await service.review(scope, [first.drafts[0]!.id, secondId])).proposals).toEqual([]);
    expect(
      (
        await service.apply(scope, {
          version: preview.version,
          selections: [
            selections[0]!,
            {
              ...selections[1]!,
              choice: { kind: 'PROPOSAL', proposal: { kind: 'ACCOUNT', ...card, name: '日常卡' } },
            },
          ],
        })
      ).status,
    ).toBe('APPLIED');
    expect(
      (await service.review(scope, [first.drafts[0]!.id, secondId])).proposals.map(
        ({ name }) => name,
      ),
    ).toEqual(['旅遊卡', '日常卡']);
  });

  it('新出現的多個機構候選作廢舊提案，到期快照也無法重送', async () => {
    const snapshot = oneDraft([{ documentId: 'doc', account: card }]);
    const { service, setSnapshot, setCatalog } = offline(snapshot);
    const preview = await service.preview(scope);
    const group = preview.groups.find(({ role }) => role === 'ACCOUNT')!;
    const draftIds = [group.drafts[0]!.draftId];
    const command = {
      version: preview.version,
      selections: [{ groupId: group.id, draftIds, choice: propose }],
    };
    await service.apply(scope, command);
    setCatalog({
      accounts: ['甲卡', '乙卡'].map((name) => ({
        ...card,
        id: name,
        name,
        ownerId: scope.uploaderId,
        isTemporary: false,
      })),
      categories: [],
    });
    const updated = (await service.preview(scope)).groups.find(({ role }) => role === 'ACCOUNT')!;
    expect(updated.candidates).toHaveLength(2);
    expect(updated.drafts[0]?.issue).toBe('CONFLICT');
    setCatalog({ accounts: [], categories: [] });
    expect((await service.review(scope, draftIds)).proposals).toEqual([]);
    setSnapshot({ ...snapshot, version: 2, drafts: [{ ...snapshot.drafts[0]!, expiresAt: now }] });
    expect((await service.preview(scope)).groups).toEqual([]);
    expect((await service.apply(scope, command)).status).toBe('NEEDS_MATCHING');
  });

  it('讀取中失權時停止，供應端讀取錯誤保留原文且只呼叫一次', async () => {
    const snapshot = oneDraft();
    let editable = true;
    const readCatalog = jest.fn(() => ({ accounts: [], categories: [] }));
    const readSnapshot = jest.fn(() => {
      editable = false;
      return snapshot;
    });
    const service = new ImportMatchingService({
      canEdit: () => editable,
      readSnapshot,
      readCatalog,
      clock: () => now,
    });
    await expect(service.preview(scope)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    expect(readCatalog).not.toHaveBeenCalled();
    const original = new Error('替身讀取失敗：細節保留');
    readSnapshot.mockClear().mockImplementation(() => {
      throw original;
    });
    editable = true;
    await expect(service.preview(scope)).rejects.toBe(original);
    expect(readSnapshot).toHaveBeenCalledTimes(1);
  });
});

// 同一筆轉帳的轉出與轉入須選不同帳戶。S2 預選和人工選擇共用規則。
describe('T07 轉帳配對', () => {
  it.each(['人工選擇', '一端預選', '兩端預選'])('%s 時拒絕同一帳戶，改選後通過', async (mode) => {
    const snapshot = oneDraft([{ documentId: 'doc', direction: 'TRANSFER' }]);
    const draft = snapshot.drafts[0]!;
    const preselected = mode === '人工選擇' ? [] : (['ACCOUNT'] as const);
    const roles = mode === '兩端預選' ? (['ACCOUNT', 'TRANSFER_ACCOUNT'] as const) : preselected;
    const { service } = offline(
      {
        ...snapshot,
        drafts: [
          {
            ...draft,
            matches: roles.map((role) => ({
              role,
              targetKind: 'ACCOUNT',
              targetId: 'a',
              selected: true,
            })),
          },
        ],
      },
      {
        accounts: ['a', 'b'].map((id) => ({
          ...card,
          id,
          name: id,
          ownerId: scope.uploaderId,
          isTemporary: false,
        })),
        categories: [],
      },
    );
    const preview = await service.preview(scope);
    const select = (role: 'ACCOUNT' | 'TRANSFER_ACCOUNT', id: string) => ({
      groupId: preview.groups.find((group) => group.role === role)!.id,
      draftIds: [draft.id],
      choice: { kind: 'EXISTING' as const, id },
    });
    const first = select('ACCOUNT', 'a');
    const same = select('TRANSFER_ACCOUNT', 'a');
    const other = select('TRANSFER_ACCOUNT', 'b');
    if (mode === '兩端預選') {
      expect(preview.pendingDraftIds).toEqual([draft.id]);
      expect(preview.groups.map((group) => group.drafts[0]?.issue)).toEqual([
        'CONFLICT',
        'CONFLICT',
      ]);
      expect((await service.review(scope, [draft.id])).status).toBe('NEEDS_MATCHING');
    }
    const invalid = await service.apply(scope, {
      version: preview.version,
      selections: mode === '人工選擇' ? [first, same] : [same],
    });
    expect(invalid).toMatchObject({ status: 'NEEDS_MATCHING', reason: 'CONFLICT' });
    expect(invalid.preview).toEqual(preview);
    expect((await service.review(scope, [draft.id])).status).toBe('NEEDS_MATCHING');
    expect(
      (
        await service.apply(scope, {
          version: preview.version,
          selections: mode === '人工選擇' ? [first, other] : [other],
        })
      ).status,
    ).toBe('APPLIED');
    const reviewed = await service.review(scope, [draft.id]);
    expect(reviewed.status).toBe('MATCHED');
    expect(reviewed.drafts[0]?.matches.map(({ selection }) => selection)).toMatchObject([
      { id: 'a' },
      { id: 'b' },
    ]);
  });
});

function savedBatches(service: ImportMatchingService) {
  return Reflect.get(service, 'saved') as ReadonlyMap<
    string,
    { choices: ReadonlyMap<string, unknown> }
  >;
}

async function saveAccount(service: ImportMatchingService, selectedScope: BatchScope = scope) {
  const preview = await service.preview(selectedScope);
  const account = preview.groups.find(({ role }) => role === 'ACCOUNT')!;
  const draftId = account.drafts[0]!.draftId;
  const command = {
    version: preview.version,
    selections: [{ groupId: account.id, draftIds: [draftId], choice: propose }],
  };
  expect((await service.apply(selectedScope, command)).status).toBe('APPLIED');
  return { command, draftId };
}

// 使用可控制的時鐘，檢查沒有讀取請求時也會釋放暫存及計時器。
describe('T07 暫存清除', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('草稿 400ms 到期，閒置 600ms 後已清除選擇及提案', async () => {
    const snapshot = oneDraft([{ documentId: 'doc', account: card }]);
    const { service, readSnapshot } = offline(
      { ...snapshot, drafts: [{ ...snapshot.drafts[0]!, expiresAt: now + 400 }] },
      undefined,
      Date.now,
    );
    await saveAccount(service);
    expect(savedBatches(service).size).toBe(1);
    readSnapshot.mockClear();
    jest.advanceTimersByTime(600);
    expect(savedBatches(service).size).toBe(0);
    expect(readSnapshot).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('混合 400ms 與 30 天期限，只清到期草稿，期間改選不延長期限', async () => {
    const snapshot = oneDraft([{ documentId: 'doc', account: card }]);
    const [draft] = snapshot.drafts;
    const { service } = offline(
      {
        ...snapshot,
        drafts: [
          { ...draft!, expiresAt: now + 400 },
          { ...draft!, id: 'long', expiresAt: now + 30 * DAY },
        ],
      },
      undefined,
      Date.now,
    );
    const { draftId } = await saveAccount(service);
    const longPreview = await service.preview(scope);
    const groupId = longPreview.groups.find(({ role }) => role === 'ACCOUNT')!.id;
    expect(
      (
        await service.apply(scope, {
          version: longPreview.version,
          selections: [{ groupId, draftIds: ['long'], choice: propose }],
        })
      ).status,
    ).toBe('APPLIED');
    jest.advanceTimersByTime(300);
    const editPreview = await service.preview(scope);
    const renamed = {
      kind: 'PROPOSAL' as const,
      proposal: { kind: 'ACCOUNT' as const, ...card, name: '改名卡' },
    };
    expect(
      (
        await service.apply(scope, {
          version: editPreview.version,
          selections: [{ groupId, draftIds: ['long'], choice: renamed }],
        })
      ).status,
    ).toBe('APPLIED');
    jest.advanceTimersByTime(100);
    expect(savedBatches(service).size).toBe(1);
    expect([...savedBatches(service).values()][0]?.choices.size).toBe(1);
    expect(await service.review(scope, [draftId, 'long'])).toMatchObject({
      pendingDraftIds: [draftId, 'long'],
      drafts: [{ draftId: 'long', matches: [{ role: 'ACCOUNT' }] }],
      proposals: [{ name: '改名卡' }],
    });
    jest.advanceTimersByTime(30 * DAY - 401);
    expect(savedBatches(service).size).toBe(1);
    jest.advanceTimersByTime(1);
    expect(savedBatches(service).size).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each([false, true])('核對跨期只清除到期選擇，供應端失敗=%s', async (providerFailed) => {
    const snapshot = oneDraft([{ documentId: 'doc', account: card }]);
    const [short] = snapshot.drafts;
    const long = { ...short!, id: 'long', expiresAt: now + 30 * DAY };
    let time = now;
    const { service } = offline({ ...snapshot, drafts: [short!, long] }, undefined, () => time);
    const preview = await service.preview(scope);
    const account = preview.groups.find(({ role }) => role === 'ACCOUNT')!;
    const applied = await service.apply(scope, {
      version: preview.version,
      selections: [{ groupId: account.id, draftIds: [short!.id, long.id], choice: propose }],
    });
    expect(applied.status).toBe('APPLIED');
    expect([...savedBatches(service).values()][0]?.choices.size).toBe(2);

    const error = new Error('offline-provider: mocked reference failure');
    const review = jest.fn(() => {
      time = expiresAt;
      return providerFailed ? Promise.reject(error) : Promise.resolve('舊結果');
    });
    const pending = service.reviewWithSnapshot(scope, review);
    if (providerFailed) await expect(pending).rejects.toBe(error);
    else await expect(pending).rejects.toMatchObject({ errorCode: 'IMPORT_SNAPSHOT_CHANGED' });
    expect(review).toHaveBeenCalledTimes(1);
    expect([...savedBatches(service).values()][0]?.choices.size).toBe(1);
    expect(jest.getTimerCount()).toBe(1);
    expect(await service.review(scope, [long.id])).toMatchObject({
      drafts: [{ draftId: long.id, matches: [{ role: 'ACCOUNT' }] }],
      proposals: [{ name: card.name }],
    });
    service.close();
  });

  it('快照消失立即清除舊選擇，重新出現也要重配', async () => {
    const snapshot = oneDraft([{ documentId: 'doc', account: card }]);
    const { service, setSnapshot } = offline(snapshot, undefined, Date.now);
    const { draftId } = await saveAccount(service);
    setSnapshot(undefined);
    await expect(service.preview(scope)).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
    expect(savedBatches(service).size).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
    setSnapshot(snapshot);
    expect(await service.review(scope, [draftId])).toMatchObject({
      pendingDraftIds: [draftId],
      proposals: [],
    });
  });

  it('取消只清指定批次，關閉會清除所有批次', async () => {
    const snapshot = oneDraft([{ documentId: 'doc', account: card }]);
    const { service, setSnapshot } = offline(snapshot, undefined, Date.now);
    await saveAccount(service);
    const other = { ...scope, batchId: 'other' };
    setSnapshot({ ...snapshot, scope: other });
    const { draftId } = await saveAccount(service, other);
    expect(savedBatches(service).size).toBe(2);
    service.cancel(scope);
    expect(savedBatches(service).size).toBe(1);
    expect(jest.getTimerCount()).toBe(1);
    expect((await service.review(other, [draftId])).proposals).toHaveLength(1);
    service.close();
    expect(savedBatches(service).size).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each(['cancel', 'close'] as const)('%s 立即清除並擋住進行中的套用', async (operation) => {
    const snapshot = oneDraft([{ documentId: 'doc', account: card }]);
    const { service, readSnapshot } = offline(snapshot, undefined, Date.now);
    const { command, draftId } = await saveAccount(service);
    let started!: () => void;
    let finish!: (snapshot: ImportMatchingSnapshot) => void;
    const reading = new Promise<void>((resolve) => {
      started = resolve;
    });
    const result = new Promise<ImportMatchingSnapshot>((resolve) => {
      finish = resolve;
    });
    readSnapshot.mockImplementationOnce(() => {
      started();
      return result;
    });
    const replay = service.apply(scope, command);
    await reading;
    if (operation === 'cancel') service.cancel(scope);
    else service.close();
    expect(savedBatches(service).size).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
    finish(snapshot);
    await expect(replay).rejects.toMatchObject({
      errorCode: operation === 'cancel' ? 'IMPORT_MATCHING_CANCELLED' : 'IMPORT_MATCHING_CLOSED',
    });
    if (operation === 'close') {
      await expect(service.preview(scope)).rejects.toMatchObject({
        errorCode: 'IMPORT_MATCHING_CLOSED',
      });
    } else {
      expect(await service.review(scope, [draftId])).toMatchObject({
        pendingDraftIds: [draftId],
        proposals: [],
      });
      await saveAccount(service);
      expect(savedBatches(service).size).toBe(1);
      service.close();
    }
  });
});
