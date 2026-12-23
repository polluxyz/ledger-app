import {
  useEffect,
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
import styles from './DebtEntryForm.module.css';

interface DebtEntryFormProps {
  ledger: LedgerSummary;
  amountFieldId?: string;
  initialCounterpartyName?: string;
  submitVariant?: ComponentProps<typeof Button>['variant'];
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

/**
 * 借還分頁負責收集一筆往來紀錄需要的輸入，帳戶與對象餘額仍由各自的 API hooks 提供。
 * 只有送出前的餘額預覽依 W16 在畫面上試算；紀錄成功後餘額以伺服器回應為準。
 */
export function DebtEntryForm({
  ledger,
  amountFieldId,
  initialCounterpartyName = '',
  submitVariant = 'primary',
  onSaved,
  onCancel,
}: DebtEntryFormProps) {
  const [idempotencyKey, setIdempotencyKey] = useState(createIdempotencyKey);
  const [kind, setKind] = useState<DebtEntryFormKind>('LEND');
  const [counterpartyName, setCounterpartyName] = useState(initialCounterpartyName);
  const [selectedCounterparty, setSelectedCounterparty] = useState<Counterparty | null>(null);
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(() => toDateInputValue());
  const [accountId, setAccountId] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [title, setTitle] = useState('');
  const [note, setNote] = useState('');
  const [settle, setSettle] = useState(false);
  const accountTouched = useRef(false);
  const defaultsApplied = useRef(false);

  const counterpartiesQuery = useCounterparties({ limit: 100 });
  const counterparties = counterpartiesQuery.data?.items ?? [];
  const accounts = useAccounts();
  const recordDefaults = useRecordDefaults(ledger.id);
  const createEntry = useCreateDebtEntry();
  const accountsForSelection = selectableAccounts(accounts.data ?? []);
  const { acceptSavedFields, applyDefaults } = usePanelFormFields(
    { counterpartyName, amount, date, accountId, categoryId, title, note, settle },
    'debt',
  );

  useEffect(() => {
    if (
      recordDefaults.data === undefined ||
      !recordDefaults.isFetchedAfterMount ||
      accounts.data === undefined ||
      !accounts.isFetchedAfterMount ||
      defaultsApplied.current
    ) {
      return;
    }

    defaultsApplied.current = true;
    const defaults = recordDefaults.data;
    if (
      !accountTouched.current &&
      defaults.accountId !== null &&
      accountsForSelection.some((item) => item.id === defaults.accountId)
    ) {
      applyDefaults({ accountId: defaults.accountId });
      setAccountId(defaults.accountId);
    }
  }, [
    applyDefaults,
    recordDefaults.data,
    recordDefaults.isFetchedAfterMount,
    accounts.data,
    accounts.isFetchedAfterMount,
    accountsForSelection,
  ]);

  const normalizedName = counterpartyName.trim();
  const counterparty = selectedCounterparty ?? findCounterparty(counterpartyName, counterparties);
  const repaymentAvailable = Boolean(counterparty && counterparty.balance !== 0);
  const canSettle = kind === 'REPAYMENT';
  const categoryDebtKind =
    kind === 'LEND'
      ? 'LEND'
      : kind === 'BORROW'
        ? 'BORROW'
        : counterparty && counterparty.balance > 0
          ? 'COLLECT'
          : counterparty && counterparty.balance < 0
            ? 'REPAY'
            : null;
  const categoryType: CategoryType | null =
    categoryDebtKind === null ? null : debtCategoryTypeOf(categoryDebtKind);
  const categories = useCategories(ledger.id, categoryType ?? undefined);
  const previousCategoryType = useRef(categoryType);
  useEffect(() => {
    if (previousCategoryType.current !== categoryType) {
      setCategoryId('');
      previousCategoryType.current = categoryType;
    }
  }, [categoryType]);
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
    createEntry.isPending;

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
  if (normalizedName !== '' && amount !== '' && amountCents !== null) {
    const before = counterparty?.balance ?? 0;
    const delta = kind === 'LEND' ? amountCents : -amountCents;
    const repaymentDelta = before > 0 ? -amountCents : amountCents;
    const after = before + (kind === 'REPAYMENT' ? repaymentDelta : delta);

    if (canSettle && settle) {
      preview = '記完後兩清';
    } else if (repaymentExceedsBalance && repaymentOverage !== null) {
      preview = `超過欠款 ${formatMoney(repaymentOverage)}。要兩清請勾『以此結清』，或把多出的部分記成${before > 0 ? '借入' : '借出'}`;
    } else if (after === 0) {
      preview = '記完後：兩清';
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
    setKind(nextKind);
    setCategoryId('');
    // 結清只適用還款；切換種類時清掉，避免勾選套用到下一筆。
    setSettle(false);
  }

  function handleCounterpartyChange(nextName: string) {
    setCounterpartyName(nextName);
    setSelectedCounterparty(null);
    const nextCounterparty = findCounterparty(nextName, counterparties);
    if (kind === 'REPAYMENT' && (nextName.trim() === '' || nextCounterparty?.balance === 0)) {
      setKind('LEND');
      setSettle(false);
    }
  }

  function handleCounterpartyBlur() {
    if (kind === 'REPAYMENT' && !repaymentAvailable) {
      setKind('LEND');
      setSettle(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitDisabled || amountCents === null || amountCents <= 0) {
      return;
    }

    const request: CreateDebtEntryRequest = {
      counterparty: counterparty ? { id: counterparty.id } : { name: normalizedName },
      kind,
      amount: amountCents,
      date: new Date(dateTimestamp).toISOString(),
      record: { ledgerId: ledger.id, accountId },
      ...(title.trim() === '' ? {} : { title: title.trim() }),
      ...(categoryId === '' ? {} : { categoryId }),
      ...(note === '' ? {} : { note }),
      ...(canSettle && settle ? { settle: true } : {}),
    };

    createEntry.mutate(
      { ...request, idempotencyKey },
      {
        onSuccess: (response) => {
          setIdempotencyKey(createIdempotencyKey());
          // 一個對象常會連續記多筆；保留對象與種類，只清掉每筆通常不同的內容。
          setSelectedCounterparty((current) =>
            current?.id === response.counterparty.id ? response.counterparty : current,
          );
          setAmount('');
          setTitle('');
          setCategoryId('');
          setNote('');
          if (kind === 'REPAYMENT' && response.counterparty.balance === 0) {
            setKind('LEND');
            setSettle(false);
          }
          acceptSavedFields();
          onSaved?.();
        },
      },
    );
  }

  return (
    <form className={styles.form} onSubmit={handleSubmit} noValidate>
      <fieldset style={{ display: 'contents' }} disabled={createEntry.isPending}>
        <FormError error={createEntry.error} />

        <div onBlur={handleCounterpartyBlur}>
          <CounterpartyPicker
            value={counterpartyName}
            onChange={handleCounterpartyChange}
            onSelect={setSelectedCounterparty}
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
              onClick={() => handleKindChange(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>

        {repaymentHint && (
          <p className={styles.repaymentHint} role="status">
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
            required
            onChange={(event) => setAmount(event.target.value)}
          />
        </div>

        <div className={fieldLayoutStyles.row}>
          <TextField
            label="日期"
            type="date"
            value={date}
            required
            onChange={(event) => setDate(event.target.value)}
          />
          {categoryType !== null && (
            <CategoryPicker
              categories={categories.data ?? []}
              value={categoryId}
              allowClear
              onChange={setCategoryId}
            />
          )}
        </div>

        <Select
          label={accountLabel}
          value={accountId}
          required
          disabled={accounts.isLoading || accountsForSelection.length === 0}
          onChange={(event) => {
            accountTouched.current = true;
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

        <TextField
          label="名稱"
          value={title}
          maxLength={100}
          onChange={(event) => setTitle(event.target.value)}
        />

        <TextField
          label="備註"
          value={note}
          maxLength={500}
          onChange={(event) => setNote(event.target.value)}
        />

        {canSettle && (
          <label className={styles.toggle}>
            <input
              type="checkbox"
              checked={settle}
              onChange={(event) => setSettle(event.target.checked)}
            />
            以此結清
          </label>
        )}

        {preview && (
          <p className={styles.preview} role="status">
            {preview}
          </p>
        )}

        <div className={styles.actions}>
          <Button type="submit" variant={submitVariant} block={!onCancel} disabled={submitDisabled}>
            {createEntry.isPending ? '新增中…' : '新增'}
          </Button>
          {onCancel && (
            <Button type="button" variant="secondary" onClick={onCancel}>
              取消
            </Button>
          )}
        </div>
      </fieldset>
    </form>
  );
}
