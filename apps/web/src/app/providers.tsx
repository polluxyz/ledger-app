import { useContext, useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { AuthProvider } from '../features/auth/AuthProvider';
import { AuthContext } from '../features/auth/auth-context';
import { categoriesKey } from '../features/categories/use-categories';
import { ImportReviewProvider } from '../features/import-review/ImportReviewProvider';
import { createProductionReviewService } from '../features/import-review/production-review-service';
import { useImportDesktop } from '../features/import-review/use-import-capability';
import { ActiveLedgerProvider } from '../features/ledgers/ActiveLedgerProvider';
import { useActiveLedger } from '../features/ledgers/use-active-ledger';
import { isLedgerWritable } from '../features/ledgers/use-ledgers';
import { ApiError } from '../lib/api-client';
import { invalidateAfterMoneyWrite } from '../lib/invalidate-after-money-write';

/**
 * 集中掛載全應用的 Provider。順序有意義：
 *
 * - AuthProvider 內部用到 useQueryClient，必須在 QueryClientProvider 之內。
 * - ActiveLedgerProvider 要讀登入狀態才知道該不該去取帳本清單，必須在
 *   AuthProvider 之內。
 */
export function AppProviders({ children }: { children: ReactNode }) {
  // 用 useState 建立，確保整個應用生命週期共用同一個 client 實例
  // （直接寫 new QueryClient() 會在每次重新渲染時重建，快取就沒了）。
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            // 4xx 是「請求本身有問題」，重試無意義；只對其他錯誤重試一次。
            retry: (failureCount, error) => {
              if (error instanceof ApiError && error.statusCode < 500) {
                return false;
              }
              return failureCount < 1;
            },
          },
        },
      }),
  );

  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <ActiveLedgerProvider>
          <AppImportReview>{children}</AppImportReview>
        </ActiveLedgerProvider>
      </AuthProvider>
    </QueryClientProvider>
  );
}

/** 共用同一份匯入操作，離開完整核對頁時也保留帳本層級的狀態。 */
function AppImportReview({ children }: { children: ReactNode }) {
  const token = useContext(AuthContext)?.token;
  const desktop = useImportDesktop();
  const { ledger } = useActiveLedger();
  const queryClient = useQueryClient();
  const ledgerId = desktop && isLedgerWritable(ledger ?? undefined) ? ledger?.id : undefined;
  return (
    <ImportReviewProvider
      identity={ledgerId ? (token ?? '') : ''}
      ledgerId={ledgerId}
      createService={() => createProductionReviewService(ledgerId ?? '')}
      production
      onMoneyWrite={() => {
        invalidateAfterMoneyWrite(queryClient);
        if (ledgerId) void queryClient.invalidateQueries({ queryKey: categoriesKey(ledgerId) });
      }}
    >
      {children}
    </ImportReviewProvider>
  );
}
