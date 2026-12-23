import { useId, useLayoutEffect, useState } from 'react';
import {
  centsToInput,
  parseMoneyInput,
  type LedgerSummary,
  type TransactionDraft,
} from '@ledger/shared';
import { ChevronLeft } from 'lucide-react';
import { Button } from '../../components/Button';
import { FormError } from '../../components/FormError';
import { Select } from '../../components/Select';
import { TextField } from '../../components/TextField';
import { TRANSACTION_TYPE_LABELS } from '../../lib/format';
import { selectableAccounts, useAccounts } from '../accounts/use-accounts';
import { useCategories } from '../categories/use-categories';
import { isLedgerWritable } from '../ledgers/use-ledgers';
import { missingDraftFields, type AiDraftItem } from './ai-draft-item';
import styles from './AssistantPanel.module.css';

const proposedCategory = '__proposed_category__';

/** 核對草稿只改分頁內的資料，確認入帳仍走助手的共用寫入鎖。 */
export function AssistantDraftEditor({
  item,
  ledger,
  onBack,
  onUpdate,
}: {
  item: AiDraftItem;
  ledger: LedgerSummary;
  onBack: () => void;
  onUpdate: (draft: TransactionDraft, note: string) => boolean;
}) {
  const { draft } = item;
  const transfer = draft.type === 'TRANSFER';
  const categories = useCategories(
    transfer ? null : ledger.id,
    draft.type === 'TRANSFER' ? undefined : draft.type,
  );
  const accounts = useAccounts();
  const accountOptions = selectableAccounts(accounts.data ?? []);
  const [amount, setAmount] = useState(draft.amount === null ? '' : centsToInput(draft.amount));
  const [title, setTitle] = useState(draft.title ?? '');
  const [date, setDate] = useState(draft.date ?? '');
  const [note, setNote] = useState(item.note ?? '');
  const [category, setCategory] = useState(
    draft.categoryId ?? (draft.newCategoryName ? proposedCategory : ''),
  );
  const [account, setAccount] = useState(draft.accountId ?? '');
  const [toAccount, setToAccount] = useState(draft.toAccountId ?? '');
  const amountId = useId();
  const cents = parseMoneyInput(amount);
  const missing = missingDraftFields(item);
  const validCategory =
    category === proposedCategory || categories.data?.some((entry) => entry.id === category);
  const validAccount = accountOptions.some((entry) => entry.id === account);
  const validDestination =
    toAccount !== account && accountOptions.some((entry) => entry.id === toAccount);
  const canUpdate =
    isLedgerWritable(ledger) &&
    !!date &&
    cents !== null &&
    cents > 0 &&
    validAccount &&
    (transfer ? validDestination : validCategory);

  useLayoutEffect(() => {
    document.getElementById(amountId)?.focus();
  }, [amountId]);

  return (
    <section
      className={styles.panel}
      aria-label="修改草稿"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        event.preventDefault();
        onBack();
      }}
    >
      <header className={styles.header}>
        <div className={styles.row}>
          <button type="button" className={styles.square} aria-label="回到助手" onClick={onBack}>
            <ChevronLeft size={20} />
          </button>
          <h2>修改草稿</h2>
        </div>
      </header>
      <form
        className={styles.editor}
        onSubmit={(event) => {
          event.preventDefault();
          if (!canUpdate) return;
          if (
            onUpdate(
              {
                ...draft,
                amount: cents,
                title: title.trim() || null,
                date,
                accountId: account,
                accountCandidateIds: [],
                toAccountId: transfer ? toAccount : null,
                toAccountCandidateIds: [],
                categoryId: transfer || category === proposedCategory ? null : category,
                newCategoryName: category === proposedCategory ? draft.newCategoryName : null,
              },
              note.trim(),
            )
          )
            onBack();
        }}
      >
        <div className={styles.row}>
          <span className={styles.tag}>{TRANSACTION_TYPE_LABELS[draft.type]}</span>
          <small>{ledger.name}</small>
        </div>
        {missing.length > 0 && (
          <p className={styles.needs}>
            <b>待補</b> {missing.join('、')}
          </p>
        )}
        <FormError error={accounts.error ?? categories.error} />
        <TextField
          label="金額"
          id={amountId}
          inputMode="decimal"
          required
          value={amount}
          onChange={(event) => setAmount(event.target.value)}
        />
        <TextField
          label="名稱"
          maxLength={200}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
        <TextField
          label="日期"
          type="date"
          required
          value={date}
          onChange={(event) => setDate(event.target.value)}
        />
        {!transfer && (
          <Select
            label="分類"
            required
            value={category}
            onChange={(event) => setCategory(event.target.value)}
          >
            <option value="">請選擇</option>
            {draft.newCategoryName && (
              <option value={proposedCategory}>＋{draft.newCategoryName}</option>
            )}
            {categories.data?.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.name}
              </option>
            ))}
          </Select>
        )}
        <Select
          label={transfer ? '轉出帳戶' : '帳戶'}
          required
          value={account}
          onChange={(event) => {
            setAccount(event.target.value);
            if (toAccount === event.target.value) setToAccount('');
          }}
        >
          <option value="">請選擇</option>
          {accountOptions.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {entry.name}
            </option>
          ))}
        </Select>
        {transfer && (
          <Select
            label="轉入帳戶"
            required
            value={toAccount}
            onChange={(event) => setToAccount(event.target.value)}
          >
            <option value="">請選擇</option>
            {accountOptions
              .filter((entry) => entry.id !== account)
              .map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name}
                </option>
              ))}
          </Select>
        )}
        <TextField
          label="備註"
          maxLength={500}
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
        <Button type="submit" disabled={!canUpdate}>
          更新草稿
        </Button>
      </form>
    </section>
  );
}
