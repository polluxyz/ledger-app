import type { GetStatisticsEntriesQuery, StatisticsEntry } from '@ledger/shared';
import { Prisma } from '../generated/prisma/client';
import {
  attributionFilters,
  statisticsAttributionCte,
  type StatisticsScope,
} from './statistics-sql';

/** PostgreSQL 回傳的統計摘要和頁面；JSON 內的整數金額保留為文字。 */
export interface StatisticsEntriesRow {
  ledgerIncome: bigint;
  ledgerExpense: bigint;
  mineIncome: bigint;
  mineExpense: bigint;
  count: bigint;
  version: string;
  entries: Array<
    Pick<StatisticsEntry, 'date' | 'title' | 'direction' | 'groupKind'> & {
      transactionId: string | null;
      categoryId: string | null;
      categoryName: string | null;
      amount: string;
    }
  >;
}

/** 一次歸屬查詢同時產生兩種口徑的總額與單一口徑的頁面。 */
export function statisticsEntriesSql(
  scope: StatisticsScope,
  query: GetStatisticsEntriesQuery,
): Prisma.Sql {
  const direction = query.direction ? Prisma.sql`AND direction = ${query.direction}` : Prisma.empty;
  // 版本綁定讀取者與有效條件，連空結果也不可跨條件接續。每頁筆數可變。
  const queryIdentity = JSON.stringify([
    scope.ledgerId,
    scope.userId,
    query.from,
    query.to,
    query.perspective,
    query.direction ?? null,
    [...new Set(query.categoryIds)].sort(),
    Boolean(query.includeUncategorized),
  ]);
  const amountColumn = query.perspective === 'MINE' ? Prisma.sql`mine` : Prisma.sql`ledger`;

  // 雜湊涵蓋兩種口徑的所有符合列。個別份額按歸屬人排序，避免總額不變時漏掉分帳變動。
  // JSON 陣列保留欄位與資料列的邊界，標點或空值不會讓兩份資料串成相同文字。
  return Prisma.sql`${statisticsAttributionCte(scope)}, per_transaction AS (
    SELECT "transactionId", "date", "title", "canOpen", direction, kind, "categoryId", "categoryName",
      SUM(amount)::bigint AS ledger,
      COALESCE(SUM(amount) FILTER (WHERE "isMe"), 0)::bigint AS mine,
      json_agg(json_build_array("personId", amount, "isMe")
        ORDER BY "personId" COLLATE "C", amount, "isMe") AS allocations
    FROM attribution
    WHERE true ${attributionFilters('LEDGER', query)} ${direction}
    GROUP BY "transactionId", "date", "title", "canOpen", direction, kind, "categoryId", "categoryName"
  ), entries AS (
    SELECT *, ${amountColumn} AS amount,
      -- 與篩選期間一致，將 UTC 時間固定加 8 小時以避開歷史夏令時間。
      to_char("date" + interval '8 hours', 'YYYY-MM-DD') AS day
    FROM per_transaction
  ), summary AS (
    SELECT
      COALESCE(SUM(ledger) FILTER (WHERE direction = 'INCOME'), 0)::bigint AS "ledgerIncome",
      COALESCE(SUM(ledger) FILTER (WHERE direction = 'EXPENSE'), 0)::bigint AS "ledgerExpense",
      COALESCE(SUM(mine) FILTER (WHERE direction = 'INCOME'), 0)::bigint AS "mineIncome",
      COALESCE(SUM(mine) FILTER (WHERE direction = 'EXPENSE'), 0)::bigint AS "mineExpense",
      COUNT(*) FILTER (WHERE amount > 0) AS count,
      encode(sha256(convert_to(json_build_array(
        ${queryIdentity}::json,
        COALESCE(json_agg(json_build_array(
          "transactionId", "date", "title", "canOpen", direction, kind, "categoryId", "categoryName",
          allocations
        ) ORDER BY "transactionId" COLLATE "C"), '[]'::json)
      )::text, 'UTF8')), 'hex') AS version
    FROM entries
  ), page AS (
    SELECT "transactionId", day, "title", "canOpen", direction, kind, "categoryId", "categoryName", amount
    FROM entries WHERE amount > 0
    ORDER BY day DESC, "transactionId" COLLATE "C"
    LIMIT ${query.limit} OFFSET ${BigInt(query.offset ?? 0)}
  )
  SELECT summary.*, (
    SELECT COALESCE(json_agg(json_build_object(
      'transactionId', CASE WHEN "canOpen" THEN "transactionId" ELSE NULL END,
      'date', day, 'title', "title", 'direction', direction, 'groupKind', kind,
      'categoryId', "categoryId", 'categoryName', "categoryName", 'amount', amount::text
    ) ORDER BY day DESC, "transactionId" COLLATE "C"), '[]'::json)
    FROM page
  ) AS entries FROM summary`;
}
