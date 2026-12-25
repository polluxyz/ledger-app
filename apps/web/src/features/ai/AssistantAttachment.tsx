/** 桌機直接開選檔視窗。檔案交給面板的匯入工作區。 */
import type { RefObject } from 'react';
import { Plus } from 'lucide-react';
import styles from './AssistantPanel.module.css';

export function AssistantAttachment({
  enabled,
  label,
  input,
  onFiles,
}: {
  enabled: boolean;
  label: string;
  input: RefObject<HTMLInputElement | null>;
  onFiles: (files: File[]) => void;
}) {
  return (
    <>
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
        type="file"
        ref={input}
        accept=".pdf,.png,.jpg,.jpeg,.webp,.csv,.xlsx,.json"
        aria-label="選擇助手附件"
        hidden
        multiple
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          if (enabled) onFiles(files);
        }}
      />
    </>
  );
}
