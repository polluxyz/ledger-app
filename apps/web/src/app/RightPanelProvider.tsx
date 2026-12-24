import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { NavigationType, useLocation, useNavigationType } from 'react-router-dom';
import {
  RightPanelContext,
  type AssistantImportRecord,
  type PanelFormGuard,
  type PanelFormReplacement,
  type RightPanelState,
} from './right-panel-context';
import { useOptionalAiSession } from '../features/ai/ai-session';
import { confirmDiscardChanges } from '../lib/confirm-discard';

/**
 * 右側欄狀態的提供者（spec 2i §4.2、plan D21）。欄位與內容怎麼分工見
 * `right-panel-context.ts`。
 *
 * **預設關閉、不記憶，一般導覽會收起**（第二輪修訂 5、第三輪 SC-44）。交易頁切換
 * 「明細／借還」會帶 `keepRightPanel`，讓這個單一導覽可以沿用原本的開啟狀態（W15）。
 *
 * ## 「換頁就重置」怎麼做
 *
 * 只記「在哪一次瀏覽打開的」——React Router 每次導覽都會給 `location.key` 一個新值。
 * 右側欄開著 ⇔ 打開時記下的 key 等於現在的 key。一般導覽與瀏覽器上一頁／下一頁都會
 * 換 key，右側欄自然收起。W15 在明確帶旗標的非 POP 導覽中搬移開啟記號，
 * 讓表單看不到一次暫時收起，避免清掉未存內容。
 *
 * 前兩個版本都踩過坑，留下來給之後的人：
 *
 * 1. 「面板內容卸載就關」：切換帳本時頁面以 `key={ledger.id}` 重建，右側欄會跟著關。
 * 2. 「路徑一變就在 render 期間把 open 設回 false」：React Router 7 的導覽走 transition，
 *    在分類頁交替按「新增支出分類／新增收入分類」再換頁時，舊的「開」會在之後的
 *    render 蓋回來，右側欄停在打開、內容卻是空的（2026-09-24 開發者回報的黑塊）。
 *
 * 切換帳本不會導覽，key 不變，右側欄照樣開著。分類頁自己的帳本選擇器會改網址的
 * `?ledgerId=`，那是一次導覽，右側欄會關——表單屬於上一本帳本，關掉是對的。
 *
 * 寬螢幕推開中間內容、窄螢幕是蓋在上面的抽屜，差別全在 CSS，這裡不需要知道斷點。
 */
export function RightPanelProvider({ children }: { children: ReactNode }) {
  const location = useLocation();
  const locationKey = location.key;
  const navigationType = useNavigationType();
  const [previousLocationKey, setPreviousLocationKey] = useState(locationKey);
  const ai = useOptionalAiSession();
  const hasPendingAiWrite = ai?.hasPendingWrite;
  const hasDraftEdits = ai?.drafts.some((item) => item.edit !== undefined) ?? false;
  // 在哪一次瀏覽打開的；null＝關著。
  const [openedAt, setOpenedAt] = useState<string | null>(null);
  // 用計數而不是布林：換頁時新頁面的登記可能比舊頁面的取消先發生。
  const [registrations, setRegistrations] = useState(0);
  const [assistantRegistrations, setAssistantRegistrations] = useState(0);
  const [assistantAt, setAssistantAt] = useState<string | null>(null);
  const [assistantWidthTransition, setAssistantWidthTransition] =
    useState<RightPanelState['assistantWidthTransition']>(null);
  const assistantOpening = useRef(false);
  const importRecordHandler = useRef<((target: AssistantImportRecord) => boolean) | null>(null);
  const [foreground, setForeground] = useState<'form' | 'assistant'>('form');
  const [formReturnRequest, setFormReturnRequest] = useState(0);
  const [focusRequest, setFocusRequest] = useState(0);
  const [slot, setSlotState] = useState<HTMLElement | null>(null);
  // close() 是穩定的 callback，要在裡面讀到最新的 slot，所以設定時另外存一份在 ref。
  const slotRef = useRef<HTMLElement | null>(null);
  const setSlot = useCallback((element: HTMLElement | null) => {
    slotRef.current = element;
    setSlotState(element);
  }, []);
  // 打開右側欄時焦點所在的元素（通常是被點的那一列或按鈕），收起時把焦點還給它。
  const triggerRef = useRef<Element | null>(null);
  const assistantTriggerRef = useRef<Element | null>(null);
  const formGuardRef = useRef<PanelFormGuard | null>(null);

  const isRegistered = registrations + assistantRegistrations > 0;
  const keepForm =
    navigationType !== NavigationType.Pop &&
    hasKeepRightPanelFlag(location.state as unknown) &&
    openedAt === previousLocationKey;
  const isOpen = registrations > 0 && (openedAt === locationKey || keepForm);
  const isAssistantOpen =
    assistantRegistrations > 0 &&
    assistantAt === locationKey &&
    (foreground === 'assistant' || !isOpen);
  const isFormVisible = isOpen && !isAssistantOpen;

  if (previousLocationKey !== locationKey) {
    setAssistantAt(null);
    setAssistantWidthTransition(null);
    if (openedAt === previousLocationKey) {
      // 只搬移舊位置的記號，避免蓋掉新位置主動打開的表單。
      setOpenedAt(keepForm && isRegistered ? locationKey : null);
    }
    setPreviousLocationKey(locationKey);
  }

  const canSwitchForm = useCallback(
    () => !hasPendingAiWrite?.() && !formGuardRef.current?.isSaving(),
    [hasPendingAiWrite],
  );
  const canReplaceForm = useCallback(
    (replacement?: PanelFormReplacement) => {
      if (!canSwitchForm()) return false;
      const guard = formGuardRef.current;
      const dirty = isOpen && guard?.isDirty(replacement?.scope);
      if (dirty && !confirmDiscardChanges()) return false;
      if (replacement) replacement.apply();
      else if (dirty) guard?.reset();
      return true;
    },
    [canSwitchForm, isOpen],
  );

  useEffect(() => {
    function protectLink(event: MouseEvent) {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      )
        return;
      const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
      if (
        !(link instanceof HTMLAnchorElement) ||
        (link.target && link.target !== '_self') ||
        link.download
      )
        return;
      const destination = new URL(link.href);
      if (
        destination.origin === window.location.origin &&
        (!destination.hash ||
          destination.pathname !== location.pathname ||
          destination.search !== location.search) &&
        !canReplaceForm()
      ) {
        event.preventDefault();
        event.stopPropagation();
      }
    }
    function protectReload(event: BeforeUnloadEvent) {
      if (hasDraftEdits || (isOpen && formGuardRef.current?.isDirty()) || !canSwitchForm()) {
        event.preventDefault();
        event.returnValue = '';
      }
    }
    document.addEventListener('click', protectLink, true);
    window.addEventListener('beforeunload', protectReload);
    return () => {
      document.removeEventListener('click', protectLink, true);
      window.removeEventListener('beforeunload', protectReload);
    };
  }, [canReplaceForm, canSwitchForm, hasDraftEdits, isOpen, location.pathname, location.search]);

  /*
   * 記下是誰打開的。從右側欄裡面再打開（例如往來帳的「記一筆」切到新增表單）不算，
   * 否則收起時焦點會被還到一個已經看不見的按鈕。
   */
  const rememberTrigger = useCallback(() => {
    const active = document.activeElement;
    if (!slotRef.current?.contains(active)) {
      triggerRef.current = active;
    }
  }, []);

  const open = useCallback(() => {
    if (!canSwitchForm()) return;
    rememberTrigger();
    setOpenedAt(locationKey);
    setForeground('form');
    setAssistantWidthTransition(null);
  }, [canSwitchForm, locationKey, rememberTrigger]);

  /*
   * 收起時內容不卸載（修訂 3 W57：滑出動畫要顯示原本的面板），所以面板卸載時那段「焦點
   * 還給觸發按鈕」不會跑。這裡在收起的當下補做：焦點還在右側欄裡才搬，使用者若已經點到
   * 別處就不動。必須在設 state 之前做，之後欄位變 inert，焦點會掉到 body。
   */
  const close = useCallback(() => {
    const trigger = triggerRef.current;
    if (
      slotRef.current?.contains(document.activeElement) &&
      trigger instanceof HTMLElement &&
      trigger.isConnected
    ) {
      trigger.focus();
    }
    setOpenedAt(null);
  }, []);

  const requestFocus = useCallback(() => {
    if (!canSwitchForm()) return;
    rememberTrigger();
    setOpenedAt(locationKey);
    setForeground('form');
    setAssistantWidthTransition(null);
    setFocusRequest((count) => count + 1);
  }, [canSwitchForm, locationKey, rememberTrigger]);

  const register = useCallback((layer: 'form' | 'assistant') => {
    const setCount = layer === 'assistant' ? setAssistantRegistrations : setRegistrations;
    setCount((count) => count + 1);
    return () => {
      setCount((count) => count - 1);
      // 助手跨斷點卸載時，清除上一次開合的過渡。重新登記時直接就位。
      if (layer === 'assistant') {
        assistantOpening.current = false;
        setAssistantWidthTransition(null);
      }
    };
  }, []);

  const registerFormGuard = useCallback((guard: PanelFormGuard) => {
    formGuardRef.current = guard;
    return () => {
      if (formGuardRef.current === guard) formGuardRef.current = null;
    };
  }, []);

  const openAssistant = useCallback(() => {
    if (!canSwitchForm()) return;
    if (!slotRef.current?.contains(document.activeElement)) {
      assistantTriggerRef.current = document.activeElement;
    }
    if (!isAssistantOpen) {
      assistantOpening.current = true;
      setAssistantWidthTransition('opening');
    }
    setAssistantAt(locationKey);
    setForeground('assistant');
  }, [canSwitchForm, isAssistantOpen, locationKey]);

  const consumeAssistantOpening = useCallback(() => {
    const requested = assistantOpening.current;
    assistantOpening.current = false;
    return requested;
  }, []);

  const closeAssistant = useCallback(
    ({ animateWidth = false }: { animateWidth?: boolean } = {}) => {
      if (!canSwitchForm()) return;
      assistantOpening.current = false;
      setAssistantAt(null);
      setAssistantWidthTransition(animateWidth && isAssistantOpen && !isOpen ? 'closing' : null);
      setForeground('form');
      const trigger = assistantTriggerRef.current;
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    },
    [canSwitchForm, isAssistantOpen, isOpen],
  );

  const openAssistantRecord = useCallback(
    (target: AssistantImportRecord) => {
      if (canSwitchForm() && importRecordHandler.current?.(target)) openAssistant();
    },
    [canSwitchForm, openAssistant],
  );
  const registerAssistantRecord = useCallback(
    (handler: (target: AssistantImportRecord) => boolean) => {
      importRecordHandler.current = handler;
      return () => {
        if (importRecordHandler.current === handler) importRecordHandler.current = null;
      };
    },
    [],
  );

  const resumeForm = useCallback(() => {
    if (!canSwitchForm()) return;
    setForeground('form');
    setAssistantWidthTransition(null);
    setFormReturnRequest((count) => count + 1);
  }, [canSwitchForm]);

  const value = useMemo(
    () => ({
      isRegistered,
      isOpen,
      isAssistantOpen,
      isFormVisible,
      assistantWidthTransition,
      openAssistant,
      consumeAssistantOpening,
      openAssistantRecord,
      registerAssistantRecord,
      closeAssistant,
      resumeForm,
      formReturnRequest,
      canReplaceForm,
      canSwitchForm,
      registerFormGuard,
      open,
      close,
      requestFocus,
      focusRequest,
      slot,
      setSlot,
      register,
    }),
    [
      isRegistered,
      isOpen,
      isAssistantOpen,
      isFormVisible,
      assistantWidthTransition,
      openAssistant,
      consumeAssistantOpening,
      openAssistantRecord,
      registerAssistantRecord,
      closeAssistant,
      resumeForm,
      formReturnRequest,
      canReplaceForm,
      canSwitchForm,
      registerFormGuard,
      open,
      close,
      requestFocus,
      focusRequest,
      slot,
      setSlot,
      register,
    ],
  );

  return <RightPanelContext.Provider value={value}>{children}</RightPanelContext.Provider>;
}

/** 只接受明確為 true 的導覽旗標，任意 location state 都維持一般收起行為。 */
function hasKeepRightPanelFlag(state: unknown): boolean {
  return (
    typeof state === 'object' &&
    state !== null &&
    'keepRightPanel' in state &&
    state.keepRightPanel === true
  );
}
