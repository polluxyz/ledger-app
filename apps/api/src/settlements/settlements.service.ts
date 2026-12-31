import { HttpStatus, Injectable } from '@nestjs/common';
import {
  ErrorCode,
  type CreateSettlementRequest,
  type ListLedgerSettlementsQuery,
  type Paginated,
  type SettlementSummary,
  type Transaction,
  type UpdateSettlementRequest,
} from '@ledger/shared';
import { AppException } from '../common/exceptions/app.exception';
import { lockLedgerTransactionWrites } from '../debts/debt-ledger-access';
import { Prisma } from '../generated/prisma/client';
import {
  LedgerPeopleService,
  type LedgerPersonRecord,
} from '../ledger-people/ledger-people.service';
import { resolvePayerAccount } from '../ledger-people/payer-account-rules';
import { assertSelectableAccount, temporaryAccountIdOf } from '../accounts/account-selection';
import { IdempotencyService, requestHash } from '../idempotency/idempotency.service';
import { PrismaService } from '../prisma/prisma.service';
import { TransactionsService } from '../transactions/transactions.service';
import { computeLedgerSummary } from './ledger-summary';

/**
 * 結清是一筆 TRANSFER 與一筆 LedgerSettlement 的配對。所有寫入放在同一個資料庫交易；
 * 修改既有結清時依序鎖帳本、交易與帳本裡的人，避免同時入帳或拆開欠款關係。
 * summary 只撈原始交易數字，淨額與建議交給 shared 純函式計算。
 */

interface LedgerSettings {
  kind: 'PERSONAL' | 'SHARED';
}

interface LockedSettlement {
  transactionId: string;
  settlementId: string;
  fromPersonId: string;
  toPersonId: string;
  accountId: string | null;
  toAccountId: string | null;
  amount: number;
  date: Date;
  note: string | null;
}

type AccountRuleError = 'ACCOUNT_REQUIRED' | 'ACCOUNT_NOT_PAYERS';

const LOCK_SETTLEMENT_SQL = [
  'SELECT t."id" AS "transactionId", settlement."id" AS "settlementId",',
  'settlement."fromPersonId" AS "fromPersonId", settlement."toPersonId" AS "toPersonId",',
  't."accountId" AS "accountId", t."toAccountId" AS "toAccountId",',
  't."amount" AS "amount", t."date" AS "date", t."note" AS "note"',
  'FROM "LedgerSettlement" settlement',
  'INNER JOIN "Transaction" t ON t."id" = settlement."transactionId"',
  'WHERE settlement."id" = $1 AND t."ledgerId" = $2 AND t."deletedAt" IS NULL',
  'FOR UPDATE OF t',
].join(' ');

@Injectable()
export class SettlementsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly idempotency: IdempotencyService,
    private readonly people: LedgerPeopleService,
    private readonly transactions: TransactionsService,
  ) {}

  async summary(ledgerId: string): Promise<SettlementSummary> {
    return this.prisma.$transaction((tx) => computeLedgerSummary(tx, ledgerId, this.people));
  }

  /**
   * 那本帳本已記的結清，依日期、再依建立時間由新到舊，分頁（3g §4.2）。範圍與轉換重用
   * 交易列表：內部選項 `settlementsOnly` 只取有 `LedgerSettlement` 的交易，因此帳戶遮蔽與
   * `settlement` 欄位跟 `GET /ledgers/{id}/transactions` 完全一致。只有現任成員能存取。
   */
  async list(
    ledgerId: string,
    viewerUserId: string,
    query: ListLedgerSettlementsQuery,
  ): Promise<Paginated<Transaction>> {
    await this.assertSharedLedger(this.prisma, ledgerId);
    return this.transactions.list(ledgerId, viewerUserId, query, {
      settlementsOnly: true,
    });
  }

  async create(
    ledgerId: string,
    callerUserId: string,
    input: CreateSettlementRequest,
    key: string,
  ): Promise<Transaction> {
    const write = async (tx: Prisma.TransactionClient): Promise<string> => {
      await lockLedgerTransactionWrites(tx, [ledgerId]);
      await this.assertSharedLedger(tx, ledgerId);
      let fromPersonId = input.fromPersonId;
      if (fromPersonId === undefined) {
        const callerPerson = await this.people.findCallerPerson(tx, ledgerId, callerUserId);
        if (!callerPerson) throw this.notFound('Person not found.');
        fromPersonId = callerPerson.id;
      }

      const lockedPeople = await this.people.lockPeople(
        tx,
        ledgerId,
        [fromPersonId, input.toPersonId],
        { allowLeft: true },
      );
      this.assertDifferentPeople(fromPersonId, input.toPersonId);
      const from = this.personFrom(lockedPeople, fromPersonId);
      const to = this.personFrom(lockedPeople, input.toPersonId);
      const fromAccount = this.resolveAccount({
        payer: from,
        callerUserId,
        requestedAccountId: input.fromAccountId,
        mode: 'CREATE',
        payerChanged: false,
        currentAccountId: null,
      });
      const toAccount = this.resolveAccount({
        payer: to,
        callerUserId,
        requestedAccountId: input.toAccountId,
        mode: 'CREATE',
        payerChanged: false,
        currentAccountId: null,
      });
      const fromAccountId = await this.accountIdOf(tx, callerUserId, from, fromAccount);
      const toAccountId = await this.accountIdOf(tx, callerUserId, to, toAccount);

      const transaction = await tx.transaction.create({
        data: {
          ledgerId,
          creatorId: callerUserId,
          type: 'TRANSFER',
          amount: input.amount,
          date: new Date(input.date),
          categoryId: null,
          accountId: fromAccountId,
          toAccountId,
          note: input.note ?? null,
          title: null,
          payerPersonId: null,
          splitId: null,
        },
        select: { id: true },
      });
      await tx.ledgerSettlement.create({
        data: {
          transactionId: transaction.id,
          fromPersonId,
          toPersonId: input.toPersonId,
        },
      });
      return transaction.id;
    };
    const result = await this.idempotency.run(
      {
        userId: callerUserId,
        key,
        operation: 'SETTLEMENT_CREATE',
        scopeId: ledgerId,
        requestHash: requestHash({ ...input, ledgerId }),
      },
      write,
      (resultId) => this.transactions.replayCreated(callerUserId, resultId),
    );
    return result.created
      ? this.transactions.getById(ledgerId, result.resultId, callerUserId)
      : result.response;
  }

  async update(
    ledgerId: string,
    settlementId: string,
    callerUserId: string,
    input: UpdateSettlementRequest,
  ): Promise<Transaction> {
    const transactionId = await this.prisma.$transaction(async (tx) => {
      await this.assertSharedLedger(tx, ledgerId);
      const existing = await this.lockSettlement(tx, ledgerId, settlementId);
      const fromPersonId = input.fromPersonId ?? existing.fromPersonId;
      const toPersonId = input.toPersonId ?? existing.toPersonId;
      const lockedPeople = await this.people.lockPeople(tx, ledgerId, [fromPersonId, toPersonId], {
        allowLeft: true,
      });
      this.assertDifferentPeople(fromPersonId, toPersonId);
      const from = this.personFrom(lockedPeople, fromPersonId);
      const to = this.personFrom(lockedPeople, toPersonId);
      const fromChanged = fromPersonId !== existing.fromPersonId;
      const toChanged = toPersonId !== existing.toPersonId;
      const fromAccount = this.resolveAccount({
        payer: from,
        callerUserId,
        requestedAccountId: input.fromAccountId,
        mode: 'UPDATE',
        payerChanged: fromChanged,
        currentAccountId: existing.accountId,
      });
      const toAccount = this.resolveAccount({
        payer: to,
        callerUserId,
        requestedAccountId: input.toAccountId,
        mode: 'UPDATE',
        payerChanged: toChanged,
        currentAccountId: existing.toAccountId,
      });
      const fromAccountId = await this.accountIdOf(tx, callerUserId, from, fromAccount);
      const toAccountId = await this.accountIdOf(tx, callerUserId, to, toAccount);

      const transactionData: Prisma.TransactionUncheckedUpdateInput = {};
      if (input.amount !== undefined) transactionData.amount = input.amount;
      if (input.date !== undefined) transactionData.date = new Date(input.date);
      if (input.note !== undefined) transactionData.note = input.note;
      if (input.fromAccountId !== undefined || fromChanged || from.status !== 'MEMBER') {
        transactionData.accountId = fromAccountId;
      }
      if (input.toAccountId !== undefined || toChanged || to.status !== 'MEMBER') {
        transactionData.toAccountId = toAccountId;
      }
      if (Object.keys(transactionData).length > 0) {
        await tx.transaction.update({
          where: { id: existing.transactionId },
          data: transactionData,
        });
      }

      const settlementData: Prisma.LedgerSettlementUncheckedUpdateInput = {};
      if (input.fromPersonId !== undefined) settlementData.fromPersonId = fromPersonId;
      if (input.toPersonId !== undefined) settlementData.toPersonId = toPersonId;
      if (Object.keys(settlementData).length > 0) {
        await tx.ledgerSettlement.update({
          where: { id: settlementId },
          data: settlementData,
        });
      }
      return existing.transactionId;
    });

    return this.transactions.getById(ledgerId, transactionId, callerUserId);
  }

  async remove(ledgerId: string, settlementId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await this.assertSharedLedger(tx, ledgerId);
      const existing = await this.lockSettlement(tx, ledgerId, settlementId);
      await this.people.lockPeople(tx, ledgerId, [existing.fromPersonId, existing.toPersonId], {
        allowLeft: true,
      });
      await tx.transaction.update({
        where: { id: existing.transactionId },
        data: { deletedAt: new Date() },
      });
    });
  }

  async setAccount(
    ledgerId: string,
    settlementId: string,
    callerUserId: string,
    accountId: string,
  ): Promise<Transaction> {
    const transactionId = await this.prisma.$transaction(async (tx) => {
      await this.assertSharedLedger(tx, ledgerId);
      const existing = await this.lockSettlement(tx, ledgerId, settlementId);
      const lockedPeople = await this.people.lockPeople(
        tx,
        ledgerId,
        [existing.fromPersonId, existing.toPersonId],
        { allowLeft: true },
      );
      const from = this.personFrom(lockedPeople, existing.fromPersonId);
      const to = this.personFrom(lockedPeople, existing.toPersonId);

      const isFrom = from.userId === callerUserId;
      const isTo = to.userId === callerUserId;
      if (!isFrom && !isTo) throw this.accountRuleError('ACCOUNT_NOT_PAYERS');
      const currentAccountId = isFrom ? existing.accountId : existing.toAccountId;
      if (currentAccountId !== (await temporaryAccountIdOf(tx, callerUserId))) {
        throw this.accountRuleError('ACCOUNT_NOT_PAYERS');
      }
      await assertSelectableAccount(tx, callerUserId, accountId);

      await tx.transaction.update({
        where: { id: existing.transactionId },
        data: isFrom ? { accountId } : { toAccountId: accountId },
      });
      return existing.transactionId;
    });

    return this.transactions.getById(ledgerId, transactionId, callerUserId);
  }

  private async assertSharedLedger(tx: Prisma.TransactionClient, ledgerId: string): Promise<void> {
    const ledger: LedgerSettings | null = await tx.ledger.findUnique({
      where: { id: ledgerId },
      select: { kind: true },
    });
    if (!ledger || ledger.kind !== 'SHARED') throw this.notFound('Ledger not found.');
  }

  private async lockSettlement(
    tx: Prisma.TransactionClient,
    ledgerId: string,
    settlementId: string,
  ): Promise<LockedSettlement> {
    await lockLedgerTransactionWrites(tx, [ledgerId]);
    const rows = await tx.$queryRawUnsafe<LockedSettlement[]>(
      LOCK_SETTLEMENT_SQL,
      settlementId,
      ledgerId,
    );
    if (rows.length !== 1) throw this.notFound('Settlement not found.');
    return rows[0]!;
  }

  private resolveAccount(input: {
    payer: LedgerPersonRecord;
    callerUserId: string;
    requestedAccountId: string | undefined;
    mode: 'CREATE' | 'UPDATE';
    payerChanged: boolean;
    currentAccountId: string | null;
  }) {
    const result = resolvePayerAccount(input);
    if (!result.ok) throw this.accountRuleError(result.error);
    return result;
  }

  private async accountIdOf(
    tx: Prisma.TransactionClient,
    callerUserId: string,
    payer: LedgerPersonRecord,
    result: ReturnType<typeof resolvePayerAccount>,
  ): Promise<string | null> {
    if (result.ok && result.needsOwnershipCheck && result.accountId !== null) {
      await assertSelectableAccount(tx, callerUserId, result.accountId);
    }
    if (!result.ok) throw this.accountRuleError(result.error);
    return result.needsTemporaryAccount
      ? temporaryAccountIdOf(tx, payer.userId!)
      : result.accountId;
  }

  private personFrom(
    lockedPeople: Map<string, LedgerPersonRecord>,
    personId: string,
  ): LedgerPersonRecord {
    const person = lockedPeople.get(personId);
    if (!person) throw this.notFound('Person not found.');
    return person;
  }

  private assertDifferentPeople(fromPersonId: string, toPersonId: string): void {
    if (fromPersonId === toPersonId) {
      throw new AppException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.SETTLEMENT_SAME_PERSON,
        'The paying and receiving people must be different.',
      );
    }
  }

  private accountRuleError(error: AccountRuleError): AppException {
    const messages: Record<AccountRuleError, string> = {
      ACCOUNT_REQUIRED: 'An account is required for your side of this settlement.',
      ACCOUNT_NOT_PAYERS: 'Only the paying or receiving person can choose their account.',
    };
    return new AppException(HttpStatus.BAD_REQUEST, error, messages[error]);
  }

  private notFound(message: string): AppException {
    return new AppException(HttpStatus.NOT_FOUND, ErrorCode.NOT_FOUND, message);
  }
}
