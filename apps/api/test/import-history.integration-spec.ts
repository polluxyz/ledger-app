/** 用真庫比對匯入前向與反向回查，以及使用者與帳本隔離。 */
import { randomUUID } from 'node:crypto';
import { ImportHistoryService } from '../src/imports/import-history.service';
import { sourceUnit } from '../src/imports/import-posting-plan';
import { ImportUndoFixture } from './import-undo.fixture';

jest.setTimeout(30_000);

// 草稿過期後仍有正式紀錄。交易目前所屬帳本決定連結是否可見。
describe('正式匯入歷史 IMP-11', () => {
  let fixture: ImportUndoFixture;
  let history: ImportHistoryService;

  beforeEach(async () => {
    fixture = new ImportUndoFixture();
    await fixture.start();
    history = new ImportHistoryService(fixture.prisma);
  });
  afterEach(async () => fixture?.close());

  it('草稿到期後雙向回查，舊 Excel 只列已知位置', async () => {
    const { scope, confirmationId, rows } = await fixture.formal(2);
    await fixture.expire();
    const record = await history.confirmation(fixture.uploaderId, scope, confirmationId);
    expect(record.groups).toHaveLength(2);
    expect(await history.list(fixture.uploaderId, fixture.ledgerId, 1, 20)).toMatchObject({
      total: 1,
      items: [{ batchId: scope.batchId, confirmationId, groupCount: 2, sourceTypes: ['XLSX'] }],
    });
    for (const row of rows) {
      const forward = record.groups.find(({ groupId }) => groupId === row.groupId)!;
      const reverse = await history.sources(fixture.uploaderId, fixture.ledgerId, row.id);
      expect(forward.transactions).toEqual([
        { transactionId: row.id, disposition: 'CREATED', deleted: false },
      ]);
      expect(forward.sources).toEqual(
        reverse.map(({ source }) => ({ ...source, transactionIds: [row.id] })),
      );
      expect(reverse).toMatchObject([
        {
          batchId: scope.batchId,
          confirmationId,
          source: {
            ordinal: row.ordinal,
            acceptedAmount: row.amount,
            positions: [row.ordinal === 1 ? { row: 3 } : { sheetOrdinal: 2, row: 4 }],
          },
        },
      ]);
      if (row.ordinal === 1)
        expect(reverse[0]?.source.positions[0]).not.toHaveProperty('sheetOrdinal');
    }
  });

  it('排除現在位於別本的交易，且同帳本的其他人也看不到原上傳紀錄', async () => {
    const {
      scope,
      confirmationId,
      rows: [row],
    } = await fixture.formal(1);
    await expect(
      history.confirmation(fixture.strangerId, scope, confirmationId),
    ).rejects.toMatchObject({ status: 404 });
    await expect(history.list(fixture.strangerId, fixture.ledgerId, 1, 20)).resolves.toEqual({
      page: 1,
      limit: 20,
      total: 0,
      items: [],
    });
    await expect(history.sources(fixture.strangerId, fixture.ledgerId, row!.id)).resolves.toEqual(
      [],
    );
    await fixture.prisma.transaction.update({
      where: { id: row!.id },
      data: { ledgerId: fixture.otherLedgerId, categoryId: null },
    });
    const record = await history.confirmation(fixture.uploaderId, scope, confirmationId);
    expect(record.groups[0]?.transactions).toEqual([]);
    expect(record.groups[0]?.sources[0]?.transactionIds).toEqual([]);
    expect(JSON.stringify(record)).not.toContain(fixture.otherLedgerId);
    await expect(
      history.sources(fixture.uploaderId, fixture.ledgerId, row!.id),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      history.sources(fixture.strangerId, fixture.otherLedgerId, row!.id),
    ).resolves.toEqual([]);
    await fixture.changeAccess('archive');
    await expect(
      history.confirmation(fixture.uploaderId, scope, confirmationId),
    ).rejects.toMatchObject({ status: 409 });
    await expect(history.list(fixture.uploaderId, fixture.ledgerId, 1, 20)).rejects.toMatchObject({
      status: 409,
    });
  });

  it('接回 T10 實際提交的收據關聯，同來源可連多筆交易', async () => {
    const { preview } = await fixture.prepareReceipt('ITEMS');
    await fixture.confirm(preview);
    const {
      items: [summary],
    } = await history.list(fixture.uploaderId, fixture.ledgerId, 1, 20);
    const record = await history.confirmation(
      fixture.uploaderId,
      fixture.scope,
      summary!.confirmationId,
    );
    expect(summary).toMatchObject({ groupCount: 1, transactionCount: 4, sourceTypes: ['CSV'] });
    expect(record.groups[0]?.sources.map(({ ordinal }) => ordinal)).toEqual([1, 2, 3, 4, 5, 6]);
    const reverse = [];
    for (const { transactionId } of record.groups[0]!.transactions)
      reverse.push(await history.sources(fixture.uploaderId, fixture.ledgerId, transactionId));
    expect(reverse).toHaveLength(4);
    expect(reverse.every((sources) => sources.some(({ source }) => source.ordinal === 1))).toBe(
      true,
    );
    expect(record.groups[0]?.sources[0]?.transactionIds).toHaveLength(4);
  });

  it('同批同時確認分屬兩頁，來源及撤銷各自統計', async () => {
    const { scope, confirmationId, rows } = await fixture.formal(2);
    const [original, moved] = rows;
    const { ledgerId, batchId, uploaderId } = scope;
    const sameBatch = { ledgerId, batchId };
    const createdAt = new Date('2026-12-18T08:00:00Z');
    const nextId = randomUUID();
    const documentId = '虛構"來源\\位置\n';
    await fixture.prisma.importConfirmation.update({
      where: { ledgerId_batchId_id: { ...sameBatch, id: confirmationId } },
      data: { createdAt },
    });
    await fixture.prisma.importConfirmation.create({
      data: { ...sameBatch, id: nextId, acceptedVersion: 2, createdAt },
    });
    await fixture.prisma.importConfirmationGroup.update({
      where: { ledgerId_batchId_groupId: { ...sameBatch, groupId: moved!.groupId } },
      data: { confirmationId: nextId },
    });
    await fixture.prisma.importSourceRow.update({
      where: { id: moved!.rowId },
      data: { documentId, sourceType: 'PDF' },
    });
    await fixture.prisma.importSourceClaim.updateMany({
      where: { ...sameBatch, groupId: moved!.groupId },
      data: { sourceUnitId: sourceUnit({ documentId, ordinal: moved!.ordinal }) },
    });
    await fixture.prisma.importUndo.create({
      data: {
        ...sameBatch,
        groupId: original!.groupId,
        requestId: randomUUID(),
        actorId: uploaderId,
        transactionIds: [original!.id],
      },
    });
    // 實體刪除會清掉來源與交易的連結。確認摘要仍依來源占用紀錄計算。
    await fixture.prisma.transaction.delete({ where: { id: original!.id } });

    const otherUploader = await fixture.prisma.importBatch.create({
      data: {
        id: randomUUID(),
        ledgerId,
        uploaderId: fixture.strangerId,
        confirmations: { create: { acceptedVersion: 1, createdAt } },
      },
    });
    await fixture.prisma.importBatch.create({
      data: {
        id: randomUUID(),
        ledgerId: fixture.otherLedgerId,
        uploaderId,
        confirmations: { create: { acceptedVersion: 1, createdAt } },
      },
    });

    const expected = [
      { confirmationId, sourceTypes: ['XLSX'], undoneGroupCount: 1 },
      { confirmationId: nextId, sourceTypes: ['PDF'], undoneGroupCount: 0 },
    ]
      .sort((left, right) => right.confirmationId.localeCompare(left.confirmationId))
      .map((item) => ({ ...item, batchId, createdAt, groupCount: 1, transactionCount: 1 }));
    for (const [index, item] of expected.entries()) {
      const page = index + 1;
      await expect(history.list(uploaderId, ledgerId, page, 1)).resolves.toEqual({
        page,
        limit: 1,
        total: 2,
        items: [item],
      });
    }
    await expect(history.list(uploaderId, ledgerId, 1, 2)).resolves.toEqual({
      page: 1,
      limit: 2,
      total: 2,
      items: expected,
    });
    await expect(history.list(uploaderId, ledgerId, 100, 1)).resolves.toEqual({
      page: 100,
      limit: 1,
      total: 2,
      items: [],
    });
    await expect(history.list(fixture.strangerId, ledgerId, 1, 20)).resolves.toMatchObject({
      total: 1,
      items: [{ batchId: otherUploader.id, sourceTypes: [] }],
    });
    await expect(history.list(uploaderId, fixture.otherLedgerId, 1, 20)).rejects.toMatchObject({
      status: 404,
    });
    await fixture.changeAccess('revoke');
    await expect(history.list(uploaderId, ledgerId, 100, 1)).rejects.toMatchObject({ status: 404 });
  });
});
