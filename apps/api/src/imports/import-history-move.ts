/** 維護退出或刪除帳本時的正式匯入關聯。 */
import { AppException } from '../common/exceptions/app.exception';
import { Prisma } from '../generated/prisma/client';

/** 合併的原交易沒有外鍵。先鎖定，避免依撤銷前的舊快照建立複本。 */
export async function lockImportMergeSources(
  tx: Prisma.TransactionClient,
  ledgerId: string,
  ids: readonly string[],
): Promise<void> {
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "Transaction" WHERE "ledgerId" = ${ledgerId} AND "deletedAt" IS NULL
      AND id IN (${Prisma.join(unique)}) ORDER BY id FOR UPDATE`;
  if (locked.length !== unique.length)
    throw new AppException(409, 'CONFLICT', '原交易已變更，請重新預覽');
}

/** 移轉完成後、同次提交前標記原組。合併複本不呼叫這個步驟。 */
export async function protectMovedImportGroups(
  tx: Prisma.TransactionClient,
  ledgerId: string,
  ids: readonly string[],
): Promise<void> {
  if (!ids.length) return;
  await tx.importConfirmationGroup.updateMany({
    where: {
      ledgerId,
      protectedAt: null,
      transactions: { some: { transactionId: { in: [...ids] } } },
    },
    data: { protectedAt: new Date() },
  });
}
