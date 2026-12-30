import { Link } from 'react-router-dom';
import { Button } from '../../components/Button';
import {
  getAssistantHelpItems,
  type AssistantActionTarget,
  type AssistantHelpItem,
} from './assistant-help';
import styles from './AssistantChat.module.css';
import panelStyles from './AssistantPanel.module.css';

interface ActionProps {
  label: string;
  action: AssistantActionTarget;
  disabled?: boolean;
  onPanelAction: (target: 'input' | 'file' | 'history' | 'help') => void;
}

/** 說明卡片與尚未支援卡片共用按鈕導向，路由交由 Link、面板操作交回呼叫端。 */
export function AssistantActionButton({ label, action, disabled, onPanelAction }: ActionProps) {
  if (action.kind === 'route') {
    return (
      <Link className={styles.actionLink} to={action.to}>
        {label}
      </Link>
    );
  }
  return (
    <Button
      type="button"
      variant="secondary"
      disabled={disabled}
      onClick={() => onPanelAction(action.target)}
    >
      {label}
    </Button>
  );
}

/** 單則說明卡：固定標題、最多 4 步驟與對應按鈕。 */
export function AssistantHelpCard({
  item,
  writable,
  canAttach,
  canReadHistory,
  onPanelAction,
}: {
  item: AssistantHelpItem;
  writable: boolean;
  canAttach: boolean;
  canReadHistory: boolean;
  onPanelAction: (target: 'input' | 'file' | 'history' | 'help') => void;
}) {
  const actionDisabled =
    item.action.kind === 'panel' &&
    ((item.action.target === 'file' && !canAttach) ||
      (item.action.target === 'history' && !canReadHistory) ||
      (item.action.target === 'input' && !writable));
  return (
    <article className={panelStyles.card}>
      <strong className={styles.cardTitle}>{item.title}</strong>
      <ol className={styles.helpSteps}>
        {item.steps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      <div className={styles.cardActions}>
        <AssistantActionButton
          label={item.actionLabel}
          action={item.action}
          disabled={actionDisabled}
          onPanelAction={onPanelAction}
        />
      </div>
    </article>
  );
}

/** 輸入框旁的「可以做什麼」清單，直接列出已上線功能，不呼叫 AI。 */
export function AssistantHelpList({
  importOpen,
  writable,
  canAttach,
  canReadHistory,
  mobile = false,
  onPanelAction,
}: {
  importOpen: boolean;
  writable: boolean;
  canAttach: boolean;
  canReadHistory: boolean;
  mobile?: boolean;
  onPanelAction: (target: 'input' | 'file' | 'history' | 'help') => void;
}) {
  const items = getAssistantHelpItems({ importOpen }).filter(
    ({ code }) => !mobile || (code !== 'IMPORT_HISTORY' && (writable || code !== 'RECORD_ENTRY')),
  );
  return (
    <div className={styles.helpList}>
      {items.map((item) => (
        <AssistantHelpCard
          key={item.code}
          item={item}
          writable={writable}
          canAttach={canAttach}
          canReadHistory={canReadHistory}
          onPanelAction={onPanelAction}
        />
      ))}
    </div>
  );
}
