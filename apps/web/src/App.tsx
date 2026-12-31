import { useLayoutEffect, useRef } from 'react';
import { BrowserRouter } from 'react-router-dom';
import { AppRoutes } from './app/routes';
import { AppSidebar } from './app/AppSidebar';
import { AppTopBar } from './app/AppTopBar';
import { MobileAssistant } from './app/MobileAssistant';
import { PageErrorBoundary } from './app/PageErrorBoundary';
import { PageToolbar } from './app/PageToolbar';
import { PageToolbarSlotProvider } from './app/PageToolbarSlotProvider';
import { AppProviders } from './app/providers';
import { RightPanel } from './app/RightPanel';
import { RightPanelProvider } from './app/RightPanelProvider';
import { useRightPanel } from './app/right-panel-context';
import { useMobileViewport } from './app/use-mobile-viewport';
import { AiSessionProvider } from './features/ai/ai-session';
import styles from './App.module.css';

/**
 * 應用外殼：由外而內是「路由 → 全域 Provider → 頂列 + 側邊欄 + 頁面」。
 * Router 放最外層，Provider 內部才能使用 useNavigate / useLocation。
 *
 * 頂列與側邊欄在路由**之外**，所以切頁時它們不會被卸載重建，導覽也不必每頁
 * 重寫一次。
 *
 * 版面是三欄（spec 2i §4.2）：側欄、中間內容、右側欄。右側欄的**位置**在這裡，
 * **內容**由記帳頁透過 `RightPanelContent` 放進來；管理頁不放，第三欄就是 0 寬。
 *
 * 中間欄最上方是橫條（SC-38）：交易頁把 AI 輸入列放進去，帳本切換與其他頁面
 * 的主要按鈕仍由頁面放在自己的內容裡。
 *
 * 頁面內容包在 `PageErrorBoundary` 裡：某一頁渲染出錯時只換掉中間欄，側欄還能切到
 * 別頁，切頁就恢復。
 *
 * 手機表單開啟時隔離背景，右欄保留互動，供表單及未儲存確認使用。
 */
export default function App() {
  return (
    <BrowserRouter>
      <AppProviders>
        <AiSessionProvider>
          <RightPanelProvider>
            <PageToolbarSlotProvider>
              <AppShell />
            </PageToolbarSlotProvider>
          </RightPanelProvider>
        </AiSessionProvider>
      </AppProviders>
    </BrowserRouter>
  );
}

function AppShell() {
  const { isFormVisible, slot } = useRightPanel();
  const mobile = useMobileViewport();
  const formOpen = mobile && isFormVisible;
  const pageFocus = useRef<HTMLElement | null>(null);
  const wasFormOpen = useRef(false);

  useLayoutEffect(() => {
    const current = document.activeElement;
    if (
      wasFormOpen.current &&
      !isFormVisible &&
      current &&
      !document.querySelector('dialog[open]:not([role="presentation"], [inert])')
    ) {
      const previous = pageFocus.current;
      if ((current === document.body || slot?.contains(current)) && previous?.isConnected) {
        previous.focus({ preventScroll: true });
      }
    }
    wasFormOpen.current = formOpen;
  }, [formOpen, isFormVisible, slot]);

  return (
    <div className={styles.shell} data-touch-form-open={formOpen ? '' : undefined}>
      <AppTopBar mobile={mobile} blocked={formOpen} />
      <div className={styles.body}>
        {!mobile && <AppSidebar />}
        <main
          className={styles.main}
          inert={formOpen}
          onFocusCapture={(event) => {
            if (event.target instanceof HTMLElement && event.currentTarget.contains(event.target)) {
              pageFocus.current = event.target;
            }
          }}
        >
          <PageToolbar />
          <div className={styles.content}>
            <PageErrorBoundary>
              <AppRoutes />
            </PageErrorBoundary>
          </div>
        </main>
        <RightPanel />
      </div>
      <MobileAssistant blocked={formOpen} />
    </div>
  );
}
