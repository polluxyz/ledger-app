import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type {
  AssistantQuery,
  Category,
  LedgerSummary,
  StatisticsDirection,
  StatisticsEntries,
  StatisticsEntry,
  StatisticsGroupKind,
  StatisticsPerspective,
} from '@ledger/shared';
import { useQuery } from '@tanstack/react-query';
import { Button } from '../../components/Button';
import { ApiError, apiRequest } from '../../lib/api-client';
import { formatMoney } from '../../lib/format';
import { categoriesKey } from '../categories/use-categories';
import { StatisticsFilter, StatisticsFilterTags } from '../statistics/StatisticsFilter';
import { EMPTY_STATS_FILTERS, type StatsFilters } from '../statistics/statistics-filters';
import { isValidCustomDateRange, serializeStatsUrl } from '../statistics/stats-url';
import { fetchStatisticsEntries } from '../statistics/use-statistics-entries';
import styles from './AssistantChat.module.css';
import panelStyles from './AssistantPanel.module.css';

const INITIAL_LIMIT = 5;
const MORE_LIMIT = 20;
const CATEGORY_GROUPS = ['categoryIds'] as const;

export interface QueryTransactionTarget {
  ledgerId: string;
  transactionId: string;
  amount: number;
  title: string | null;
  groupKind: StatisticsGroupKind;
  direction: StatisticsDirection;
  rowKey: string;
}

const FIXED_GROUP_LABELS: Partial<Record<StatisticsGroupKind, string>> = {
  DIFFERENCE: '結清差額',
  BAD_DEBT: '壞帳',
  DEBT_FORGIVEN: '債務免除',
  UNCATEGORIZED: '未分類',
};

function entryLabel(entry: StatisticsEntry): string {
  if (entry.title) return entry.title;
  return FIXED_GROUP_LABELS[entry.groupKind] ?? entry.category?.name ?? '未分類';
}

function entryCategoryLabel(entry: StatisticsEntry): string {
  if (entry.category) return entry.category.name;
  return FIXED_GROUP_LABELS[entry.groupKind] ?? '未分類';
}

function statsHref(query: AssistantQuery, shared: boolean): string {
  const search = serializeStatsUrl({
    tab: 'cat',
    ledgerId: query.ledgerId,
    period: { mode: 'custom', from: query.from, to: query.to },
    filters: {
      ...EMPTY_STATS_FILTERS,
      categoryIds: query.categoryIds,
      includeUncategorized: query.includeUncategorized,
    },
  });
  return shared && query.perspective === 'MINE'
    ? `/stats${search}&perspective=MINE`
    : `/stats${search}`;
}

function queryKey(query: AssistantQuery): string {
  return JSON.stringify({
    ledgerId: query.ledgerId,
    from: query.from,
    to: query.to,
    perspective: query.perspective,
    direction: query.direction ?? null,
    categoryIds: [...query.categoryIds].sort(),
    includeUncategorized: query.includeUncategorized,
  });
}

/**
 * 查詢卡：直接向統計明細端點取得總額與明細，條件可點選修改而不呼叫 AI。
 * 遇到 409 STATISTICS_ENTRIES_CHANGED 時丟棄舊列並從頭重新載入。
 */
export function AssistantQueryCard({
  query,
  ledgers,
  onQueryChange,
  onOpenTransaction,
  onInitialSettled,
}: {
  query: AssistantQuery;
  ledgers: readonly LedgerSummary[];
  onQueryChange: (next: AssistantQuery) => void;
  onOpenTransaction: (target: QueryTransactionTarget, trigger: HTMLElement | null) => void;
  /** 首次讀取完成（成功或失敗）後通知外層捲動一次，後續改條件與顯示更多不再呼叫。 */
  onInitialSettled?: () => void;
}) {
  const idPrefix = useId();
  const ledger = ledgers.find((entry) => entry.id === query.ledgerId);
  const shared = ledger?.kind === 'SHARED';
  const categories = useQuery({
    queryKey: categoriesKey(query.ledgerId),
    queryFn: () =>
      apiRequest<Category[]>(`/ledgers/${encodeURIComponent(query.ledgerId)}/categories`),
  });
  const sortedCategories = useMemo(
    () =>
      categories.data
        ?.slice()
        .filter((item) => !query.direction || item.type === query.direction)
        .sort(
          (left, right) =>
            left.type.localeCompare(right.type) ||
            left.sortOrder - right.sortOrder ||
            left.id.localeCompare(right.id),
        ),
    [categories.data, query.direction],
  );
  const filters: StatsFilters = useMemo(
    () => ({
      ...EMPTY_STATS_FILTERS,
      categoryIds: query.categoryIds,
      includeUncategorized: query.includeUncategorized,
    }),
    [query.categoryIds, query.includeUncategorized],
  );
  const lists = useMemo(
    () => ({
      personIds: undefined,
      categoryIds: sortedCategories,
      accountIds: undefined,
    }),
    [sortedCategories],
  );

  const [result, setResult] = useState<{
    signature: string;
    data: StatisticsEntries | null;
    rows: StatisticsEntry[];
    loading: boolean;
    loadingMore: boolean;
    error: string | null;
    loadMoreError: string | null;
    changedNotice: boolean;
  }>({
    signature: '',
    data: null,
    rows: [],
    loading: true,
    loadingMore: false,
    error: null,
    loadMoreError: null,
    changedNotice: false,
  });
  const [reloadState, setReloadState] = useState({ token: 0, preserveNotice: false });
  const [periodOpen, setPeriodOpen] = useState(false);
  const [draftFrom, setDraftFrom] = useState(query.from);
  const [draftTo, setDraftTo] = useState(query.to);
  const [periodError, setPeriodError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);
  const reportedInitialRef = useRef(false);
  const signature = queryKey(query);

  // 條件變更當下立刻隱藏舊金額、舊列與舊錯誤，避免顯示與目前條件不符的資料。
  const isCurrent = result.signature === signature;
  const data = isCurrent ? result.data : null;
  const rows = isCurrent ? result.rows : [];
  const loading = isCurrent ? result.loading : true;
  const loadingMore = isCurrent ? result.loadingMore : false;
  const error = isCurrent ? result.error : null;
  const loadMoreError = isCurrent ? result.loadMoreError : null;
  const changedNotice = isCurrent ? result.changedNotice : false;

  useLayoutEffect(() => {
    if (reportedInitialRef.current || !isCurrent || loading) return;
    reportedInitialRef.current = true;
    onInitialSettled?.();
  }, [isCurrent, loading, onInitialSettled]);

  const fetchInitial = useCallback(
    async (
      active: AssistantQuery,
      activeSignature: string,
      controller: AbortController,
      seq: number,
      preserveChangedNotice: boolean,
    ) => {
      try {
        const response = await fetchStatisticsEntries(
          active.ledgerId,
          {
            from: active.from,
            to: active.to,
            perspective: active.perspective,
            ...(active.direction ? { direction: active.direction } : {}),
            categoryIds: active.categoryIds,
            includeUncategorized: active.includeUncategorized,
            limit: INITIAL_LIMIT,
          },
          controller.signal,
        );
        if (seq !== requestSeqRef.current || controller.signal.aborted) return;
        setResult({
          signature: activeSignature,
          data: response,
          rows: response.entries,
          loading: false,
          loadingMore: false,
          error: null,
          loadMoreError: null,
          changedNotice: preserveChangedNotice,
        });
      } catch (reason) {
        if (seq !== requestSeqRef.current || controller.signal.aborted) return;
        setResult({
          signature: activeSignature,
          data: null,
          rows: [],
          loading: false,
          loadingMore: false,
          error:
            reason instanceof ApiError && reason.statusCode === 404
              ? '找不到這本帳本'
              : '讀取失敗，請重試',
          loadMoreError: null,
          changedNotice: false,
        });
      }
    },
    [],
  );

  useEffect(() => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeqRef.current;
    void fetchInitial(query, signature, controller, seq, reloadState.preserveNotice);
    return () => {
      requestSeqRef.current += 1;
      controller.abort();
    };
    // signature 已涵蓋所有查詢欄位，避免外層新物件參考觸發重複讀取。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, reloadState, fetchInitial]);

  function retryInitial() {
    setResult({
      signature,
      data: null,
      rows: [],
      loading: true,
      loadingMore: false,
      error: null,
      loadMoreError: null,
      changedNotice: false,
    });
    setReloadState((current) => ({ token: current.token + 1, preserveNotice: false }));
  }

  async function loadMore() {
    if (!data || data.nextOffset === null || loading || loadingMore) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeqRef.current;
    const activeSignature = signature;
    const offset = data.nextOffset;
    const version = data.version;

    setResult((current) =>
      current.signature === activeSignature
        ? { ...current, loadingMore: true, loadMoreError: null }
        : current,
    );
    try {
      const response = await fetchStatisticsEntries(
        query.ledgerId,
        {
          from: query.from,
          to: query.to,
          perspective: query.perspective,
          ...(query.direction ? { direction: query.direction } : {}),
          categoryIds: query.categoryIds,
          includeUncategorized: query.includeUncategorized,
          limit: MORE_LIMIT,
          offset,
          version,
        },
        controller.signal,
      );
      if (seq !== requestSeqRef.current || controller.signal.aborted) return;
      setResult((current) =>
        current.signature === activeSignature
          ? {
              signature: activeSignature,
              data: response,
              rows: [...current.rows, ...response.entries],
              loading: false,
              loadingMore: false,
              error: null,
              loadMoreError: null,
              changedNotice: false,
            }
          : current,
      );
    } catch (reason) {
      if (seq !== requestSeqRef.current || controller.signal.aborted) return;
      if (
        reason instanceof ApiError &&
        reason.statusCode === 409 &&
        reason.errorCode === 'STATISTICS_ENTRIES_CHANGED'
      ) {
        // 版本不符時不拼接新舊資料，直接清空並從頭重載。
        setResult({
          signature: activeSignature,
          data: null,
          rows: [],
          loading: true,
          loadingMore: false,
          error: null,
          loadMoreError: null,
          changedNotice: true,
        });
        setReloadState((current) => ({ token: current.token + 1, preserveNotice: true }));
        return;
      }
      setResult((current) =>
        current.signature === activeSignature
          ? { ...current, loadingMore: false, loadMoreError: '讀取失敗，請重試' }
          : current,
      );
    }
  }

  function updateDirection(next?: StatisticsDirection) {
    if (query.direction === next) return;
    // 切換到特定收支方向時移除型別不符的分類；清單未載入時清空，避免送出矛盾條件。
    const nextCategoryIds =
      next === undefined
        ? query.categoryIds
        : categories.data
          ? query.categoryIds.filter((id) => {
              const found = categories.data.find((item) => item.id === id);
              return found ? found.type === next : false;
            })
          : [];
    const base: AssistantQuery = {
      ledgerId: query.ledgerId,
      from: query.from,
      to: query.to,
      perspective: query.perspective,
      categoryIds: nextCategoryIds,
      includeUncategorized: query.includeUncategorized,
    };
    onQueryChange(next ? { ...base, direction: next } : base);
  }

  function updatePerspective(next: StatisticsPerspective) {
    if (query.perspective === next) return;
    onQueryChange({ ...query, perspective: next });
  }

  function applyPeriod() {
    if (!isValidCustomDateRange(draftFrom, draftTo)) {
      setPeriodError('請選擇有效的 366 天內期間');
      return;
    }
    setPeriodError(null);
    setPeriodOpen(false);
    onQueryChange({ ...query, from: draftFrom, to: draftTo });
  }

  const primaryTotals =
    data && (shared && query.perspective === 'MINE' ? data.totals.mine : data.totals.ledger);
  const secondaryTotals =
    data && shared ? (query.perspective === 'MINE' ? data.totals.ledger : data.totals.mine) : null;
  const secondaryLabel = query.perspective === 'MINE' ? '整本帳本' : '我';
  const showExpense = !query.direction || query.direction === 'EXPENSE';
  const showIncome = !query.direction || query.direction === 'INCOME';

  return (
    <section className={panelStyles.card} aria-label="查詢結果">
      <div className={styles.queryMeta}>
        {ledgers.length > 1 ? (
          <label className={styles.inlineField}>
            <span className={panelStyles.visuallyHidden}>查詢帳本</span>
            <select
              className={styles.chipSelect}
              aria-label="查詢帳本"
              value={query.ledgerId}
              onChange={(event) =>
                onQueryChange({
                  ...query,
                  ledgerId: event.target.value,
                  categoryIds: [],
                  includeUncategorized: false,
                })
              }
            >
              {ledgers.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <span className={panelStyles.tag}>{ledger?.name ?? '帳本'}</span>
        )}
        <button
          type="button"
          className={styles.chipButton}
          aria-expanded={periodOpen}
          onClick={() => {
            if (!periodOpen) {
              setDraftFrom(query.from);
              setDraftTo(query.to);
              setPeriodError(null);
            }
            setPeriodOpen((open) => !open);
          }}
        >
          {query.from} ～ {query.to}
        </button>
        <StatisticsFilter
          filters={filters}
          lists={lists}
          showPeople={false}
          visibleGroups={CATEGORY_GROUPS}
          onChange={(next) =>
            onQueryChange({
              ...query,
              categoryIds: next.categoryIds,
              includeUncategorized: next.includeUncategorized,
            })
          }
        />
      </div>

      {periodOpen && (
        <div className={styles.periodEditor}>
          <label className={styles.inlineField}>
            <span>起日</span>
            <input
              type="date"
              value={draftFrom}
              onChange={(event) => setDraftFrom(event.target.value)}
            />
          </label>
          <label className={styles.inlineField}>
            <span>迄日</span>
            <input
              type="date"
              value={draftTo}
              onChange={(event) => setDraftTo(event.target.value)}
            />
          </label>
          <Button type="button" variant="secondary" onClick={applyPeriod}>
            套用期間
          </Button>
          {periodError && (
            <p className={panelStyles.notice} data-error="">
              {periodError}
            </p>
          )}
        </div>
      )}

      <StatisticsFilterTags
        filters={filters}
        lists={lists}
        visibleGroups={CATEGORY_GROUPS}
        fallbackLabel="已選分類"
        onChange={(next) =>
          onQueryChange({
            ...query,
            categoryIds: next.categoryIds,
            includeUncategorized: next.includeUncategorized,
          })
        }
      />

      <div className={styles.queryControls}>
        <div className={styles.segmented} role="group" aria-label="收支方向">
          {(
            [
              ['EXPENSE', '支出'],
              ['INCOME', '收入'],
              [undefined, '全部'],
            ] as const
          ).map(([value, label]) => (
            <button
              key={label}
              type="button"
              aria-pressed={query.direction === value}
              onClick={() => updateDirection(value)}
            >
              {label}
            </button>
          ))}
        </div>
        {shared && (
          <div className={styles.segmented} role="group" aria-label="顯示口徑">
            {(
              [
                ['LEDGER', '整本帳本'],
                ['MINE', '我'],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={query.perspective === value}
                onClick={() => updatePerspective(value)}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>

      {changedNotice && (
        <p className={panelStyles.notice} role="status">
          資料已更新
        </p>
      )}

      {loading ? (
        <p className={panelStyles.notice} role="status">
          載入中…
        </p>
      ) : error ? (
        <div className={styles.retryRow}>
          <p className={panelStyles.notice} data-error="" role="status">
            {error}
          </p>
          <Button type="button" variant="secondary" onClick={retryInitial}>
            重試
          </Button>
        </div>
      ) : (
        primaryTotals && (
          <>
            <div className={styles.totals}>
              {showExpense && (
                <div className={styles.totalBlock}>
                  <span className={styles.totalLabel}>支出</span>
                  <strong className={styles.totalPrimary} data-testid="query-primary-expense">
                    {formatMoney(primaryTotals.expense)}
                  </strong>
                  {secondaryTotals && (
                    <span className={styles.totalSecondary} data-testid="query-secondary-expense">
                      {secondaryLabel} {formatMoney(secondaryTotals.expense)}
                    </span>
                  )}
                </div>
              )}
              {showIncome && (
                <div className={styles.totalBlock}>
                  <span className={styles.totalLabel}>收入</span>
                  <strong className={styles.totalPrimary} data-testid="query-primary-income">
                    {formatMoney(primaryTotals.income)}
                  </strong>
                  {secondaryTotals && (
                    <span className={styles.totalSecondary} data-testid="query-secondary-income">
                      {secondaryLabel} {formatMoney(secondaryTotals.income)}
                    </span>
                  )}
                </div>
              )}
            </div>

            {data && data.count === 0 ? (
              <p className={panelStyles.notice}>這段期間沒有紀錄</p>
            ) : (
              <ul className={styles.entryList} aria-label="查詢明細">
                {rows.map((entry, index) => {
                  const rowKey = `${idPrefix}-${entry.transactionId ?? `${entry.date}-${entry.groupKind}-${index}`}`;
                  const label = entryLabel(entry);
                  const category = entryCategoryLabel(entry);
                  const content = (
                    <>
                      <span className={styles.entryMain}>
                        <span className={styles.entryTitle}>{label}</span>
                        <small className={styles.entryMeta}>
                          {query.direction === undefined && (
                            <span className={styles.directionTag} data-direction={entry.direction}>
                              {entry.direction === 'INCOME' ? '收入' : '支出'}
                            </span>
                          )}
                          {entry.date} · {category}
                        </small>
                      </span>
                      <span className={styles.entryAmount}>{formatMoney(entry.amount)}</span>
                    </>
                  );
                  return (
                    <li key={rowKey} className={styles.entryItem}>
                      {entry.transactionId ? (
                        <button
                          type="button"
                          className={styles.entryButton}
                          data-query-entry={rowKey}
                          onClick={(event) =>
                            onOpenTransaction(
                              {
                                ledgerId: query.ledgerId,
                                transactionId: entry.transactionId!,
                                amount: entry.amount,
                                title: entry.title,
                                groupKind: entry.groupKind,
                                direction: entry.direction,
                                rowKey,
                              },
                              event.currentTarget,
                            )
                          }
                        >
                          {content}
                        </button>
                      ) : (
                        <div className={styles.entryStatic}>{content}</div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            {loadMoreError && data && (
              <div className={styles.retryRow}>
                <p className={panelStyles.notice} data-error="" role="status">
                  {loadMoreError}
                </p>
                <Button type="button" variant="secondary" onClick={() => void loadMore()}>
                  重試
                </Button>
              </div>
            )}

            <div className={styles.queryFooter}>
              {data && data.nextOffset !== null && (
                <Button
                  type="button"
                  variant="secondary"
                  disabled={loadingMore}
                  onClick={() => void loadMore()}
                >
                  {loadingMore ? '載入中…' : '顯示更多'}
                </Button>
              )}
              <Link className={styles.actionLink} to={statsHref(query, shared)}>
                看統計
              </Link>
            </div>
          </>
        )
      )}
    </section>
  );
}
