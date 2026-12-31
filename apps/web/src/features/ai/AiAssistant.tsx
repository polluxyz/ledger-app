import {
  useCallback,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { AI_TEXT_MAX_LENGTH, type LedgerSummary } from '@ledger/shared';
import {
  ArrowUp,
  BookOpen,
  ChartNoAxesColumn,
  ChevronDown,
  ChevronLeft,
  CircleHelp,
  Clock3,
  History,
  Paperclip,
  PenLine,
  SquarePen,
  Utensils,
  X,
} from 'lucide-react';
import { RightPanelContent } from '../../app/RightPanel';
import { useRightPanel, type AssistantImportRecord } from '../../app/right-panel-context';
import { usePageToolbarSlot } from '../../app/PageToolbarSlotContext';
import { Button } from '../../components/Button';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { Icon } from '../../components/Icon';
import { useAuth } from '../auth/use-auth';
import { importIntakeEvents } from '../import-review/import-intake';
import { ReviewSession } from '../import-review/ImportReviewApp';
import { TransactionDetail } from '../import-review/ImportedTransactionDetail';
import { isLedgerWritable, useLedgers } from '../ledgers/use-ledgers';
import { AiDraftSection } from './AiDraftSection';
import { AssistantAttachment } from './AssistantAttachment';
import { AssistantDraftEditor } from './AssistantDraftEditor';
import { AssistantHelpList } from './AssistantHelpList';
import { AssistantImportCards } from './AssistantImportCards';
import { AssistantPendingFiles } from './AssistantPendingFiles';
import type { QueryTransactionTarget } from './AssistantQueryCard';
import { AssistantQueryEntryDetail } from './AssistantQueryEntryDetail';
import { AssistantTurnReply } from './AssistantTurnCards';
import { AssistantTypePicker } from './AssistantTypePicker';
import { VoiceGlyph } from './VoiceGlyph';
import { useAiSession } from './ai-session';
import { isDraftRetyping } from './ai-draft-item';
import { useAssistantImport } from './use-assistant-import';
import { useVoiceInput } from './use-voice-input';
import {
  AssistantMotionContext,
  assistantSnapshot,
  useAssistantLauncher,
  useAssistantMotion,
  useAssistantEntrance,
} from './assistant-motion';
import { AssistantCheck } from './AssistantCheck';
import chatStyles from './AssistantChat.module.css';
import motionStyles from './AssistantMotion.module.css';
import { AssistantThinkingIcon, AssistantTwinkle } from './AssistantTwinkle';
import styles from './AssistantPanel.module.css';

function CompletionAction({ id, children }: { id: string; children: React.ReactNode }) {
  const reveal = useAssistantEntrance<HTMLDivElement>('result-link', id);
  return <div ref={reveal}>{children}</div>;
}

type ImportScreen =
  | { kind: 'review' }
  | { kind: 'history' }
  | { kind: 'record'; batchId: string; confirmationId: string }
  | { kind: 'transaction'; id: string };

type PanelOverlay =
  | { kind: 'help'; ledgerId: string; trigger: HTMLElement | null; scroll: number }
  | {
      kind: 'queryTransaction';
      ledgerId: string;
      target: QueryTransactionTarget;
      trigger: HTMLElement | null;
      scroll: number;
    };

type ReviewScrollAnchor = { row?: string; offset: number; scroll: number };

/** 文字與附件都要結清，且至少有 1 筆寫入成功，這個對話才完成。 */
function completedConversation(
  session: ReturnType<typeof useAiSession>,
  attachment: ReturnType<typeof useAssistantImport>,
) {
  const batches = [...(attachment.workspace?.conversationBatches ?? [])];
  if (
    session.drafts.length ||
    session.isParsing ||
    session.isConfirmingAll ||
    session.busyKeys.size ||
    attachment.files.length ||
    attachment.session?.pendingFields.size ||
    attachment.session?.busy ||
    batches.some(([, batch]) => !batch.settled || batch.uncertain)
  )
    return null;
  const count = session.history.filter(({ status }) => status === 'confirmed').length;
  if (!count && !batches.some(([, batch]) => batch.posting)) return null;
  if (!batches.length) return { kind: 'text' as const, count };
  const onlyBatch = batches.length === 1 ? batches[0] : undefined;
  const confirmationId = onlyBatch?.[1].posting?.confirmationId;
  return {
    kind: 'import' as const,
    record: onlyBatch && confirmationId ? { batchId: onlyBatch[0], confirmationId } : null,
  };
}

/** 記下列相對於捲動區的位置，讓窄版與寬版可以用同一列還原。 */
function reviewScrollAnchor(
  container: HTMLElement,
  target?: HTMLElement | null,
): ReviewScrollAnchor {
  const { top, bottom } = container.getBoundingClientRect();
  const row =
    target ??
    Array.from(container.querySelectorAll<HTMLElement>('[data-review-row]')).find((element) => {
      const rect = element.getBoundingClientRect();
      return rect.bottom > top && rect.top < bottom;
    });
  return {
    row: row?.dataset.reviewRow,
    offset: (row?.getBoundingClientRect().top ?? top) - top,
    scroll: container.scrollTop,
  };
}

function restoreReviewScroll(container: HTMLElement, anchor: ReviewScrollAnchor) {
  const row = Array.from(container.querySelectorAll<HTMLElement>('[data-review-row]')).find(
    (element) => element.dataset.reviewRow === anchor.row,
  );
  container.scrollTop = row
    ? container.scrollTop +
      row.getBoundingClientRect().top -
      container.getBoundingClientRect().top -
      anchor.offset
    : anchor.scroll;
}

type AssistantProps = { ledger: LedgerSummary } & (
  | { mobile: { active: boolean; close: (showTransactions?: boolean) => void } }
  | { mobile?: undefined; activeDraftKey: string | null; onSelect: (key: string) => void }
);

const mobileExamples = [
  { text: '午餐 145 元', icon: PenLine },
  { text: '這個月花了多少？', icon: ChartNoAxesColumn },
  { text: '這個月餐飲花了多少？', icon: Utensils },
];

function AssistantFrame({
  mobile,
  expanded,
  children,
}: {
  mobile: boolean;
  expanded: boolean;
  children: React.ReactNode;
}) {
  return mobile ? (
    children
  ) : (
    <RightPanelContent layer="assistant" expanded={expanded}>
      {children}
    </RightPanelContent>
  );
}

/** 同一個對話供桌機右側欄和手機全螢幕使用。 */
export function AiAssistant(props: AssistantProps) {
  const { ledger, mobile } = props;
  const isMobile = Boolean(mobile);
  const panel = useRightPanel();
  const { token } = useAuth();
  const active = mobile ? mobile.active : panel.isAssistantOpen;
  const session = useAiSession();
  const saving = session.isConfirmingAll || session.busyKeys.size > 0;
  const { element } = usePageToolbarSlot();
  // 決策 567：檢視者與已封存帳本可開啟面板查詢，不可寫的帳本隱藏附件與記帳操作。
  const writable = isLedgerWritable(ledger);
  const hasQueryTurn = session.turns.some((turn) => turn.response.kind === 'QUERY');
  const ledgers = useLedgers(true, session.drafts.length > 0 || hasQueryTurn);
  const motion = useAssistantMotion(session.assistantMotionHistory);
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const chat = useRef<HTMLDivElement>(null);
  const welcomeHeading = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const filePicker = useRef<HTMLInputElement>(null);
  const microphone = useRef<HTMLButtonElement>(null);
  const star = useRef<HTMLButtonElement>(null);
  const launcherHandlers = useAssistantLauncher(motion, star);
  const closeButton = useRef<HTMLButtonElement>(null);
  const atBottom = useRef(true);
  // 記錄程式主動捲動後的目標位置，避免隨後的非同步 onScroll 誤判成使用者往上捲。
  const programmaticScrollTop = useRef<number | null>(null);
  function applyScrollTop(container: HTMLElement, nextScrollTop: number) {
    const previous = container.scrollTop;
    container.scrollTop = nextScrollTop;
    if (Math.abs(container.scrollTop - previous) > 0.5) {
      programmaticScrollTop.current = container.scrollTop;
    }
  }
  const returnTo = useRef<{ id: string; trigger?: HTMLElement } | null>(null);
  const voiceFocusPending = useRef(false);
  const submitFocusPending = useRef(false);
  const [typeKey, setTypeKey] = useState<string | null>(null);
  const [mobileDraftKey, setMobileDraftKey] = useState<string | null>(null);
  const [confirmedOnMobile, setConfirmedOnMobile] = useState<string | null>(null);
  const [lengthError, setLengthError] = useState<string | null>(null);
  const [typeAnnouncement, setTypeAnnouncement] = useState('');
  const [confirmReset, setConfirmReset] = useState<{ ledgerId: string; open: boolean } | null>(
    null,
  );
  const [panelOverlay, setPanelOverlay] = useState<PanelOverlay | null>(null);
  const [entryActionResults, setEntryActionResults] = useState<Record<number, boolean>>({});
  const overlayHeading = useRef<HTMLHeadingElement>(null);
  const overlayRestore = useRef<{
    trigger: HTMLElement | null;
    scroll: number;
    rowKey?: string;
  } | null>(null);
  const handledEntryActionId = useRef<number | null>(null);
  const currentOverlay = panelOverlay && panelOverlay.ledgerId === ledger.id ? panelOverlay : null;
  if (panelOverlay && panelOverlay.ledgerId !== ledger.id) {
    setPanelOverlay(null);
  }
  const picking = session.drafts.find((item) => item.key === typeKey);
  const pickingLedger =
    picking &&
    (picking.draft.ledgerId === ledger.id
      ? ledger
      : ledgers.data?.find((entry) => entry.id === picking.draft.ledgerId));
  const typeItem = (!mobile || writable) && isLedgerWritable(pickingLedger) ? picking : undefined;
  const mobileDraft =
    mobile && writable ? session.drafts.find(({ key }) => key === mobileDraftKey) : undefined;
  const mobileDraftLedger =
    mobileDraft &&
    (mobileDraft.draft.ledgerId === ledger.id
      ? ledger
      : ledgers.data?.find(({ id }) => id === mobileDraft.draft.ledgerId));
  const editingMobileDraft =
    mobileDraft && isLedgerWritable(mobileDraftLedger) ? mobileDraft : undefined;
  const attachment = useAssistantImport(ledger, active && !typeItem, !mobile);
  const importSession = attachment.session;
  const importService = importSession?.service;
  const [navigation, setNavigation] = useState<{
    service: typeof importService;
    ledgerId: string;
    fromForm?: boolean;
    screens: { screen: ImportScreen; trigger: HTMLElement | null; scroll: number }[];
  }>();
  const owner =
    navigation?.service === importService && navigation?.ledgerId === ledger.id
      ? navigation
      : undefined;
  if (owner && (!attachment.desktop || !importSession || importSession.accessLost)) {
    setNavigation(undefined);
  }
  const screens = owner?.screens ?? [];
  const screen =
    attachment.desktop && !importSession?.accessLost ? screens.at(-1)?.screen : undefined;
  const setDialogScreen = importSession?.setDialogScreen;
  const selectedBatch = importSession?.panel.batchId;
  const importHeading = useRef<HTMLHeadingElement>(null);
  const importContent = useRef<HTMLDivElement>(null);
  const [expandedFor, setExpandedFor] = useState<typeof navigation>();
  const canExpand = screen && screen.kind !== 'transaction';
  const expanded = Boolean(canExpand && expandedFor === navigation);
  const restore = useRef<{
    trigger: HTMLElement | null;
    scroll: number;
    anchor?: ReviewScrollAnchor;
  } | null>(null);
  const scrollAnchor = useRef<ReviewScrollAnchor | null>(null);
  const inspected =
    screen?.kind === 'review'
      ? importSession?.view?.rows.find(({ id }) => id === importSession.inspectedId)?.id
      : null;
  useLayoutEffect(() => {
    if (!active || !attachment.desktop || typeItem || importSession?.accessLost)
      setDialogScreen?.('hidden');
    else if (screen?.kind === 'record')
      setDialogScreen?.('record', screen.batchId, screen.confirmationId);
    else if (!screen || screen.kind === 'review')
      setDialogScreen?.(screen?.kind ?? 'conversation', selectedBatch, inspected ?? undefined);
    else setDialogScreen?.(screen.kind);
  }, [
    active,
    attachment.desktop,
    typeItem,
    importSession?.accessLost,
    screen,
    selectedBatch,
    inspected,
    setDialogScreen,
  ]);
  useLayoutEffect(() => () => setDialogScreen?.('hidden'), [setDialogScreen, importService]);
  const draftScroll = useRef(0);
  const draftAnchor = useRef<ReviewScrollAnchor | undefined>(undefined);
  const draftTrigger = useRef<HTMLElement | null>(null);
  const draftIndex = useRef(0);
  const previousInspection = useRef<typeof inspected>(null);
  const previousScreen = useRef<ImportScreen | undefined>(undefined);
  const hasAttachments = attachment.files.length > 0;
  const requestVoiceFocus = useCallback(() => {
    voiceFocusPending.current = true;
  }, []);

  const voice = useVoiceInput({
    ledgerId: ledger.id,
    isVisible: active && writable && !typeItem && !hasAttachments && !screen && !editingMobileDraft,
    canStart: active && writable && !session.isParsing && !session.text.trim() && !hasAttachments,
    getTextVersion: session.getTextVersion,
    getIdentitySnapshot: session.getIdentitySnapshot,
    isIdentityCurrent: session.isIdentityCurrent,
    setText: session.setText,
    requestInputFocus: requestVoiceFocus,
  });

  useLayoutEffect(() => {
    if (!active || typeItem || screen || currentOverlay || editingMobileDraft) return;
    const overlayBack = overlayRestore.current;
    if (overlayBack) {
      overlayRestore.current = null;
      if (chat.current) applyScrollTop(chat.current, overlayBack.scroll);
      const byRow = overlayBack.rowKey
        ? root.current?.querySelector<HTMLElement>(`[data-query-entry="${overlayBack.rowKey}"]`)
        : null;
      const trigger = overlayBack.trigger?.isConnected ? overlayBack.trigger : byRow;
      if (trigger && !trigger.matches(':disabled')) {
        trigger.focus({ preventScroll: true });
        return;
      }
    }
    const target = returnTo.current;
    returnTo.current = null;
    if (target) {
      const card = document.getElementById(target.id);
      const trigger = target.trigger?.isConnected
        ? target.trigger
        : Array.from(card?.querySelectorAll('button') ?? []).find(
            (button) =>
              button.getAttribute('aria-label') === target.trigger?.getAttribute('aria-label'),
          );
      (trigger && !trigger.matches(':disabled') ? trigger : card)?.focus();
      if (card) return;
    }
    if (isMobile) closeButton.current?.focus({ preventScroll: true });
    else if (input.current && !input.current.disabled) input.current.focus();
    else root.current?.querySelector<HTMLButtonElement>('header button:not(:disabled)')?.focus();
  }, [active, typeItem, screen, currentOverlay, editingMobileDraft, isMobile]);

  useLayoutEffect(() => {
    if (!active || !currentOverlay) return;
    overlayHeading.current?.focus({ preventScroll: true });
  }, [active, currentOverlay]);

  useLayoutEffect(() => {
    if (!active) {
      previousScreen.current = undefined;
      previousInspection.current = null;
      return;
    }
    const prior = previousInspection.current;
    const previous = restore.current;
    if (
      importSession?.busy ||
      (!previous && prior === inspected && previousScreen.current === screen)
    )
      return;
    previousScreen.current = screen;
    previousInspection.current = inspected;
    restore.current = null;
    const list = importContent.current;
    const rowDisappeared = screen?.kind === 'review' && prior && !inspected && !previous;
    if (list) list.scrollTop = previous?.scroll ?? (rowDisappeared ? draftScroll.current : 0);
    if (list && previous?.anchor) restoreReviewScroll(list, previous.anchor);
    const original = previous?.trigger;
    const returnId = original?.dataset.assistantReturn;
    const trigger = original?.isConnected
      ? original
      : returnId &&
        Array.from(
          importContent.current?.querySelectorAll<HTMLButtonElement>('[data-assistant-return]') ??
            [],
        ).find((button) => button.dataset.assistantReturn === returnId);
    if (trigger && !trigger.matches(':disabled')) trigger.focus({ preventScroll: true });
    else if (rowDisappeared) {
      const rows = list?.querySelectorAll<HTMLButtonElement>('[data-review-row] button');
      const nearest = rows?.[Math.min(draftIndex.current, rows.length - 1)];
      if (nearest) nearest.focus();
      else importHeading.current?.focus({ preventScroll: true });
    } else if (screen) importHeading.current?.focus({ preventScroll: true });
  }, [active, screen, inspected, importSession?.busy]);

  useLayoutEffect(() => {
    const anchor = scrollAnchor.current;
    const content = importContent.current;
    scrollAnchor.current = null;
    if (!content || !anchor) return;
    restoreReviewScroll(content, anchor);
  }, [expanded]);

  useLayoutEffect(() => {
    const field = input.current;
    if (!voiceFocusPending.current || !field || field.disabled) return;
    voiceFocusPending.current = false;
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
  }, [session.text, voice.status]);

  useLayoutEffect(() => {
    if (atBottom.current && chat.current) applyScrollTop(chat.current, chat.current.scrollHeight);
  }, [
    active,
    session.drafts,
    session.history,
    session.turns,
    session.isParsing,
    typeItem,
    attachment.workspace?.view,
    attachment.resumeOpen,
    attachment.workspace?.disclosureDoc,
  ]);

  useLayoutEffect(() => {
    if (session.isParsing || !submitFocusPending.current) return;
    submitFocusPending.current = false;
    // 送出時停用文字框可能讓焦點掉到 body。使用者若已移到別處，保留原焦點。
    if (!active || document.activeElement !== document.body || input.current?.disabled) return;
    const latest = session.messages.at(-1);
    const item = session.drafts.find((draft) => draft.messageId === latest?.id);
    const card =
      !session.error && atBottom.current && item ? document.getElementById(item.key) : null;
    (card ?? input.current)?.focus({ preventScroll: true });
  }, [active, session.drafts, session.error, session.isParsing, session.messages]);

  const openSource = useEffectEvent((sourceRequest: AssistantImportRecord) => {
    if (
      sourceRequest.ledgerId !== ledger.id ||
      !attachment.desktop ||
      !importSession?.accounting ||
      importSession.accessLost ||
      importSession.active.current
    )
      return false;
    const { batchId, confirmationId } = sourceRequest;
    importSession.openRecord(batchId, confirmationId);
    setTypeKey(null);
    setNavigation({
      service: importService,
      ledgerId: ledger.id,
      fromForm: panel.isOpen,
      screens: [{ screen: { kind: 'record', batchId, confirmationId }, trigger: null, scroll: 0 }],
    });
    return true;
  });
  const registerAssistantRecord = panel.registerAssistantRecord;
  useLayoutEffect(
    () => (isMobile ? undefined : registerAssistantRecord((target) => openSource(target))),
    [registerAssistantRecord, isMobile],
  );

  const { isParsing, text } = session;
  const error = lengthError ?? voice.error ?? session.error;
  const inputDisabled = isParsing || voice.isActive || hasAttachments;
  const attachDisabled =
    !writable ||
    voice.isActive ||
    saving ||
    isParsing ||
    Boolean(importSession?.busy || importSession?.dialog);
  const canAttach = writable && attachment.canOperate && !attachDisabled;
  const canReadHistory =
    attachment.desktop &&
    Boolean(importSession?.accounting) &&
    !importSession?.busy &&
    !importSession?.accessLost;
  const completed = completedConversation(session, attachment);
  const importBatches = attachment.workspace?.conversationBatches;
  const hasUnfinishedContent =
    session.drafts.length > 0 ||
    hasAttachments ||
    Boolean(importSession?.pendingFields.size) ||
    [...(importBatches?.values() ?? [])].some((batch) => !batch.settled || batch.uncertain);
  const resetNeedsConfirmation = hasUnfinishedContent || Boolean(mobile && text.trim());
  const hasConversation =
    session.messages.length > 0 ||
    session.turns.length > 0 ||
    session.isParsing ||
    Boolean(
      importBatches?.size || attachment.workspace?.view || attachment.workspace?.sentNames.length,
    );
  const resetDisabled =
    (!hasConversation && !resetNeedsConfirmation) ||
    saving ||
    isParsing ||
    session.drafts.some(isDraftRetyping) ||
    Boolean(importSession?.busy);
  const status = { idle: '', preparing: '準備中…', listening: '聆聽中…', recognizing: '辨識中…' }[
    voice.status
  ];
  const importOpen = attachment.canOperate && !importSession?.importClosed;

  useLayoutEffect(() => {
    if (!active || screen || currentOverlay || typeItem) return;
    const latestTurn = session.turns.at(-1);
    if (
      !latestTurn ||
      latestTurn.response.kind !== 'ENTRY_ACTION' ||
      handledEntryActionId.current === latestTurn.id
    ) {
      return;
    }
    handledEntryActionId.current = latestTurn.id;
    const container = root.current;
    const action = latestTurn.response.action;
    let target: HTMLElement | null = null;
    if (container) {
      const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).filter(
        (button) => !button.disabled && button.closest('[hidden]') === null,
      );
      if (action === 'CONFIRM') {
        target =
          buttons.find((button) => button.textContent?.trim() === '全部確認') ??
          buttons.find((button) => button.getAttribute('aria-label')?.startsWith('確認入帳：')) ??
          null;
      } else if (action === 'UNDO') {
        target =
          buttons.find((button) => button.textContent?.trim() === '預覽撤銷') ??
          buttons.find((button) => button.textContent?.trim() === '匯入紀錄') ??
          null;
      } else if (action === 'DELETE') {
        target =
          buttons.find((button) => button.getAttribute('aria-label')?.startsWith('移除草稿：')) ??
          null;
      }
    }
    const found = target !== null;
    setEntryActionResults((current) => ({ ...current, [latestTurn.id]: found }));
    if (target) {
      target.scrollIntoView?.({ block: 'nearest' });
      target.focus({ preventScroll: true });
    }
  }, [active, screen, currentOverlay, typeItem, session.turns]);
  if (confirmReset && (!active || confirmReset.ledgerId !== ledger.id)) setConfirmReset(null);
  else if (confirmReset?.open && !resetNeedsConfirmation)
    setConfirmReset({ ledgerId: ledger.id, open: false });
  const resetAutoClosed = confirmReset?.open === false;
  useLayoutEffect(() => {
    if (!resetAutoClosed) return;
    // 詢問已卸載。主動取消或放棄時，由原本的關閉流程處理焦點。
    const target = input.current && !input.current.disabled ? input.current : closeButton.current;
    if (target && !target.disabled) target.focus();
  }, [resetAutoClosed]);
  const welcome = !hasConversation && !attachment.resumeOpen;
  const resumeCount = attachment.canOperate ? (attachment.workspace?.resumable.length ?? 0) : 0;
  const count = session.drafts.length;
  const { conversationNumber } = session;
  const resetPicture = useRef<ReturnType<typeof assistantSnapshot>>(undefined);
  const stopClosing = useRef<(() => void) | undefined>(undefined);
  const motionCanImport = !importSession?.accessLost && !importSession?.importClosed;
  const { consumeAssistantOpening, isFormVisible } = panel;

  useLayoutEffect(
    () => () => {
      resetPicture.current?.node.remove();
      resetPicture.current = undefined;
      motion.stopAll();
    },
    [ledger.id, ledger.role, writable, token, motionCanImport, attachment.desktop, motion],
  );

  useLayoutEffect(() => {
    if (active || isFormVisible) stopClosing.current?.();
  }, [active, isFormVisible]);

  useLayoutEffect(() => {
    const element = root.current;
    if (!active || !element || !consumeAssistantOpening()) return;
    const dialogue = element.querySelector('[data-assistant-part="chat"]:not([hidden])');
    const composer = element.querySelector('[data-assistant-part="input"]:not([hidden])');
    const glyph = star.current?.querySelector('[data-assistant-glyph]');
    const animations = [
      motion.interact(element, 'open'),
      dialogue ? motion.interact(dialogue, 'chat') : undefined,
      composer ? motion.interact(composer, 'input') : undefined,
      glyph ? motion.interact(glyph, 'opened') : undefined,
    ];
    return () => {
      for (const stop of animations) stop?.();
    };
  }, [active, consumeAssistantOpening, motion]);

  useLayoutEffect(() => {
    const picture = resetPicture.current;
    const greeting = welcomeHeading.current;
    if (!picture || !active || !welcome || !greeting || screen || typeItem) return;
    picture.mount();
    const stopOld = motion.interact(picture.node, 'reset-out', () => {
      picture.node.remove();
      if (resetPicture.current === picture) resetPicture.current = undefined;
    });
    const stopGreeting = motion.interact(greeting, 'reset-in');
    return () => {
      stopOld?.();
      stopGreeting?.();
      picture.node.remove();
    };
  }, [active, welcome, screen, typeItem, conversationNumber, motion]);

  function clearConversation() {
    voice.cancel();
    voice.clearError();
    session.resetConversation();
    attachment.resetConversation();
    setConfirmReset(null);
    setPanelOverlay(null);
    setEntryActionResults({});
    setNavigation(undefined);
    setExpandedFor(undefined);
    setTypeKey(null);
    setMobileDraftKey(null);
    setConfirmedOnMobile(null);
    setLengthError(null);
    setTypeAnnouncement('');
    returnTo.current = null;
    overlayRestore.current = null;
    handledEntryActionId.current = null;
    submitFocusPending.current = false;
    atBottom.current = true;
    programmaticScrollTop.current = null;
  }

  const scrollQueryTurnIntoView = useEffectEvent((turnId: number) => {
    const container = chat.current;
    if (!active || screen || currentOverlay || typeItem || !atBottom.current || !container) return;
    const latestTurnId = session.turns.at(-1)?.id ?? -1;
    const latestMessageId = session.messages.at(-1)?.id ?? -1;
    if (turnId < latestTurnId || turnId < latestMessageId) return;
    const turnEl = container.querySelector<HTMLElement>(`[data-turn-id="${turnId}"]`);
    if (!turnEl) return;
    const chatRect = container.getBoundingClientRect();
    const turnRect = turnEl.getBoundingClientRect();
    if (turnRect.height <= chatRect.height) {
      if (turnRect.bottom > chatRect.bottom) {
        applyScrollTop(container, container.scrollTop + turnRect.bottom - chatRect.bottom);
      }
      return;
    }
    // 卡片超過對話區高度時從使用者句子開始顯示，若金額仍被切到再微調到金額完整可見。
    applyScrollTop(container, container.scrollTop + turnRect.top - chatRect.top);
    const amountEl = turnEl.querySelector<HTMLElement>('[data-testid^="query-primary-"]');
    if (!amountEl) return;
    const updatedChatRect = container.getBoundingClientRect();
    const amountRect = amountEl.getBoundingClientRect();
    if (amountRect.bottom > updatedChatRect.bottom) {
      applyScrollTop(
        container,
        container.scrollTop + amountRect.bottom - updatedChatRect.bottom + 8,
      );
    }
  });
  const [settledQueryTurn, setSettledQueryTurn] = useState<{ turnId: number; seq: number } | null>(
    null,
  );
  const settledQuerySeq = useRef(0);
  const handleQuerySettled = useCallback((turnId: number) => {
    settledQuerySeq.current += 1;
    setSettledQueryTurn({ turnId, seq: settledQuerySeq.current });
  }, []);
  useLayoutEffect(() => {
    if (!settledQueryTurn) return;
    scrollQueryTurnIntoView(settledQueryTurn.turnId);
  }, [settledQueryTurn]);

  function openHelp() {
    const trigger = document.activeElement;
    setPanelOverlay({
      kind: 'help',
      ledgerId: ledger.id,
      trigger: trigger instanceof HTMLElement ? trigger : null,
      scroll: chat.current?.scrollTop ?? 0,
    });
  }

  function openQueryTransaction(target: QueryTransactionTarget, trigger: HTMLElement | null) {
    setPanelOverlay({
      kind: 'queryTransaction',
      ledgerId: ledger.id,
      target,
      trigger,
      scroll: chat.current?.scrollTop ?? 0,
    });
  }

  function closeOverlay() {
    if (!currentOverlay) return;
    overlayRestore.current = {
      trigger: currentOverlay.trigger,
      scroll: currentOverlay.scroll,
      rowKey: currentOverlay.kind === 'queryTransaction' ? currentOverlay.target.rowKey : undefined,
    };
    setPanelOverlay(null);
  }

  function handlePanelAction(target: 'input' | 'file' | 'history' | 'help') {
    if (target === 'help') {
      openHelp();
      return;
    }
    if (currentOverlay) setPanelOverlay(null);
    if (target === 'input') {
      if (writable) window.setTimeout(() => input.current?.focus(), 0);
      return;
    }
    if (target === 'file') {
      if (canAttach) filePicker.current?.click();
      return;
    }
    if (target === 'history') {
      showHistory();
    }
  }

  function resetToWelcome() {
    resetPicture.current?.node.remove();
    resetPicture.current = assistantSnapshot(chat.current);
    clearConversation();
  }

  function requestNewConversation() {
    if (resetDisabled || session.hasPendingWrite() || importSession?.active.current) return;
    if (resetNeedsConfirmation) setConfirmReset({ ledgerId: ledger.id, open: true });
    else {
      resetToWelcome();
      input.current?.focus();
    }
  }

  function addFiles(files: File[]) {
    if (!writable) return;
    attachment.add(files, attachDisabled, () => {
      if (completed || (!hasUnfinishedContent && hasConversation)) resetToWelcome();
    });
  }

  function attachmentEvents() {
    return importIntakeEvents(
      active && writable && attachment.desktop && !typeItem && !screen && !currentOverlay
        ? addFiles
        : undefined,
      false,
    );
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (hasAttachments) {
      if (attachment.canOperate && !attachDisabled) {
        atBottom.current = true;
        attachment.workspace?.submitFiles();
      }
      return;
    }
    if (inputDisabled || !text.trim()) return;
    if ([...text.trim()].length > AI_TEXT_MAX_LENGTH) {
      setLengthError('請精簡至 200 字內。');
      return;
    }
    if (completed) clearConversation();
    // 送出新句子代表使用者要看新內容，恢復跟隨；若等待中再往上捲，仍由 onScroll 解除。
    atBottom.current = true;
    setLengthError(null);
    setTypeAnnouncement('');
    voice.clearError();
    submitFocusPending.current = true;
    void session.sendTurn(text, ledger.id, {
      canStartNewConversation: !hasUnfinishedContent,
      ...(mobile && !writable ? { queryOnlyLedger: ledger } : {}),
    });
  }

  function rememberCard(key: string) {
    const target = document.activeElement;
    returnTo.current = { id: key, trigger: target instanceof HTMLElement ? target : undefined };
  }

  function close() {
    if (!panel.canSwitchForm() || importSession?.active.current) return;
    if (mobile) {
      if (completed) clearConversation();
      else voice.cancel();
      mobile.close();
      return;
    }
    resetPicture.current?.node.remove();
    if (!panel.isOpen) {
      const picture = assistantSnapshot(root.current);
      if (picture) {
        picture.mount();
        const stopParts: (() => void)[] = [];
        stopClosing.current = motion.interact(picture.node, 'close', () => {
          for (const stop of stopParts) stop?.();
          picture.node.remove();
          stopClosing.current = undefined;
        });
        if (stopClosing.current) {
          for (const part of picture.node.querySelectorAll('[data-assistant-part]')) {
            const stop = motion.interact(part, 'close-content');
            if (stop) stopParts.push(stop);
          }
        }
      }
    }
    if (completed) clearConversation();
    else {
      voice.cancel();
      attachment.closeResume();
      setTypeKey(null);
    }
    panel.closeAssistant({ animateWidth: true });
    star.current?.focus();
  }

  function showImport(next: ImportScreen) {
    const trigger = document.activeElement;
    voice.cancel();
    setNavigation({
      service: importService,
      ledgerId: ledger.id,
      fromForm: owner?.fromForm,
      screens: [
        ...screens,
        {
          screen: next,
          trigger: trigger instanceof HTMLElement ? trigger : null,
          scroll: importContent.current?.scrollTop ?? 0,
        },
      ],
    });
  }

  function toggleExpanded() {
    const content = importContent.current;
    if (content && !inspected) scrollAnchor.current = reviewScrollAnchor(content);
    setExpandedFor(expanded ? undefined : navigation);
  }

  function showHistory() {
    if (!importSession?.accounting || importSession.active.current || !panel.canSwitchForm())
      return;
    importSession.loadHistory(1);
    showImport({ kind: 'history' });
  }

  function showRecord(batchId: string, confirmationId: string) {
    if (!importSession || importSession.active.current) return;
    importSession.openRecord(batchId, confirmationId);
    if (
      screen?.kind !== 'record' ||
      screen.batchId !== batchId ||
      screen.confirmationId !== confirmationId
    )
      showImport({ kind: 'record', batchId, confirmationId });
  }

  function showReview(batchId: string, skipped = false) {
    const actions = importSession?.panel;
    const accepted = skipped
      ? actions?.resumePanel(batchId, true)
      : actions?.prepareReview(batchId);
    if (!accepted) return;
    importSession?.setInspectedId(null);
    showImport({ kind: 'review' });
  }

  function backFromImport() {
    if (importSession?.active.current) return;
    if (inspected) {
      restore.current = {
        trigger: draftTrigger.current,
        scroll: draftScroll.current,
        anchor: draftAnchor.current,
      };
      importSession?.setInspectedId(null);
      return;
    }
    const current = screens.at(-1);
    if (!current) return;
    restore.current = current;
    const earlier = screens.slice(0, -1);
    setNavigation(owner && { ...owner, screens: earlier });
    const previous = earlier.at(-1)?.screen;
    if (!importSession) return;
    if (
      previous?.kind === 'record' &&
      (importSession.staleRecord ||
        importSession.record?.batchId !== previous.batchId ||
        importSession.record.data.id !== previous.confirmationId)
    )
      importSession.openRecord(previous.batchId, previous.confirmationId);
    if (previous?.kind === 'review' && selectedBatch)
      importSession.panel.prepareReview(selectedBatch);
    if (previous?.kind === 'history' && importSession.staleHistory)
      importSession.loadHistory(importSession.historyPage);
    if (!earlier.length && owner?.fromForm) panel.resumeForm();
  }

  const screenTitle =
    screen?.kind === 'review'
      ? inspected || importSession?.view?.batchTotals.drafts === 1
        ? '單筆核對'
        : '核對清單'
      : screen?.kind === 'transaction'
        ? '入帳交易'
        : screen?.kind === 'record'
          ? '單批紀錄'
          : '匯入紀錄';

  function accessLabel() {
    if (!active && count > 0) return `AI 記帳，${count} 筆草稿`;
    return 'AI 記帳';
  }
  const draftNotice = count > 0 ? `有 ${count} 筆草稿待核對` : '';

  const closeAfterConfirmation = useEffectEvent(() => {
    if (!mobile || !active || completed?.kind !== 'text' || completed.count !== 1 || text.trim())
      return;
    const posted = session.history.find(({ key }) => key === confirmedOnMobile);
    const source = session.messages.find(({ id }) => id === posted?.messageId);
    if (!source || source.originalAmounts.length !== 1 || session.messages.length !== 1) return;
    clearConversation();
    mobile.close(true);
  });
  useLayoutEffect(() => {
    if (!confirmedOnMobile) return;
    const frame = requestAnimationFrame(() => closeAfterConfirmation());
    return () => cancelAnimationFrame(frame);
  }, [confirmedOnMobile]);

  const launcher =
    !mobile &&
    element &&
    createPortal(
      <button
        ref={star}
        className={`${styles.launcher} ${motionStyles.launcher}`}
        type="button"
        aria-label={accessLabel()}
        aria-expanded={active}
        aria-controls={id}
        aria-disabled={saving || undefined}
        data-error={Boolean(error)}
        {...launcherHandlers}
        onClick={() => {
          if (active) close();
          else panel.openAssistant();
        }}
      >
        <span data-assistant-shade className={motionStyles.shade} aria-hidden="true" />
        <span data-assistant-glyph className={motionStyles.glyph}>
          <Icon name="assistant" size={21}>
            {active && <AssistantTwinkle />}
          </Icon>
        </span>
        {!active && (error || count > 0) && (
          <span
            className={styles.launcherBadge}
            data-error={error ? '' : undefined}
            aria-hidden="true"
          >
            {count || '!'}
          </span>
        )}
      </button>,
      element,
    );
  const announcement = (
    <span className={styles.visuallyHidden} role="status" aria-live="polite">
      {error
        ? [error, draftNotice].filter(Boolean).join(' ')
        : status || (isParsing ? '處理中' : typeAnnouncement || draftNotice)}
    </span>
  );
  return (
    <AssistantMotionContext.Provider
      value={{ registry: motion, visible: active && !screen && !typeItem && !editingMobileDraft }}
    >
      {launcher}
      {!mobile && announcement}
      <AssistantFrame mobile={isMobile} expanded={expanded}>
        <div
          className={mobile ? `${styles.panel} ${styles.mobile}` : styles.panel}
          ref={root}
          id={id}
          role={mobile ? undefined : 'region'}
          aria-label={mobile ? undefined : 'AI 記帳助手'}
          inert={mobile ? !active : undefined}
          onDrop={(event) => attachmentEvents().onDrop?.(event)}
          onDragOver={(event) => attachmentEvents().onDragOver?.(event)}
          onPaste={(event) => {
            const target = event.target;
            if (
              target instanceof HTMLElement &&
              event.currentTarget.contains(target) &&
              (target === input.current ||
                !target.closest(
                  'input,textarea,select,[contenteditable="true"],dialog,[role="dialog"]',
                ))
            )
              attachmentEvents().onPaste(event);
          }}
          onKeyDownCapture={(event) => {
            if (event.key !== 'Escape' || event.defaultPrevented || !voice.isActive) return;
            // 保留預覽視窗的焦點。下一次按 Esc 才關閉視窗。
            event.preventDefault();
            event.stopPropagation();
            voice.cancel();
            if (!(
              event.target instanceof HTMLElement &&
              event.target.closest('dialog:not([data-mobile-assistant])')
            )) {
              microphone.current?.focus();
            }
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.defaultPrevented) return;
            if (typeItem) {
              event.preventDefault();
              setTypeKey(null);
            } else if (currentOverlay) {
              event.preventDefault();
              closeOverlay();
            } else if (
              mobile &&
              event.target instanceof HTMLElement &&
              event.target.closest('dialog') === root.current?.closest('dialog')
            ) {
              event.preventDefault();
              close();
            }
          }}
          onClick={
            mobile
              ? (event) => {
                  if (
                    event.button ||
                    event.altKey ||
                    event.ctrlKey ||
                    event.metaKey ||
                    event.shiftKey
                  )
                    return;
                  if (event.target instanceof Element && event.target.closest('a[href]')) close();
                }
              : undefined
          }
        >
          {mobile && announcement}
          {editingMobileDraft && mobileDraftLedger && (
            <AssistantDraftEditor
              key={editingMobileDraft.key}
              item={editingMobileDraft}
              ledger={mobileDraftLedger}
              onBack={() => setMobileDraftKey(null)}
              onUpdate={(draft, note) =>
                session.updateReviewedDraft(editingMobileDraft.key, draft, note)
              }
            />
          )}
          {typeItem ? (
            <AssistantTypePicker
              key={typeItem.key}
              item={typeItem}
              sentence={
                session.messages.find((message) => message.id === typeItem.messageId)?.text ?? ''
              }
              onBack={() => setTypeKey(null)}
              onRebuild={(type) => {
                setTypeAnnouncement('');
                setTypeKey(null);
                void session.retypeDraft(typeItem.key, type).then((key) => {
                  if (key) setTypeAnnouncement('已重新檢整，請核對新草稿。');
                });
              }}
            />
          ) : (
            <>
              <header
                className={styles.header}
                hidden={Boolean(screen || currentOverlay || editingMobileDraft)}
              >
                {mobile && (
                  <button
                    type="button"
                    className={styles.square}
                    aria-label="收起對話"
                    data-mobile-collapse=""
                    ref={closeButton}
                    disabled={saving}
                    onClick={close}
                  >
                    <ChevronDown size={22} aria-hidden="true" />
                  </button>
                )}
                <div className={styles.row}>
                  {mobile ? (
                    <div className={styles.mobileTitle}>
                      <h2>AI 記帳助手</h2>
                      <strong title={ledger.name}>{ledger.name}</strong>
                    </div>
                  ) : (
                    <>
                      <Icon name="assistant" size={24} className={styles.bot} />
                      <h2>AI 記帳助手</h2>
                    </>
                  )}
                </div>
                <div className={styles.row}>
                  {mobile && (
                    <button
                      type="button"
                      className={styles.square}
                      aria-label="可以做什麼"
                      onClick={openHelp}
                    >
                      <CircleHelp size={21} aria-hidden="true" />
                    </button>
                  )}
                  {!mobile && (
                    <button
                      type="button"
                      className={styles.history}
                      onClick={showHistory}
                      disabled={!canReadHistory}
                    >
                      匯入紀錄
                    </button>
                  )}
                  <button
                    type="button"
                    className={styles.square}
                    aria-label="新對話"
                    title="新對話"
                    onClick={requestNewConversation}
                    disabled={resetDisabled}
                  >
                    <SquarePen size={18} aria-hidden="true" />
                  </button>
                  {!mobile && (
                    <button
                      type="button"
                      className={styles.square}
                      aria-label="關閉助手"
                      ref={closeButton}
                      disabled={saving}
                      onClick={close}
                    >
                      <X size={18} />
                    </button>
                  )}
                </div>
              </header>
              {!mobile && (
                <div
                  className={`${styles.scope} ${styles.spread}`}
                  hidden={Boolean(screen || currentOverlay)}
                >
                  <div className={styles.row}>
                    <BookOpen size={18} aria-hidden="true" />
                    <strong>{ledger.name}</strong>
                  </div>
                  <div className={styles.scopeActions}>
                    {resumeCount > 0 && (
                      <Button
                        type="button"
                        variant="secondary"
                        aria-expanded={attachment.resumeOpen}
                        onClick={attachment.toggleResume}
                      >
                        <Clock3 size={16} aria-hidden="true" /> 續辦 {resumeCount} 批
                      </Button>
                    )}
                    {panel.isOpen && (
                      <Button
                        type="button"
                        variant="secondary"
                        disabled={saving}
                        onClick={panel.resumeForm}
                      >
                        回到編輯
                      </Button>
                    )}
                  </div>
                </div>
              )}
              <div
                ref={chat}
                hidden={Boolean(screen || currentOverlay || editingMobileDraft)}
                className={styles.chat}
                data-assistant-part="chat"
                aria-label="記帳對話"
                onScroll={(event) => {
                  const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
                  if (programmaticScrollTop.current !== null) {
                    const expected = programmaticScrollTop.current;
                    programmaticScrollTop.current = null;
                    if (Math.abs(scrollTop - expected) <= 2) return;
                  }
                  atBottom.current = scrollHeight - scrollTop - clientHeight < 48;
                }}
              >
                {welcome && (
                  <div className={styles.welcome} ref={welcomeHeading}>
                    {mobile ? (
                      <span className={styles.mobileEmblem}>
                        <Icon name="assistant" size={32} />
                      </span>
                    ) : (
                      <Icon name="assistant" size={38} className={styles.bot} />
                    )}
                    <h3>{writable ? '你好，今天想記下什麼？' : '你好，想查什麼？'}</h3>
                    {mobile && (
                      <div className={styles.mobileExamples}>
                        {mobileExamples
                          .slice(writable ? 0 : 1)
                          .map(({ text: example, icon: ExampleIcon }) => (
                            <Button
                              key={example}
                              type="button"
                              variant="secondary"
                              disabled={inputDisabled}
                              onClick={() => {
                                session.setText(example);
                                setLengthError(null);
                                voice.clearError();
                                input.current?.focus({ preventScroll: true });
                              }}
                            >
                              <ExampleIcon size={20} aria-hidden="true" />
                              {example}
                            </Button>
                          ))}
                      </div>
                    )}
                  </div>
                )}
                <AiDraftSection
                  currentLedgerId={ledger.id}
                  activeDraftKey={mobile ? (editingMobileDraft?.key ?? null) : props.activeDraftKey}
                  queryOnly={isMobile && !writable}
                  onConfirmed={mobile ? setConfirmedOnMobile : undefined}
                  onSelect={(key) => {
                    rememberCard(key);
                    if (mobile) setMobileDraftKey(key);
                    else props.onSelect(key);
                  }}
                  onSwitch={(item) => {
                    rememberCard(item.key);
                    setTypeKey(item.key);
                  }}
                  onFillRetyped={() => setTypeAnnouncement('已重新檢整，請核對新草稿。')}
                  extraTurns={session.turns.map((turn) => ({
                    id: turn.id,
                    text: turn.text,
                    render: () => (
                      <AssistantTurnReply
                        turn={turn}
                        ledgers={ledgers.data ?? [ledger]}
                        writable={writable}
                        canAttach={canAttach}
                        canReadHistory={canReadHistory}
                        mobile={isMobile}
                        entryActionResult={entryActionResults[turn.id]}
                        onQueryChange={session.updateTurnQuery}
                        onOpenTransaction={openQueryTransaction}
                        onQuerySettled={handleQuerySettled}
                        onPanelAction={handlePanelAction}
                      />
                    ),
                  }))}
                />
                {active && !screen && !currentOverlay && attachment.desktop && importSession && (
                  <AssistantImportCards
                    key={ledger.id}
                    ledgerName={ledger.name}
                    session={importSession}
                    enabled={attachment.canOperate}
                    showResume={attachment.resumeOpen}
                    onResume={attachment.closeResume}
                    onReview={showReview}
                  />
                )}
                {active && isParsing && (
                  <div className={styles.assist}>
                    <AssistantThinkingIcon size={21} className={styles.bot} />
                    <div className={styles.messageBody}>
                      <div className={`${styles.card} ${chatStyles.waitingRow}`}>
                        <span>處理中</span>
                        <Button type="button" variant="secondary" onClick={session.cancelTurn}>
                          取消
                        </Button>
                      </div>
                    </div>
                  </div>
                )}
                {completed && (
                  <section
                    className={`${styles.card} ${styles.completion}`}
                    aria-label="對話入帳結果"
                  >
                    <AssistantCheck id={`result-check:${conversationNumber}`} full />
                    <div>
                      <p>
                        {completed.kind === 'text' ? `已入帳 ${completed.count} 筆` : '已處理完成'}
                      </p>
                      <CompletionAction id={`result-action:${conversationNumber}`}>
                        {completed.kind === 'import' ? (
                          <Button
                            type="button"
                            variant="secondary"
                            onClick={() => {
                              const record = completed.record;
                              if (record) showRecord(record.batchId, record.confirmationId);
                              else showHistory();
                            }}
                          >
                            查看紀錄
                          </Button>
                        ) : (
                          <Link to="/transactions">查看紀錄</Link>
                        )}
                      </CompletionAction>
                    </div>
                  </section>
                )}
              </div>
              <div
                className={styles.bottom}
                hidden={Boolean(screen || currentOverlay || editingMobileDraft)}
                data-assistant-part="input"
              >
                {welcome && !mobile && (
                  <div className={styles.quickActions}>
                    {writable && (
                      <>
                        <Button
                          type="button"
                          variant="secondary"
                          disabled={inputDisabled}
                          onClick={() => input.current?.focus()}
                        >
                          <PenLine size={16} aria-hidden="true" /> 記一筆
                        </Button>
                        <Button
                          type="button"
                          variant="secondary"
                          disabled={!canAttach}
                          onClick={() => filePicker.current?.click()}
                        >
                          <Paperclip size={16} aria-hidden="true" /> 上傳收據或帳單
                        </Button>
                      </>
                    )}
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={!canReadHistory}
                      onClick={showHistory}
                    >
                      <History size={16} aria-hidden="true" /> 查看匯入紀錄
                    </Button>
                  </div>
                )}
                <form
                  className={styles.composer}
                  aria-busy={
                    isParsing || voice.isActive || Boolean(importSession?.busy && hasAttachments)
                  }
                  onSubmit={submit}
                >
                  {hasAttachments && (
                    <>
                      {active && !screen && (
                        <AssistantPendingFiles
                          key={ledger.id}
                          files={attachment.files}
                          busy={Boolean(importSession?.busy)}
                          onRemove={(index) =>
                            attachment.workspace?.setFiles((files) =>
                              files.filter((_, position) => position !== index),
                            )
                          }
                        />
                      )}
                      <p className={styles.notice}>
                        磁碟損壞可能使未確認進度遺失。請保留原始文件。
                      </p>
                    </>
                  )}
                  <textarea
                    ref={input}
                    rows={mobile ? 1 : 2}
                    maxLength={AI_TEXT_MAX_LENGTH}
                    aria-label={writable ? '記帳或查詢' : '查詢帳本'}
                    placeholder={writable ? '記一筆，或問這個月花多少' : '問這個月花多少'}
                    disabled={inputDisabled}
                    value={text}
                    onChange={(event) => {
                      setLengthError(null);
                      voice.clearError();
                      session.setText(event.target.value);
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing)
                        return;
                      event.preventDefault();
                      event.currentTarget.form?.requestSubmit();
                    }}
                  />
                  <div className={styles.spread}>
                    {!mobile && (
                      <div className={chatStyles.composerTools}>
                        {writable && active && attachment.desktop && (
                          <AssistantAttachment
                            key={ledger.id}
                            enabled={canAttach}
                            label={attachment.label}
                            input={filePicker}
                            onFiles={addFiles}
                          />
                        )}
                        <button type="button" className={chatStyles.helpTrigger} onClick={openHelp}>
                          可以做什麼
                        </button>
                      </div>
                    )}
                    <div className={styles.row}>
                      {writable && voice.isSupported && (
                        <button
                          type="button"
                          ref={microphone}
                          className={styles.square}
                          aria-label={voice.isActive ? '取消語音' : '開始語音記帳'}
                          data-voice-state={voice.status}
                          data-voice-look={
                            voice.status === 'idle'
                              ? 'idle'
                              : voice.status === 'listening'
                                ? 'recording'
                                : 'waiting'
                          }
                          disabled={
                            !writable ||
                            hasAttachments ||
                            ((isParsing || Boolean(text.trim())) && !voice.isActive)
                          }
                          onClick={voice.toggle}
                        >
                          <VoiceGlyph
                            target={
                              voice.status === 'idle'
                                ? 'idle'
                                : voice.status === 'listening'
                                  ? 'recording'
                                  : 'waiting'
                            }
                            active={voice.isActive}
                          />
                        </button>
                      )}
                      <button
                        type="submit"
                        className={styles.send}
                        aria-label={isParsing ? '處理中…' : '送出'}
                        disabled={
                          hasAttachments
                            ? !attachment.canOperate ||
                              attachDisabled ||
                              attachment.workspace?.panelBlocked
                            : inputDisabled || !text.trim()
                        }
                      >
                        <ArrowUp size={17} />
                      </button>
                    </div>
                  </div>
                </form>
                {(attachment.message || importSession?.error) && writable && attachment.desktop && (
                  <p className={styles.notice} role="status" aria-live="polite">
                    {importSession?.error || attachment.message}
                  </p>
                )}
                {attachment.retry && writable && attachment.desktop && (
                  <Button type="button" variant="secondary" onClick={attachment.retry}>
                    重試
                  </Button>
                )}
                {(error || status) && (
                  <p className={styles.notice} data-error={error ? '' : undefined}>
                    {error ?? status}
                  </p>
                )}
              </div>
              {currentOverlay && (
                <>
                  <header className={styles.header}>
                    <div className={styles.row}>
                      <button
                        type="button"
                        className={styles.square}
                        aria-label="返回"
                        onClick={closeOverlay}
                      >
                        <ChevronLeft size={20} aria-hidden="true" />
                      </button>
                      <h2 tabIndex={-1} ref={overlayHeading}>
                        {currentOverlay.kind === 'help' ? '可以做什麼' : '交易明細'}
                      </h2>
                    </div>
                    <div className={styles.row}>
                      <button
                        type="button"
                        className={styles.square}
                        aria-label={mobile ? '收起對話' : '關閉助手'}
                        disabled={saving}
                        onClick={close}
                      >
                        <X size={18} />
                      </button>
                    </div>
                  </header>
                  <div className={styles.importContent} data-assistant-part="chat">
                    {currentOverlay.kind === 'help' ? (
                      <AssistantHelpList
                        importOpen={importOpen}
                        writable={writable}
                        canAttach={canAttach}
                        canReadHistory={canReadHistory}
                        mobile={isMobile}
                        onPanelAction={handlePanelAction}
                      />
                    ) : (
                      <AssistantQueryEntryDetail
                        currency={
                          ledgers.data?.find((entry) => entry.id === currentOverlay.target.ledgerId)
                            ?.currency ?? ledger.currency
                        }
                        target={currentOverlay.target}
                      />
                    )}
                  </div>
                </>
              )}
              {screen && (
                <>
                  <header className={styles.header}>
                    <div className={styles.row}>
                      <button
                        type="button"
                        className={styles.square}
                        aria-label="返回"
                        disabled={importSession?.busy}
                        onClick={backFromImport}
                      >
                        <ChevronLeft size={20} aria-hidden="true" />
                      </button>
                      <h2 tabIndex={-1} ref={importHeading}>
                        {screenTitle}
                      </h2>
                    </div>
                    <div className={styles.row}>
                      {canExpand && (
                        <Button
                          type="button"
                          variant="secondary"
                          aria-expanded={expanded}
                          onClick={toggleExpanded}
                        >
                          {expanded ? '收合' : '展開'}
                        </Button>
                      )}
                      {panel.isOpen && (
                        <Button
                          type="button"
                          variant="secondary"
                          disabled={saving || importSession?.busy}
                          onClick={panel.resumeForm}
                        >
                          回到編輯
                        </Button>
                      )}
                      <button
                        type="button"
                        className={styles.square}
                        aria-label="關閉助手"
                        disabled={saving || importSession?.busy}
                        onClick={close}
                      >
                        <X size={18} />
                      </button>
                    </div>
                  </header>
                  <div
                    ref={importContent}
                    className={styles.importContent}
                    data-assistant-part="chat"
                  >
                    {screen.kind === 'transaction' ? (
                      <TransactionDetail
                        key={screen.id}
                        ledger={ledger}
                        transactionId={screen.id}
                        onRecord={showRecord}
                        onAccessError={importSession?.loseAccess}
                      />
                    ) : (
                      importSession?.accounting && (
                        <ReviewSession
                          panelScreen={screen.kind}
                          recordTarget={screen.kind === 'record' ? screen : undefined}
                          expanded={expanded}
                          ledgerName={ledger.name}
                          onInspect={() => {
                            draftScroll.current = importContent.current?.scrollTop ?? 0;
                            const trigger = document.activeElement;
                            draftTrigger.current = trigger instanceof HTMLElement ? trigger : null;
                            const container = importContent.current;
                            draftAnchor.current = container
                              ? reviewScrollAnchor(
                                  container,
                                  trigger?.closest<HTMLElement>('[data-review-row]'),
                                )
                              : undefined;
                            const buttons = Array.from(
                              importContent.current?.querySelectorAll('[data-review-row] button') ??
                                [],
                            );
                            draftIndex.current = trigger
                              ? Math.max(0, buttons.indexOf(trigger))
                              : 0;
                          }}
                          onRecord={showRecord}
                          onResumeSkipped={(batchId) => showReview(batchId, true)}
                          onDocument={(doc) => {
                            setDialogScreen?.('conversation', selectedBatch);
                            setNavigation(undefined);
                            if (doc.state === 'columns')
                              importSession.columns(doc, undefined, undefined, true);
                            else importSession.preview(doc, 1, undefined, true);
                          }}
                          onRetryRecord={
                            screen.kind === 'record'
                              ? () => showRecord(screen.batchId, screen.confirmationId)
                              : undefined
                          }
                          onTransaction={(id) => showImport({ kind: 'transaction', id })}
                        />
                      )
                    )}
                  </div>
                </>
              )}
            </>
          )}
          <ConfirmDialog
            open={confirmReset?.open === true}
            title="放棄未完成的內容？"
            confirmLabel="放棄"
            cancelLabel="繼續編輯"
            isPending={resetDisabled}
            onConfirm={() => {
              if (resetDisabled || session.hasPendingWrite() || importSession?.active.current)
                return;
              if (mobile) session.clearInput();
              resetToWelcome();
            }}
            onCancel={() => setConfirmReset(null)}
          />
        </div>
      </AssistantFrame>
    </AssistantMotionContext.Provider>
  );
}
