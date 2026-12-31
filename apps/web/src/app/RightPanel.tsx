import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useLocation } from 'react-router-dom';
import { useTouchViewport } from '../components/use-touch-viewport';
import touchStyles from '../components/TouchForms.module.css';
import '../components/touch-popups.css';
import { DialogPauseContext } from '../components/dialog-pause-context';
import { useRightPanel } from './right-panel-context';
import { useMobileViewport } from './use-mobile-viewport';
import styles from './RightPanel.module.css';

/**
 * 外殼裡的右側欄位置（`App` 的第三欄，spec 2i §4.2）。
 *
 * 它本身沒有內容，只是一個 portal 目標；寬度由「有沒有頁面登記、是不是打開的」
 * 決定，用 CSS 過渡。外殼 grid 的第三欄是 `auto`，所以這個元素的寬度逐格變化時，
 * 中間欄也逐格變寬變窄——內容置中的移動是連續的，不需要 JS 算位置。
 *
 * 收起時裡面的內容設 `inert`：寬度 0 的表單仍然在 DOM 裡，少了它，鍵盤使用者按
 * Tab 會走進看不見的欄位。
 */
export function RightPanel() {
  const {
    isRegistered,
    isOpen,
    isFormVisible,
    isAssistantOpen,
    assistantWidthTransition,
    setSlot,
  } = useRightPanel();
  const visible = isOpen || isAssistantOpen;
  const mobile = useMobileViewport();
  const { pathname } = useLocation();
  const touchOpen = mobile && isFormVisible && (pathname === '/' || pathname === '/transactions');
  const columnRef = useRef<HTMLDivElement>(null);
  const slotRef = useRef<HTMLDivElement>(null);
  const touchRef = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const touched = useRef(false);
  const [assistantWasVisible, setAssistantWasVisible] = useState(false);
  if (visible && assistantWasVisible !== isAssistantOpen) setAssistantWasVisible(isAssistantOpen);

  useLayoutEffect(() => {
    slotRef.current ??= document.createElement('div');
    touchRef.current ??= createTouchPanel();
    setSlot(slotRef.current);
    return () => setSlot(null);
  }, [setSlot]);

  useLayoutEffect(() => {
    const column = columnRef.current;
    const slot = slotRef.current;
    const touchDialog = touchRef.current;
    if (!column || !slot || !touchDialog) return;
    const focused = document.activeElement;
    const focusInForm = focused instanceof HTMLElement && slot.contains(focused);
    if (isFormVisible && focused instanceof HTMLElement && !focusInForm) {
      opener.current ??= focused;
    }

    const frame = touchOpen ? touchDialog : column;
    if (slot.parentElement !== frame) {
      // 移動同一個插槽保留表單狀態；桌機匯入仍以原生視窗判斷貼上的範圍。
      const nested = [...slot.querySelectorAll<HTMLDialogElement>('dialog:modal')];
      const scrollTop = (slot.parentElement === touchDialog ? touchDialog : slot).scrollTop;
      slot.className = touchOpen ? '' : (styles.inner ?? '');
      if (touchOpen) column.append(touchDialog);
      frame.append(slot);
      if (touchOpen) {
        touched.current = true;
        touchDialog.showModal();
      } else {
        if (touchDialog.open) touchDialog.close();
        touchDialog.remove();
      }
      // 變更外殼後，將已開啟的確認視窗疊回上層。
      for (const dialog of nested) {
        if (dialog.matches(':modal')) dialog.close();
        else dialog.removeAttribute('open');
        dialog.showModal();
      }
      if (isFormVisible) (touchOpen ? touchDialog : slot).scrollTop = scrollTop;
      if (isFormVisible && focusInForm) focused.focus({ preventScroll: true });
      else if (touchOpen && nested.length === 0) {
        touchDialog.querySelector<HTMLElement>('[data-touch-back]')?.focus({ preventScroll: true });
      }
    }
    if (!visible) {
      if (touched.current && opener.current?.isConnected)
        opener.current.focus({ preventScroll: true });
      opener.current = null;
      touched.current = false;
    }
  }, [isFormVisible, touchOpen, visible]);
  useTouchViewport(touchRef, touchOpen);

  return (
    <div
      ref={columnRef}
      className={styles.column}
      // 在 DOM 更新時解除 inert，讓插槽內容的 layout effect 能在首幀聚焦。
      inert={!visible}
      data-registered={isRegistered ? '' : undefined}
      data-open={visible ? '' : undefined}
      data-assistant={isAssistantOpen ? '' : undefined}
      data-assistant-motion={assistantWasVisible ? '' : undefined}
      data-assistant-width={assistantWidthTransition ?? undefined}
    />
  );
}

/** 手機表單獨佔畫面，Esc 交由目前可用的返回動作處理。 */
function createTouchPanel(): HTMLDialogElement {
  const dialog = document.createElement('dialog');
  dialog.className = `${styles.touchPanel} ${touchStyles.fullScreen}`;
  dialog.setAttribute('aria-label', '記帳表單');
  dialog.dataset.modalFrame = '';
  dialog.dataset.touchPanel = '';
  dialog.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
    const nested = [...dialog.querySelectorAll<HTMLDialogElement>('dialog:modal')].at(-1);
    if (!nested) return;
    // 跨寬度同時開回兩層視窗時，Esc 只交給最上層。
    event.preventDefault();
    if (typeof nested.requestClose === 'function') nested.requestClose();
    else if (nested.dispatchEvent(new Event('cancel', { cancelable: true }))) nested.close();
  });
  dialog.addEventListener('cancel', (event) => {
    if (event.target !== dialog) return;
    event.preventDefault();
    const back =
      dialog.querySelector<HTMLButtonElement>(
        '[data-touch-split-options] button[data-touch-back]',
      ) ?? dialog.querySelector<HTMLButtonElement>('[data-touch-back], [aria-label="回到助手"]');
    back?.click();
  });
  return dialog;
}

/**
 * 記帳頁用它把面板內容放進右側欄，並登記「這一頁有右側欄」。
 *
 * 為什麼用 portal 而不是把 ReactNode 交給外殼：面板的 state（編輯中的那一筆、
 * 表單輸入）要留在頁面元件裡，換頁時跟著頁面一起消失。交給外殼的話，state 的
 * 擁有者就變成外殼了。
 *
 * 第一次 render 時 `slot` 可能還是 null（`RightPanel` 的 ref 在同一次 commit 才
 * 設好），下一次 render 就會出現，使用者看不出差別。
 */
export function RightPanelContent({
  layer = 'form',
  fullHeight = false,
  expanded = false,
  children,
}: {
  layer?: 'form' | 'assistant';
  fullHeight?: boolean;
  expanded?: boolean;
  children: ReactNode;
}) {
  const { slot, register, isOpen, isAssistantOpen } = useRightPanel();
  const paused = useContext(DialogPauseContext);

  useEffect(() => register(layer), [layer, register]);

  if (!slot) return null;

  const hidden = layer === 'assistant' ? !isAssistantOpen : isAssistantOpen;
  const layerPaused = paused || hidden || (layer === 'form' && !isOpen);
  return createPortal(
    <div
      className={layer === 'assistant' || fullHeight ? styles.fullHeight : undefined}
      data-expanded={layer === 'assistant' && expanded ? '' : undefined}
      hidden={hidden}
      inert={hidden}
    >
      <DialogPauseContext.Provider value={layerPaused}>{children}</DialogPauseContext.Provider>
    </div>,
    slot,
  );
}
