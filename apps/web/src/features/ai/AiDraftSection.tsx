import type { ReactNode } from 'react';
import { useRightPanel } from '../../app/right-panel-context';
import { useLedgers } from '../ledgers/use-ledgers';
import { AiDraftList, type AssistantExtraTurn } from './AiDraftList';
import { useAiSession } from './ai-session';
import { canConfirmDraft, draftLedgerBlockReason, type AiDraftItem } from './ai-draft-item';
import { AssistantDraftNotices } from './AssistantTurnCards';

interface AiDraftSectionProps {
  currentLedgerId: string;
  activeDraftKey?: string | null;
  onSelect: (key: string) => void;
  queryOnly?: boolean;
  onConfirmed?: (key: string) => void;
  onSwitch?: (item: AiDraftItem) => void;
  onFillRetyped?: () => void;
  extraTurns?: readonly AssistantExtraTurn[];
}

/** 兩頁共用同一份草稿清單，並以草稿自己的帳本決定能否編輯與寫入。 */
export function AiDraftSection({
  currentLedgerId,
  activeDraftKey = null,
  onSelect,
  queryOnly = false,
  onConfirmed,
  onSwitch,
  onFillRetyped,
  extraTurns,
}: AiDraftSectionProps) {
  const session = useAiSession();
  const ledgers = useLedgers(true, session.drafts.length > 0);
  const { close, isOpen, canReplaceForm } = useRightPanel();

  if (!onSwitch && session.drafts.length === 0) return null;
  if (
    onSwitch &&
    !session.isParsing &&
    session.messages.length === 0 &&
    session.drafts.length === 0 &&
    !(extraTurns && extraTurns.length > 0)
  )
    return null;

  const ledgerById = new Map((ledgers.data ?? []).map((ledger) => [ledger.id, ledger]));
  const blockedReasons = new Map<string, string>();
  for (const item of session.drafts) {
    const ledger = ledgerById.get(item.draft.ledgerId);
    if (queryOnly) {
      blockedReasons.set(item.key, '目前帳本只能檢視。');
    } else if (ledgers.isLoading) {
      blockedReasons.set(item.key, '載入中…');
    } else if (ledgers.error) {
      blockedReasons.set(item.key, '找不到草稿的帳本，請重新解析。');
    } else {
      const reason = draftLedgerBlockReason(ledger);
      if (reason) blockedReasons.set(item.key, reason);
    }
  }

  const candidateKeys = session.drafts
    .filter(
      (item) =>
        item.key !== activeDraftKey && canConfirmDraft(item) && !blockedReasons.has(item.key),
    )
    .map(({ key }) => key);
  const busyKeys = new Set(session.busyKeys);
  // 重新檢整的結果接在原卡片下方，即使同一句還有其他草稿。
  const sequence = (key: string) => Number(key.slice('ai-draft-'.length));

  function discardDraft(key: string) {
    const editing = isOpen && activeDraftKey === key;
    if (editing && !canReplaceForm()) return;
    if (session.discardDraft(key) && editing) close();
  }

  return (
    <AiDraftList
      items={
        onSwitch
          ? [...session.history, ...session.drafts].sort(
              (first, second) =>
                sequence(first.previousKey ?? first.key) -
                  sequence(second.previousKey ?? second.key) ||
                sequence(first.key) - sequence(second.key),
            )
          : session.drafts
      }
      currentLedgerId={currentLedgerId}
      busyKeys={busyKeys}
      blockedReasons={blockedReasons}
      editingKey={activeDraftKey}
      isConfirmingAll={session.isConfirmingAll}
      onConfirm={(item) => {
        if (queryOnly) return;
        void session.confirmDraft(item.key, activeDraftKey).then((saved) => {
          if (saved) onConfirmed?.(item.key);
        });
      }}
      onDiscard={discardDraft}
      onUpdateDraftAccount={(key, field, accountId) => {
        if (key !== activeDraftKey && !blockedReasons.has(key))
          session.updateDraftAccount(key, field, accountId);
      }}
      onSelect={(item) => {
        if (!blockedReasons.has(item.key)) onSelect(item.key);
      }}
      onConfirmAll={() => {
        if (!queryOnly) void session.confirmAll(activeDraftKey, candidateKeys);
      }}
      onSwitch={onSwitch}
      onCancelRetype={session.cancelRetype}
      onFillRetype={(key) => {
        if (session.fillRetypedDraft(key)) onFillRetyped?.();
      }}
      conversation={
        onSwitch
          ? {
              messages: session.messages,
              pendingMessage:
                session.pendingMessageId === null
                  ? undefined
                  : { id: session.pendingMessageId, text: session.text },
              extraTurns,
              messageNotices: new Map<number, ReactNode>(
                session.messages
                  .filter(
                    (message) =>
                      message.hasOtherRequest ||
                      (message.skippedReadOnlyCount !== undefined &&
                        message.skippedReadOnlyCount > 0),
                  )
                  .map((message) => [
                    message.id,
                    <AssistantDraftNotices
                      key={message.id}
                      hasOtherRequest={message.hasOtherRequest}
                      skippedReadOnlyCount={message.skippedReadOnlyCount}
                    />,
                  ]),
              ),
            }
          : undefined
      }
    />
  );
}
