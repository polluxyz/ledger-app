import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { Plus } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import type { LedgerSummary } from '@ledger/shared';
import { importIntakeEvents, stageImportIntake } from '../import-review/import-intake';
import { useImportCapability } from '../import-review/use-import-capability';
import styles from './AssistantPanel.module.css';

/** 選檔與拖貼共用既有的一次性交接，後續由匯入頁處理。 */
export function AssistantAttachment({
  ledger,
  disabled,
  container,
}: {
  ledger: LedgerSummary;
  disabled: boolean;
  container: RefObject<HTMLDivElement | null>;
}) {
  const { token, available } = useImportCapability(disabled ? undefined : ledger);
  const input = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const enabled = Boolean(token && available && !disabled);

  const handOff = useCallback(
    (files: File[]) => {
      if (!enabled || !token || files.length === 0) return;
      void navigate('/imports', { state: stageImportIntake(ledger.id, token, files) });
    },
    [enabled, ledger.id, navigate, token],
  );

  useEffect(() => {
    const dock = container.current;
    if (!dock) return;
    // 即使匯入停用也攔下拖入的檔案，避免瀏覽器直接離開記帳頁。
    const { onDrop, onDragOver, onPaste } = importIntakeEvents(handOff);
    dock.addEventListener('dragover', onDragOver);
    dock.addEventListener('drop', onDrop);
    dock.addEventListener('paste', onPaste);
    return () => {
      dock.removeEventListener('dragover', onDragOver);
      dock.removeEventListener('drop', onDrop);
      dock.removeEventListener('paste', onPaste);
    };
  }, [container, handOff]);
  const label = available === false && !disabled ? '匯入尚未開放' : '加入附件';

  return (
    <div>
      <button
        type="button"
        className={styles.square}
        aria-label={label}
        title={label}
        disabled={!enabled}
        onClick={() => input.current?.click()}
      >
        <Plus size={19} />
      </button>
      <input
        key={token ?? ''}
        type="file"
        ref={input}
        accept=".pdf,.png,.jpg,.jpeg,.webp,.csv,.xlsx,.json"
        hidden
        multiple
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          if (container.current && !container.current.closest('[inert]')) handOff(files);
        }}
      />
    </div>
  );
}
