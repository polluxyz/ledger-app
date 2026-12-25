import type { GetStatisticsEntriesQuery, StatisticsEntries } from '@ledger/shared';
import { apiRequest } from '../../lib/api-client';
import { appendStatsFilters } from './statistics-filters';

/** 統計明細與統計頁共用同一組分類篩選參數序列化規則，避免條件口徑分岔。 */
export function buildStatisticsEntriesParams(query: GetStatisticsEntriesQuery): URLSearchParams {
  const params = new URLSearchParams({
    from: query.from,
    to: query.to,
    perspective: query.perspective,
    limit: String(query.limit),
  });
  if (query.direction !== undefined) {
    params.set('direction', query.direction);
  }
  appendStatsFilters(params, {
    categoryIds: query.categoryIds,
    includeUncategorized: query.includeUncategorized,
  });
  if (query.offset !== undefined && query.version !== undefined) {
    params.set('offset', String(query.offset));
    params.set('version', query.version);
  }
  return params;
}

/** 向統計明細唯讀端點取得同一份快照內的總額、版本與一頁明細。 */
export function fetchStatisticsEntries(
  ledgerId: string,
  query: GetStatisticsEntriesQuery,
  signal?: AbortSignal,
): Promise<StatisticsEntries> {
  const params = buildStatisticsEntriesParams(query);
  return apiRequest<StatisticsEntries>(
    `/ledgers/${encodeURIComponent(ledgerId)}/statistics/entries?${params.toString()}`,
    { signal, cache: 'no-store' },
  );
}
