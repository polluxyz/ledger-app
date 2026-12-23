import { useRightPanel } from '../../app/right-panel-context';
import { isLedgerWritable, useLedgers } from '../ledgers/use-ledgers';
import { AiDraftList } from './AiDraftList';
import { useAiSession } from './ai-session';
import { canConfirmDraft, type AiDraftItem } from './ai-draft-item';

interface AiDraftSectionProps {
  currentLedgerId: string;
  activeDraftKey?: string | null;
  onSelect: (key: string) => void;
  onSwitch?: (item: AiDraftItem) => void;
}

/** 兩頁共用同一份草稿清單，並以草稿自己的帳本決定能否編輯與寫入。 */
export function AiDraftSection({
  currentLedgerId,
  activeDraftKey = null,
  onSelect,
  onSwitch,
}: AiDraftSectionProps) {
  const session = useAiSession();
  const ledgers = useLedgers(true, session.drafts.length > 0);
  const { close, isOpen } = useRightPanel();

  if (!onSwitch && session.drafts.length === 0) return null;
  if (
    onSwitch &&
    !session.isParsing &&
    session.messages.length === 0 &&
    session.drafts.length === 0
  )
    return null;

  const ledgerById = new Map((ledgers.data ?? []).map((ledger) => [ledger.id, ledger]));
  const blockedReasons = new Map<string, string>();
  for (const item of session.drafts) {
    const ledger = ledgerById.get(item.draft.ledgerId);
    if (ledgers.isLoading) {
      blockedReasons.set(item.key, '載入中…');
    } else if (ledgers.error) {
      blockedReasons.set(item.key, '找不到草稿的帳本，請重新解析。');
    } else if (!ledger) {
      blockedReasons.set(item.key, '我已退出');
    } else if (ledger.archivedAt !== null) {
      blockedReasons.set(item.key, '帳本已封存');
    } else if (!isLedgerWritable(ledger)) {
      blockedReasons.set(item.key, '只能檢視');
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
    session.discardDraft(key);
    if (isOpen && activeDraftKey === key) close();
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
      onConfirm={(item) => void session.confirmDraft(item.key, activeDraftKey)}
      onDiscard={discardDraft}
      onUpdateDraftAccount={(key, field, accountId) => {
        if (key !== activeDraftKey && !blockedReasons.has(key))
          session.updateDraftAccount(key, field, accountId);
      }}
      onSelect={(item) => {
        if (!blockedReasons.has(item.key)) onSelect(item.key);
      }}
      onConfirmAll={() => void session.confirmAll(activeDraftKey, candidateKeys)}
      onSwitch={onSwitch}
      conversation={
        onSwitch
          ? {
              messages: session.messages,
              pendingText: session.isParsing ? session.text : undefined,
            }
          : undefined
      }
    />
  );
}
