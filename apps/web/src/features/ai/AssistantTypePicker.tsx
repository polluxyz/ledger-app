import { useLayoutEffect, useRef, useState } from 'react';
import { ChevronLeft } from 'lucide-react';
import type { ManualTransactionType } from '@ledger/shared';
import { Button } from '../../components/Button';
import type { AiDraftItem } from './ai-draft-item';
import styles from './AssistantPanel.module.css';

const options = [
  ['EXPENSE', '支出', '購物或日常花費'],
  ['INCOME', '收入', '薪資或其他收入'],
  [null, '借還', '尚未開放'],
  ['TRANSFER', '轉帳', '在自己的帳戶間移動款項'],
  [null, '分帳', '尚未開放'],
] as const;

/** 在原句旁確認新類型，送出前保留原草稿。 */
export function AssistantTypePicker({
  item,
  sentence,
  onBack,
  onRebuild,
}: {
  item: AiDraftItem;
  sentence: string;
  onBack: () => void;
  onRebuild: (type: ManualTransactionType) => void;
}) {
  const [type, setType] = useState<ManualTransactionType | null>(null);
  const optionsRef = useRef<HTMLFieldSetElement>(null);
  useLayoutEffect(() => {
    optionsRef.current
      ?.querySelector<HTMLInputElement>('input:not(:disabled)')
      ?.focus({ preventScroll: true });
  }, []);

  return (
    <>
      <header className={styles.header}>
        <div className={styles.row}>
          <button type="button" className={styles.square} onClick={onBack} aria-label="回到助手">
            <ChevronLeft size={20} />
          </button>
          <h2>切換類型</h2>
        </div>
      </header>
      <form
        className={styles.editor}
        onSubmit={(event) => {
          event.preventDefault();
          if (type) onRebuild(type);
        }}
      >
        {sentence && <blockquote>{sentence}</blockquote>}
        <fieldset ref={optionsRef}>
          <legend>交易類型</legend>
          {options.map(([value, label, description]) => (
            <label className={styles.typeChoice} key={label}>
              <input
                type="radio"
                name="assistant-type"
                disabled={value === null || value === item.draft.type}
                checked={value !== null && value === type}
                onChange={() => {
                  if (value) setType(value);
                }}
              />
              <span>
                <b>{label}</b>
                <small>{value === item.draft.type ? '目前類型' : description}</small>
              </span>
            </label>
          ))}
        </fieldset>
        <div className={styles.formActions}>
          <Button type="button" variant="secondary" onClick={onBack}>
            取消
          </Button>
          <Button type="submit" disabled={type === null}>
            重新檢整
          </Button>
        </div>
      </form>
    </>
  );
}
