import { HttpStatus, Injectable } from '@nestjs/common';
import { ErrorCode } from '@ledger/shared';
import type {
  Counterparty,
  CreateDebtEntryResponse,
  DebtEntry,
  ListCounterpartiesQuery,
  ListDebtEntriesQuery,
  Paginated,
} from '@ledger/shared';
import { AppException } from '../common/exceptions/app.exception';
import { Prisma } from '../generated/prisma/client';
import {
  IdempotencyService,
  requestHash,
  idempotencyResourceDeleted,
} from '../idempotency/idempotency.service';
import { PrismaService } from '../prisma/prisma.service';
import { LedgerDebtsService } from '../ledger-groups/ledger-debts.service';
import { TransactionsService } from '../transactions/transactions.service';
import {
  assertLedgerLocksCurrent,
  assertLedgerWritable,
  lockLedgerTransactionWrites,
  retryLedgerLocks,
} from './debt-ledger-access';
import { forgivenessTypeFor } from './debt-recording';
import {
  counterpartyLinked,
  findLinkOfCounterparty,
  linkInfoFor,
  otherSide,
  unlinkUsers,
} from './counterparty-links';
import {
  currentBalance,
  loadOwnedCounterparty,
  lockCounterparty,
  notFound,
  runningBalances,
  toCounterparty,
  toDebtEntry,
  DEBT_ENTRY_INCLUDE,
} from './debt-entry-rules';
import { filterDebtEntriesBySection } from './debt-entry-sections';
import { proposeAmend, proposeCreate, syncStatuses } from './debt-proposal-rules';

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

type CounterpartyRow = Prisma.CounterpartyGetPayload<object>;
type HistoryDebtEntry = Pick<
  Prisma.DebtEntryGetPayload<object>,
  'counterpartyId' | 'delta' | 'date' | 'createdAt'
>;

/**
 * 往來對象：新增、清單、單一對象、改名、刪除、往來紀錄、免除、解除連動。規格見
 * `docs/specs/phase-3b-debts.md` §3、§5.1 與 `phase-3b2-linking.md` §5.1。
 *
 * 對象屬於使用者、不屬於帳本（決策 17），所以不套 `LedgerAccessGuard`；授權就是「只有擁有者
 * 看得到」，其他人一律 404（`loadOwnedCounterparty`）。
 *
 * 連動中的對象，回應多帶 `link`（對方的顯示名稱與對方帳上的餘額，決策 60），由
 * `linkInfoFor` 一次算出；清單不逐一查詢。
 */
@Injectable()
export class CounterpartiesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly idempotency: IdempotencyService,
    private readonly ledgerDebts: LedgerDebtsService,
    private readonly transactions: TransactionsService,
  ) {}

  /** 不記帳先新增一個人（決策 55）。名字已在 DTO 去掉前後空白；撞名回 409。 */
  async create(userId: string, name: string): Promise<Counterparty> {
    try {
      const row = await this.prisma.counterparty.create({ data: { ownerId: userId, name } });
      return this.present(this.prisma, row);
    } catch (error) {
      throw mapNameTaken(error);
    }
  }

  /**
   * 我的對象與往來餘額。排序：餘額不為 0 的在前（還有帳要算的人），其次依名字。
   * `q` 同時比對暱稱和連動帳號名稱（包含、不分大小寫），給下拉選單邊打字邊找。
   *
   * 餘額用一次 `groupBy` 算出全部對象，不逐一查詢。排序依賴算出來的餘額，資料庫排不了，
   * 所以取出全部對象再切頁——一個人的往來對象數量有限，這是刻意的取捨。
   */
  async list(userId: string, query: ListCounterpartiesQuery): Promise<Paginated<Counterparty>> {
    const page = query.page ?? DEFAULT_PAGE;
    const limit = Math.min(query.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
    const nameFilter: Prisma.CounterpartyWhereInput =
      query.q === undefined || query.q === ''
        ? {}
        : {
            OR: [
              { name: { contains: query.q, mode: 'insensitive' } },
              {
                linkAsLow: {
                  is: { userHigh: { name: { contains: query.q, mode: 'insensitive' } } },
                },
              },
              {
                linkAsHigh: {
                  is: { userLow: { name: { contains: query.q, mode: 'insensitive' } } },
                },
              },
            ],
          };

    const [rows, sums, parts, historyEntries] = await Promise.all([
      this.prisma.counterparty.findMany({
        where: {
          ownerId: userId,
          ...(query.askMerge === true ? { askMerge: true } : {}),
          ...nameFilter,
        },
      }),
      this.prisma.debtEntry.groupBy({
        by: ['counterpartyId'],
        where: { deletedAt: null, counterparty: { ownerId: userId } },
        _sum: { delta: true },
      }),
      this.ledgerDebts.partsByCounterparty(userId),
      query.hasHistory === true
        ? this.prisma.debtEntry.findMany({
            where: { deletedAt: null, counterparty: { ownerId: userId } },
            select: { counterpartyId: true, delta: true, date: true, createdAt: true },
          })
        : Promise.resolve([] as HistoryDebtEntry[]),
    ]);
    const balances = new Map(sums.map((sum) => [sum.counterpartyId, sum._sum.delta ?? 0]));
    const historyCounterpartyIds =
      query.hasHistory === true ? counterpartiesWithHistory(historyEntries) : null;

    const links = await linkInfoFor(
      this.prisma,
      rows.map((row) => row.id),
    );
    const sorted = rows
      .map((row) =>
        toCounterparty(
          row,
          balances.get(row.id) ?? 0,
          links.get(row.id) ?? null,
          parts.get(row.id) ?? [],
        ),
      )
      .filter((row) => query.nonZero !== true || row.totalBalance !== 0)
      .filter((row) => query.personalNonZero !== true || row.balance !== 0)
      .filter((row) => query.hasHistory !== true || historyCounterpartyIds?.has(row.id) === true)
      .sort(
        (a, b) =>
          Number(a.totalBalance === 0) - Number(b.totalBalance === 0) ||
          a.displayName.localeCompare(b.displayName, 'zh-Hant'),
      );
    const pageRows = sorted.slice((page - 1) * limit, page * limit);

    return {
      items: pageRows,
      page,
      limit,
      total: sorted.length,
    };
  }

  async get(userId: string, counterpartyId: string): Promise<Counterparty> {
    const row = await loadOwnedCounterparty(this.prisma, userId, counterpartyId);
    return this.present(this.prisma, row);
  }

  /** 改名（決策 44）。連動中也可以改，名字是自己的（決策 72）。撞名回 409。 */
  async rename(userId: string, counterpartyId: string, name: string | null): Promise<Counterparty> {
    return this.prisma.$transaction(async (tx) => {
      const row = await loadOwnedCounterparty(tx, userId, counterpartyId);
      await lockCounterparty(tx, row.id);
      if (name === null && (await findLinkOfCounterparty(tx, row.id)) === null) {
        throw new AppException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_FAILED,
          'Only a linked counterparty can use the account name.',
        );
      }
      try {
        const updated = await tx.counterparty.update({ where: { id: row.id }, data: { name } });
        return this.present(tx, updated);
      } catch (error) {
        throw mapNameTaken(error);
      }
    });
  }

  /**
   * 刪除對象：只有沒有任何未刪除的往來紀錄、而且沒有連動時才可以（決策 44、72）。
   * 有紀錄的對象刪掉，交易就找不到來源；連動中的對象刪掉，對方的連動就指向不存在的人。
   * 已軟刪除的紀錄隨對象一起清掉——它們的交易也早已軟刪除。
   */
  async remove(userId: string, counterpartyId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const row = await loadOwnedCounterparty(tx, userId, counterpartyId);
      if ((await findLinkOfCounterparty(tx, row.id)) !== null) {
        throw counterpartyLinked();
      }
      const alive = await tx.debtEntry.count({
        where: { counterpartyId: row.id, deletedAt: null },
      });
      if (alive > 0) {
        throw new AppException(
          HttpStatus.CONFLICT,
          ErrorCode.COUNTERPARTY_HAS_ENTRIES,
          'This counterparty still has entries; delete them first.',
        );
      }
      const usedBySplit = await tx.split.count({
        where: { deletedAt: null, payerCounterpartyId: row.id },
      });
      const usedInSplit = await tx.splitParticipant.count({
        where: { counterpartyId: row.id, split: { deletedAt: null } },
      });
      if (usedBySplit > 0 || usedInSplit > 0)
        throw new AppException(
          HttpStatus.CONFLICT,
          ErrorCode.COUNTERPARTY_HAS_ENTRIES,
          'This counterparty still has entries; delete them first.',
        );
      // 已軟刪的分帳不再阻止刪除對象；先清掉歷史外鍵，保留分帳本身供稽核。
      await tx.splitParticipant.deleteMany({
        where: { counterpartyId: row.id, split: { deletedAt: { not: null } } },
      });
      await tx.split.updateMany({
        where: { payerCounterpartyId: row.id, deletedAt: { not: null } },
        data: { payerCounterpartyId: null },
      });
      await tx.counterparty.delete({ where: { id: row.id } });
    });
  }

  /**
   * 往來紀錄，新到舊，每筆附寫入後的累計餘額（SC-L13）與同步狀態（3b-2 §3.4）。累計要從
   * 最舊的一筆算起，所以取出全部未刪除紀錄算完再切頁；一個對象的紀錄數量有限。
   */
  async entries(
    userId: string,
    counterpartyId: string,
    query: ListDebtEntriesQuery,
  ): Promise<Paginated<DebtEntry>> {
    const page = query.page ?? DEFAULT_PAGE;
    const limit = Math.min(query.limit ?? DEFAULT_LIMIT, MAX_LIMIT);

    const row = await loadOwnedCounterparty(this.prisma, userId, counterpartyId);
    const rows = await this.prisma.debtEntry.findMany({
      where: { counterpartyId: row.id, deletedAt: null },
      include: DEBT_ENTRY_INCLUDE,
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
    });
    const running = runningBalances(rows);
    const sectionRows = filterDebtEntriesBySection(
      rows.map((entry) => ({ entry, balanceAfter: running.get(entry)! })),
      query.section,
    );
    const pageRows = sectionRows.slice((page - 1) * limit, page * limit);
    // 分頁後一次讀完分支，避免往來清單逐筆查交易。
    const branches = await this.prisma.transaction.findMany({
      where: {
        differenceOfId: {
          in: pageRows
            .map(({ entry }) => entry.transactionId)
            .filter((id): id is string => id !== null),
        },
        deletedAt: null,
      },
      select: { id: true, differenceOfId: true, type: true, amount: true },
    });
    const byRepayment = new Map(branches.map((branch) => [branch.differenceOfId, branch]));
    const sync = await syncStatuses(
      this.prisma,
      pageRows.map(({ entry }) => entry),
    );

    return {
      items: pageRows.map(({ entry, balanceAfter }) => {
        const branch = entry.transactionId ? byRepayment.get(entry.transactionId) : undefined;
        return toDebtEntry(entry, {
          balanceAfter,
          sync: sync.get(entry.id),
          difference: branch
            ? {
                transactionId: branch.id,
                type: branch.type as 'EXPENSE' | 'INCOME',
                amount: branch.amount,
              }
            : null,
        });
      }),
      page,
      limit,
      total: sectionRows.length,
    };
  }

  /**
   * 免除剩餘（決策 162、175）：對方欠我時，補一筆 `FORGIVE` 與沒有帳戶的呆帳支出。
   * 餘額 ≤ 0（對方沒欠我、或是我欠對方）時沒有東西可以免除。先按寫入者檢查指定帳本，
   * 再鎖對象算餘額；呆帳交易與往來紀錄在同一個資料庫交易內提交，避免兩本帳只改一邊。
   * 連動中會送提議給對方（決策 62）。
   */
  async forgive(
    userId: string,
    counterpartyId: string,
    ledgerId: string,
    key: string,
  ): Promise<CreateDebtEntryResponse> {
    let response: CreateDebtEntryResponse | undefined;
    const write = async (tx: Prisma.TransactionClient): Promise<string> => {
      const row = await loadOwnedCounterparty(tx, userId, counterpartyId);
      await assertLedgerWritable(tx, userId, ledgerId);
      await lockCounterparty(tx, row.id);
      const balance = await currentBalance(tx, row.id);
      if (balance <= 0) {
        throw new AppException(
          HttpStatus.CONFLICT,
          ErrorCode.NOTHING_TO_FORGIVE,
          'This counterparty does not owe you anything.',
        );
      }
      const date = new Date();
      const transactionId = await this.transactions.createDebtForgiveness(tx, {
        ledgerId,
        creatorId: userId,
        type: forgivenessTypeFor('FORGIVE'),
        amount: balance,
        date,
      });
      const entry = await tx.debtEntry.create({
        data: {
          counterpartyId: row.id,
          kind: 'FORGIVE',
          delta: -balance,
          date,
          note: null,
          transactionId,
        },
        include: DEBT_ENTRY_INCLUDE,
      });
      await proposeCreate(tx, { fromUserId: userId, entry, amount: balance, settle: false });

      const sync = await syncStatuses(tx, [entry]);
      response = {
        counterparty: await this.present(tx, row),
        entries: [toDebtEntry(entry, { sync: sync.get(entry.id) })],
      };
      return entry.id;
    };
    const result = await this.idempotency.run(
      {
        userId,
        key,
        operation: 'COUNTERPARTY_FORGIVE',
        scopeId: counterpartyId,
        requestHash: requestHash({ ledgerId, counterpartyId }),
      },
      write,
      async (resultId) => {
        const entry = await this.prisma.debtEntry.findUnique({
          where: { id: resultId },
          include: DEBT_ENTRY_INCLUDE,
        });
        if (!entry) throw notFound('Entry');
        const row = await loadOwnedCounterparty(this.prisma, userId, entry.counterpartyId);
        if (!entry.transactionId) throw notFound('Transaction');
        const transaction = await this.prisma.transaction.findUnique({
          where: { id: entry.transactionId },
          select: { ledgerId: true },
        });
        if (!transaction) throw notFound('Transaction');
        await assertLedgerWritable(this.prisma, userId, transaction.ledgerId);
        if (entry.deletedAt !== null) throw idempotencyResourceDeleted();
        const sync = await syncStatuses(this.prisma, [entry]);
        return {
          counterparty: await this.present(this.prisma, row),
          entries: [toDebtEntry(entry, { sync: sync.get(entry.id) })],
        };
      },
    );
    if (!result.created) return result.response;
    if (!response) throw new Error('Forgiveness response is missing.');
    return response;
  }

  /**
   * 解除連動（決策 70、71）：同時解除好友關係、清空配對、作廢待確認的提議與邀請。
   * 對象與紀錄保留；空暱稱會補上對方帳號名稱。沒有連動回 404。
   */
  async unlink(userId: string, counterpartyId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const row = await loadOwnedCounterparty(tx, userId, counterpartyId);
      const link = await findLinkOfCounterparty(tx, row.id);
      if (link === null) {
        throw notFound('Link');
      }
      await unlinkUsers(tx, userId, otherSide(link, row.id).userId, new Date());
    });
  }

  /** 合併前先驗兩邊都屬於呼叫者，避免從錯誤碼探測別人的對象。 */
  async merge(userId: string, targetId: string, sourceId: string): Promise<Counterparty> {
    const mergeCounterparties = async (tx: Prisma.TransactionClient) => {
      await loadOwnedCounterparty(tx, userId, targetId);
      await loadOwnedCounterparty(tx, userId, sourceId);
      // 合併會改動分帳交易的金額及刪除狀態，先和這些帳本的匯入排隊。
      const ledgers = () => mergeLedgerIds(tx, sourceId, targetId);
      const locked = await lockLedgerTransactionWrites(tx, await ledgers());
      for (const id of [targetId, sourceId].sort()) await lockCounterparty(tx, id);
      const target = await loadOwnedCounterparty(tx, userId, targetId);
      const source = await loadOwnedCounterparty(tx, userId, sourceId);
      assertLedgerLocksCurrent(locked, await ledgers());
      const targetLink = await findLinkOfCounterparty(tx, target.id);
      const sourceLink = await findLinkOfCounterparty(tx, source.id);
      if (target.id === source.id || targetLink === null || sourceLink !== null) {
        throw new AppException(
          HttpStatus.CONFLICT,
          ErrorCode.MERGE_NOT_ALLOWED,
          'The target must be linked and the source must be unlinked.',
        );
      }
      const oldEntries = await tx.debtEntry.findMany({
        where: { counterpartyId: source.id },
        select: { id: true },
      });
      // 舊連動的待確認／被拒絕狀態不能跟著搬進新連動；已接受的歷史紀錄保留原狀。
      // 搬入紀錄已清除配對，因此它們在新連動中都顯示為自己的單邊紀錄（sync = NONE）。
      await tx.debtProposal.updateMany({
        where: {
          sourceEntryId: { in: oldEntries.map((entry) => entry.id) },
          status: { in: ['PENDING', 'DECLINED'] },
        },
        data: { status: 'CANCELLED', respondedAt: new Date() },
      });
      await tx.debtEntry.updateMany({
        where: { counterpartyId: source.id },
        data: { counterpartyId: target.id, pairedEntryId: null },
      });
      const sourceParticipants = await tx.splitParticipant.findMany({
        where: { counterpartyId: source.id },
      });
      for (const participant of sourceParticipants) {
        const duplicate = await tx.splitParticipant.findFirst({
          where: { splitId: participant.splitId, counterpartyId: target.id },
        });
        if (duplicate) {
          await tx.splitParticipant.update({
            where: { id: duplicate.id },
            data: {
              share: duplicate.share + participant.share,
              ratio:
                duplicate.ratio === null || participant.ratio === null
                  ? null
                  : duplicate.ratio + participant.ratio,
            },
          });
          await tx.splitParticipant.delete({ where: { id: participant.id } });
        } else
          await tx.splitParticipant.update({
            where: { id: participant.id },
            data: { counterpartyId: target.id },
          });
      }
      await tx.split.updateMany({
        where: { payerCounterpartyId: source.id },
        data: { payerCounterpartyId: target.id },
      });
      // 同一分帳的兩筆往來若合成同一人，保留目標的身分／配對，金額相加；
      // 另一筆連交易一起軟刪，帳戶總額因而不變。
      const movedIds = new Set(oldEntries.map((entry) => entry.id));
      const splitEntries = await tx.debtEntry.findMany({
        where: { counterpartyId: target.id, splitId: { not: null }, deletedAt: null },
      });
      const groups = new Map<string, typeof splitEntries>();
      for (const entry of splitEntries) {
        const key = `${entry.splitId}:${entry.kind}`;
        groups.set(key, [...(groups.get(key) ?? []), entry]);
      }
      for (const group of groups.values()) {
        if (group.length < 2) continue;
        const keeper = group.find((entry) => !movedIds.has(entry.id)) ?? group[0]!;
        const total = group.reduce((sum, entry) => sum + entry.delta, 0);
        const changed = await tx.debtEntry.update({
          where: { id: keeper.id },
          data: { delta: total },
        });
        if (keeper.transactionId)
          await tx.transaction.update({
            where: { id: keeper.transactionId },
            data: { amount: Math.abs(total) },
          });
        for (const duplicate of group.filter((entry) => entry.id !== keeper.id)) {
          const deletedAt = new Date();
          await tx.debtEntry.update({ where: { id: duplicate.id }, data: { deletedAt } });
          if (duplicate.transactionId)
            await tx.transaction.update({
              where: { id: duplicate.transactionId },
              data: { deletedAt },
            });
        }
        await proposeAmend(tx, { fromUserId: userId, entry: changed, now: new Date() });
      }
      // 指向屬於我；先搬移再刪來源，避免來源外鍵 cascade 把帳本來源清掉。
      await tx.ledgerPersonPointer.updateMany({
        where: { userId, counterpartyId: source.id },
        data: { counterpartyId: target.id },
      });
      await tx.counterparty.delete({ where: { id: source.id } });
      const updated = await tx.counterparty.update({
        where: { id: target.id },
        data: { name: target.name ?? source.name, askMerge: false },
      });
      return updated;
    };
    const updated = await retryLedgerLocks(
      this.prisma,
      mergeCounterparties,
      () =>
        new AppException(
          HttpStatus.CONFLICT,
          ErrorCode.MERGE_NOT_ALLOWED,
          'The counterparties changed while acquiring locks.',
        ),
    );
    return this.present(this.prisma, updated);
  }

  async dismissMergePrompt(userId: string, counterpartyId: string): Promise<void> {
    await loadOwnedCounterparty(this.prisma, userId, counterpartyId);
    await this.prisma.counterparty.update({
      where: { id: counterpartyId },
      data: { askMerge: false },
    });
  }

  /** 一個對象的完整回應：餘額與連動資訊。 */
  private async present(
    client: Pick<Prisma.TransactionClient, 'counterpartyLink' | 'debtEntry' | 'counterparty'>,
    row: CounterpartyRow,
  ): Promise<Counterparty> {
    const [balance, links, parts] = await Promise.all([
      currentBalance(client, row.id),
      linkInfoFor(client, [row.id]),
      this.ledgerDebts.partsByCounterparty(row.ownerId),
    ]);
    return toCounterparty(row, balance, links.get(row.id) ?? null, parts.get(row.id) ?? []);
  }
}

async function mergeLedgerIds(
  tx: Prisma.TransactionClient,
  sourceId: string,
  targetId: string,
): Promise<string[]> {
  const rows = await tx.$queryRaw<{ ledgerId: string }[]>`
    SELECT t."ledgerId" FROM "Transaction" t JOIN "DebtEntry" d ON d."transactionId" = t.id
      WHERE d."counterpartyId" IN (${sourceId}, ${targetId}) AND d."splitId" IS NOT NULL
    UNION
    SELECT s."ledgerId" FROM "Split" s
      WHERE s."payerCounterpartyId" = ${sourceId} OR EXISTS (
        SELECT 1 FROM "SplitParticipant" p WHERE p."splitId" = s.id AND p."counterpartyId" = ${sourceId}
      )
  `;
  return rows.map(({ ledgerId }) => ledgerId);
}

function mapNameTaken(error: unknown): unknown {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
    return new AppException(
      HttpStatus.CONFLICT,
      ErrorCode.COUNTERPARTY_NAME_TAKEN,
      'You already have a counterparty with this name.',
    );
  }
  return error;
}

/** 歷史代表曾經有一筆紀錄使個人往來餘額歸零；一次讀取後依明細相同的日期順序累加。 */
function counterpartiesWithHistory(entries: ReadonlyArray<HistoryDebtEntry>): Set<string> {
  const ordered = [...entries].sort(
    (a, b) => a.date.getTime() - b.date.getTime() || a.createdAt.getTime() - b.createdAt.getTime(),
  );
  const balances = new Map<string, number>();
  const history = new Set<string>();
  for (const entry of ordered) {
    const balance = (balances.get(entry.counterpartyId) ?? 0) + entry.delta;
    balances.set(entry.counterpartyId, balance);
    if (balance === 0) history.add(entry.counterpartyId);
  }
  return history;
}
