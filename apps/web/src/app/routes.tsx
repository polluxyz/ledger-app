import { lazy, Suspense } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import LoginPage from '../pages/LoginPage';
import RegisterPage from '../pages/RegisterPage';
import { GuestOnlyRoute } from './GuestOnlyRoute';
import { ProtectedRoute } from './ProtectedRoute';
import { PageLoading } from './PageLoading';

// 登入與註冊是常用入口且程式量小，保留同步載入；其他頁面按路由載入。
const AccountsPage = lazy(() => import('../pages/AccountsPage'));
const CategoriesPage = lazy(() => import('../pages/CategoriesPage'));
const CounterpartiesPage = lazy(() => import('../pages/CounterpartiesPage'));
const HomePage = lazy(() => import('../pages/HomePage'));
const InvitePage = lazy(() => import('../pages/InvitePage'));
const LedgerDetailPage = lazy(() => import('../pages/LedgerDetailPage'));
const LedgersPage = lazy(() => import('../pages/LedgersPage'));
const ProfilePage = lazy(() => import('../pages/ProfilePage'));
const StatsPage = lazy(() => import('../pages/StatsPage'));
const TransactionsPage = lazy(() => import('../pages/TransactionsPage'));
const ImportPage = lazy(() => import('../features/import-review/ImportPage'));
const ImportedTransactionPage = lazy(
  () => import('../features/import-review/ImportedTransactionPage'),
);

/**
 * 路由表。
 *
 * `/` 刻意是**公開**的：未登入者看得到介面預覽（空狀態），登入後同一頁顯示
 * 真實資料。要「記帳」時才需要登入。
 *
 * 登入 / 註冊頁包在 GuestOnlyRoute 之下，已登入者會被送回首頁。
 * 需要登入才能看的頁面則包在 ProtectedRoute 之下——**日後新增的受保護頁面請
 * 一併掛進去，不要各自寫登入檢查**，否則遲早有一頁會漏掉。
 */
export function AppRoutes() {
  return (
    <Suspense fallback={<PageLoading />}>
      <Routes>
        <Route path="/" element={<HomePage />} />

        {/* 登入轉址只保留路徑與查詢字串，會丟掉邀請 token 所在的 hash。 */}
        <Route path="/invite" element={<InvitePage />} />

        <Route element={<GuestOnlyRoute />}>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/register" element={<RegisterPage />} />
        </Route>

        <Route element={<ProtectedRoute />}>
          {/* 交易表格從 2h 的首頁搬過來（spec 2i SC-34.2）；首頁改成 dashboard。 */}
          <Route path="/transactions" element={<TransactionsPage />} />
          <Route path="/transactions/:transactionId" element={<ImportedTransactionPage />} />
          <Route path="/imports" element={<ImportPage />} />
          <Route path="/stats" element={<StatsPage />} />
          <Route path="/counterparties" element={<CounterpartiesPage />} />
          <Route path="/accounts" element={<AccountsPage />} />
          <Route path="/ledgers" element={<LedgersPage />} />
          <Route path="/ledgers/:ledgerId" element={<LedgerDetailPage />} />
          {/* 分類頁的帳本由 `?ledgerId=` 指定，不是路徑參數——它與側邊欄的作用中
            帳本各自獨立，網址帶得走才能從帳本明細頁直接連過來。 */}
          <Route path="/categories" element={<CategoriesPage />} />
          <Route path="/profile" element={<ProfilePage />} />
        </Route>

        {/* 未知路徑導回首頁。 */}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Suspense>
  );
}
