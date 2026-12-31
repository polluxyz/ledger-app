import { BookOpen, ChartNoAxesColumn, ChevronDown, House, List } from 'lucide-react';
import { lazy, Suspense, useId, useLayoutEffect, useRef, useState } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import { Button } from '../components/Button';
import { Icon } from '../components/Icon';
import { useAiSession } from '../features/ai/ai-session';
import { useAuth } from '../features/auth/use-auth';
import { useActiveLedger } from '../features/ledgers/use-active-ledger';
import { useRightPanel } from './right-panel-context';
import { MobileMenu } from './MobileMenu';
import { isMotionEnabled } from './use-motion';
import { useMobileViewport } from './use-mobile-viewport';
import styles from './MobileAssistant.module.css';

const AiAssistant = lazy(() =>
  import('../features/ai/AiAssistant').then(({ AiAssistant }) => ({ default: AiAssistant })),
);

const destinations = [
  { path: '/', label: '首頁', Icon: House },
  { path: '/transactions', label: '交易', Icon: List },
  { path: '/stats', label: '統計', Icon: ChartNoAxesColumn },
] as const;

function NavigationLink({ destination }: { destination: (typeof destinations)[number] }) {
  return (
    <NavLink to={destination.path} end>
      <span className={styles.symbol} aria-hidden="true">
        <destination.Icon size={23} />
      </span>
      {destination.label}
    </NavLink>
  );
}

function LoadingAssistant({ message, onClose }: { message: string; onClose: () => void }) {
  return (
    <>
      <header className={styles.placeholder}>
        <Button
          variant="secondary"
          type="button"
          aria-label="收起對話"
          data-mobile-collapse=""
          onClick={onClose}
        >
          <ChevronDown size={22} aria-hidden="true" />
        </Button>
        <h2>AI 記帳助手</h2>
      </header>
      <p className={styles.message} role="status">
        <BookOpen size={16} aria-hidden="true" /> {message}
      </p>
    </>
  );
}

/** 登入後共用手機導覽，助手收起時回到開啟前的頁面。 */
export function MobileAssistant({ blocked }: { blocked: boolean }) {
  const mobile = useMobileViewport();
  const { isAuthenticated } = useAuth();
  const { pathname } = useLocation();
  if (!mobile || !isAuthenticated) return null;
  return <MobileAssistantFrame key={pathname} blocked={blocked} />;
}

/** 原生對話框隔離背景。圓形遮罩只負責開合，不改變原頁的版面。 */
function MobileAssistantFrame({ blocked }: { blocked: boolean }) {
  const id = useId();
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const panel = useRightPanel();
  const session = useAiSession();
  const { ledger, isLoading, error } = useActiveLedger();
  const params = new URLSearchParams(search);
  const view = params.get('view');
  const debtView = view === 'debts' || view === 'settle';
  const requestedLedger =
    pathname === '/stats' || pathname === '/transactions'
      ? params.get('ledger')?.trim()
      : undefined;
  // 等原頁採用或修正網址上的帳本，避免送到舊帳本。
  const waiting = isLoading || Boolean(ledger && requestedLedger && requestedLedger !== ledger.id);
  const readyLedger = waiting || error ? null : ledger;
  const [visible, setVisible] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const circle = useRef<HTMLSpanElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const stopAnimation = useRef<(() => void) | null>(null);
  const skipToEnd = useRef<(() => void) | null>(null);
  const closing = useRef(false);
  const pageScroll = useRef({ x: 0, y: 0 });

  function animate(opening: boolean, done?: () => void) {
    stopAnimation.current?.();
    const element = dialog.current;
    const anchor = circle.current;
    if (
      !element ||
      !anchor ||
      !isMotionEnabled() ||
      !element.animate ||
      !window.CSS?.supports('clip-path', 'circle(28px)')
    ) {
      done?.();
      return;
    }
    const from = anchor.getBoundingClientRect();
    const bounds = element.getBoundingClientRect();
    const x = from.left + from.width / 2 - bounds.left;
    const y = from.top + from.height / 2 - bounds.top;
    const farthest = Math.ceil(
      Math.hypot(Math.max(x, bounds.width - x), Math.max(y, bounds.height - y)),
    );
    const small = `circle(28px at ${x}px ${y}px)`;
    const large = `circle(${farthest}px at ${x}px ${y}px)`;
    const duration = opening ? 460 : 320;
    try {
      const animation = element.animate(
        [{ clipPath: opening ? small : large }, { clipPath: opening ? large : small }],
        { duration, easing: 'cubic-bezier(0.4, 0, 0.2, 1)', fill: 'both' },
      );
      const timeout = window.setTimeout(finish, duration + 50);
      function stop() {
        window.clearTimeout(timeout);
        animation.onfinish = animation.oncancel = null;
        stopAnimation.current = skipToEnd.current = null;
        animation.cancel();
      }
      function finish() {
        stop();
        done?.();
      }
      animation.onfinish = animation.oncancel = finish;
      stopAnimation.current = stop;
      skipToEnd.current = finish;
    } catch {
      done?.();
    }
  }

  useLayoutEffect(() => {
    const element = dialog.current;
    const viewport = window.visualViewport;
    if (!element) return;
    function fit() {
      if (!element) return;
      skipToEnd.current?.();
      // 放大時由瀏覽器平移，不依縮放連續重排對話框。
      if (viewport && viewport.scale > 1.01) return;
      element.style.setProperty('--assistant-top', `${viewport?.offsetTop ?? 0}px`);
      element.style.setProperty('--assistant-left', `${viewport?.offsetLeft ?? 0}px`);
      element.style.setProperty('--assistant-width', `${viewport?.width ?? window.innerWidth}px`);
      element.style.setProperty(
        '--assistant-height',
        `${viewport?.height ?? window.innerHeight}px`,
      );
    }
    const observer = new MutationObserver(() => {
      if (!isMotionEnabled()) skipToEnd.current?.();
    });
    fit();
    viewport?.addEventListener('resize', fit);
    viewport?.addEventListener('scroll', fit);
    window.addEventListener('resize', fit);
    observer.observe(document.documentElement, { attributeFilter: ['data-motion'] });
    return () => {
      observer.disconnect();
      viewport?.removeEventListener('resize', fit);
      viewport?.removeEventListener('scroll', fit);
      window.removeEventListener('resize', fit);
      stopAnimation.current?.();
      if (element.open) element.close();
      closing.current = false;
    };
  }, []);

  function open() {
    const element = dialog.current;
    if (!element || element.open || blocked || !panel.canSwitchForm()) return;
    pageScroll.current = { x: window.scrollX, y: window.scrollY };
    element.showModal();
    setVisible(true);
    element.querySelector<HTMLElement>('[data-mobile-collapse]')?.focus({ preventScroll: true });
    animate(true);
  }

  function finishClose() {
    if (dialog.current?.open) dialog.current.close();
    closing.current = false;
    setVisible(false);
    trigger.current?.focus({ preventScroll: true });
    const { x, y } = pageScroll.current;
    if (window.scrollX !== x || window.scrollY !== y) window.scrollTo(x, y);
  }

  function close(showTransactions = false) {
    const element = dialog.current;
    if (!element?.open || closing.current || !panel.canSwitchForm()) return;
    closing.current = true;
    setVisible(false);
    // 收起鍵盤時可見區會變動，fit 會直接完成收起。
    if (element.contains(document.activeElement) && document.activeElement instanceof HTMLElement)
      document.activeElement.blur();
    animate(false, () => {
      finishClose();
      if (showTransactions && !panel.isOpen && (pathname !== '/transactions' || debtView))
        void navigate('/transactions');
    });
  }

  return (
    <>
      <nav className={styles.nav} aria-label="手機導覽" data-mobile-navigation="" inert={blocked}>
        <NavigationLink destination={destinations[0]} />
        <NavigationLink destination={destinations[1]} />
        <button
          ref={trigger}
          type="button"
          className={styles.launcher}
          aria-haspopup="dialog"
          aria-expanded={visible}
          aria-controls={id}
          aria-description={
            session.drafts.length ? `有 ${session.drafts.length} 筆草稿待核對` : undefined
          }
          onClick={open}
        >
          <span className={styles.circle} ref={circle} data-assistant-circle="">
            <Icon name="assistant" size={27} />
          </span>
          AI 記帳
        </button>
        <NavigationLink destination={destinations[2]} />
        <MobileMenu symbol={styles.symbol} blocked={blocked} />
      </nav>
      <dialog
        ref={dialog}
        id={id}
        data-mobile-assistant=""
        aria-label="AI 記帳助手"
        className={styles.dialog}
        onCancel={(event) => {
          if (event.target !== event.currentTarget) return;
          event.preventDefault();
          const active = document.activeElement;
          // 手機返回手勢也由助手先處理語音、說明與明細返回。
          if (
            !(active instanceof HTMLElement) ||
            active === event.currentTarget ||
            !event.currentTarget.contains(active) ||
            active.dispatchEvent(
              new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
            )
          ) {
            close();
          }
        }}
        onClose={(event) => {
          if (event.target === event.currentTarget && !event.currentTarget.open && visible)
            finishClose();
        }}
      >
        {readyLedger ? (
          <Suspense fallback={<LoadingAssistant message="載入助手中…" onClose={() => close()} />}>
            <AiAssistant ledger={readyLedger} mobile={{ active: visible, close }} />
          </Suspense>
        ) : (
          <LoadingAssistant
            message={error ? '無法讀取帳本' : waiting ? '載入帳本中…' : '請先選擇帳本'}
            onClose={() => close()}
          />
        )}
      </dialog>
    </>
  );
}
