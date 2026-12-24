import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { Link } from 'react-router-dom';
import type {
  LedgerSummary,
  MarkedTransaction,
  StatisticsGroup,
  StatisticsTotals,
  Transaction,
} from '@ledger/shared';
import { DEFAULT_HOME_LAYOUT_V1 } from '@ledger/shared';
import { useRightPanel } from '../app/right-panel-context';
import { homeCategoryColor, useHomeCategoryColors } from '../app/use-home-category-colors';
import { Button } from '../components/Button';
import { FormError } from '../components/FormError';
import { Icon } from '../components/Icon';
import { PageContent } from '../components/PageContent';
import { PageHeader } from '../components/PageHeader';
import { AccountsQueryProvider, useAccounts } from '../features/accounts/use-accounts';
import { HomeAccountList } from '../features/accounts/HomeAccountList';
import { useCounterparties } from '../features/debts/use-debts';
import { DEBTS_OVERVIEW_HREF, DebtsCard } from '../features/debts/DebtsCard';
import { AiDraftSection } from '../features/ai/AiDraftSection';
import { AiAssistant } from '../features/ai/AiAssistant';
import { AiEntry } from '../features/ai/AiEntry';
import { useAiSession } from '../features/ai/ai-session';
import { useLedgerGroups } from '../features/ledger-people/use-ledger-pointers';
import { AuthDialog, type AuthDialogMode } from '../features/auth/AuthDialog';
import { useAuth } from '../features/auth/use-auth';
import { useCurrentUser } from '../features/auth/use-current-user';
import { useCategories } from '../features/categories/use-categories';
import { LedgerSwitcher } from '../features/ledgers/LedgerSwitcher';
import { useConfirmImportDiscard } from '../features/import-review/import-review-context';
import { useActiveLedger } from '../features/ledgers/use-active-ledger';
import { HomeLayoutRenderer, type HomeCardContents } from '../features/home/HomeLayoutRenderer';
import { HomeLayoutConflictDialog } from '../features/home/HomeLayoutConflictDialog';
import { useHomeLayout } from '../features/home/use-home-layout';
import { HomeFinancialTrendChart } from '../features/statistics/HomeFinancialTrendChart';
import currencyStyles from '../features/home/HomeCurrency.module.css';
import { HomeTrendHeader, type HomeTrendMetric } from '../features/statistics/HomeTrendHeader';
import { HomeCategorySection } from '../features/statistics/HomeCategorySection';
import { useChartTheme } from '../features/statistics/charts/use-chart-theme';
import { createCategoryGroupColor } from '../features/statistics/charts/chart-colors';
import { currentTaiwanMonthRange } from '../features/statistics/stats-url';
import { useBalanceTrend } from '../features/statistics/use-balance-trend';
import { useLedgerStatistics } from '../features/statistics/use-ledger-statistics';
import { useStatisticsTrend } from '../features/statistics/use-statistics-trend';
import {
  TransactionWorkbench,
  type PanelTarget,
} from '../features/transactions/TransactionWorkbench';
import { TransactionList } from '../features/transactions/TransactionList';
import { useTransactions } from '../features/transactions/use-transactions';
import { useMarkedTransactions, useSetTransactionMark } from '../features/transactions/use-marks';
import { PendingCard } from '../features/linking/PendingCard';
import { formatMoney } from '../lib/format';
import styles from './HomePage.module.css';

/** 首頁最近交易由後端排序與截斷，前端只指定要看的五筆。 */
const RECENT_LIMIT = 5;

type HomeActivityTab = 'recent' | 'marked';
type MarkedActionIntent = 'edit' | 'fillAccount';

interface PendingMarkedAction {
  transaction: MarkedTransaction;
  intent: MarkedActionIntent;
}

/**
 * 登入且有帳本時，首頁採資料驅動版面：讀取伺服器保存的使用者設定，未曾儲存則用 `DEFAULT_HOME_LAYOUT_V1`，由 `HomeLayoutRenderer` 依版面排卡。
 * 桌機編輯模式可拖動卡片、調整分隔線與列高；按「完成」會將版面存回伺服器，方便依個人習慣整理首頁。
 * 數字、分類與排序都直接呈現 API 回應；登入首頁提供帳戶 query context，讓右側表單和待處理卡共用同一份使用者帳戶資料。
 */
export default function HomePage() {
  const { isAuthenticated } = useAuth();
  // null = 彈窗關閉；登入 / 註冊共用同一個彈窗，只是預設顯示哪張表單不同。
  const [authDialog, setAuthDialog] = useState<AuthDialogMode | null>(null);

  if (isAuthenticated) {
    return <LedgerView />;
  }

  return (
    <>
      <GuestStatsRow />

      <section className={`${styles.card} ${styles.guest}`}>
        <p className={styles.note}>登入後即可開始記帳，並在這裡看到你的收支。</p>
        <div className={styles.actions}>
          <Button variant="secondary" onClick={() => setAuthDialog('login')}>
            登入
          </Button>
          <Button variant="secondary" onClick={() => setAuthDialog('register')}>
            註冊
          </Button>
        </div>
      </section>

      {/* 登入成功後彈窗關閉，本頁就地換成已登入狀態——使用者不會被跳走。 */}
      <AuthDialog mode={authDialog} onClose={() => setAuthDialog(null)} />
    </>
  );
}

/** 首頁月度卡片共用帳本與年月格式。 */
function ledgerMonthLabel(name: string, periodStart: string): string {
  return `${name} · ${periodStart.slice(0, 4)} 年 ${Number(periodStart.slice(5, 7))} 月`;
}

/**
 * 登入後維持帳戶、借還、標註與資產趨勢 query；切帳本只換帳本相關資料。
 * 帳戶 query 在 Provider 外建立，首頁的表單與待處理卡因此共用同一個 observer。
 */
function LedgerView() {
  const confirmImportDiscard = useConfirmImportDiscard();
  const {
    ledger,
    setActiveLedgerId,
    isLoading: ledgerLoading,
    error: ledgerError,
  } = useActiveLedger();
  const accountsQuery = useAccounts();
  const balanceTrendQuery = useBalanceTrend();
  const counterpartiesQuery = useCounterparties({ nonZero: true, limit: 5 });
  const unpointedLedgersQuery = useLedgerGroups({ unpointed: true });
  const [markedExpanded, setMarkedExpanded] = useState(false);
  const markedQuery = useMarkedTransactions(markedExpanded);
  const [activityTab, setActivityTab] = useState<HomeActivityTab>('recent');
  const [pendingMarkedAction, setPendingMarkedAction] = useState<PendingMarkedAction | null>(null);
  const recentTabRef = useRef<HTMLButtonElement>(null);
  const markedTabRef = useRef<HTMLButtonElement>(null);
  const hasMarkedTab = Boolean(markedQuery.error) || (markedQuery.data?.total ?? 0) > 0;

  const clearPendingMarkedAction = useCallback(() => setPendingMarkedAction(null), []);
  const switchToMarkedLedger = useCallback(
    (transaction: MarkedTransaction, intent: MarkedActionIntent) => {
      if (!confirmImportDiscard()) return;
      setPendingMarkedAction({ transaction, intent });
      setActiveLedgerId(transaction.ledger.id);
    },
    [confirmImportDiscard, setActiveLedgerId],
  );

  const page = ledger ? (
    <Dashboard
      ledger={ledger}
      accountsQuery={accountsQuery}
      balanceTrendQuery={balanceTrendQuery}
      counterpartiesQuery={counterpartiesQuery}
      unpointedLedgersQuery={unpointedLedgersQuery}
      markedQuery={markedQuery}
      markedExpanded={markedExpanded}
      onExpandMarked={() => setMarkedExpanded(true)}
      activityTab={activityTab}
      onActivityTabChange={setActivityTab}
      hasMarkedTab={hasMarkedTab}
      recentTabRef={recentTabRef}
      markedTabRef={markedTabRef}
      pendingMarkedAction={pendingMarkedAction}
      onPendingMarkedActionHandled={clearPendingMarkedAction}
      onSwitchToMarkedLedger={switchToMarkedLedger}
    />
  ) : (
    <PageContent>
      <div className={styles.dashboard}>
        <PageHeader title="總覽" />
        <HomeLayoutRenderer
          fixedGroups={[['trend'], ['accounts', 'debts']]}
          cards={buildPersonalHomeCards({
            balanceTrendQuery,
            accountsQuery,
            counterpartiesQuery,
            unpointedLedgersQuery,
          })}
          pendingCard={
            <>
              {!ledgerLoading && <PendingCard />}
              {ledgerLoading && <p className={styles.note}>載入中…</p>}
              {ledgerError && <FormError error={ledgerError} />}
              {!ledgerLoading && !ledgerError && <p className={styles.note}>找不到任何帳本。</p>}
            </>
          }
        />
      </div>
    </PageContent>
  );

  return <AccountsQueryProvider query={accountsQuery}>{page}</AccountsQueryProvider>;
}

/** 首頁區域以 LedgerView 持有的 query 與狀態組裝，切帳本不會重建個人資料或待處理表單。 */
interface DashboardProps {
  ledger: LedgerSummary;
  accountsQuery: ReturnType<typeof useAccounts>;
  balanceTrendQuery: ReturnType<typeof useBalanceTrend>;
  counterpartiesQuery: ReturnType<typeof useCounterparties>;
  unpointedLedgersQuery: ReturnType<typeof useLedgerGroups>;
  markedQuery: ReturnType<typeof useMarkedTransactions>;
  markedExpanded: boolean;
  onExpandMarked: () => void;
  activityTab: HomeActivityTab;
  onActivityTabChange: (tab: HomeActivityTab) => void;
  hasMarkedTab: boolean;
  recentTabRef: RefObject<HTMLButtonElement | null>;
  markedTabRef: RefObject<HTMLButtonElement | null>;
  pendingMarkedAction: PendingMarkedAction | null;
  onPendingMarkedActionHandled: () => void;
  onSwitchToMarkedLedger: (transaction: MarkedTransaction, intent: MarkedActionIntent) => void;
}

function Dashboard({
  ledger,
  accountsQuery,
  balanceTrendQuery,
  counterpartiesQuery,
  unpointedLedgersQuery,
  markedQuery,
  markedExpanded,
  onExpandMarked,
  activityTab,
  onActivityTabChange,
  hasMarkedTab,
  recentTabRef,
  markedTabRef,
  pendingMarkedAction,
  onPendingMarkedActionHandled,
  onSwitchToMarkedLedger,
}: DashboardProps) {
  const { close, isOpen, isFormVisible, open, requestFocus, canReplaceForm } = useRightPanel();
  const aiSession = useAiSession();
  const currentUser = useCurrentUser();
  const homeLayout = useHomeLayout(currentUser.data?.id ?? null, true);
  const period = currentTaiwanMonthRange();
  const [trendMetric, setTrendMetric] = useState<HomeTrendMetric>('assets');
  const monthlyTrend = useStatisticsTrend(ledger.id, {
    endMonth: period.from.slice(0, 7),
    months: 12,
    perspective: 'LEDGER',
  });
  const monthlyTrendMonths = useMemo(
    () => monthlyTrend.data?.months?.map(({ month, net }) => ({ month, total: net })),
    [monthlyTrend.data],
  );
  const statistics = useLedgerStatistics(ledger.id, { ...period, perspective: 'LEDGER' });
  const { mode } = useHomeCategoryColors();
  const chartTheme = useChartTheme();
  const categories = useCategories(ledger.id);
  const [panelTargetState, setPanelTargetState] = useState(() => ({
    ledgerId: ledger.id,
    target: targetForPendingAction(pendingMarkedAction, ledger.id),
  }));

  // 這一層不再依帳本 key 重建；在 render 時同步清掉舊目標，避免 A→B→A 還原舊表單。
  if (panelTargetState.ledgerId !== ledger.id) {
    setPanelTargetState({
      ledgerId: ledger.id,
      target: targetForPendingAction(pendingMarkedAction, ledger.id),
    });
  }
  const panelTarget =
    panelTargetState.ledgerId === ledger.id
      ? panelTargetState.target
      : targetForPendingAction(pendingMarkedAction, ledger.id);
  const activeDraftKey = isOpen && panelTarget.kind === 'draft' ? panelTarget.item.key : null;

  const recent = useTransactions(ledger.id, { page: 1, limit: RECENT_LIMIT });
  const setTransactionMark = useSetTransactionMark();
  const markedTransactions = markedQuery.data?.items ?? [];

  function setCurrentPanelTarget(target: PanelTarget) {
    setPanelTargetState({ ledgerId: ledger.id, target });
  }

  function startEditing(transaction: Transaction) {
    if (!canReplaceForm()) return;
    setCurrentPanelTarget(editTargetOf(transaction));
    // 使用者收起過右側欄時，點了一筆卻沒反應是最糟的情況。
    open();
  }

  function fillAccount(transaction: Transaction) {
    if (!canReplaceForm()) return;
    setCurrentPanelTarget({ kind: 'fillAccount', transaction });
    open();
  }

  function startCopying(transaction: Transaction) {
    if (!canReplaceForm()) return;
    setCurrentPanelTarget({ kind: 'copy', transaction });
    open();
  }

  function startDeleting(transaction: Transaction) {
    if (!canReplaceForm()) return;
    setCurrentPanelTarget({ kind: 'transaction', transaction, initialDeleteOpen: true });
    open();
  }

  function toggleMark(transaction: Transaction, sourceLedgerId = ledger.id) {
    setTransactionMark.mutate(
      {
        ledgerId: sourceLedgerId,
        transactionId: transaction.id,
        currentlyMarked: transaction.marked,
      },
      {
        onSuccess: () => {
          if (activityTab !== 'marked' || !transaction.marked || markedQuery.data?.total !== 1)
            return;
          onActivityTabChange('recent');
          recentTabRef.current?.focus();
        },
      },
    );
  }

  function startMarkedAction(transaction: Transaction, intent: MarkedActionIntent) {
    const markedTransaction = markedTransactions.find((item) => item.id === transaction.id);
    if (!markedTransaction) return;
    if (markedTransaction.ledger.id !== ledger.id) {
      if (!canReplaceForm()) return;
      onSwitchToMarkedLedger(markedTransaction, intent);
      return;
    }
    if (intent === 'fillAccount') {
      fillAccount(transaction);
    } else {
      startEditing(transaction);
    }
  }

  useEffect(() => {
    if (pendingMarkedAction?.transaction.ledger.id !== ledger.id) return;
    // 依跨帳本流程先寫入表單目標，再清掉待處理動作，避免切帳本後落回新增表單。
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPanelTargetState({
      ledgerId: ledger.id,
      target: targetForPendingAction(pendingMarkedAction, ledger.id),
    });
    open();
    onPendingMarkedActionHandled();
  }, [ledger.id, onPendingMarkedActionHandled, open, pendingMarkedAction]);

  /*
   * 關閉只收起右側欄，不清掉正在編輯的那一筆（W57）：收起有滑出動畫，這時換成新增表單，
   * 動畫裡滑出去的就會是「新增一筆交易」。打開右側欄的入口都會先設好要顯示的內容。
   */
  function closeWorkbench() {
    if (panelTarget.kind === 'draft') setCurrentPanelTarget({ kind: 'new' });
    close();
  }

  /** 「＋ 新增交易」：回到新增表單，打開右側欄並把焦點送到金額欄（SC-35.3）。 */
  function startAdding() {
    if (isOpen && panelTarget.kind === 'new') {
      requestFocus();
      return;
    }
    if (!canReplaceForm()) return;
    setCurrentPanelTarget({ kind: 'new' });
    requestFocus();
  }

  function startEditingDraft(key: string) {
    const item = aiSession.drafts.find((draftItem) => draftItem.key === key);
    if (!item || aiSession.busyKeys.has(key) || !canReplaceForm()) return;
    setCurrentPanelTarget({
      kind: 'draft',
      item,
      review: !homeLayout.isNarrow || item.needsReview || Boolean(item.edit),
    });
    open();
  }

  const selectedId = !isFormVisible
    ? null
    : panelTarget.kind === 'transaction' ||
        panelTarget.kind === 'debtTransaction' ||
        panelTarget.kind === 'fillAccount'
      ? panelTarget.transaction.id
      : panelTarget.kind === 'settlement'
        ? (panelTarget.settlement?.id ?? null)
        : null;

  function focusActivityTab(tab: HomeActivityTab) {
    onActivityTabChange(tab);
    (tab === 'recent' ? recentTabRef : markedTabRef).current?.focus();
  }

  function moveActivityTab(event: KeyboardEvent<HTMLButtonElement>, current: HomeActivityTab) {
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      focusActivityTab(event.key === 'Home' || !hasMarkedTab ? 'recent' : 'marked');
      return;
    }
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const next = hasMarkedTab ? (current === 'recent' ? 'marked' : 'recent') : 'recent';
    focusActivityTab(next);
  }

  const statisticsData = statistics.data;
  const statisticsHref = `/stats?tab=cat&ledger=${encodeURIComponent(ledger.id)}&month=${period.from.slice(0, 7)}`;
  const categoryColorOf = createCategoryGroupColor(
    categories.data,
    'EXPENSE',
    statisticsData?.expenseGroups ?? [],
    chartTheme,
  );
  const categoryContent =
    statistics.error || (statisticsData && (!statisticsData.ledger || !statisticsData.mine)) ? (
      <p className={styles.status} role="status">
        統計暫時無法載入
      </p>
    ) : statistics.isLoading || !statisticsData ? (
      <p className={styles.status} role="status">
        載入中…
      </p>
    ) : (
      <HomeCategorySection
        expenseGroups={statisticsData.expenseGroups}
        colorOf={(group: StatisticsGroup, isFirstGroup: boolean) =>
          homeCategoryColor(group, mode, chartTheme, isFirstGroup, categoryColorOf(group))
        }
      />
    );
  const activityProps: ActivityCardProps = {
    activityTab,
    onActivityTabChange,
    hasMarkedTab,
    recentTabRef,
    markedTabRef,
    onTabKeyDown: moveActivityTab,
    markedQuery,
    markedTransactions,
    markedExpanded,
    onExpandMarked,
    recentTransactions: recent.data?.items ?? [],
    recentLoading: recent.isLoading || recent.isPlaceholderData,
    recentError: recent.error,
    onSelectRecent: startEditing,
    onFillRecent: fillAccount,
    onCopyRecent: startCopying,
    onDeleteRecent: startDeleting,
    onToggleRecentMark: (transaction) => toggleMark(transaction),
    onSelectMarked: (transaction) => startMarkedAction(transaction, 'edit'),
    onFillMarked: (transaction) => startMarkedAction(transaction, 'fillAccount'),
    onToggleMarked: (transaction, ledgerId) => toggleMark(transaction, ledgerId),
    selectedId,
  };
  const cards: HomeCardContents = {
    expense: {
      href: statisticsHref,
      children: (
        <LedgerStatContent ledger={ledger} statistics={statistics} field="expense" announceError />
      ),
    },
    income: {
      href: statisticsHref,
      children: <LedgerStatContent ledger={ledger} statistics={statistics} field="income" />,
    },
    net: {
      href: statisticsHref,
      children: <LedgerStatContent ledger={ledger} statistics={statistics} field="net" />,
    },
    trend: {
      title: '財務趨勢',
      headerContent: (
        <HomeTrendHeader metric={trendMetric} onChange={setTrendMetric} ledgerName={ledger.name} />
      ),
      children: (
        <HomeFinancialTrendChart
          metric={trendMetric}
          shared={ledger.kind === 'SHARED'}
          months={trendMetric === 'net' ? monthlyTrendMonths : balanceTrendQuery.data?.months}
          isLoading={trendMetric === 'net' ? monthlyTrend.isLoading : balanceTrendQuery.isLoading}
          error={trendMetric === 'net' ? monthlyTrend.error : balanceTrendQuery.error}
          className={styles.trendChart}
        />
      ),
    },
    categories: {
      titleMeta: (
        <span className={styles.categoryPeriod}>{ledgerMonthLabel(ledger.name, period.from)}</span>
      ),
      action: <Link to={statisticsHref}>明細 →</Link>,
      children: categoryContent,
    },
    activity: {
      headerContent: <ActivityCardHeader {...activityProps} />,
      ariaLabel: '最近與標註',
      children: (
        <>
          <FormError error={setTransactionMark.error} />
          <ActivityCardPanel {...activityProps} />
        </>
      ),
    },
    accounts: {
      action: <Link to="/accounts">管理</Link>,
      children: <AccountCardContent accountsQuery={accountsQuery} />,
    },
    debts: {
      action: <Link to={DEBTS_OVERVIEW_HREF}>全部 →</Link>,
      children: (
        <DebtsCard
          counterpartiesQuery={counterpartiesQuery}
          unpointedLedgersQuery={unpointedLedgersQuery}
          showAllLink={false}
        />
      ),
    },
  };

  return (
    <>
      {homeLayout.isNarrow ? (
        <AiEntry ledger={ledger} />
      ) : (
        <AiAssistant ledger={ledger} activeDraftKey={activeDraftKey} onSelect={startEditingDraft} />
      )}
      <PageContent>
        <div className={styles.dashboard}>
          <PageHeader
            title="總覽"
            actions={
              <>
                <LedgerSwitcher beforeChange={canReplaceForm} />
                {homeLayout.isEditing ? (
                  <>
                    <Button
                      variant="secondary"
                      disabled={homeLayout.isSaving}
                      onClick={homeLayout.finishEditing}
                    >
                      {homeLayout.isSaving ? '儲存中…' : '完成'}
                    </Button>
                    <Button
                      variant="secondary"
                      disabled={homeLayout.isSaving}
                      onClick={homeLayout.cancelEditing}
                    >
                      取消
                    </Button>
                    <Button
                      variant="secondary"
                      disabled={homeLayout.isSaving}
                      onClick={homeLayout.resetDraft}
                    >
                      重設為預設
                    </Button>
                  </>
                ) : homeLayout.canStartEditing ? (
                  <Button variant="secondary" onClick={homeLayout.startEditing}>
                    編輯
                  </Button>
                ) : null}
                <Button onClick={startAdding}>
                  <Icon name="plus" />
                  新增交易
                </Button>
              </>
            }
          />
          {homeLayout.isNarrow && (
            <AiDraftSection
              currentLedgerId={ledger.id}
              activeDraftKey={activeDraftKey}
              onSelect={startEditingDraft}
            />
          )}
          {homeLayout.error && <FormError error={homeLayout.error} />}
          <HomeLayoutRenderer
            layout={homeLayout.layout ?? DEFAULT_HOME_LAYOUT_V1}
            cards={cards}
            pendingCard={<PendingCard />}
            editing={homeLayout.isEditing}
            editorDisabled={homeLayout.isSaving}
            narrowViewport={homeLayout.isNarrow}
            wrapMode={homeLayout.isEditing ? 'none' : 'responsive'}
            onLayoutChange={homeLayout.updateDraft}
          />
        </div>
      </PageContent>

      <HomeLayoutConflictDialog
        open={Boolean(homeLayout.conflict)}
        isSaving={homeLayout.isSaving}
        onLoadLatest={homeLayout.loadLatest}
        onOverwrite={homeLayout.overwriteConflict}
        onClose={homeLayout.closeConflict}
      />
      <TransactionWorkbench
        ledger={ledger}
        target={panelTarget}
        onClose={closeWorkbench}
        onDraftSaved={(key) => {
          if (!aiSession.removeSavedDraft(key)) return;
          setPanelTargetState((current) =>
            current.target.kind === 'draft' && current.target.item.key === key
              ? { ...current, target: { kind: 'new' } }
              : current,
          );
        }}
        onDraftSavingChange={aiSession.markDraftSaving}
        onDraftReview={aiSession.updateReviewedDraft}
        protectForm
      />
    </>
  );
}

interface ActivityCardProps {
  activityTab: HomeActivityTab;
  onActivityTabChange: (tab: HomeActivityTab) => void;
  hasMarkedTab: boolean;
  recentTabRef: RefObject<HTMLButtonElement | null>;
  markedTabRef: RefObject<HTMLButtonElement | null>;
  onTabKeyDown: (event: KeyboardEvent<HTMLButtonElement>, current: HomeActivityTab) => void;
  markedQuery: ReturnType<typeof useMarkedTransactions>;
  markedTransactions: MarkedTransaction[];
  markedExpanded: boolean;
  onExpandMarked: () => void;
  recentTransactions: Transaction[];
  recentLoading: boolean;
  recentError: unknown;
  selectedId: string | null;
  onSelectRecent: (transaction: Transaction) => void;
  onFillRecent: (transaction: Transaction) => void;
  onCopyRecent: (transaction: Transaction) => void;
  onDeleteRecent: (transaction: Transaction) => void;
  onToggleRecentMark: (transaction: Transaction) => void;
  onSelectMarked: (transaction: Transaction) => void;
  onFillMarked: (transaction: Transaction) => void;
  onToggleMarked: (transaction: Transaction, ledgerId?: string) => void;
}

/** 最近／標註分頁放進 HomeCard 的共用標題列，原有鍵盤操作與焦點狀態留在 LedgerView。 */
function ActivityCardHeader({
  activityTab,
  onActivityTabChange,
  hasMarkedTab,
  recentTabRef,
  markedTabRef,
  onTabKeyDown,
  markedQuery,
}: ActivityCardProps) {
  const visibleTab: HomeActivityTab = hasMarkedTab ? activityTab : 'recent';

  return (
    <div className={styles.activityHeader}>
      <div className={styles.activityTabs} role="tablist" aria-label="最近與標註">
        <button
          ref={recentTabRef}
          id="home-recent-tab"
          type="button"
          role="tab"
          aria-selected={visibleTab === 'recent'}
          aria-controls="home-activity-panel"
          tabIndex={visibleTab === 'recent' ? 0 : -1}
          className={visibleTab === 'recent' ? styles.activeTab : styles.tab}
          onClick={() => onActivityTabChange('recent')}
          onKeyDown={(event) => onTabKeyDown(event, 'recent')}
        >
          最近
        </button>
        {hasMarkedTab && (
          <button
            ref={markedTabRef}
            id="home-marked-tab"
            type="button"
            role="tab"
            aria-selected={visibleTab === 'marked'}
            aria-controls="home-activity-panel"
            tabIndex={visibleTab === 'marked' ? 0 : -1}
            className={visibleTab === 'marked' ? styles.activeTab : styles.tab}
            onClick={() => onActivityTabChange('marked')}
            onKeyDown={(event) => onTabKeyDown(event, 'marked')}
          >
            標註{markedQuery.data?.total ? ` ${markedQuery.data.total}` : ''}
          </button>
        )}
      </div>
      {visibleTab === 'recent' && (
        <Link className={styles.cardLink} to="/transactions">
          查看全部
        </Link>
      )}
    </div>
  );
}

function ActivityCardPanel({
  activityTab,
  hasMarkedTab,
  markedQuery,
  markedTransactions,
  markedExpanded,
  onExpandMarked,
  recentTransactions,
  recentLoading,
  recentError,
  selectedId,
  onSelectRecent,
  onFillRecent,
  onCopyRecent,
  onDeleteRecent,
  onToggleRecentMark,
  onSelectMarked,
  onFillMarked,
  onToggleMarked,
}: ActivityCardProps) {
  const visibleTab: HomeActivityTab = hasMarkedTab ? activityTab : 'recent';

  return (
    <div
      id="home-activity-panel"
      className={styles.activityPanel}
      role="tabpanel"
      aria-labelledby={visibleTab === 'recent' ? 'home-recent-tab' : 'home-marked-tab'}
      tabIndex={0}
    >
      {visibleTab === 'recent' ? (
        <section className={styles.activityContent} aria-label="最近交易">
          <RecentBody
            transactions={recentTransactions}
            isLoading={recentLoading}
            error={recentError}
            selectedId={selectedId}
            onSelect={onSelectRecent}
            onFillAccount={onFillRecent}
            onCopy={onCopyRecent}
            onDelete={onDeleteRecent}
            onToggleMark={onToggleRecentMark}
          />
        </section>
      ) : (
        <MarkedTransactionsCard
          transactions={markedTransactions}
          total={markedQuery.data?.total ?? 0}
          expanded={markedExpanded}
          isLoading={markedQuery.isLoading}
          error={markedQuery.error}
          onExpand={onExpandMarked}
          selectedId={selectedId}
          onSelect={onSelectMarked}
          onFillAccount={onFillMarked}
          onToggleMark={onToggleMarked}
        />
      )}
    </div>
  );
}

interface RecentTransactionsProps {
  transactions: Transaction[];
  isLoading: boolean;
  error: unknown;
  /** 右側欄正在編輯的那一筆，該列標成選取中。 */
  selectedId: string | null;
  onSelect: (transaction: Transaction) => void;
  onFillAccount: (transaction: Transaction) => void;
  onCopy: (transaction: Transaction) => void;
  onDelete: (transaction: Transaction) => void;
  onToggleMark: (transaction: Transaction) => void;
}

/** 首頁最近交易沿用共用資料列；窄卡排法由 TransactionList 的首頁限定樣式處理。 */
function RecentBody({
  transactions,
  isLoading,
  error,
  selectedId,
  onSelect,
  onFillAccount,
  onCopy,
  onDelete,
  onToggleMark,
}: RecentTransactionsProps) {
  if (isLoading) {
    return <p className={styles.status}>載入中…</p>;
  }
  // 失敗時不用紅框：記帳表單沒有壞掉，一塊紅框會讓人以為整頁掛了。
  if (error) {
    return <p className={styles.status}>交易暫時無法載入</p>;
  }
  if (transactions.length === 0) {
    return <p className={styles.status}>還沒有任何交易，從右邊記下第一筆吧。</p>;
  }

  return (
    <TransactionList
      transactions={transactions.slice(0, RECENT_LIMIT)}
      isLoading={false}
      error={null}
      variant="recent"
      homeActivity
      selectedId={selectedId}
      onEdit={onSelect}
      onEditDebtTransaction={onSelect}
      onFillAccount={onFillAccount}
      onCopy={onCopy}
      onDelete={onDelete}
      onToggleMark={onToggleMark}
    />
  );
}

interface MarkedTransactionsCardProps {
  transactions: MarkedTransaction[];
  total: number;
  expanded: boolean;
  isLoading: boolean;
  error: unknown;
  onExpand: () => void;
  selectedId: string | null;
  onSelect: (transaction: Transaction) => void;
  onFillAccount: (transaction: Transaction) => void;
  onToggleMark: (transaction: Transaction, ledgerId?: string) => void;
}

/** 所有帳本的標註交易；點「再 N 筆」後由 hook 依 API 上限逐頁載入。 */
function MarkedTransactionsCard({
  transactions,
  total,
  expanded,
  isLoading,
  error,
  onExpand,
  selectedId,
  onSelect,
  onFillAccount,
  onToggleMark,
}: MarkedTransactionsCardProps) {
  const ledgerNames = new Map(transactions.map((item) => [item.id, item.ledger.name]));
  const ledgerIds = new Map(transactions.map((item) => [item.id, item.ledger.id]));

  if (isLoading) {
    return (
      <section className={styles.activityContent} aria-label="標註">
        <p className={styles.status} role="status">
          載入中…
        </p>
      </section>
    );
  }
  if (error) {
    return (
      <section className={styles.activityContent} aria-label="標註">
        <p className={styles.status} role="alert">
          標註暫時無法載入
        </p>
      </section>
    );
  }

  return (
    <section className={styles.activityContent} aria-label="標註">
      <TransactionList
        transactions={transactions}
        isLoading={false}
        error={null}
        homeActivity
        selectedId={selectedId}
        onEdit={onSelect}
        onEditDebtTransaction={onSelect}
        onFillAccount={onFillAccount}
        onToggleMark={onToggleMark}
        ledgerNames={ledgerNames}
        ledgerIds={ledgerIds}
      />
      {!expanded && total > 10 && (
        <button type="button" className={styles.moreMarked} onClick={onExpand}>
          再 {total - 10} 筆
        </button>
      )}
    </section>
  );
}

function targetForPendingAction(action: PendingMarkedAction | null, ledgerId: string): PanelTarget {
  if (action?.transaction.ledger.id !== ledgerId) return { kind: 'new' };
  return action.intent === 'fillAccount'
    ? { kind: 'fillAccount', transaction: action.transaction }
    : editTargetOf(action.transaction);
}

function editTargetOf(transaction: Transaction): PanelTarget {
  return transaction.settlement
    ? { kind: 'settlement', settlement: transaction }
    : transaction.debt
      ? { kind: 'debtTransaction', transaction }
      : { kind: 'transaction', transaction };
}

/** 訪客首頁保留固定 0 的介面示意，不觸發需要登入的統計或資產端點。 */
function GuestStatsRow() {
  return (
    <div className={styles.stats}>
      <GuestStat label="本月支出" />
      <GuestStat label="本月收入" />
      <GuestStat label="結餘" />
    </div>
  );
}

/** 未登入的示意卡沒有連結，也不會顯示成實際帳務資料。 */
function GuestStat({ label }: { label: string }) {
  return (
    <div className={styles.stat}>
      <span className={styles.statLabel}>{label}</span>
      <span className={styles.statValue}>$0</span>
    </div>
  );
}

function buildPersonalHomeCards({
  balanceTrendQuery,
  accountsQuery,
  counterpartiesQuery,
  unpointedLedgersQuery,
}: {
  balanceTrendQuery: ReturnType<typeof useBalanceTrend>;
  accountsQuery: ReturnType<typeof useAccounts>;
  counterpartiesQuery: ReturnType<typeof useCounterparties>;
  unpointedLedgersQuery: ReturnType<typeof useLedgerGroups>;
}): HomeCardContents {
  return {
    trend: {
      title: '財務趨勢',
      headerContent: <HomeTrendHeader metric="assets" onChange={() => {}} />,
      children: (
        <HomeFinancialTrendChart
          months={balanceTrendQuery.data?.months}
          isLoading={balanceTrendQuery.isLoading}
          error={balanceTrendQuery.error}
          className={styles.trendChart}
        />
      ),
    },
    accounts: {
      action: <Link to="/accounts">管理</Link>,
      children: <AccountCardContent accountsQuery={accountsQuery} />,
    },
    debts: {
      children: (
        <DebtsCard
          counterpartiesQuery={counterpartiesQuery}
          unpointedLedgersQuery={unpointedLedgersQuery}
          showAllLink={false}
        />
      ),
    },
  };
}

function AccountCardContent({ accountsQuery }: { accountsQuery: ReturnType<typeof useAccounts> }) {
  if (accountsQuery.isLoading) {
    return (
      <p className={styles.status} role="status">
        載入中…
      </p>
    );
  }
  if (accountsQuery.error) {
    return (
      <p className={styles.status} role="status">
        帳戶暫時無法載入
      </p>
    );
  }
  return <HomeAccountList accounts={accountsQuery.data ?? []} />;
}

type HomeStatisticsField = keyof Pick<StatisticsTotals, 'expense' | 'income' | 'net'>;

/** 摘要卡只呈現統計 API 回應；三張卡共用同一份 query，不在前端推導金額。 */
function LedgerStatContent({
  ledger,
  statistics,
  field,
  announceError = false,
}: {
  ledger: LedgerSummary;
  statistics: ReturnType<typeof useLedgerStatistics>;
  field: HomeStatisticsField;
  announceError?: boolean;
}) {
  const ledgerTotals = statistics.data?.ledger;
  const mineTotals = statistics.data?.mine;
  const error = Boolean(statistics.error || (statistics.data && (!ledgerTotals || !mineTotals)));

  if (error) {
    return (
      <p className={styles.status} role={announceError ? 'alert' : 'status'}>
        統計暫時無法載入
      </p>
    );
  }
  if (statistics.isLoading || !ledgerTotals || !mineTotals) {
    return (
      <p className={styles.status} role="status">
        載入中…
      </p>
    );
  }

  const formattedAmount = formatMoney(ledgerTotals[field]);
  const currencyEnd = formattedAmount.indexOf('$') + 1;
  const periodStart = statistics.data?.from ?? currentTaiwanMonthRange().from;

  return (
    <div className={styles.statContent}>
      <strong
        className={styles.statValue}
        data-long-amount={formattedAmount.length > 13 || undefined}
      >
        <span className={currencyStyles.symbol}>{formattedAmount.slice(0, currencyEnd)}</span>
        {formattedAmount.slice(currencyEnd)}
      </strong>
      {ledger.kind === 'SHARED' && (
        <span className={styles.statMine}>我 {formatMoney(mineTotals[field])}</span>
      )}
      <span className={styles.statFooter}>
        {field === 'net' ? '收入與支出的差額' : ledgerMonthLabel(ledger.name, periodStart)}
      </span>
    </div>
  );
}
