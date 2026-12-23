import { useLayoutEffect, useRef } from 'react';
import { parseMoneyInput, type LedgerSummary, type TransactionDraft } from '@ledger/shared';
import { ChevronLeft } from 'lucide-react';
import { Button } from '../../components/Button';
import { FormError } from '../../components/FormError';
import { Select } from '../../components/Select';
import { TextField } from '../../components/TextField';
import { TRANSACTION_TYPE_LABELS } from '../../lib/format';
import { selectableAccounts, useAccounts } from '../accounts/use-accounts';
import { useCategories } from '../categories/use-categories';
import { isLedgerWritable } from '../ledgers/use-ledgers';
import {
  draftEditFields,
  missingDraftFields,
  proposedCategory,
  type AiDraftItem,
} from './ai-draft-item';
import { useAiSession } from './ai-session';
import styles from './AssistantPanel.module.css';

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
  const session = useAiSession();
  const latest = session.drafts.find(({ key }) => key === item.key) ?? item;
  const { draft } = latest;
  const transfer = draft.type === 'TRANSFER';
  const categories = useCategories(
    transfer ? null : ledger.id,
    draft.type === 'TRANSFER' ? undefined : draft.type,
  );
  const accounts = useAccounts();
  const accountOptions = selectableAccounts(accounts.data ?? []);
  const fields = latest.edit ?? draftEditFields(latest);
  const { amount, title, date, note, category, account, toAccount } = fields;
  const back = useRef<HTMLButtonElement>(null);
  const cents = parseMoneyInput(amount);
  const updatedDraft: TransactionDraft = {
    ...draft,
    amount: cents !== null && cents > 0 ? cents : null,
    title: title.trim() || null,
    date: date || null,
    accountId: account || null,
    accountCandidateIds: [],
    toAccountId: transfer ? toAccount || null : null,
    toAccountCandidateIds: [],
    categoryId: transfer || category === proposedCategory ? null : category || null,
    newCategoryName: category === proposedCategory ? draft.newCategoryName : null,
  };
  const missing = missingDraftFields({ ...latest, draft: updatedDraft });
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

  const heading = `修改${TRANSACTION_TYPE_LABELS[draft.type]}草稿`;
  useLayoutEffect(() => back.current?.focus({ preventScroll: true }), []);

  return (
    <section
      className={styles.panel}
      aria-label={heading}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        event.preventDefault();
        onBack();
      }}
    >
      <header className={styles.header}>
        <div className={styles.row}>
          <button
            ref={back}
            type="button"
            className={styles.square}
            aria-label="回到助手"
            onClick={onBack}
          >
            <ChevronLeft size={20} />
          </button>
          <h2>{heading}</h2>
        </div>
      </header>
      <form
        className={styles.editor}
        onSubmit={(event) => {
          event.preventDefault();
          if (!canUpdate) return;
          if (onUpdate(updatedDraft, note.trim())) onBack();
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
        <div className={styles.editorAmount}>
          <TextField
            label="金額"
            inputMode="decimal"
            required
            value={amount}
            onChange={(event) =>
              session.setDraftEdit(item.key, { ...fields, amount: event.target.value })
            }
          />
        </div>
        <TextField
          label="日期"
          type="date"
          required
          value={date}
          onChange={(event) =>
            session.setDraftEdit(item.key, { ...fields, date: event.target.value })
          }
        />
        {!transfer && (
          <Select
            label="分類"
            required
            value={category}
            onChange={(event) =>
              session.setDraftEdit(item.key, { ...fields, category: event.target.value })
            }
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
            const value = event.target.value;
            session.setDraftEdit(item.key, {
              ...fields,
              account: value,
              toAccount: toAccount === value ? '' : toAccount,
            });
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
            onChange={(event) =>
              session.setDraftEdit(item.key, { ...fields, toAccount: event.target.value })
            }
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
          label="名稱"
          maxLength={100}
          value={title}
          onChange={(event) =>
            session.setDraftEdit(item.key, { ...fields, title: event.target.value })
          }
        />
        <TextField
          label="備註"
          maxLength={500}
          value={note}
          onChange={(event) =>
            session.setDraftEdit(item.key, { ...fields, note: event.target.value })
          }
        />
        <Button type="submit" disabled={!canUpdate}>
          更新草稿
        </Button>
      </form>
    </section>
  );
}
