/** 用真庫及逐筆答案驗證安全撤銷、餘額及正式防重。 */
import { randomUUID } from 'node:crypto';
import { undoRanges } from '../src/imports/fixtures/answers.fixture-spec';
import { ImportUndoService } from '../src/imports/import-undo.service';
import { ImportUndoFixture } from './import-undo.fixture';

jest.setTimeout(120_000);

// 預覽及執行共用正式資料，使用競爭請求驗證資料庫鎖。
describe('正式匯入撤銷 IMP-11、IMP-13', () => {
  let fixture: ImportUndoFixture;
  let undo: ImportUndoService;

  beforeEach(async () => {
    fixture = new ImportUndoFixture();
    await fixture.start();
    undo = new ImportUndoService(fixture.prisma);
  });
  afterEach(async () => fixture?.close());

  it('撤銷 T10 新建的收據，保留 T10 配對的既有轉帳及正式防重', async () => {
    const receipt = await fixture.prepareReceipt('ITEMS');
    const receiptKey = randomUUID();
    const receiptScope = { ...fixture.scope };
    const booked = await fixture.confirm(receipt.preview, receiptKey);
    await fixture.newBatch();
    const { preview: transfer, prior } = await fixture.prepareTransfer(true);
    const linked = await fixture.confirm(transfer);
    await fixture.expire();
    const keep = await undo.preview(fixture.uploaderId, fixture.scope, linked.confirmationId!);
    expect(keep.groups[0]?.members).toEqual([{ transactionId: prior!.id, reason: 'MATCHED' }]);
    const preview = await undo.preview(fixture.uploaderId, receiptScope, booked.confirmationId!);
    const result = await undo.execute(fixture.uploaderId, receiptScope, {
      ...preview.approval,
      key: randomUUID(),
      confirmed: true,
    });
    const original = booked.groups[0];
    if (original?.status !== 'POSTED') throw new Error('虛構收據未入帳');
    expect(result.groups[0]?.transactionIds).toEqual(original.transactionIds);
    expect(
      await fixture.prisma.transaction.count({ where: { id: prior!.id, deletedAt: null } }),
    ).toBe(1);
    const replay = await fixture.posting.confirm(fixture.uploaderId, receiptScope, {
      review: receipt.preview.review,
      previewId: receipt.preview.previewId,
      groupIds: receipt.preview.groupIds,
      key: receiptKey,
      confirmed: true,
    });
    expect(replay.groups[0]).toMatchObject({ status: 'POSTED', transactionIds: [] });
    expect(
      await fixture.prisma.transaction.count({ where: { ledgerId: receiptScope.ledgerId } }),
    ).toBe(5);
    expect((await fixture.balances()).reduce((sum, cents) => sum + cents, 0)).toBe(0);
  });

  it.each([
    ['TOTAL', 'ITEMS', 1],
    ['ITEMS', 'CATEGORY', 4],
    ['CATEGORY', 'TOTAL', 2],
  ] as const)('收據 %s 撤銷後仍禁止改用 %s 重記', async (mode, nextMode, count) => {
    const { documentId, receipt, sources, preview } = await fixture.prepareReceipt(mode);
    const key = randomUUID();
    const booked = await fixture.confirm(preview, key);
    expect(await fixture.balances()).toEqual([-50_000]);
    const { scope, uploaderId } = fixture;
    const undoPreview = await undo.preview(uploaderId, scope, booked.confirmationId!);
    const command = { ...undoPreview.approval, key: randomUUID(), confirmed: true };
    const result = await undo.execute(uploaderId, scope, command);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]?.transactionIds).toHaveLength(count);
    const deleted = await fixture.transactions();
    expect(deleted).toHaveLength(count);
    expect(deleted.every(({ deletedAt }) => deletedAt !== null)).toBe(true);
    expect(await fixture.balances()).toEqual([0]);

    await expect(
      fixture.decide({ documentId, kind: 'RECEIPT', receipt: { ...receipt, mode: nextMode } }),
    ).rejects.toMatchObject({ status: 409, errorCode: 'IMPORT_SOURCE_ALREADY_POSTED' });
    // 撤銷後的列不可選取，與已入帳列一樣在選取時就拒絕。
    await expect(fixture.pick(sources)).rejects.toMatchObject({
      status: 400,
      errorCode: 'IMPORT_REVIEW_SELECTION_INVALID',
    });
    await expect(fixture.confirm(preview, key)).resolves.toMatchObject({
      confirmationId: booked.confirmationId,
      groups: [{ status: 'POSTED', transactionIds: [] }],
    });
    await expect(undo.execute(uploaderId, scope, command)).resolves.toEqual(result);
    expect(await fixture.transactions()).toEqual(deleted);
    expect(await fixture.balances()).toEqual([0]);
    expect(await fixture.counts()).toMatchObject({
      transactions: count,
      groups: 1,
      claims: 6,
      keys: 2,
    });
  });

  it('逐項收據中 1 筆有標註，整組 4 筆皆不可撤銷', async () => {
    const { preview } = await fixture.prepareReceipt('ITEMS');
    const booked = await fixture.confirm(preview);
    const before = await fixture.transactions();
    const markedId = before[0]!.id;
    await fixture.prisma.transactionMark.create({
      data: { transactionId: markedId, userId: fixture.strangerId },
    });
    const { scope, uploaderId } = fixture;
    const undoPreview = await undo.preview(uploaderId, scope, booked.confirmationId!);
    expect(undoPreview.groups).toHaveLength(1);
    expect(undoPreview.groups[0]).toMatchObject({ eligible: false });
    expect(undoPreview.groups[0]?.members).toHaveLength(4);
    for (const member of undoPreview.groups[0]!.members)
      expect(member.reason).toBe(member.transactionId === markedId ? 'MARKED' : 'GROUP_PROTECTED');
    const result = await undo.execute(uploaderId, scope, {
      ...undoPreview.approval,
      key: randomUUID(),
      confirmed: true,
    });
    expect(result.groups).toEqual([]);
    expect(await fixture.transactions()).toEqual(before);
    expect(await fixture.balances()).toEqual([-50_000]);
    expect(await fixture.counts()).toMatchObject({
      transactions: 4,
      groups: 1,
      claims: 6,
      keys: 1,
    });
  });

  it('按獨立答案核對 1,000 筆、餘額及整組保護', async () => {
    const { scope, confirmationId, rows } = await fixture.formal(1000, true);
    const preview = await undo.preview(fixture.uploaderId, scope, confirmationId);
    const members = new Map(
      preview.groups.flatMap(({ members }) =>
        members.map((member) => [member.transactionId, member] as const),
      ),
    );
    expect(members.size).toBe(1000);
    const reasons = ['ELIGIBLE', 'EDITED', 'MATCHED', 'MARKED', 'GROUP_PROTECTED', 'DELETED'];
    let start = 0;
    for (const [index, answer] of undoRanges.entries()) {
      const slice = rows.slice(start, answer.last);
      expect(slice).toHaveLength(answer.count);
      expect(slice.reduce((sum, { amount }) => sum + amount, 0)).toBe(answer.total);
      for (const { id } of slice) expect(members.get(id)?.reason).toBe(reasons[index]);
      start = answer.last;
    }
    expect(await fixture.balances()).toEqual([-247_755_000]);
    const command = { ...preview.approval, key: randomUUID(), confirmed: true };
    const result = await undo.execute(fixture.uploaderId, scope, command);
    expect(result.groups.flatMap(({ transactionIds }) => transactionIds)).toHaveLength(950);
    const expected = new Set<string>(
      rows
        .slice(0, 950)
        .concat(rows.slice(995))
        .map(({ id }) => id),
    );
    const live = await fixture.transactions();
    expect(live).toHaveLength(1000);
    for (const entry of live) expect(entry.deletedAt !== null).toBe(expected.has(entry.id));
    expect(await fixture.balances()).toEqual([-21_892_500]);
    await expect(undo.execute(fixture.uploaderId, scope, command)).resolves.toEqual(result);
    const counts = await fixture.counts();
    expect(counts).toMatchObject({ accounts: 1, categories: 1, keys: 1, sourceLinks: 1000 });
    expect(await fixture.balances()).toEqual([-21_892_500]);
  });

  it('後組新增標註且交易版本未變時，整次舊預覽先拒絕', async () => {
    const { scope, confirmationId, rows } = await fixture.formal(2);
    const preview = await undo.preview(fixture.uploaderId, scope, confirmationId);
    const before = await fixture.transactions();
    await fixture.prisma.transactionMark.create({
      data: { transactionId: rows[1]!.id, userId: fixture.strangerId },
    });
    expect(await fixture.transactions()).toEqual(before);
    await expect(
      undo.execute(fixture.uploaderId, scope, {
        ...preview.approval,
        key: randomUUID(),
        confirmed: true,
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await fixture.transactions()).toEqual(before);
    expect((await fixture.counts()).keys).toBe(0);
  });

  it('逐筆保護借還、分帳、結清、差額雙端、合併原交易和後續匯入', async () => {
    const { scope, confirmationId, rows } = await fixture.formal(7);
    const [debt, split, settlement, base, difference, merged, otherImport] = rows.map(
      ({ id }) => id,
    );
    const db = fixture.prisma;
    const date = new Date('2026-10-01');
    const person = await db.ledgerPerson.findFirstOrThrow({
      where: { ledgerId: scope.ledgerId, userId: scope.uploaderId },
    });
    const other = await db.ledgerPerson.create({
      data: { ledgerId: scope.ledgerId, userId: fixture.strangerId },
    });
    const counterparty = await db.counterparty.create({
      data: { ownerId: scope.uploaderId, name: '虛構借還對象' },
    });
    const debtEntry = await db.debtEntry.create({
      data: {
        counterpartyId: counterparty.id,
        kind: 'LEND',
        delta: 500,
        date,
        transactionId: debt!,
      },
    });
    try {
      await db.ledgerSplit.create({ data: { transactionId: split!, method: 'EQUAL' } });
      await db.ledgerSettlement.create({
        data: { transactionId: settlement!, fromPersonId: person.id, toPersonId: other.id },
      });
      await db.transaction.update({
        where: { id: difference! },
        data: { differenceOfId: base!, updatedAt: date },
      });
      const merge = await db.ledgerMerge.create({
        data: {
          userId: scope.uploaderId,
          sourceLedgerId: scope.ledgerId,
          sourceLedgerName: '虛構來源名稱',
          targetLedgerId: fixture.otherLedgerId,
        },
      });
      await db.transaction.create({
        data: {
          creatorId: scope.uploaderId,
          ledgerId: fixture.otherLedgerId,
          date,
          amount: 500,
          type: 'EXPENSE',
          mergedFromId: merged!,
          mergeId: merge.id,
        },
      });
      const nextBatchId = randomUUID();
      const next = await db.importBatch.create({
        data: { id: nextBatchId, ledgerId: scope.ledgerId, uploaderId: scope.uploaderId },
      });
      const otherSource = await db.importSourceRow.create({
        data: {
          batchId: next.id,
          ledgerId: scope.ledgerId,
          documentId: randomUUID(),
          ordinal: 1,
          sourceType: 'CSV',
        },
      });
      await db.importSourceTransaction.create({
        data: {
          batchId: next.id,
          ledgerId: scope.ledgerId,
          rowId: otherSource.id,
          transactionId: otherImport!,
        },
      });
      const preview = await undo.preview(scope.uploaderId, scope, confirmationId);
      expect(preview.groups.map(({ members }) => members[0]?.reason)).toEqual([
        'DEBT',
        'SPLIT',
        'SETTLEMENT',
        'DIFFERENCE',
        'DIFFERENCE',
        'MERGED',
        'OTHER_IMPORT',
      ]);
      const before = await fixture.transactions();
      const result = await undo.execute(scope.uploaderId, scope, {
        ...preview.approval,
        key: randomUUID(),
        confirmed: true,
      });
      expect(result.groups).toEqual([]);
      expect(await fixture.transactions()).toEqual(before);
      expect((await fixture.counts()).keys).toBe(0);
    } finally {
      await db.transaction.update({ where: { id: difference! }, data: { differenceOfId: null } });
      await db.debtEntry.delete({ where: { id: debtEntry.id } });
    }
  });

  it('交易真刪後保留原組與來源，成員缺漏禁止撤銷', async () => {
    const { scope, confirmationId, rows } = await fixture.formal(2);
    const [first, second] = rows;
    const before = await undo.preview(scope.uploaderId, scope, confirmationId);
    await fixture.prisma.transaction.delete({ where: { id: second!.id } });
    await expect(
      undo.execute(scope.uploaderId, scope, {
        ...before.approval,
        key: randomUUID(),
        confirmed: true,
      }),
    ).rejects.toMatchObject({ status: 409 });
    const after = await undo.preview(scope.uploaderId, scope, confirmationId);
    expect(after.groups[1]).toMatchObject({
      expectedTransactionCount: 1,
      members: [],
      reason: 'UNAVAILABLE',
    });
    const changed = await undo.execute(scope.uploaderId, scope, {
      ...after.approval,
      key: randomUUID(),
      confirmed: true,
    });
    expect(changed.groups.map(({ transactionIds }) => transactionIds)).toEqual([[first!.id]]);
    expect(await fixture.prisma.importSourceRow.count({ where: { batchId: scope.batchId } })).toBe(
      2,
    );
  });

  it('拒絕跨人、唯讀、退出及封存，重送也要驗權', async () => {
    const { scope, confirmationId } = await fixture.formal(1);
    await expect(undo.preview(fixture.strangerId, scope, confirmationId)).rejects.toMatchObject({
      status: 404,
    });
    const preview = await undo.preview(fixture.uploaderId, scope, confirmationId);
    const command = { ...preview.approval, key: randomUUID(), confirmed: true };
    await undo.execute(fixture.uploaderId, scope, command);
    const where = { ledgerId_userId: { ledgerId: fixture.ledgerId, userId: fixture.uploaderId } };
    await fixture.prisma.ledgerMember.update({ where, data: { role: 'VIEWER' } });
    await expect(undo.execute(fixture.uploaderId, scope, command)).rejects.toMatchObject({
      status: 403,
    });
    await fixture.prisma.ledgerMember.update({ where, data: { role: 'EDITOR' } });
    await fixture.changeAccess('archive');
    await expect(undo.execute(fixture.uploaderId, scope, command)).rejects.toMatchObject({
      status: 409,
    });
    await fixture.revoke();
    await expect(undo.execute(fixture.uploaderId, scope, command)).rejects.toMatchObject({
      status: 404,
    });
  });

  it('同鍵並行共用結果，異鍵並行只撤一次', async () => {
    const { scope, confirmationId } = await fixture.formal(4);
    const first = await undo.preview(fixture.uploaderId, scope, confirmationId, ['U1', 'U2']);
    const second = await undo.preview(fixture.uploaderId, scope, confirmationId, ['U3', 'U4']);
    const command = { ...first.approval, key: randomUUID(), confirmed: true };
    const same = await Promise.all([
      undo.execute(fixture.uploaderId, scope, command),
      undo.execute(fixture.uploaderId, scope, command),
    ]);
    expect(same[0]).toEqual(same[1]);
    const different = await Promise.allSettled(
      [0, 1].map(() =>
        undo.execute(fixture.uploaderId, scope, {
          ...second.approval,
          key: randomUUID(),
          confirmed: true,
        }),
      ),
    );
    expect(different.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(different.find(({ status }) => status === 'rejected')).toMatchObject({
      reason: { status: 409 },
    });
    await expect(
      undo.execute(fixture.uploaderId, scope, {
        ...second.approval,
        key: command.key,
        confirmed: true,
      }),
    ).rejects.toMatchObject({ errorCode: 'IDEMPOTENCY_KEY_REUSED' });
    expect(await fixture.balances()).toEqual([0]);
    expect((await fixture.counts()).keys).toBe(2);
  });

  it('部分提交後停機，同鍵只續辦剩餘，回應遺失可查回結果', async () => {
    const { scope, confirmationId } = await fixture.formal(52);
    await fixture.expire();
    const preview = await undo.preview(fixture.uploaderId, scope, confirmationId);
    const command = { ...preview.approval, key: randomUUID(), confirmed: true };
    const interrupted = new ImportUndoService(fixture.prisma, () => {
      throw new Error('驗收中斷');
    });
    await expect(interrupted.execute(fixture.uploaderId, scope, command)).rejects.toThrow(
      '驗收中斷',
    );
    const committed = await undo.replay(fixture.uploaderId, scope, command);
    expect(committed.groups).toHaveLength(50);
    await expect(interrupted.execute(fixture.uploaderId, scope, command)).rejects.toThrow(
      '驗收中斷',
    );
    const complete = await undo.execute(fixture.uploaderId, scope, command);
    expect(complete.groups).toHaveLength(52);
    expect(complete.groups).toEqual(expect.arrayContaining(committed.groups));
    await expect(undo.result(fixture.uploaderId, scope, committed.groups[0]!.id)).resolves.toEqual(
      complete,
    );
    expect(await fixture.balances()).toEqual([0]);
    expect((await fixture.counts()).keys).toBe(1);
  });

  it('部分提交期間若新增後組引用，保留已提交結果並拒絕剩餘', async () => {
    const { scope, confirmationId, rows } = await fixture.formal(51);
    const preview = await undo.preview(fixture.uploaderId, scope, confirmationId);
    const lastId = rows.find(({ groupId }) => groupId === preview.groups.at(-1)?.groupId)!.id;
    const changing = new ImportUndoService(fixture.prisma, async () => {
      await fixture.prisma.transactionMark.create({
        data: { transactionId: lastId, userId: fixture.strangerId },
      });
    });
    const command = { ...preview.approval, key: randomUUID(), confirmed: true };
    await expect(changing.execute(fixture.uploaderId, scope, command)).rejects.toMatchObject({
      status: 409,
    });
    await expect(undo.execute(fixture.uploaderId, scope, command)).rejects.toMatchObject({
      status: 409,
    });
    const result = await undo.replay(fixture.uploaderId, scope, command);
    expect(result.groups).toHaveLength(50);
    expect(
      (await fixture.transactions()).filter(({ deletedAt }) => !deletedAt).map(({ id }) => id),
    ).toEqual([lastId]);
    expect((await fixture.counts()).keys).toBe(1);
  });

  it('等交易鎖期間若第三方標註先提交，舊預覽回 409', async () => {
    const { scope, confirmationId, rows } = await fixture.formal(1);
    const txId = rows[0]!.id;
    const before = await fixture.transactions();
    const preview = await undo.preview(fixture.uploaderId, scope, confirmationId);
    let running: Promise<unknown> = Promise.resolve();
    await fixture.prisma.$transaction(async (tx) => {
      await tx.transactionMark.create({
        data: { transactionId: txId, userId: fixture.strangerId },
      });
      running = undo
        .execute(fixture.uploaderId, scope, {
          ...preview.approval,
          key: randomUUID(),
          confirmed: true,
        })
        .catch((error: unknown) => error);
      await waitForLock(tx, '%FROM "Transaction" t WHERE%FOR UPDATE%');
    });
    expect(await running).toMatchObject({ status: 409 });
    expect(await fixture.transactions()).toEqual(before);
    expect((await fixture.counts()).keys).toBe(0);
  });

  it('等成員鎖期間若撤權先提交，撤銷回 404', async () => {
    const { scope, confirmationId } = await fixture.formal(1);
    const preview = await undo.preview(fixture.uploaderId, scope, confirmationId);
    const before = await fixture.transactions();
    let running: Promise<unknown> = Promise.resolve();
    await fixture.prisma.$transaction(async (tx) => {
      await tx.ledgerMember.delete({
        where: { ledgerId_userId: { ledgerId: fixture.ledgerId, userId: fixture.uploaderId } },
      });
      running = undo
        .execute(fixture.uploaderId, scope, {
          ...preview.approval,
          key: randomUUID(),
          confirmed: true,
        })
        .catch((error: unknown) => error);
      await waitForLock(tx, '%FROM "LedgerMember"%FOR UPDATE%');
    });
    expect(await running).toMatchObject({ status: 404 });
    expect(await fixture.transactions()).toEqual(before);
  });

  it('退出會標記實際移轉的原組，複本沒有來源，移回後仍受保護', async () => {
    const { scope, confirmationId, rows, categoryId } = await fixture.formal(2);
    const [moved, copied] = rows;
    const db = fixture.prisma;
    await db.ledgerMember.create({
      data: { ledgerId: fixture.otherLedgerId, userId: fixture.uploaderId, role: 'OWNER' },
    });
    const split = await db.split.create({
      data: {
        ledgerId: scope.ledgerId,
        ownerId: scope.uploaderId,
        categoryId,
        date: new Date(),
        type: 'EXPENSE',
        total: -moved!.amount,
        method: 'AMOUNT',
      },
    });
    await db.transaction.update({ where: { id: moved!.id }, data: { splitId: split.id } });
    const { leave, ledgers } = fixture.ledgerServices();
    try {
      await leave.leave(scope.ledgerId, scope.uploaderId, {
        targetLedgerId: fixture.otherLedgerId,
        excludedItemIds: [],
      });
      const original = await db.importConfirmationGroup.findFirstOrThrow({
        where: { ledgerId: scope.ledgerId, groupId: moved!.groupId },
      });
      expect(original.protectedAt).toBeInstanceOf(Date);
      const copy = await db.transaction.findFirstOrThrow({
        where: { ledgerId: fixture.otherLedgerId, mergedFromId: copied!.id },
        include: { importGroupLinks: true, importSourceLinks: true },
      });
      expect(copy.importGroupLinks).toEqual([]);
      expect(copy.importSourceLinks).toEqual([]);
      await db.ledgerMember.create({
        data: { ledgerId: scope.ledgerId, userId: scope.uploaderId, role: 'EDITOR' },
      });
      let preview = await undo.preview(scope.uploaderId, scope, confirmationId);
      expect(preview.groups[0]).toMatchObject({ reason: 'MOVED', members: [] });
      expect(preview.groups[1]?.members[0]?.reason).toBeDefined();
      expect(preview.groups[1]?.eligible).toBe(false);

      // 以虛構資料重現日後同一筆移回，令交易版本與原版本相同以單獨驗證永久保護。
      const linked = await db.importGroupTransaction.findFirstOrThrow({
        where: { ledgerId: scope.ledgerId, transactionId: moved!.id },
      });
      await db.transaction.update({
        where: { id: moved!.id },
        data: {
          ledgerId: scope.ledgerId,
          categoryId,
          splitId: null,
          updatedAt: linked.confirmedUpdatedAt,
        },
      });
      preview = await undo.preview(scope.uploaderId, scope, confirmationId);
      expect(preview.groups[0]).toMatchObject({ reason: 'MOVED', eligible: false });

      // 模擬由單一擁有者刪除來源帳本，已移走的交易與複本保留。
      await db.ledgerMember.delete({
        where: { ledgerId_userId: { ledgerId: scope.ledgerId, userId: fixture.strangerId } },
      });
      await db.ledgerMember.update({
        where: { ledgerId_userId: { ledgerId: scope.ledgerId, userId: scope.uploaderId } },
        data: { role: 'OWNER' },
      });
      await ledgers.remove(scope.ledgerId, scope.uploaderId, '虛構共享測試帳本');
      expect(await db.importBatch.count({ where: { id: scope.batchId } })).toBe(0);
      expect(
        await db.transaction.count({ where: { id: copy.id, ledgerId: fixture.otherLedgerId } }),
      ).toBe(1);
    } finally {
      await db.transaction.updateMany({ where: { id: moved!.id }, data: { splitId: null } });
      await db.split.deleteMany({ where: { id: split.id } });
    }
  });

  it('刪私人帳本時在同次移轉內先標記原組，再清除原帳本的正式紀錄', async () => {
    const db = fixture.prisma;
    fixture.scope = { ...fixture.scope, ledgerId: fixture.otherLedgerId };
    await db.ledgerMember.create({
      data: { ledgerId: fixture.otherLedgerId, userId: fixture.uploaderId, role: 'OWNER' },
    });
    const { scope, confirmationId, rows } = await fixture.formal(1);
    const { leave, ledgers } = fixture.ledgerServices();
    const remove = ledgers.deleteLedgerRows.bind(ledgers);
    const check = jest
      .spyOn(ledgers, 'deleteLedgerRows')
      .mockImplementation(async (tx, ledgerId) => {
        const record = await tx.importConfirmationGroup.findFirstOrThrow({
          where: { ledgerId, confirmationId },
        });
        expect(record.protectedAt).toBeInstanceOf(Date);
        expect(
          (await tx.transaction.findUniqueOrThrow({ where: { id: rows[0]!.id } })).ledgerId,
        ).toBe(fixture.ledgerId);
        await remove(tx, ledgerId);
      });
    await leave.leave(scope.ledgerId, scope.uploaderId, {
      deleteLedger: true,
      confirm: '虛構隔離測試帳本',
      moves: [{ targetLedgerId: fixture.ledgerId, itemIds: [rows[0]!.id] }],
    });
    expect(check).toHaveBeenCalledTimes(1);
    expect(await db.importBatch.count({ where: { id: scope.batchId } })).toBe(0);
    expect(await db.importGroupTransaction.count({ where: { transactionId: rows[0]!.id } })).toBe(
      0,
    );
    expect(await db.importSourceTransaction.count({ where: { transactionId: rows[0]!.id } })).toBe(
      0,
    );
    expect(await fixture.balances()).toEqual([-500]);
  });
});

async function waitForLock(
  tx: import('../src/generated/prisma/client').Prisma.TransactionClient,
  pattern: string,
) {
  for (let i = 0; i < 200; i++) {
    // 每次清統計快取，才看得到另一條連線開始等待。
    await tx.$queryRaw`SELECT pg_stat_clear_snapshot()::text`;
    const [row] = await tx.$queryRaw<{ locked: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
        AND pid <> pg_backend_pid() AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
        AND wait_event_type = 'Lock' AND query LIKE ${pattern}) AS locked`;
    if (row?.locked) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('另一個請求沒有等待指定的鎖');
}
