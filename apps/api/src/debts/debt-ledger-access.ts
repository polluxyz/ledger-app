import { HttpStatus } from '@nestjs/common';
import { ErrorCode } from '@ledger/shared';
import type { LedgerRole } from '@ledger/shared';
import { AppException } from '../common/exceptions/app.exception';
import { Prisma } from '../generated/prisma/client';

/**
 * 「這個人能不能把一筆借還交易記進這本帳本」。
 *
 * 為什麼不直接用 `LedgerAccessGuard`：債務端點是 `/debts/...`，帳本 id 在 body 裡而不在
 * 路徑上，guard 看不到它。所以在 service 裡重做一次**完全相同**的檢查——錯誤碼、HTTP
 * 狀態與訊息都逐字對齊 guard，讓同一本帳本不論從交易端點還是債務端點寫入，得到的回應
 * 都一樣（SC-D10 的 e2e 會兩邊一起打來比對）。改 guard 時這裡要一起改。
 *
 * 規則（與 guard 相同）：
 * 1. 不是成員 → 404。不透露「有一本你無權存取的帳本存在」。
 * 2. 是成員但角色低於 EDITOR → 403。
 * 3. 帳本已封存 → 409 `LEDGER_ARCHIVED`。封存的帳本唯讀。
 */

const ROLE_RANK: Record<LedgerRole, number> = { VIEWER: 1, EDITOR: 2, OWNER: 3 };

type LedgerAccessClient = Pick<Prisma.TransactionClient, 'ledgerMember'>;
class LedgerLockChanged extends Error {}

/** 後續的鎖已取得時，只能回滾重來，不能在交易中補鎖帳本。 */
export function assertLedgerLocksCurrent(
  locked: ReadonlySet<string>,
  current: Iterable<string>,
  relatedLockCurrent = true,
): void {
  if (!relatedLockCurrent) throw new LedgerLockChanged();
  for (const id of current) if (!locked.has(id)) throw new LedgerLockChanged();
}

export async function retryLedgerLocks<T>(
  prisma: { $transaction<R>(work: (tx: Prisma.TransactionClient) => Promise<R>): Promise<R> },
  work: (tx: Prisma.TransactionClient) => Promise<T>,
  conflict: () => AppException,
): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await prisma.$transaction(work);
    } catch (error) {
      if (!(error instanceof LedgerLockChanged)) throw error;
    }
  }
  throw conflict();
}

/** 和匯入的帳本排他鎖互斥。先鎖帳本，再鎖交易或其他交易引用。 */
export async function lockLedgerTransactionWrites(
  client: Pick<Prisma.TransactionClient, '$queryRaw'>,
  ledgerIds: readonly string[],
): Promise<Set<string>> {
  const ids = [...new Set(ledgerIds)];
  const locked = ids.length
    ? await client.$queryRaw<
        { id: string }[]
      >`SELECT id FROM "Ledger" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR KEY SHARE`
    : [];
  return new Set(locked.map(({ id }) => id));
}

export async function assertLedgerWritable(
  client: LedgerAccessClient,
  userId: string,
  ledgerId: string,
): Promise<void> {
  const membership = await client.ledgerMember.findUnique({
    where: { ledgerId_userId: { ledgerId, userId } },
    select: { role: true, ledger: { select: { archivedAt: true } } },
  });

  if (membership === null) {
    throw new AppException(HttpStatus.NOT_FOUND, ErrorCode.NOT_FOUND, 'Ledger not found.');
  }
  if (ROLE_RANK[membership.role] < ROLE_RANK.EDITOR) {
    throw new AppException(
      HttpStatus.FORBIDDEN,
      ErrorCode.FORBIDDEN,
      'You do not have permission to perform this action on this ledger.',
    );
  }
  if (membership.ledger.archivedAt !== null) {
    throw new AppException(
      HttpStatus.CONFLICT,
      ErrorCode.LEDGER_ARCHIVED,
      'This ledger is archived and can no longer be modified.',
    );
  }
}
