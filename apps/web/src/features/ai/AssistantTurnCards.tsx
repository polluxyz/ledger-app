import type { AssistantQuery, LedgerSummary } from '@ledger/shared';
import { Button } from '../../components/Button';
import { Icon } from '../../components/Icon';
import type { AssistantTurnRecord } from './ai-session';
import {
  getAssistantHelpItem,
  getEntryActionNotice,
  getNotFoundText,
  getRejectedText,
  getUnsupportedResponse,
  OTHER_REQUEST_TEXT,
  OUT_OF_SCOPE_TEXT,
  skippedReadOnlyText,
  UNCLEAR_TEXT,
} from './assistant-help';
import { AssistantActionButton, AssistantHelpCard } from './AssistantHelpList';
import { AssistantQueryCard, type QueryTransactionTarget } from './AssistantQueryCard';
import styles from './AssistantChat.module.css';
import panelStyles from './AssistantPanel.module.css';

export function AssistantDraftNotices({
  hasOtherRequest,
  skippedReadOnlyCount,
}: {
  hasOtherRequest?: boolean;
  skippedReadOnlyCount?: number;
}) {
  if (!hasOtherRequest && !(skippedReadOnlyCount && skippedReadOnlyCount > 0)) return null;
  return (
    <div className={styles.turnNotices}>
      {hasOtherRequest && <p className={panelStyles.notice}>{OTHER_REQUEST_TEXT}</p>}
      {skippedReadOnlyCount !== undefined && skippedReadOnlyCount > 0 && (
        <p className={panelStyles.notice}>{skippedReadOnlyText(skippedReadOnlyCount)}</p>
      )}
    </div>
  );
}

/** 渲染非草稿的助手回覆卡；所有文字由程式產生，不顯示模型寫的句子。 */
export function AssistantTurnReply({
  turn,
  ledgers,
  writable,
  canAttach,
  canReadHistory,
  mobile = false,
  entryActionResult,
  onQueryChange,
  onOpenTransaction,
  onQuerySettled,
  onPanelAction,
}: {
  turn: AssistantTurnRecord;
  ledgers: readonly LedgerSummary[];
  writable: boolean;
  canAttach: boolean;
  canReadHistory: boolean;
  mobile?: boolean;
  entryActionResult?: boolean;
  onQueryChange: (turnId: number, query: AssistantQuery) => void;
  onOpenTransaction: (target: QueryTransactionTarget, trigger: HTMLElement | null) => void;
  onQuerySettled?: (turnId: number) => void;
  onPanelAction: (target: 'input' | 'file' | 'history' | 'help') => void;
}) {
  const { response } = turn;
  let body: React.ReactNode;

  switch (response.kind) {
    case 'DRAFTS':
      body = (
        <div className={panelStyles.card}>
          <AssistantDraftNotices
            hasOtherRequest={response.hasOtherRequest}
            skippedReadOnlyCount={response.skippedReadOnlyCount}
          />
          {response.drafts.length === 0 &&
            !response.hasOtherRequest &&
            response.skippedReadOnlyCount === 0 && (
              <p className={panelStyles.notice}>{UNCLEAR_TEXT}</p>
            )}
        </div>
      );
      break;
    case 'QUERY': {
      const { kind: _kind, ...query } = response;
      void _kind;
      body = (
        <AssistantQueryCard
          query={query}
          ledgers={ledgers}
          onQueryChange={(next) => onQueryChange(turn.id, next)}
          onOpenTransaction={onOpenTransaction}
          onInitialSettled={() => onQuerySettled?.(turn.id)}
        />
      );
      break;
    }
    case 'HELP':
      body =
        mobile && (response.code === 'IMPORT_FILE' || response.code === 'IMPORT_HISTORY') ? (
          <p className={panelStyles.card}>手機不提供匯入功能。</p>
        ) : mobile && !writable && response.code === 'RECORD_ENTRY' ? (
          <p className={panelStyles.card}>目前帳本只能檢視。</p>
        ) : (
          <AssistantHelpCard
            item={getAssistantHelpItem(response.code)}
            writable={writable}
            canAttach={canAttach}
            canReadHistory={canReadHistory}
            onPanelAction={onPanelAction}
          />
        );
      break;
    case 'ENTRY_ACTION': {
      const notice = getEntryActionNotice(response.action);
      body = (
        <div className={panelStyles.card}>
          <p className={styles.cardText}>
            {entryActionResult ? notice.foundText : notice.missingText}
          </p>
        </div>
      );
      break;
    }
    case 'UNSUPPORTED': {
      const reply = getUnsupportedResponse(response.code);
      body = (
        <div className={panelStyles.card}>
          <strong className={styles.cardTitle}>{reply.title}</strong>
          <p className={styles.cardSub}>{reply.label}</p>
          {!(mobile && reply.action.kind === 'panel' && reply.action.target === 'history') && (
            <div className={styles.cardActions}>
              <AssistantActionButton
                label={reply.actionLabel}
                action={reply.action}
                disabled={
                  reply.action.kind === 'panel' &&
                  reply.action.target === 'history' &&
                  !canReadHistory
                }
                onPanelAction={onPanelAction}
              />
            </div>
          )}
        </div>
      );
      break;
    }
    case 'NOT_FOUND':
      body = (
        <div className={panelStyles.card}>
          <p className={styles.cardText}>{getNotFoundText(response.target, response.term)}</p>
        </div>
      );
      break;
    case 'REJECTED':
      body = (
        <div className={panelStyles.card}>
          <p className={styles.cardText}>
            {getRejectedText(
              response.reason,
              'ledgerName' in response ? response.ledgerName : undefined,
            )}
          </p>
        </div>
      );
      break;
    case 'OUT_OF_SCOPE':
      body = (
        <div className={panelStyles.card}>
          <p className={styles.cardText}>{OUT_OF_SCOPE_TEXT}</p>
          <div className={styles.cardActions}>
            {writable && (
              <Button type="button" variant="secondary" onClick={() => onPanelAction('input')}>
                記一筆
              </Button>
            )}
            <Button type="button" variant="secondary" onClick={() => onPanelAction('help')}>
              可以做什麼
            </Button>
          </div>
        </div>
      );
      break;
    case 'UNCLEAR':
      body = (
        <div className={panelStyles.card}>
          <p className={styles.cardText}>{UNCLEAR_TEXT}</p>
          <div className={styles.cardActions}>
            <Button type="button" variant="secondary" onClick={() => onPanelAction('help')}>
              可以做什麼
            </Button>
          </div>
        </div>
      );
      break;
  }

  return (
    <div className={panelStyles.assist}>
      <Icon name="assistant" size={21} className={panelStyles.bot} />
      <div className={panelStyles.messageBody}>{body}</div>
    </div>
  );
}
