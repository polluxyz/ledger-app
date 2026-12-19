/**
 * 用舊版 Prisma 寫入固定虛構資料。遷移前後用同一組預期值核對。
 * 在 0e582b6 的升級庫工作區複製本檔到 apps/api/test/import-migration-legacy-baseline.ts。
 * 依測試環境手冊核對目標，再用 0e582b6 產生 Prisma Client 並執行下方指令。
 * pnpm --filter @ledger/api exec node -e "require('ts-node').register({experimentalResolver:true}); require('./test/import-migration-legacy-baseline.ts').seedLegacy()"
 */
import 'reflect-metadata';
import assert, { AssertionError } from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { ConfigService } from '@nestjs/config';
import { AccountsService } from '../src/accounts/accounts.service';
import type { Env } from '../src/config/env.validation';
import { Prisma } from '../src/generated/prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';

export type MigrationPath = 'empty' | 'upgrade';

export const databaseNames: Record<MigrationPath, string> = {
  empty: 'ledger_import_post_empty_test',
  upgrade: 'ledger_import_post_upgrade_test',
};

/** 遷移前後都須另依測試環境手冊核對實際庫名與並行作業。 */
export function migrationClient(path: MigrationPath): PrismaService {
  assert(path === 'empty' || path === 'upgrade', '請指定 empty 或 upgrade。');
  const expected = databaseNames[path];

  const checkUrl = (value: string | undefined): string => {
    let url: URL;
    try {
      url = new URL(value ?? '');
    } catch {
      throw new AssertionError({ message: '測試庫連線設定缺漏或格式錯誤。' });
    }
    assert(
      value &&
        ['postgres:', 'postgresql:'].includes(url.protocol) &&
        ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
        url.pathname === '/' + expected &&
        [...url.searchParams].every(([key, entry]) => key === 'schema' && entry === 'public') &&
        !url.hash,
      `兩份環境設定及現有 DATABASE_URL 都須指向本機 ${expected}。`,
    );
    return value;
  };

  const readUrl = (file: string): string =>
    checkUrl(parseEnv(readFileSync(resolve(__dirname, '..', file), 'utf8')).DATABASE_URL);
  readUrl('.env');
  const connectionString = readUrl('.env.test');
  if (process.env.DATABASE_URL !== undefined) checkUrl(process.env.DATABASE_URL);
  return new PrismaService(new ConfigService<Env, true>({ DATABASE_URL: connectionString }));
}

export function reportMigrationFailure(error: unknown): void {
  const detail =
    error instanceof AssertionError
      ? error.message
      : error instanceof Prisma.PrismaClientKnownRequestError
        ? error.code
        : error instanceof Error
          ? error.name
          : '未知錯誤';
  console.error(`匯入遷移驗收失敗。${detail}`);
  process.exitCode = 1;
}

const userId = '0e582b60-0000-4000-8000-000000000001';
const ledgerId = '0e582b60-0000-4000-8000-000000000002';
const categoryId = '0e582b60-0000-4000-8000-000000000003';
const cashId = '0e582b60-0000-4000-8000-000000000004';
const reserveId = '0e582b60-0000-4000-8000-000000000005';
const r1Key = '0e582b60-0000-4000-8000-000000000006';
const date = new Date('2026-11-30T00:00:00.000Z');
const common = { ledgerId, creatorId: userId, accountId: cashId, date };
const transactions = [
  {
    ...common,
    id: '0e582b60-0000-4000-8000-000000000010',
    type: 'EXPENSE',
    categoryId,
    toAccountId: null,
    amount: 1250,
    deletedAt: null,
  },
  {
    ...common,
    id: '0e582b60-0000-4000-8000-000000000011',
    type: 'TRANSFER',
    categoryId: null,
    toAccountId: reserveId,
    amount: 3200,
    deletedAt: null,
  },
  {
    ...common,
    id: '0e582b60-0000-4000-8000-000000000012',
    type: 'EXPENSE',
    categoryId,
    toAccountId: null,
    amount: 410,
    deletedAt: new Date('2026-12-01T00:00:00.000Z'),
  },
] satisfies Prisma.TransactionCreateManyInput[];

const legacyKey = {
  userId,
  key: r1Key,
  operation: 'TRANSACTION_CREATE',
  scopeId: ledgerId,
  requestHash: 'v1:' + '0'.repeat(64),
  resultType: 'TRANSACTION',
  resultId: transactions[0]!.id,
} satisfies Prisma.IdempotencyKeyUncheckedCreateInput;

export async function assertLegacyFixture(prisma: PrismaService): Promise<void> {
  const actual = await prisma.transaction.findMany({
    where: { ledgerId },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      ledgerId: true,
      categoryId: true,
      accountId: true,
      toAccountId: true,
      creatorId: true,
      type: true,
      amount: true,
      date: true,
      deletedAt: true,
    },
  });
  assert.deepEqual(actual, transactions, '舊交易金額、日期或關聯有差異。');
  const membership = await prisma.ledgerMember.findUnique({
    where: { ledgerId_userId: { ledgerId, userId } },
    select: { role: true },
  });
  assert.equal(membership?.role, 'OWNER', '舊帳本成員有差異。');
  const key = await prisma.idempotencyKey.findUnique({
    where: { userId_key: { userId, key: r1Key } },
    omit: { id: true, createdAt: true },
  });
  assert.deepEqual(key, legacyKey, '舊防重鍵或結果有差異。');
  const accounts = await new AccountsService(prisma).list(userId);
  const balances = new Map(accounts.map(({ id, balance }) => [id, balance]));
  assert.deepEqual(
    balances,
    new Map([
      [cashId, 5550],
      [reserveId, 5200],
    ]),
    '舊帳戶餘額有差異。',
  );
  console.log('舊交易 3 筆、帳本成員 1 筆、防重鍵 1 筆、帳戶餘額 2 筆全部相符。');
}

/** 僅在已套用 0e582b6 結構的升級測試庫使用。重新執行會核對既有樣本。 */
export async function seedLegacy(): Promise<void> {
  let prisma: PrismaService | undefined;
  try {
    assert(!('ImportBatch' in Prisma.ModelName), '請用 0e582b6 產生的 Prisma Client 建立樣本。');
    prisma = migrationClient('upgrade');
    await prisma.$transaction(async (tx) => {
      if (await tx.user.findUnique({ where: { id: userId }, select: { id: true } })) return;
      await tx.user.create({
        data: {
          id: userId,
          email: 't10b-fixture@example.invalid',
          name: '匯入遷移驗收使用者',
          passwordHash: 't10b-fixture-cannot-sign-in',
        },
      });
      await tx.ledger.create({ data: { id: ledgerId, name: '匯入遷移驗收舊帳本' } });
      await tx.ledgerMember.create({ data: { ledgerId, userId, role: 'OWNER' } });
      await tx.category.create({
        data: { id: categoryId, ledgerId, name: '舊支出分類', type: 'EXPENSE' },
      });
      await tx.account.createMany({
        data: [
          { id: cashId, userId, name: '舊現金', type: 'CASH', initialBalance: 10_000 },
          { id: reserveId, userId, name: '舊備用金', type: 'CASH', initialBalance: 2000 },
        ],
      });
      await tx.transaction.createMany({ data: transactions });
      await tx.idempotencyKey.create({ data: legacyKey });
    });
    await assertLegacyFixture(prisma);
  } catch (error: unknown) {
    reportMigrationFailure(error);
  } finally {
    await prisma?.$disconnect();
  }
}
