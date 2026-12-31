import { HttpStatus, Injectable } from '@nestjs/common';
import { ErrorCode } from '@ledger/shared';
import type {
  DebtEntryRecordTarget,
  DebtProposal,
  ListDebtProposalsQuery,
  Paginated,
} from '@ledger/shared';
import { AppException } from '../common/exceptions/app.exception';
import type { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TransactionsService } from '../transactions/transactions.service';
import { findLinkBetween, ownSideCounterparty } from './counterparty-links';
import {
  badRequest,
  currentBalance,
  deltaFor,
  lockCounterparty,
  notFound,
  resolveRepayment,
} from './debt-entry-rules';
import { PROPOSAL_INCLUDE, mirrorKind, toDebtProposal } from './debt-proposal-rules';
import {
  recordDebtTransaction,
  forgivenessTypeFor,
  recalculateSettlement,
  voidRepaymentWithSettlement,
  writeDifference,
} from './debt-recording';
import {
  assertLedgerLocksCurrent,
  assertLedgerWritable,
  lockLedgerTransactionWrites,
  retryLedgerLocks,
} from './debt-ledger-access';

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

type ProposalRow = Prisma.DebtProposalGetPayload<{ include: typeof PROPOSAL_INCLUDE }>;

/** 接受「新增」時必須指定交易位置的種類；免除另依接受者有無欠款判斷。 */
const RECORDABLE_KINDS = new Set([
  'LEND',
  'BORROW',
  'COLLECT',
  'REPAY',
  'PAID_FOR_THEM',
  'PAID_FOR_ME',
  'RECEIVED_FOR_THEM',
  'RECEIVED_FOR_ME',
]);

/**
 * 提議：列出、接受、拒絕。規格見 `docs/specs/phase-3b2-linking.md` §3.2、§3.3、§5.3。
 *
 * **接受是本專案唯一「因為別人的動作而寫進我的帳」的路徑**，所以三條規則不能鬆：
 * 1. 只有接受者本人能接受或拒絕；發起者 403，其他人 404（不讓外人知道提議存在）。
 * 2. 寫入時的帳本、帳戶檢查一律以**接受者**的身分做，與他自己記帳完全相同。
 * 3. 以接受者**自己的餘額**檢查還款與結清（決策 65）：雙方餘額可能不同（連動前的紀錄不同步），
 *    不能拿發起者的數字寫進接受者的帳。
 * 接受修改或撤銷也要驗目標交易所在帳本的寫入權；拒絕不動帳本，所以不受唯讀限制（3j 決策 183）。
 *
 * 狀態轉換用條件式更新（`status: 'PENDING'` 當條件），並且放在同一個資料庫交易的最前面：
 * 兩次接受同時送達時只有一次拿得到 `count = 1`；之後任何一步失敗，整筆回滾，提議回到
 * `PENDING`，接受者可以改用別的帳戶再試，或改成拒絕。
 */
@Injectable()
export class DebtProposalsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly transactions: TransactionsService,
  ) {}

  /**
   * 收到的或送出的提議，新到舊。`direction` 決定用哪一個欄位比對呼叫者，所以查詢天生限定在
   * 呼叫者自己的提議。
   */
  async list(userId: string, query: ListDebtProposalsQuery): Promise<Paginated<DebtProposal>> {
    const page = query.page ?? DEFAULT_PAGE;
    const limit = Math.min(query.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
    const where: Prisma.DebtProposalWhereInput = {
      ...(query.direction === 'incoming' ? { toUserId: userId } : { fromUserId: userId }),
      ...(query.status ? { status: query.status } : {}),
    };

    const [rows, total] = await Promise.all([
      this.prisma.debtProposal.findMany({
        where,
        include: PROPOSAL_INCLUDE,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.debtProposal.count({ where }),
    ]);

    return {
      items: await Promise.all(rows.map((row) => this.present(this.prisma, row, userId))),
      page,
      limit,
      total,
    };
  }

  /** 接受（§3.3）。`record` 只有會產生交易的「新增」要帶，其餘不可帶。 */
  async accept(
    userId: string,
    proposalId: string,
    record: DebtEntryRecordTarget | undefined,
    categoryId?: string,
    title?: string,
  ): Promise<DebtProposal> {
    const row = await this.loadForAction(userId, proposalId);
    const mirror = mirrorKind(row.entryKind);
    const needsRecord = row.type === 'CREATE' && RECORDABLE_KINDS.has(mirror);
    const needsCategory =
      row.type === 'CREATE' && (mirror === 'PAID_FOR_ME' || mirror === 'RECEIVED_FOR_ME');
    if (needsRecord && record == null) {
      throw badRequest('record is required.');
    }
    if (!needsRecord && mirror !== 'FORGIVEN' && record !== undefined) {
      throw badRequest('record is only valid when accepting a new loan or repayment.');
    }
    if (needsCategory || mirror === 'FORGIVEN') {
      if (record && record.accountId !== undefined) {
        throw new AppException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.ACCOUNT_NOT_ALLOWED,
          'accountId is not allowed.',
        );
      }
      if (needsCategory && (!record || !categoryId))
        throw badRequest('This proposal requires a ledger and category, without an account.');
    } else if (categoryId !== undefined)
      throw badRequest('categoryId is only valid for a paid-for-me proposal.');
    if (title !== undefined && row.type !== 'CREATE')
      throw badRequest('title is only valid for CREATE proposals.');
    if (
      title !== undefined &&
      !['PAID_FOR_ME', 'RECEIVED_FOR_ME', 'PAID_FOR_THEM', 'RECEIVED_FOR_THEM'].includes(mirror)
    )
      throw badRequest('title is only valid for split proposals.');

    const acceptProposal = async (tx: Prisma.TransactionClient) => {
      const respondedAt = new Date();

      // 解除連動會作廢所有待確認的提議，所以這裡一定找得到連動；找不到代表兩邊狀態不一致，
      // 當成「已經不是待確認」處理，不寫任何東西。
      const link = await findLinkBetween(tx, row.fromUserId, row.toUserId);
      if (link === null) {
        throw notPending();
      }
      const counterpartyId = ownSideCounterparty(link, userId);
      const target =
        row.type === 'CREATE' ? undefined : await this.loadTarget(tx, row, counterpartyId);
      const locked = await lockLedgerTransactionWrites(tx, [
        ...(record ? [record.ledgerId] : []),
        ...(target?.transaction ? [target.transaction.ledgerId] : []),
      ]);
      await lockCounterparty(tx, counterpartyId);
      const currentLink = await findLinkBetween(tx, row.fromUserId, row.toUserId);
      if (currentLink === null) throw notPending();
      const currentTarget =
        row.type === 'CREATE' ? null : await this.loadTarget(tx, row, counterpartyId);
      assertLedgerLocksCurrent(
        locked,
        currentTarget?.transaction ? [currentTarget.transaction.ledgerId] : [],
        counterpartyId === ownSideCounterparty(currentLink, userId),
      );
      await this.claim(tx, row.id, 'ACCEPTED', respondedAt);

      if (row.type === 'CREATE') {
        await this.acceptCreate(tx, row, userId, counterpartyId, record, categoryId, title);
      } else if (row.type === 'AMEND') {
        await this.acceptAmend(tx, row, currentTarget);
      } else {
        await this.acceptDelete(tx, row, currentTarget, respondedAt);
      }

      return this.present(tx, { ...row, status: 'ACCEPTED', respondedAt }, userId);
    };
    return retryLedgerLocks(this.prisma, acceptProposal, notPending);
  }

  /** 拒絕不動自己的帳本，不檢查帳本寫入權；對方那筆保留，系統不重送（決策 66、183）。 */
  async decline(userId: string, proposalId: string): Promise<DebtProposal> {
    const row = await this.loadForAction(userId, proposalId);
    return this.prisma.$transaction(async (tx) => {
      const respondedAt = new Date();
      await this.claim(tx, row.id, 'DECLINED', respondedAt);
      return this.present(tx, { ...row, status: 'DECLINED', respondedAt }, userId);
    });
  }

  /**
   * 接受「新增」（§3.2）：在接受者的帳寫一筆方向相反的紀錄，並與發起者那筆互相配對。
   *
   * - 借出、借入：照對照表寫，可以產生交易。
   * - 還款：方向已由發起者那筆決定，這裡以接受者的餘額檢查。`resolveRepayment` 算出的方向與
   *   對照表不同，代表接受者的帳上是反方向的欠款（例如他記的是對方欠他），這筆還款在他的帳上
   *   沒有東西可還，回 `NOTHING_TO_REPAY`。
   * - 免除：接受者欠對方時寫一筆 `FORGIVEN` 讓餘額歸零，並在接受者可寫帳本記收入；
   *   沒有欠款就照樣接受、什麼都不寫，也不要求帳本。
   * - 結清：接受者用自己的寫入前餘額決定清掉的欠款，再共用分支函式記實收差額，
   *   讓對方的少收對應到自己這邊的少付。
   */
  private async acceptCreate(
    tx: Prisma.TransactionClient,
    row: ProposalRow,
    userId: string,
    counterpartyId: string,
    record: DebtEntryRecordTarget | undefined,
    categoryId?: string,
    title?: string,
  ): Promise<void> {
    const kind = mirrorKind(row.entryKind);

    if (kind === 'FORGIVEN') {
      const balance = await currentBalance(tx, counterpartyId);
      if (balance >= 0) {
        return;
      }
      if (!record)
        throw badRequest('record is required when accepting forgiveness of an outstanding debt.');
      await assertLedgerWritable(tx, userId, record.ledgerId);
      const transactionId = await this.transactions.createDebtForgiveness(tx, {
        ledgerId: record.ledgerId,
        creatorId: userId,
        type: forgivenessTypeFor('FORGIVEN'),
        amount: -balance,
        date: row.date,
      });
      const entry = await tx.debtEntry.create({
        data: {
          counterpartyId,
          kind: 'FORGIVEN',
          delta: -balance,
          date: row.date,
          note: null,
          transactionId,
        },
      });
      await this.pair(tx, row.sourceEntryId, entry.id);
      return;
    }

    if (
      ![
        'LEND',
        'BORROW',
        'COLLECT',
        'REPAY',
        'PAID_FOR_THEM',
        'RECEIVED_FOR_THEM',
        'PAID_FOR_ME',
        'RECEIVED_FOR_ME',
      ].includes(kind)
    ) {
      // 送出端只會對上面這幾種建立提議（SYNCED_ENTRY_KINDS），走到這裡是資料不一致。
      throw notPending();
    }

    let balanceBefore = 0;
    if (kind === 'COLLECT' || kind === 'REPAY') {
      balanceBefore = await currentBalance(tx, counterpartyId);
      const direction = resolveRepayment(balanceBefore, row.amount, row.settle);
      if (direction !== kind) {
        throw new AppException(
          HttpStatus.CONFLICT,
          ErrorCode.NOTHING_TO_REPAY,
          'Your own records show no debt in this direction to repay.',
        );
      }
    }

    const transactionId =
      kind === 'PAID_FOR_ME' || kind === 'RECEIVED_FOR_ME'
        ? await this.createReceivedSplitTransaction(
            tx,
            userId,
            record!,
            kind,
            row.amount,
            row.date,
            categoryId!,
            title ?? row.title,
          )
        : await recordDebtTransaction(tx, this.transactions, {
            userId,
            record: record!,
            kind: kind as
              'LEND' | 'BORROW' | 'COLLECT' | 'REPAY' | 'PAID_FOR_THEM' | 'RECEIVED_FOR_THEM',
            amount: row.settle ? Math.abs(balanceBefore) : row.amount,
            date: row.date,
            title: title ?? row.title,
          });
    const entry = await tx.debtEntry.create({
      data: {
        counterpartyId,
        kind,
        delta: deltaFor(
          kind as
            | 'LEND'
            | 'BORROW'
            | 'COLLECT'
            | 'REPAY'
            | 'PAID_FOR_ME'
            | 'PAID_FOR_THEM'
            | 'RECEIVED_FOR_THEM'
            | 'RECEIVED_FOR_ME',
          row.settle ? Math.abs(balanceBefore) : row.amount,
        ),
        date: row.date,
        note: null,
        transactionId,
      },
    });
    await this.pair(tx, row.sourceEntryId, entry.id);

    if (row.settle && (kind === 'COLLECT' || kind === 'REPAY')) {
      await writeDifference(tx, this.transactions, entry, row.amount);
    }
  }

  private async createReceivedSplitTransaction(
    tx: Prisma.TransactionClient,
    userId: string,
    record: DebtEntryRecordTarget,
    kind: 'PAID_FOR_ME' | 'RECEIVED_FOR_ME',
    amount: number,
    date: Date,
    categoryId: string,
    title: string | null,
  ): Promise<string> {
    await assertLedgerWritable(tx, userId, record.ledgerId);
    return this.transactions.createPaidForMeExpense(tx, {
      ledgerId: record.ledgerId,
      creatorId: userId,
      type: kind === 'PAID_FOR_ME' ? 'EXPENSE' : 'INCOME',
      amount,
      date,
      categoryId,
      title,
    });
  }

  /**
   * 接受「改金額或日期」：把接受者那筆改成提議的值，交易一起改。那筆已經被接受者自己刪掉、
   * 或不再在這個連動的對象底下，就照樣接受、什麼都不改（§3.3）。目標是還款且對方那邊綁定
   * 差額時，重算自己這邊的差額，讓結清後的餘額仍然歸零（3g 決策 158）。
   * 先驗目標交易所在帳本的寫入權，再重算分支；失敗時連提議狀態一起回滾（3j 決策 183）。
   */
  private async acceptAmend(
    tx: Prisma.TransactionClient,
    row: ProposalRow,
    target: Awaited<ReturnType<DebtProposalsService['loadTarget']>>,
  ): Promise<void> {
    if (target === null) {
      return;
    }
    if (target.transaction !== null) {
      await assertLedgerWritable(tx, row.toUserId, target.transaction.ledgerId);
    }
    // 重算差額要在還款那筆改之前做：它需要「改之前的 delta」當基準。沒綁定差額時是 no-op。
    const branchHandled = await recalculateSettlement(tx, target, row.amount, row.date);
    const newDelta = branchHandled ? target.delta : Math.sign(target.delta) * row.amount;
    await tx.debtEntry.update({
      where: { id: target.id },
      data: { delta: newDelta, date: row.date },
    });
    if (target.transactionId !== null) {
      await this.transactions.updateDebtTransaction(tx, target.transactionId, {
        ...(!branchHandled ? { amount: row.amount } : {}),
        date: row.date,
      });
    }
  }

  /**
   * 接受「刪除」：軟刪除接受者那筆與它的交易。對方撤銷的是還款且自己這邊綁定差額時，差額
   * 在同一個時間戳一起撤銷（3g 決策 156）。配對在發起者刪除時就已清空。
   * 有交易時先驗接受者對該帳本的寫入權，避免連帶撤銷分支後才發現帳本唯讀（3j 決策 183）。
   */
  private async acceptDelete(
    tx: Prisma.TransactionClient,
    row: ProposalRow,
    target: Awaited<ReturnType<DebtProposalsService['loadTarget']>>,
    deletedAt: Date,
  ): Promise<void> {
    if (target === null) {
      return;
    }
    if (target.transaction !== null) {
      await assertLedgerWritable(tx, row.toUserId, target.transaction.ledgerId);
    }
    await voidRepaymentWithSettlement(tx, this.transactions, target, deletedAt);
  }

  /** 提議的目標：必須還沒刪、而且就在接受者這個連動的對象底下。 */
  private async loadTarget(tx: Prisma.TransactionClient, row: ProposalRow, counterpartyId: string) {
    if (row.targetEntryId === null) {
      return null;
    }
    return tx.debtEntry.findFirst({
      where: { id: row.targetEntryId, counterpartyId, deletedAt: null },
      include: { transaction: { select: { ledgerId: true } } },
    });
  }

  /** 兩筆互相配對。雙向各存一次，同一個資料庫交易裡寫入。 */
  private async pair(tx: Prisma.TransactionClient, a: string, b: string): Promise<void> {
    await tx.debtEntry.update({ where: { id: a }, data: { pairedEntryId: b } });
    await tx.debtEntry.update({ where: { id: b }, data: { pairedEntryId: a } });
  }

  /**
   * 讀出提議並檢查呼叫者能不能回應。順序同好友邀請：外人 404 → 發起者 403 → 狀態 409。
   * 角色檢查排在狀態之前，否則發起者可以藉由 409 得知對方已經回應了什麼。
   */
  private async loadForAction(userId: string, proposalId: string): Promise<ProposalRow> {
    const row = await this.prisma.debtProposal.findUnique({
      where: { id: proposalId },
      include: PROPOSAL_INCLUDE,
    });
    if (row === null || (row.fromUserId !== userId && row.toUserId !== userId)) {
      throw notFound('Proposal');
    }
    if (row.toUserId !== userId) {
      throw new AppException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Only the recipient can respond to this proposal.',
      );
    }
    if (row.status !== 'PENDING') {
      throw notPending();
    }
    return row;
  }

  /** 條件式地把提議從 `PENDING` 推進到終點；別的請求先改掉了就回 409。 */
  private async claim(
    tx: Prisma.TransactionClient,
    proposalId: string,
    status: 'ACCEPTED' | 'DECLINED',
    respondedAt: Date,
  ): Promise<void> {
    const updated = await tx.debtProposal.updateMany({
      where: { id: proposalId, status: 'PENDING' },
      data: { status, respondedAt },
    });
    if (updated.count === 0) {
      throw notPending();
    }
  }

  /** 轉成回應：`counterpartyId` 是呼叫者自己這邊連動的對象（解除後為 null）。 */
  private async present(
    client: Pick<Prisma.TransactionClient, 'counterpartyLink' | 'counterparty'>,
    row: ProposalRow,
    viewerId: string,
  ): Promise<DebtProposal> {
    const link = await findLinkBetween(client, row.fromUserId, row.toUserId);
    const counterpartyId = link === null ? null : ownSideCounterparty(link, viewerId);
    const counterparty =
      counterpartyId === null
        ? null
        : await client.counterparty.findUnique({
            where: { id: counterpartyId },
            select: { name: true },
          });
    return toDebtProposal(row, viewerId, counterpartyId, counterparty?.name ?? undefined);
  }
}

function notPending(): AppException {
  return new AppException(
    HttpStatus.CONFLICT,
    ErrorCode.PROPOSAL_NOT_PENDING,
    'This proposal has already been answered or withdrawn.',
  );
}
