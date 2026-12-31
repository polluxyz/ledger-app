import {
  useId,
  useRef,
  useState,
  type ComponentProps,
  type FormEvent,
  type ReactNode,
} from 'react';
import type {
  CategoryType,
  Counterparty,
  CreateDebtEntryKind,
  CreateDebtEntryRequest,
  LedgerSummary,
} from '@ledger/shared';
import { debtCategoryTypeOf, parseMoneyInput } from '@ledger/shared';
import { Button } from '../../components/Button';
import { DebtArrow } from '../../components/DebtArrow';
import { Dialog } from '../../components/Dialog';
import { EntrySavedStatus } from '../../components/EntrySavedStatus';
import { OptionalEntryFields } from '../../components/OptionalEntryFields';
import { useEntrySaved } from '../../components/use-entry-saved';
import { FormError } from '../../components/FormError';
import { Select } from '../../components/Select';
import { TextField } from '../../components/TextField';
import { formatMoney, toDateInputValue } from '../../lib/format';
import { createIdempotencyKey } from '../../lib/idempotency-key';
import { selectableAccounts, useAccounts } from '../accounts/use-accounts';
import { useRecordDefaults } from '../accounts/use-record-defaults';
import { useCategories } from '../categories/use-categories';
import { CategoryPicker } from '../transactions/CategoryPicker';
import fieldLayoutStyles from '../transactions/TransactionFieldLayout.module.css';
import { CounterpartyPicker, findCounterparty } from './CounterpartyPicker';
import { useCounterparties, useCreateDebtEntry } from './use-debts';
import { usePanelFormFields } from '../../app/panel-form-fields';
import { useFormSubmitFocus } from '../../app/use-form-submit-focus';
import { useMobileViewport } from '../../app/use-mobile-viewport';
import { useTouchFormError } from '../../components/use-touch-form-error';
import { confirmDiscardChanges } from '../../lib/confirm-discard';
import styles from './DebtEntryForm.module.css';

interface DebtEntryFormProps {
  ledger: LedgerSummary;
  amountFieldId?: string;
  initialCounterpartyName?: string;
  submitVariant?: ComponentProps<typeof Button>['variant'];
  standalone?: boolean;
  onSaved?: () => void;
  onCancel?: () => void;
}

type DebtEntryFormKind = Exclude<CreateDebtEntryKind, 'PAID_FOR_ME'>;

const KIND_OPTIONS: { value: DebtEntryFormKind; label: string }[] = [
  { value: 'LEND', label: '借出' },
  { value: 'BORROW', label: '借入' },
  { value: 'REPAYMENT', label: '還款' },
];

const ACCOUNT_LABELS: Record<DebtEntryFormKind, string> = {
  LEND: '從哪個帳戶借出',
  BORROW: '借到的錢進哪個帳戶',
  REPAYMENT: '收進哪個帳戶',
};

/** 還款的分類先由對象的欠款方向決定。 */
function categoryTypeFor(kind: DebtEntryFormKind, counterparty: Counterparty | null) {
  if (kind !== 'REPAYMENT') return debtCategoryTypeOf(kind);
  if (!counterparty?.balance) return null;
  return debtCategoryTypeOf(counterparty.balance > 0 ? 'COLLECT' : 'REPAY');
}

/**
 * 借還分頁負責收集一筆往來紀錄需要的輸入，帳戶與對象餘額仍由各自的 API hooks 提供。
 * 只有送出前的餘額預覽依 W16 在畫面上試算；紀錄成功後餘額以伺服器回應為準。
 */
export function DebtEntryForm({
  ledger,
  amountFieldId,
  initialCounterpartyName = '',
  submitVariant = 'primary',
  standalone = false,
  onSaved,
  onCancel,
}: DebtEntryFormProps) {
  const mobile = useMobileViewport();
  const { saved, setSaved } = useEntrySaved();
  const formRef = useRef<HTMLFormElement>(null);
  const repaymentHintId = useId();
  const [idempotencyKey, setIdempotencyKey] = useState(createIdempotencyKey);
  const [kind, setKind] = useState<DebtEntryFormKind>('LEND');
  const [counterpartyName, setCounterpartyName] = useState(initialCounterpartyName);
  const [selectedCounterparty, setSelectedCounterparty] = useState<Counterparty | null>(null);
  const [savedTypedCounterparty, setSavedTypedCounterparty] = useState<{
    name: string;
    id: string;
  } | null>(null);
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(() => toDateInputValue());
  const [accountChoice, setAccountId] = useState<string | null>(null);
  const accountId = accountChoice ?? '';
  const [category, setCategory] = useState<{ id: string; type: CategoryType } | null>(null);
  const [title, setTitle] = useState('');
  const [note, setNote] = useState('');
  const [settle, setSettle] = useState(false);

  const counterpartiesQuery = useCounterparties({ limit: 100 });
  const counterparties = counterpartiesQuery.data?.items ?? [];
  const accounts = useAccounts();
  const recordDefaults = useRecordDefaults(ledger.id);
  const createEntry = useCreateDebtEntry();
  const accountsForSelection = selectableAccounts(accounts.data ?? []);
  // null 代表這張表單還沒拿到預設，也沒有使用者的選擇。
  if (
    accountChoice === null &&
    recordDefaults.data !== undefined &&
    recordDefaults.isFetchedAfterMount &&
    accounts.data !== undefined &&
    accounts.isFetchedAfterMount
  ) {
    setAccountId(
      accountsForSelection.find((item) => item.id === recordDefaults.data?.accountId)?.id ?? '',
    );
  }

  const normalizedName = counterpartyName.trim();
  const counterparty = selectedCounterparty ?? findCounterparty(counterpartyName, counterparties);
  const counterpartyInput = counterparty ? { id: counterparty.id } : { name: normalizedName };
  // 名稱送出成功後，等清單重取期間用回應的識別碼比較。實際送出仍用目前解析結果。
  const counterpartyIdForComparison =
    counterparty?.id ??
    (savedTypedCounterparty?.name === normalizedName ? savedTypedCounterparty.id : null);
  const repaymentAvailable = Boolean(counterparty && counterparty.balance !== 0);
  const canSettle = kind === 'REPAYMENT';
  const categoryType = categoryTypeFor(kind, counterparty);
  const categories = useCategories(ledger.id, categoryType ?? undefined);
  // 清單重取可能暫時改變還款方向。顯示相容分類，但保留使用者明確選的值。
  const categoryId = category?.type === categoryType ? category.id : '';
  const { acceptSavedFields, isDirty, isSaving, markEdited, runSaving, saving } =
    usePanelFormFields(
      {
        counterparty: counterpartyIdForComparison
          ? { id: counterpartyIdForComparison }
          : counterpartyInput,
        amount,
        date,
        accountId,
        categoryId,
        title,
        note,
        settle: canSettle && settle,
      },
      { scope: 'debt', trackEdits: true },
    );
  const rememberSubmitFocus = useFormSubmitFocus(saving, createEntry.error);
  function requestClose() {
    if (isSaving()) return;
    if (!mobile || !isDirty() || confirmDiscardChanges()) onCancel?.();
  }
  useTouchFormError(formRef, createEntry.error);
  const amountCents = parseMoneyInput(amount);
  const dateTimestamp = Date.parse(date);
  const repaymentOverage =
    kind === 'REPAYMENT' &&
    counterparty &&
    amountCents !== null &&
    amountCents > Math.abs(counterparty.balance)
      ? amountCents - Math.abs(counterparty.balance)
      : null;
  const repaymentExceedsBalance = repaymentOverage !== null && !settle;
  const submitDisabled =
    normalizedName === '' ||
    amountCents === null ||
    amountCents <= 0 ||
    !Number.isFinite(dateTimestamp) ||
    accountId === '' ||
    (kind === 'REPAYMENT' && !repaymentAvailable) ||
    repaymentExceedsBalance ||
    saving;

  /**
   * 還款的方向（誰付給誰）。這是「這一筆是什麼動作」，不是餘額，所以不換成箭頭（3c W84
   * 只換「目前…」「記完後…」）：目前的餘額已經由對象欄下方的箭頭顯示，這裡再畫一次就重複了。
   */
  let repaymentHint: ReactNode = null;
  if (normalizedName !== '') {
    if (kind === 'REPAYMENT') {
      repaymentHint =
        counterparty && counterparty.balance > 0
          ? `${counterparty.displayName}還你`
          : counterparty && counterparty.balance < 0
            ? `你還${counterparty.displayName}`
            : '目前沒有欠款';
    } else if (!repaymentAvailable) {
      repaymentHint = '目前沒有欠款';
    }
  }
  const personName = counterparty?.displayName ?? normalizedName;
  if (mobile) {
    if (!normalizedName) {
      repaymentHint = '選擇對象後，才能確認是否可還款。';
    } else if (!repaymentAvailable) {
      repaymentHint = counterparty
        ? '這位對象沒有未清欠款，無法還款。'
        : '選擇有未清欠款的既有對象才能還款。';
    } else if (kind === 'REPAYMENT') {
      repaymentHint =
        counterparty && counterparty.balance > 0 ? `${personName}還給你` : `你還給${personName}`;
    }
  }
  const accountLabel =
    kind === 'REPAYMENT' && counterparty && counterparty.balance < 0
      ? '從哪個帳戶付出'
      : ACCOUNT_LABELS[kind];

  const kindIndex = Math.max(
    KIND_OPTIONS.findIndex((option) => option.value === kind),
    0,
  );

  /** W16 唯一允許在前端加減往來金額的地方；實際餘額仍由 API 回應提供。 */
  let preview: ReactNode = null;
  if (
    normalizedName !== '' &&
    amount !== '' &&
    amountCents !== null &&
    (!mobile || amountCents > 0)
  ) {
    const before = counterparty?.balance ?? 0;
    const delta = kind === 'LEND' ? amountCents : -amountCents;
    const repaymentDelta = before > 0 ? -amountCents : amountCents;
    const after = before + (kind === 'REPAYMENT' ? repaymentDelta : delta);

    if (canSettle && settle) {
      preview = '記完後兩清';
    } else if (repaymentExceedsBalance && repaymentOverage !== null) {
      preview = mobile
        ? `超過欠款 ${formatMoney(repaymentOverage)}。請減少金額或勾選「以此結清」。`
        : `超過欠款 ${formatMoney(repaymentOverage)}。要兩清請勾『以此結清』，或把多出的部分記成${before > 0 ? '借入' : '借出'}`;
    } else if (after === 0) {
      preview = '記完後：兩清';
    } else if (mobile) {
      preview =
        after > 0
          ? `記完後，${personName}欠你 ${formatMoney(after)}`
          : `記完後，你欠${personName} ${formatMoney(Math.abs(after))}`;
    } else if (after > 0) {
      const name = counterparty?.displayName ?? normalizedName;
      preview = (
        <>
          <span aria-hidden="true">記完後：</span>
          <DebtArrow
            from={name}
            to="我"
            amount={after}
            srText={`記完後：${name}欠你 ${formatMoney(after)}`}
          />
        </>
      );
    } else {
      const name = counterparty?.displayName ?? normalizedName;
      preview = (
        <>
          <span aria-hidden="true">記完後：</span>
          <DebtArrow
            from="我"
            to={name}
            amount={Math.abs(after)}
            srText={`記完後：你欠${name} ${formatMoney(Math.abs(after))}`}
          />
        </>
      );
    }
  }

  function handleKindChange(nextKind: DebtEntryFormKind) {
    if (nextKind === kind) return;
    markEdited('categoryId', 'settle');
    setKind(nextKind);
    setCategory(null);
    // 結清只適用還款；切換種類時清掉，避免勾選套用到下一筆。
    setSettle(false);
  }

  function handleCounterpartyChange(nextName: string) {
    markEdited('counterparty');
    setCounterpartyName(nextName);
    setSelectedCounterparty(null);
    const nextCounterparty = findCounterparty(nextName, counterparties);
    if (category && category.type !== categoryTypeFor(kind, nextCounterparty)) {
      markEdited('categoryId');
      setCategory(null);
    }
    if (kind === 'REPAYMENT' && (nextName.trim() === '' || nextCounterparty?.balance === 0)) {
      markEdited('categoryId', 'settle');
      setKind('LEND');
      setSettle(false);
    }
  }

  function handleCounterpartyBlur() {
    if (kind === 'REPAYMENT' && !repaymentAvailable) {
      markEdited('categoryId', 'settle');
      setKind('LEND');
      setSettle(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isSaving() || submitDisabled || amountCents === null || amountCents <= 0) {
      return;
    }
    rememberSubmitFocus(event);

    const request: CreateDebtEntryRequest = {
      counterparty: counterpartyInput,
      kind,
      amount: amountCents,
      date: new Date(dateTimestamp).toISOString(),
      record: { ledgerId: ledger.id, accountId },
      ...(title.trim() === '' ? {} : { title: title.trim() }),
      ...(categoryId === '' ? {} : { categoryId }),
      ...(note === '' ? {} : { note }),
      ...(canSettle && settle ? { settle: true } : {}),
    };

    void runSaving(() =>
      createEntry.mutateAsync(
        { ...request, idempotencyKey },
        {
          onSuccess: (response) => {
            setIdempotencyKey(createIdempotencyKey());
            setSavedTypedCounterparty(
              counterparty ? null : { name: normalizedName, id: response.counterparty.id },
            );
            // 一個對象常會連續記多筆；保留對象與種類，只清掉每筆通常不同的內容。
            setSelectedCounterparty((current) =>
              current?.id === response.counterparty.id ? response.counterparty : current,
            );
            setAmount('');
            if (mobile) setSaved(true);
            setTitle('');
            setCategory(null);
            setNote('');
            if (kind === 'REPAYMENT' && response.counterparty.balance === 0) {
              setKind('LEND');
              setSettle(false);
            }
            acceptSavedFields();
            onSaved?.();
          },
        },
      ),
    ).catch(() => {
      // 表單會顯示請求錯誤。
    });
  }

  const form = (
    <form
      ref={formRef}
      className={styles.form}
      data-touch-form="debt"
      onSubmit={handleSubmit}
      noValidate
    >
      <fieldset style={{ display: 'contents' }} disabled={saving}>
        <FormError error={createEntry.error} />

        <div onBlur={handleCounterpartyBlur}>
          <CounterpartyPicker
            value={counterpartyName}
            onChange={handleCounterpartyChange}
            onSelect={(person) => {
              markEdited('counterparty');
              if (person && categoryTypeFor(kind, person) !== categoryType) {
                markEdited('categoryId');
              }
              setSelectedCounterparty(person);
            }}
          />
        </div>

        <div className={styles.types} role="group" aria-label="往來種類">
          <span className={styles.thumbTrack} aria-hidden="true">
            <span
              className={styles.thumb}
              style={{
                width: `${100 / KIND_OPTIONS.length}%`,
                transform: `translateX(${kindIndex * 100}%)`,
              }}
            />
          </span>
          {KIND_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              className={styles.type}
              aria-pressed={kind === option.value}
              aria-label={option.label}
              disabled={option.value === 'REPAYMENT' && !repaymentAvailable}
              aria-describedby={
                mobile && option.value === 'REPAYMENT' && repaymentHint
                  ? repaymentHintId
                  : undefined
              }
              onClick={() => handleKindChange(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>

        {repaymentHint && (
          <p className={styles.repaymentHint} role="status" id={repaymentHintId}>
            {repaymentHint}
          </p>
        )}

        <div className={styles.amount}>
          <TextField
            label="金額"
            id={amountFieldId}
            type="text"
            inputMode="decimal"
            value={amount}
            hint={
              mobile && amount !== '' && (amountCents === null || amountCents <= 0)
                ? '請輸入大於 0 的金額。'
                : undefined
            }
            required
            onChange={(event) => {
              markEdited('amount');
              setSaved(false);
              setAmount(event.target.value);
            }}
          />
        </div>

        <div className={fieldLayoutStyles.row}>
          <TextField
            label="日期"
            type="date"
            value={date}
            required
            onChange={(event) => {
              markEdited('date');
              setDate(event.target.value);
            }}
          />
          {categoryType !== null && (
            <CategoryPicker
              categories={categories.data ?? []}
              value={categoryId}
              allowClear
              onChange={(id) => {
                markEdited('categoryId');
                setCategory(id ? { id, type: categoryType } : null);
              }}
            />
          )}
        </div>

        <Select
          label={accountLabel}
          value={accountId}
          required
          disabled={accounts.isLoading || accountsForSelection.length === 0}
          onChange={(event) => {
            markEdited('accountId');
            setAccountId(event.target.value);
          }}
        >
          <option value="">請選擇</option>
          {accountsForSelection.map((account) => (
            <option key={account.id} value={account.id}>
              {account.name}
            </option>
          ))}
        </Select>

        <OptionalEntryFields className={styles.optional} initiallyExpanded={Boolean(title || note)}>
          <TextField
            label="名稱"
            value={title}
            maxLength={100}
            onChange={(event) => {
              markEdited('title');
              setTitle(event.target.value);
            }}
          />

          <TextField
            label="備註"
            value={note}
            maxLength={500}
            onChange={(event) => {
              markEdited('note');
              setNote(event.target.value);
            }}
          />
        </OptionalEntryFields>

        {canSettle && (
          <label className={styles.toggle}>
            <input
              type="checkbox"
              checked={settle}
              onChange={(event) => {
                markEdited('settle');
                setSettle(event.target.checked);
              }}
            />
            以此結清
          </label>
        )}

        {preview && (
          <p className={styles.preview} role="status">
            {preview}
          </p>
        )}

        <div className={styles.actions} data-touch-actions>
          {mobile && saved && amount === '' && <EntrySavedStatus />}
          <Button type="submit" variant={submitVariant} block={!onCancel} disabled={submitDisabled}>
            {saving ? '新增中…' : '新增'}
          </Button>
          {onCancel && (
            <Button type="button" variant="secondary" onClick={requestClose}>
              取消
            </Button>
          )}
        </div>
      </fieldset>
    </form>
  );
  return standalone ? (
    <Dialog open title="新增借還" fullScreenOnMobile onClose={requestClose}>
      {form}
    </Dialog>
  ) : (
    form
  );
}
