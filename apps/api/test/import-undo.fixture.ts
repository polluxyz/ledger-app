/** 用獨立答案及虛構正式紀錄重建撤銷案例。 */
import { randomUUID } from 'node:crypto';
import { AccountsService } from '../src/accounts/accounts.service';
import { CategoriesService } from '../src/categories/categories.service';
import { DebtEntriesService } from '../src/debts/debt-entries.service';
import { IdempotencyService } from '../src/idempotency/idempotency.service';
import { undoSource } from '../src/imports/fixtures/sources.fixture-spec';
import { sourceUnit } from '../src/imports/import-posting-plan';
import { LedgerDebtsService } from '../src/ledger-groups/ledger-debts.service';
import { LedgerPeopleService } from '../src/ledger-people/ledger-people.service';
import { LedgerLeaveService } from '../src/ledgers/ledger-leave.service';
import { LedgersService } from '../src/ledgers/ledgers.service';
import { SplitsService } from '../src/splits/splits.service';
import { TransactionsService } from '../src/transactions/transactions.service';
import { ImportPostingFixture } from './import-posting.fixture';

export class ImportUndoFixture extends ImportPostingFixture {
  ledgerServices() {
    const db = this.prisma;
    const accounts = new AccountsService(db);
    const people = new LedgerPeopleService(db);
    const idempotency = new IdempotencyService(db);
    const transactions = new TransactionsService(
      db,
      idempotency,
      people,
      new CategoriesService(db),
    );
    const splits = new SplitsService(db, idempotency, transactions);
    const debtEntries = new DebtEntriesService(
      db,
      idempotency,
      transactions,
      new LedgerDebtsService(db, people),
    );
    const ledgers = new LedgersService(db, people, accounts, debtEntries, splits);
    return {
      ledgers,
      leave: new LedgerLeaveService(db, accounts, people, debtEntries, splits, ledgers),
    };
  }

  async formal(count: number, answer = false) {
    const scope = { ...this.scope };
    const { ledgerId, batchId, uploaderId } = scope;
    const confirmationId = randomUUID();
    const documentId = randomUUID();
    const { id: accountId } = await this.createAccount('虛構撤銷帳戶');
    const { id: categoryId } = await this.prisma.category.create({
      data: { ledgerId, name: '虛構撤銷分類', type: 'EXPENSE' },
    });
    const version = new Date('2026-10-01');
    const rows = undoSource()
      .slice(0, count)
      .map((row, index) => ({
        ...row,
        ordinal: index + 1,
        id: randomUUID(),
        rowId: randomUUID(),
        groupId: answer && row.group ? row.group : row.reference,
      }));
    const groupCounts = new Map<string, number>();
    for (const { groupId } of rows) groupCounts.set(groupId, (groupCounts.get(groupId) ?? 0) + 1);
    await this.prisma.$transaction(
      async (tx) => {
        await tx.importBatch.create({ data: { id: batchId, ledgerId, uploaderId } });
        await tx.importConfirmation.create({
          data: { id: confirmationId, ledgerId, batchId, acceptedVersion: 1 },
        });
        await tx.importConfirmationGroup.createMany({
          data: [...groupCounts].map(([groupId, expectedTransactionCount]) => ({
            ledgerId,
            batchId,
            groupId,
            confirmationId,
            expectedTransactionCount,
          })),
        });
        await tx.transaction.createMany({
          data: rows.map((row) => ({
            id: row.id,
            ledgerId,
            creatorId: uploaderId,
            accountId,
            categoryId,
            type: 'EXPENSE',
            amount: -row.amount,
            date: version,
            updatedAt: answer && row.edited ? new Date('2026-10-02') : version,
            deletedAt: answer && row.deleted ? version : null,
          })),
        });
        await tx.importGroupTransaction.createMany({
          data: rows.map((row) => ({
            ledgerId,
            batchId,
            groupId: row.groupId,
            transactionId: row.id,
            disposition: answer && row.linkedExisting ? 'MATCHED' : 'CREATED',
            confirmedUpdatedAt: version,
          })),
        });
        await tx.importSourceRow.createMany({
          data: rows.map((row) => ({
            id: row.rowId,
            ledgerId,
            batchId,
            documentId,
            sourceType: 'XLSX',
            ordinal: row.ordinal,
            acceptedAmount: row.amount,
          })),
        });
        await tx.importSourceClaim.createMany({
          data: rows.map(({ groupId, ordinal }) => ({
            ledgerId,
            batchId,
            groupId,
            sourceUnitId: sourceUnit({ documentId, ordinal }),
          })),
        });
        await tx.importSourcePosition.createMany({
          data: rows.map((row) => ({
            ledgerId,
            batchId,
            rowId: row.rowId,
            ordinal: 1,
            row: row.ordinal + 2,
            sheetOrdinal: row.ordinal === 1 ? null : 2,
          })),
        });
        await tx.importSourceTransaction.createMany({
          data: rows.map(({ id, rowId }) => ({ ledgerId, batchId, rowId, transactionId: id })),
        });
        if (answer)
          await tx.transactionMark.createMany({
            data: rows
              .filter((row) => row.referenced)
              .map(({ id }) => ({
                transactionId: id,
                userId: this.strangerId,
              })),
          });
      },
      { timeout: 30000 },
    );
    return { scope, confirmationId, rows, accountId, categoryId };
  }

  async expire(): Promise<void> {
    this.now += 31 * 86_400_000;
    await this.restart();
    await expect(this.stage().batch(this.scope)).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
  }
}
