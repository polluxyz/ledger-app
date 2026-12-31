import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { usePanelFormFields } from '../../app/panel-form-fields';
import { useFormSubmitFocus } from '../../app/use-form-submit-focus';
import { useTouchFormError } from '../../components/use-touch-form-error';
import { useMobileViewport } from '../../app/use-mobile-viewport';
import {
  centsToInput,
  computeSplitShares,
  computeSharesByKey,
  fillRemainingShares,
  isDebtTransactionType,
  parseMoneyInput,
  type Category,
  type CategoryType,
  type CreateTransactionRequest,
  type CreateSplitRequest,
  type Counterparty,
  type LedgerPerson,
  type LedgerSummary,
  type ManualTransactionType,
  type Split,
  type SplitMethod,
  type SplitParticipantInput,
  type SplitPrecision,
  type SplitType,
  type Transaction,
  type TransactionDraft,
  type UpdateSplitRequest,
  type UpdateTransactionRequest,
} from '@ledger/shared';
import { Button } from '../../components/Button';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { EntrySavedStatus } from '../../components/EntrySavedStatus';
import { OptionalEntryFields } from '../../components/OptionalEntryFields';
import { useEntrySaved } from '../../components/use-entry-saved';
import { FormError } from '../../components/FormError';
import { Select } from '../../components/Select';
import { TextField } from '../../components/TextField';
import { formatMoney, toDateInputValue, TRANSACTION_TYPE_LABELS } from '../../lib/format';
import { createIdempotencyKey } from '../../lib/idempotency-key';
import { selectableAccounts, useAccounts } from '../accounts/use-accounts';
import { useRecordDefaults } from '../accounts/use-record-defaults';
import { useCurrentUser } from '../auth/use-current-user';
import { useCategories } from '../categories/use-categories';
import { DebtEntryForm } from '../debts/DebtEntryForm';
import { useCreateCounterparty } from '../debts/use-debts';
import { useCreateLedgerPerson, useLedgerPeople } from '../ledger-people/use-ledger-people';
import {
  createDefaultLedgerSplitPeople,
  restoreLedgerSplitPeople,
  toLedgerSplitInput,
} from './ledger-split-form';
import { PaymentRow } from './PaymentRow';
import { LedgerSplitSection } from './LedgerSplitSection';
import { SplitOptionsView } from './SplitOptionsView';
import { SplitSection } from './SplitSection';
import {
  fillRemainingSharesByKey,
  SPLIT_ME_KEY,
  type SplitParticipantDraft,
  splitPreviewCounterpartyId,
} from './split-form';
import { useCreateSplit, useDeleteSplit, useUpdateSplit } from './use-splits';
import {
  useCreateTransaction,
  useTransactionDeletion,
  useUpdateTransaction,
} from './use-transactions';
import styles from './TransactionForm.module.css';
import { CategoryPicker } from './CategoryPicker';
import fieldLayoutStyles from './TransactionFieldLayout.module.css';
import { isLedgerWritable, useLedgers } from '../ledgers/use-ledgers';
import { canDeleteTransactionFromEditor } from './transaction-actions';

/** 新增模式的分段控制多一格「借還」：它不是交易型別，只是改渲染 DebtEntryForm。 */
type EntryTab = ManualTransactionType | 'DEBT';

/** 此選項只存在於 AI 草稿表單；字串格式不可能與 UUID 分類 id 重複。 */
const PROPOSED_CATEGORY_OPTION_ID = '__ai_proposed_category__';

interface TransactionFormProps {
  ledger: LedgerSummary;
  /** 有值＝編輯模式，欄位預填這一筆。 */
  transaction?: Transaction;
  /** 有值＝複製模式；只用來源預填欄位，不會傳入編輯 mutation。 */
  copyFrom?: Transaction;
  /** AI 草稿模式：欄位照草稿呈現，null 不套用手動新增預設值。 */
  draft?: TransactionDraft;
  draftNote?: string;
  idempotencyKey?: string;
  /** 下列欄位由複製模式外層提供，讓切帳本時可以重建整張表單。 */
  copySourceLedgerId?: string;
  copyIncludesPeople?: boolean;
  copyLedgerOptions?: LedgerSummary[];
  copyLedgersLoading?: boolean;
  onCopyLedgerChange?: (ledgerId: string) => void;
  replaceCopyLedger?: (apply: () => void) => void;
  replaceDebtForm?: (apply: () => void) => void;
  /** 從列選單選刪除時，直接打開表單原有的確認視窗。 */
  initialDeleteOpen?: boolean;
  /** 有值＝透過分帳端點編輯；會從 API 回應還原完整名單與分法。 */
  split?: Split;
  /** 編輯成功或 AI 草稿新增成功後呼叫。 */
  onSaved?: () => void;
  /** 讓頁面在草稿表單送出期間鎖住同一筆。 */
  onDraftSavingChange?: (saving: boolean) => boolean | void;
  /**
   * 編輯模式的「取消」。有傳才渲染那顆按鈕——新增表單是常駐的，沒有「取消」
   * 可言（phase-2h · D9）。
   */
  onCancel?: () => void;
  /**
   * 金額欄位的 `id`。右側欄要在「＋ 新增交易」被按下時把焦點送到金額欄
   * （spec 2i SC-35.3），但 `TextField` 不轉發 ref，所以改用呼叫端指定的 id
   * 去 `document.getElementById` 找它。不傳就沿用 `useId` 產生的值。
   */
  amountFieldId?: string;
  /** 新增表單從某個對象的往來帳開啟時，預先切到借還並帶入對象名字。 */
  initialDebtCounterparty?: string;
}

/**
 * 記一筆交易的表單，新增與編輯共用。
 *
 * 輸入框顯示以元為單位的字串；送出前由 shared 將字串解析成整數分，讓畫面與 API
 * 使用各自清楚的單位。
 *
 * 前端只做必填與輸入格式檢查。金額保留原文，由 shared 解析。真正的驗證
 * 一律由後端負責。失敗時訊息的內容仍來自後端，前端只把 `errorCode` 換成
 * 在地化字串（`lib/error-messages.ts`），對不到的代碼就原樣顯示。
 *
 * ## 為什麼新增與編輯是同一個元件（D1）
 *
 * 帳戶欄位依付款人是否為自己決定；付款人是自己時必須選帳戶，別人付時不顯示。
 * 這種規則只該有一份實作。
 * 分成兩個表單一開始好寫，但兩邊遲早分岔，而分岔的症狀是「新增得成、編輯卻被
 * 後端 400」——很難聯想到原因。
 *
 * ## 為什麼收的是整個 `ledger` 而不只是 id（SC-16）
 *
 * 帳戶屬於使用者而非帳本；付款人是自己時要選真正帳戶，付款人是別人時不送帳戶。
 *
 * ## 新增模式的第 4 格「借還」（3b-1 · W2）
 *
 * 選了「借還」，下面的欄位換成 `DebtEntryForm`（借出／借入／還款）。借還交易
 * 不能進編輯表單（後端 409 `DEBT_TRANSACTION_READ_ONLY`），所以那一格只在
 * 新增模式出現。
 */
export function TransactionForm(props: TransactionFormProps) {
  if (props.copyFrom) {
    return <CopyTransactionForm {...props} />;
  }
  return <TransactionFormForLedger {...props} />;
}

function CopyTransactionForm({
  ledger,
  copyFrom,
  replaceCopyLedger = (apply) => apply(),
  ...props
}: TransactionFormProps) {
  const ledgers = useLedgers(false);
  const [targetLedgerId, setTargetLedgerId] = useState(ledger.id);
  const options = (ledgers.data ?? []).filter(isLedgerWritable);
  const targetLedger = options.find((item) => item.id === targetLedgerId) ?? ledger;

  return (
    <TransactionFormForLedger
      key={targetLedger.id}
      {...props}
      ledger={targetLedger}
      copyFrom={copyFrom}
      copySourceLedgerId={ledger.id}
      copyIncludesPeople={targetLedger.id === ledger.id && ledger.kind === 'SHARED'}
      copyLedgerOptions={options}
      copyLedgersLoading={ledgers.isLoading}
      onCopyLedgerChange={(id) => {
        if (id !== targetLedger.id) replaceCopyLedger(() => setTargetLedgerId(id));
      }}
    />
  );
}

function TransactionFormForLedger({ ledger, transaction, split, ...props }: TransactionFormProps) {
  if (transaction?.merge != null) {
    return (
      <MergedTransactionForm
        ledger={ledger}
        transaction={transaction}
        initialDeleteOpen={props.initialDeleteOpen}
        onSaved={props.onSaved}
        onCancel={props.onCancel}
      />
    );
  }

  const hasLegacySplit = split !== undefined || transaction?.split != null;
  if (ledger.kind === 'SHARED' && !hasLegacySplit) {
    return (
      <SharedLedgerTransactionForm
        ledger={ledger}
        transaction={transaction}
        split={split}
        {...props}
      />
    );
  }

  return (
    <TransactionFormContent
      ledger={ledger}
      transaction={transaction}
      split={split}
      isSharedLedger={false}
      sharedPeople={undefined}
      sharedCurrentUserId={null}
      sharedLoadPending={false}
      createLedgerPerson={undefined}
      {...props}
    />
  );
}

interface MergedTransactionFormProps {
  ledger: LedgerSummary;
  transaction: Transaction;
  initialDeleteOpen?: boolean;
  onSaved?: () => void;
  onCancel?: () => void;
}

/** 只限制畫面回呼。寫入後重新取資料與解除鎖定仍由原流程完成。 */
function useMountedOnSaved(onSaved?: () => void) {
  const mounted = useRef(false);
  useLayoutEffect(() => {
    // StrictMode 重跑 effect 時，會再次登記同一張表單。
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return () => {
    if (mounted.current) onSaved?.();
  };
}

/** 合併來的交易只呈現決策 202 開放的欄位，金額、日期與型別只讀。 */
function MergedTransactionForm({
  ledger,
  transaction,
  initialDeleteOpen,
  onSaved: onSavedProp,
  onCancel,
}: MergedTransactionFormProps) {
  const formRef = useRef<HTMLFormElement>(null);
  const onSaved = useMountedOnSaved(onSavedProp);
  const isTransfer = transaction.type === 'TRANSFER';
  const hasCategory = transaction.type === 'EXPENSE' || transaction.type === 'INCOME';
  const categoryType: CategoryType = transaction.type === 'INCOME' ? 'INCOME' : 'EXPENSE';
  const categories = useCategories(ledger.id, categoryType);
  const accounts = useAccounts();
  const accountOptions = selectableAccounts(accounts.data ?? []);
  const updateTransaction = useUpdateTransaction(ledger.id);
  const [title, setTitle] = useState(transaction.title ?? '');
  const [categoryId, setCategoryId] = useState(transaction.category?.id ?? '');
  const [accountId, setAccountId] = useState(transaction.account?.id ?? '');
  const [accountSelectionTouched, setAccountSelectionTouched] = useState(false);
  const [toAccountId, setToAccountId] = useState(transaction.toAccount?.id ?? '');
  const [toAccountSelectionTouched, setToAccountSelectionTouched] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(initialDeleteOpen ?? false);
  const deleteTransaction = useTransactionDeletion(ledger.id, transaction.id, () => {
    setDeleteOpen(false);
    onSaved();
  });
  const [submissionError, setSubmissionError] = useState<unknown>(null);

  const selectedAccountId = accountOptions.some((account) => account.id === accountId)
    ? accountId
    : '';
  const otherAccounts = accountOptions.filter((account) => account.id !== selectedAccountId);
  const selectedToAccountId = otherAccounts.some((account) => account.id === toAccountId)
    ? toAccountId
    : isTransfer && transaction.toAccount === null
      ? ''
      : (otherAccounts[0]?.id ?? '');
  const shouldSendToAccount =
    isTransfer &&
    (toAccountSelectionTouched || selectedToAccountId !== (transaction.toAccount?.id ?? ''));
  const { isSaving, markEdited, runSaving, saving } = usePanelFormFields(
    { title, categoryId, accountId: selectedAccountId, toAccountId: selectedToAccountId },
    { trackEdits: true },
  );
  const pending = saving || accounts.isLoading || categories.isLoading;
  const error = submissionError ?? updateTransaction.error ?? deleteTransaction.error;
  const rememberSubmitFocus = useFormSubmitFocus(
    saving,
    updateTransaction.error ?? submissionError,
  );
  useTouchFormError(formRef, error);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isSaving()) return;
    rememberSubmitFocus(event);
    setSubmissionError(null);
    const input: UpdateTransactionRequest = {
      title,
      ...(hasCategory ? { categoryId } : {}),
      // 選回「選擇帳戶」（空值）不送：空字串不是合法的帳戶 id，後端會回 400。
      ...(accountSelectionTouched && selectedAccountId !== ''
        ? { accountId: selectedAccountId }
        : {}),
      ...(shouldSendToAccount && selectedToAccountId !== ''
        ? { toAccountId: selectedToAccountId }
        : {}),
    };

    void runSaving(async () => {
      await updateTransaction.mutateAsync({ transactionId: transaction.id, input });
      onSaved();
    }).catch(setSubmissionError);
  }

  return (
    <>
      <form ref={formRef} onSubmit={handleSubmit} noValidate>
        <fieldset disabled={saving} style={{ border: 'none', margin: 0, padding: 0 }}>
          <FormError error={error} />
          <TextField label="類型" value={TRANSACTION_TYPE_LABELS[transaction.type]} readOnly />
          <div className={fieldLayoutStyles.amount}>
            <TextField
              label="金額"
              type="number"
              value={centsToInput(transaction.amount)}
              readOnly
            />
          </div>
          <div className={fieldLayoutStyles.row}>
            <TextField
              label="日期"
              type="date"
              value={toDateInputValue(new Date(transaction.date))}
              readOnly
            />
            {hasCategory && (
              <CategoryPicker
                categories={categories.data ?? []}
                value={categoryId}
                onChange={(next) => {
                  markEdited('categoryId');
                  setCategoryId(next);
                }}
              />
            )}
          </div>
          {isTransfer ? (
            <>
              <Select
                label="轉出帳戶"
                value={selectedAccountId}
                required
                onChange={(event) => {
                  markEdited('accountId', 'toAccountId');
                  setAccountSelectionTouched(true);
                  setAccountId(event.target.value);
                }}
              >
                <option value="">選擇帳戶</option>
                {accountOptions.map((account) => (
                  <option key={account.id} value={account.id}>
                    {account.name}
                  </option>
                ))}
              </Select>
              <Select
                label="轉入帳戶"
                value={selectedToAccountId}
                required
                onChange={(event) => {
                  markEdited('toAccountId');
                  setToAccountSelectionTouched(true);
                  setToAccountId(event.target.value);
                }}
              >
                <option value="">選擇帳戶</option>
                {otherAccounts.map((account) => (
                  <option key={account.id} value={account.id}>
                    {account.name}
                  </option>
                ))}
              </Select>
            </>
          ) : (
            <Select
              label="帳戶"
              value={selectedAccountId}
              required
              onChange={(event) => {
                markEdited('accountId');
                setAccountSelectionTouched(true);
                setAccountId(event.target.value);
              }}
            >
              <option value="">選擇帳戶</option>
              {accountOptions.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.name}
                </option>
              ))}
            </Select>
          )}
          <TextField
            label="名稱"
            value={title}
            maxLength={200}
            onChange={(event) => {
              markEdited('title');
              setTitle(event.target.value);
            }}
          />
          <div className={styles.actions} data-touch-actions>
            <Button type="submit" block disabled={pending}>
              {pending ? '儲存中…' : '儲存'}
            </Button>
            {onCancel && (
              <Button type="button" variant="secondary" onClick={onCancel}>
                取消
              </Button>
            )}
            <Button
              type="button"
              variant="secondary"
              className={styles.deleteButton}
              onClick={() => {
                deleteTransaction.resetError();
                setDeleteOpen(true);
              }}
            >
              刪除
            </Button>
          </div>
        </fieldset>
      </form>
      <ConfirmDialog
        open={deleteOpen || deleteTransaction.pending || Boolean(deleteTransaction.error)}
        title="刪除交易"
        message="確定要刪除這筆交易嗎？刪除後無法復原。"
        confirmLabel="刪除"
        pendingLabel="刪除中…"
        error={deleteTransaction.error}
        isPending={deleteTransaction.pending}
        onCancel={() => {
          if (isSaving()) return;
          setDeleteOpen(false);
          deleteTransaction.resetError();
        }}
        onConfirm={() => {
          void runSaving(() => deleteTransaction.submit()).catch(() => {
            // 刪除確認視窗會顯示請求錯誤。
          });
        }}
      />
    </>
  );
}

interface TransactionFormContentProps extends TransactionFormProps {
  isSharedLedger: boolean;
  sharedPeople: LedgerPerson[] | undefined;
  sharedCurrentUserId: string | null;
  sharedLoadPending: boolean;
  createLedgerPerson: ReturnType<typeof useCreateLedgerPerson> | undefined;
}

/** 共享帳本才查詢自己與帳本名單，讓個人帳本不新增請求也不改表單路徑。 */
function SharedLedgerTransactionForm(props: TransactionFormProps) {
  const currentUser = useCurrentUser();
  const ledgerPeople = useLedgerPeople(props.ledger.id);
  const createLedgerPerson = useCreateLedgerPerson(props.ledger.id);

  return (
    <TransactionFormContent
      {...props}
      isSharedLedger
      sharedPeople={ledgerPeople.data}
      sharedCurrentUserId={currentUser.data?.id ?? null}
      sharedLoadPending={ledgerPeople.isLoading || currentUser.isLoading}
      createLedgerPerson={createLedgerPerson}
    />
  );
}

function TransactionFormContent({
  ledger,
  transaction,
  copyFrom,
  draft,
  draftNote,
  idempotencyKey: draftIdempotencyKey,
  copySourceLedgerId,
  copyIncludesPeople = false,
  copyLedgerOptions,
  copyLedgersLoading = false,
  onCopyLedgerChange,
  replaceDebtForm = (apply) => apply(),
  split,
  onSaved: onSavedProp,
  onDraftSavingChange,
  onCancel,
  amountFieldId,
  initialDebtCounterparty,
  initialDeleteOpen,
  isSharedLedger,
  sharedPeople,
  sharedCurrentUserId,
  sharedLoadPending,
  createLedgerPerson,
}: TransactionFormContentProps) {
  const mobile = useMobileViewport();
  const { saved, setSaved } = useEntrySaved();
  const pagesRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const onSaved = useMountedOnSaved(onSavedProp);
  const [idempotencyKey, setIdempotencyKey] = useState(createIdempotencyKey);
  const ledgerId = ledger.id;
  const isEdit = transaction !== undefined || split !== undefined;

  /**
   * 這張表單只處理使用者自己記得出來的 3 種型別（`ManualTransactionType`）。
   *
   * 借還的 4 種由債務端點產生，一般交易端點連改都不讓改（409
   * `DEBT_TRANSACTION_READ_ONLY`），所以列表也不會替借還交易打開這張表單。
   * 這裡仍然問一次而不是直接斷言型別：斷言只是把編譯器噤聲，真有借還交易被送
   * 進來時會一路送出一個後端必拒的 body；退回「支出」至少是個講得通的狀態。
   */
  const [type, setType] = useState<ManualTransactionType>(
    draft
      ? draft.type
      : split
        ? split.type
        : copyFrom && !isDebtTransactionType(copyFrom.type)
          ? copyFrom.type
          : transaction && !isDebtTransactionType(transaction.type)
            ? transaction.type
            : 'EXPENSE',
  );
  const [isDebtTab, setIsDebtTab] = useState(!isEdit && Boolean(initialDebtCounterparty));
  const tab: EntryTab = isDebtTab ? 'DEBT' : type;
  const [amount, setAmount] = useState(
    draft
      ? draft.amount === null
        ? ''
        : centsToInput(draft.amount)
      : split
        ? centsToInput(
            split.payer
              ? (split.participants.find((person) => person.counterpartyId === null)?.share ??
                  split.total)
              : split.total,
          )
        : transaction
          ? centsToInput(transaction.amount)
          : copyFrom
            ? centsToInput(copyFrom.amount)
            : '',
  );
  const [date, setDate] = useState(() =>
    draft
      ? (draft.date ?? '')
      : toDateInputValue(
          split ? new Date(split.date) : transaction ? new Date(transaction.date) : undefined,
        ),
  );
  const [categoryId, setCategoryId] = useState(
    draft
      ? draft.categoryId === null && draft.newCategoryName !== null
        ? PROPOSED_CATEGORY_OPTION_ID
        : (draft.categoryId ?? '')
      : (split?.category.id ??
          transaction?.category?.id ??
          (copyFrom && ledger.id === copySourceLedgerId ? (copyFrom.category?.id ?? '') : '')),
  );
  const [accountId, setAccountId] = useState(
    draft
      ? (draft.accountId ?? '')
      : (split?.account?.id ?? transaction?.account?.id ?? copyFrom?.account?.id ?? ''),
  );
  const [accountSelectionTouched, setAccountSelectionTouched] = useState(false);
  const [sharedPayerPersonId, setSharedPayerPersonId] = useState<string | null>(
    transaction?.payer?.id ?? (copyIncludesPeople ? (copyFrom?.payer?.id ?? null) : null),
  );
  const [sharedPayerChanged, setSharedPayerChanged] = useState(false);
  const [toAccountId, setToAccountId] = useState(
    draft
      ? (draft.toAccountId ?? '')
      : (transaction?.toAccount?.id ?? copyFrom?.toAccount?.id ?? ''),
  );
  const [title, setTitle] = useState(
    draft ? (draft.title ?? '') : (split?.title ?? transaction?.title ?? copyFrom?.title ?? ''),
  );
  const [note, setNote] = useState(
    draft ? (draftNote ?? '') : (split?.note ?? transaction?.note ?? copyFrom?.note ?? ''),
  );
  const [paymentMode, setPaymentMode] = useState<'account' | 'counterparty' | 'self'>(() =>
    split?.payer ||
    (isSharedLedger && (transaction?.payer || (copyIncludesPeople && copyFrom?.payer)))
      ? 'counterparty'
      : 'account',
  );
  const [payerName, setPayerName] = useState(
    split?.payer?.name ??
      (isSharedLedger
        ? (transaction?.payer?.name ?? (copyIncludesPeople ? copyFrom?.payer?.name : undefined))
        : undefined) ??
      '',
  );
  const [selectedPayer, setSelectedPayer] = useState<{
    counterpartyId: string;
    name: string;
  } | null>(split?.payer ?? null);
  const [splitSelected, setSplitEnabled] = useState(() =>
    isSharedLedger
      ? draft !== undefined
        ? false
        : copyFrom !== undefined
          ? copyIncludesPeople && copyFrom.ledgerSplit !== null
          : transaction === undefined && split === undefined
            ? true
            : transaction?.ledgerSplit != null
      : split !== undefined,
  );
  const [splitMethod, setSplitMethod] = useState<SplitMethod>(split?.method ?? 'EQUAL');
  const [splitPrecision, setSplitPrecision] = useState<SplitPrecision>(split?.precision ?? 'CENT');
  const [participants, setParticipants] = useState<SplitParticipantDraft[]>(() =>
    split
      ? withMeRow(
          split.participants.map((person, index) => ({
            key:
              person.counterpartyId ??
              (person.name === null ? SPLIT_ME_KEY : `new:${person.name || index}`),
            counterpartyId: person.counterpartyId,
            name: person.counterpartyId === null ? '我' : (person.name ?? ''),
            isMe: person.counterpartyId === null,
            included: true,
            amountFixed: split.method === 'AMOUNT',
            amountInput: split.method === 'AMOUNT' ? centsToInput(person.share) : '',
            amountValue: person.share,
            ratioFixed: split.method === 'RATIO' && person.ratio !== null,
            ratioInput: person.ratio === null ? '' : centsToInput(person.ratio),
            ratioValue: person.ratio ?? 0,
          })),
        )
      : [makeMeParticipant()],
  );
  const [ledgerSplitParticipants, setLedgerSplitParticipants] = useState<SplitParticipantDraft[]>(
    [],
  );
  const [ledgerSplitReady, setLedgerSplitReady] = useState(!isSharedLedger);
  const [splitOptionsOpen, setSplitOptionsOpen] = useState(false);
  const splitScroll = useRef(0);
  const splitOpener = useRef<HTMLElement | null>(null);
  function openSplitOptions() {
    splitOpener.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSplitOptionsOpen(true);
  }
  useLayoutEffect(() => {
    const dialog = pagesRef.current?.closest<HTMLDialogElement>('dialog[data-touch-panel]');
    if (!dialog) return;
    if (splitOptionsOpen) {
      splitScroll.current = dialog.scrollTop;
      dialog.scrollTop = 0;
      dialog
        .querySelector<HTMLElement>('[aria-label="分帳選項"] button')
        ?.focus({ preventScroll: true });
    } else {
      dialog.scrollTop = splitScroll.current;
      splitOpener.current?.focus({ preventScroll: true });
      splitOpener.current = null;
    }
  }, [mobile, splitOptionsOpen]);
  const [deleteSplitOpen, setDeleteSplitOpen] = useState(false);
  const [deleteTransactionOpen, setDeleteTransactionOpen] = useState(initialDeleteOpen ?? false);
  const [splitEditWarningOpen, setSplitEditWarningOpen] = useState(false);
  const [submissionError, setSubmissionError] = useState<unknown>(null);
  const createdCounterparties = useRef(new Map<string, string>());
  const createdLedgerPayers = useRef(new Map<string, LedgerPerson>());
  const [ledgerSplitInitKey, setLedgerSplitInitKey] = useState('');
  const [mappedCategoryLedgerId, setMappedCategoryLedgerId] = useState('');

  // 借還暫時蓋住交易欄位，保留進入借還前的交易類型。
  const splitEnabled = type !== 'TRANSFER' && splitSelected;

  /**
   * 轉帳沒有分類，但 hook 需要一個型別。這時沿用支出即可——分類欄位根本不會渲染，
   * 拿到的清單不會被用到。
   */
  const categoryType: CategoryType = type === 'TRANSFER' ? 'EXPENSE' : type;
  const categories = useCategories(ledgerId, categoryType);
  const proposedCategory: Category | null =
    draft !== undefined &&
    draft.type !== 'TRANSFER' &&
    draft.type === type &&
    draft.categoryId === null &&
    draft.newCategoryName !== null
      ? {
          id: PROPOSED_CATEGORY_OPTION_ID,
          name: `＋${draft.newCategoryName}`,
          type: draft.type,
          sortOrder: Number.MAX_SAFE_INTEGER,
          icon: null,
          createdAt: '1970-01-01T00:00:00.000Z',
        }
      : null;
  const categoryOptions = [
    ...(categories.data ?? []),
    ...(proposedCategory === null ? [] : [proposedCategory]),
  ];
  const categoryIsSelectable =
    type === 'TRANSFER' ||
    categoryOptions.some((option) => option.id === categoryId && option.type === type);
  const copyCategoryType: CategoryType | undefined = copyFrom?.category
    ? copyFrom.type === 'INCOME'
      ? 'INCOME'
      : 'EXPENSE'
    : undefined;
  const copyCategories = useCategories(
    copyFrom?.category && copySourceLedgerId !== ledgerId ? ledgerId : null,
    copyCategoryType,
  );
  const accounts = useAccounts();
  const recordDefaults = useRecordDefaults(ledgerId);
  const accountOptions = selectableAccounts(accounts.data ?? []);
  const createTransaction = useCreateTransaction(ledgerId);
  const updateTransaction = useUpdateTransaction(ledgerId);
  const deleteTransaction = useTransactionDeletion(ledgerId, transaction?.id, () => {
    setDeleteTransactionOpen(false);
    onSaved();
  });
  const createCounterparty = useCreateCounterparty();
  const createSplit = useCreateSplit();
  const updateSplit = useUpdateSplit();
  const deleteSplit = useDeleteSplit();
  const ledgerPeople = sharedPeople ?? [];
  const mePersonId =
    ledgerPeople.find((person) => person.userId === sharedCurrentUserId)?.id ?? null;
  const isSharedSelf = isSharedLedger && mePersonId !== null && sharedPayerPersonId === mePersonId;
  const isBlankEntry = !isEdit && !copyFrom && !draft;
  const copyLedgerUnavailable =
    copyFrom !== undefined && !(copyLedgerOptions ?? []).some((option) => option.id === ledgerId);
  const error =
    submissionError ??
    createLedgerPerson?.error ??
    (split
      ? (updateSplit.error ?? deleteSplit.error)
      : isEdit
        ? (updateTransaction.error ?? createSplit.error)
        : (createTransaction.error ?? createSplit.error));
  const amountCents = parseMoneyInput(amount);
  const hasSyncedSplitEntries =
    split?.participants.some((person) => person.sync === 'SYNCED') ?? false;

  function createCategoryInput(): Pick<CreateTransactionRequest, 'categoryId' | 'newCategoryName'> {
    if (type === 'TRANSFER') return {};
    if (
      draft !== undefined &&
      draft.type === type &&
      draft.categoryId === null &&
      draft.newCategoryName !== null &&
      categoryId === PROPOSED_CATEGORY_OPTION_ID
    ) {
      return { newCategoryName: draft.newCategoryName };
    }
    if (categoryId === PROPOSED_CATEGORY_OPTION_ID) return {};
    return { categoryId };
  }

  /**
   * 帳戶欄位鎖住＝這筆的帳戶被隱私規則遮住，且不是目前使用者的臨時帳戶。
   *
   * `account` 只在帳戶不屬於目前檢視者，或這筆依法不經過帳戶時才是 `null`。
   * `accountPending` 指向自己的臨時帳戶，因此那種交易仍可選真正帳戶。
   *
   * 這種情況下前端拿不到原本的帳戶 id，送出時就**不帶 `accountId`**，由後端沿用原值，
   * 避免把別人的交易改記到自己的戶頭。
   */
  const accountLocked =
    transaction !== undefined &&
    split === undefined &&
    transaction.account === null &&
    !transaction.accountPending &&
    !(isSharedLedger && (sharedPayerChanged || sharedPayerPersonId !== mePersonId));
  const showAccountField = !accountLocked;

  /**
   * 只接受真正帳戶，不在選單裡的 id（例如臨時帳戶）一律不用，免得它落進送出的 request。
   *
   * 新增時的預設順序（3h W177）：使用者選過的 → 我在這本帳本最近用的帳戶（`useRecordDefaults`）
   * → 第一個可選帳戶。最後一層照 3h 之前的做法保留：多數人只有一個「現金」，從沒記過帳的
   * 新使用者也不必碰這個欄位。共享帳本改成自己付款時例外，留空讓使用者明確選。
   *
   * 刻意用「推導顯示值」而非 useEffect 去 setState：後者會多觸發一輪渲染，state 只保存
   * 使用者的明確選擇。
   */
  const defaultAccountId =
    draft === undefined && !isEdit && !accountSelectionTouched && !recordDefaults.isFetching
      ? (recordDefaults.data?.accountId ?? '')
      : '';
  const fallbackAccountId =
    draft === undefined &&
    !isEdit &&
    !accountSelectionTouched &&
    !(isSharedLedger && sharedPayerChanged)
      ? (accountOptions[0]?.id ?? '')
      : '';
  const selectedAccountId = showAccountField
    ? accountOptions.some((account) => account.id === accountId)
      ? accountId
      : accountOptions.some((account) => account.id === defaultAccountId)
        ? defaultAccountId
        : fallbackAccountId
    : '';
  /** 轉入帳戶不能與轉出帳戶相同（後端回 400 TRANSFER_SAME_ACCOUNT），預設挑第一個不同的。 */
  const otherAccounts = accountOptions.filter((account) => account.id !== selectedAccountId);
  const selectedToAccountId = showAccountField
    ? toAccountId && toAccountId !== selectedAccountId
      ? toAccountId
      : draft === undefined
        ? (otherAccounts[0]?.id ?? '')
        : ''
    : '';

  const { acceptSavedFields, hasEditedField, isSaving, markEdited, runSaving, saving } =
    usePanelFormFields(
      {
        // 一般新增選類型本身不算輸入。草稿、複製與編輯有預填類型。
        type: isBlankEntry ? null : type,
        amount,
        date,
        categoryId,
        accountId: selectedAccountId,
        toAccountId: selectedToAccountId,
        title,
        note,
        paymentMode: isSharedSelf ? 'account' : paymentMode,
        payerName: isSharedSelf ? '' : payerName,
        payerId: isSharedLedger
          ? isSharedSelf
            ? null
            : sharedPayerPersonId
          : (selectedPayer?.counterpartyId ?? null),
        splitSelected,
        splitMethod,
        splitPrecision,
        participants: isSharedLedger ? ledgerSplitParticipants : participants,
      },
      { trackEdits: true },
    );
  const pending = saving || sharedLoadPending || !ledgerSplitReady;
  const rememberSubmitFocus = useFormSubmitFocus(saving, error);
  useTouchFormError(formRef, error);

  if (
    copyFrom &&
    copySourceLedgerId !== ledgerId &&
    mappedCategoryLedgerId !== ledgerId &&
    copyCategories.isSuccess
  ) {
    setMappedCategoryLedgerId(ledgerId);
    const mappedCategory =
      copyCategories.data.find((category) => category.name === copyFrom.category?.name)?.id ?? '';
    if (!hasEditedField('categoryId')) setCategoryId(mappedCategory);
  }

  const nextInitKey = `${ledgerId}:${transaction?.id ?? copyFrom?.id ?? 'new'}`;
  if (
    isSharedLedger &&
    sharedCurrentUserId !== null &&
    sharedPeople !== undefined &&
    ledgerSplitInitKey !== nextInitKey
  ) {
    setLedgerSplitInitKey(nextInitKey);

    const savedSplit = copyFrom
      ? copyIncludesPeople
        ? copyFrom.ledgerSplit
        : null
      : (transaction?.ledgerSplit ?? null);
    const initialParticipants = savedSplit
      ? restoreLedgerSplitPeople(sharedPeople, mePersonId, savedSplit)
      : createDefaultLedgerSplitPeople(sharedPeople, mePersonId);
    const initialSplitEnabled =
      savedSplit !== null ||
      (draft === undefined &&
        copyFrom === undefined &&
        transaction === undefined &&
        split === undefined);
    if (!hasEditedField('participants')) setLedgerSplitParticipants(initialParticipants);
    if (!hasEditedField('splitSelected')) setSplitEnabled(initialSplitEnabled);
    if (!hasEditedField('splitMethod')) setSplitMethod(savedSplit?.method ?? 'EQUAL');
    if (!hasEditedField('splitPrecision')) setSplitPrecision(savedSplit?.precision ?? 'CENT');
    setLedgerSplitReady(true);
  }

  /**
   * 帳戶鎖住時也不給轉帳（D3）：把別人的支出改成轉帳的話，轉出沿用他的帳戶、
   * 轉入是我的，後端會接受，變成一筆「從他的戶頭轉到我的戶頭」的交易。
   * 反方向（他的轉帳改成支出）允許，錢還留在他的帳戶；改完之後這顆鈕就消失、
   * 回不去——這個情況罕見，而且不可逆的方向是安全的那一邊。
   *
   * 共享帳本的 `accountLocked` 會在付款人是別人時放開，好讓付款人列畫出來（3e W98）；
   * 但「這筆原本的帳戶不是我的」並沒有改變，所以轉帳另外看回應裡的帳戶。
   */
  const accountBelongsToOthers =
    transaction !== undefined &&
    split === undefined &&
    transaction.account === null &&
    !transaction.accountPending;
  const canTransfer = !accountLocked && !accountBelongsToOthers;
  const showTransferButton = (canTransfer && split === undefined) || type === 'TRANSFER';
  /** 轉帳至少要有兩個帳戶。與其讓使用者送出後撞 400，不如先說清楚。 */
  const transferBlocked = type === 'TRANSFER' && showAccountField && otherAccounts.length === 0;

  /**
   * 分段控制的選項清單。轉帳不一定畫得出來（見 `showTransferButton`）、借還只在
   * 新增模式存在，所以清單是動態的——滑動方塊的寬度與位移都依這份清單算，
   * 少一格時位置才不會算歪。
   */
  const typeOptions: { value: EntryTab; label: string }[] = [
    { value: 'EXPENSE', label: '支出' },
    { value: 'INCOME', label: '收入' },
    ...(showTransferButton ? [{ value: 'TRANSFER' as const, label: '轉帳' }] : []),
    ...(!isEdit ? [{ value: 'DEBT' as const, label: '借還' }] : []),
  ];
  // 找不到（理論上不會）就當第一格，方塊至少停在一個合理的位置。
  const selectedTypeIndex = Math.max(
    typeOptions.findIndex((option) => option.value === tab),
    0,
  );

  /**
   * 切換分頁時一併清掉已選分類——換了型別就是換一組分類，先前選的多半已不在清單中。
   *
   * 刻意在事件處理裡一次改完，而非用 useEffect 事後補救：後者會多觸發一輪
   * 渲染（cascading render），React 也不建議這樣用。
   */
  function handleTypeChange(nextType: EntryTab) {
    if (isSaving() || nextType === tab) return;
    const changeType = () => {
      setIsDebtTab(nextType === 'DEBT');
      if (nextType === 'DEBT' || nextType === type) return;
      markEdited('type', 'categoryId');
      setType(nextType);
      setCategoryId('');
      if (nextType === 'TRANSFER') {
        // 新增時暫時隱藏分帳。切回收支時沿用原先的選擇。
        if (!isBlankEntry) {
          markEdited('splitSelected');
          setSplitEnabled(false);
        }
        if (isSharedLedger) {
          markEdited('paymentMode', 'payerId', 'payerName');
          if (sharedPayerChanged || (sharedPayerPersonId !== null && !isSharedSelf)) {
            markEdited('accountId', 'toAccountId');
          }
          setPaymentMode('account');
          setSharedPayerPersonId(mePersonId);
          setSharedPayerChanged(false);
          setPayerName('');
        }
      }
    };
    if (tab === 'DEBT') replaceDebtForm(changeType);
    else changeType();
  }

  const exactSharedPayer = ledgerPeople.find(
    (person) => person.id !== mePersonId && person.name === payerName.trim(),
  );
  const selectedSharedPayer = ledgerPeople.find((person) => person.id === sharedPayerPersonId);
  const sharedPayerIsOther =
    isSharedLedger &&
    paymentMode === 'counterparty' &&
    (sharedPayerPersonId !== null ? sharedPayerPersonId !== mePersonId : payerName.trim() !== '');
  const isPayerOther = isSharedLedger
    ? sharedPayerIsOther
    : selectedPayer !== null || (payerName.trim() !== '' && payerName.trim() !== '我');
  const payerDisplayName = isSharedLedger
    ? (selectedSharedPayer?.name ?? payerName.trim())
    : (selectedPayer?.name ?? payerName.trim());
  const paymentRowMode = isSharedSelf && paymentMode === 'counterparty' ? 'account' : paymentMode;
  const previewPayerId =
    selectedPayer?.counterpartyId ??
    (isPayerOther && !isSharedLedger ? `new:${selectedPayer?.name ?? payerName.trim()}` : null);
  const sharedPayerKey = isPayerOther
    ? (sharedPayerPersonId ?? exactSharedPayer?.id ?? `new:${payerDisplayName.trim()}`)
    : mePersonId;
  const sharedPayerPersonIdForSection = isPayerOther
    ? (sharedPayerPersonId ?? exactSharedPayer?.id ?? null)
    : mePersonId;
  const splitPeople =
    splitEnabled && !isPayerOther
      ? participants.filter((person) => person.included)
      : [makeMeParticipant()];
  const previewMethod: SplitMethod = isPayerOther ? 'EQUAL' : splitMethod;
  const previewPrecision: SplitPrecision = isPayerOther ? 'CENT' : splitPrecision;
  const filledCustomValues =
    previewMethod === 'EQUAL'
      ? null
      : fillRemainingShares({
          total: amountCents ?? 0,
          method: previewMethod,
          precision: previewPrecision,
          payerCounterpartyId: previewPayerId,
          participants: splitPeople.map((person) => ({
            counterpartyId: splitPreviewCounterpartyId(person),
            value:
              splitMethod === 'AMOUNT'
                ? person.amountFixed
                  ? person.amountValue
                  : undefined
                : person.ratioFixed
                  ? person.ratioValue
                  : undefined,
          })),
        });
  const splitPreviewInput: SplitParticipantInput[] = splitPeople.map((person, index) => ({
    counterpartyId: splitPreviewCounterpartyId(person),
    ...(previewMethod === 'AMOUNT' && filledCustomValues
      ? { amount: filledCustomValues.values[index]! }
      : {}),
    ...(previewMethod === 'RATIO' && filledCustomValues
      ? { ratio: filledCustomValues.values[index]! }
      : {}),
  }));
  const splitPreview =
    type !== 'TRANSFER' && amountCents !== null && amountCents > 0
      ? computeSplitShares({
          total: amountCents,
          method: previewMethod,
          precision: previewPrecision,
          payerCounterpartyId: previewPayerId,
          participants: splitPreviewInput,
        })
      : null;
  const previewShares =
    splitEnabled && !isPayerOther && splitPreview?.ok
      ? new Map(splitPeople.map((person, index) => [person.key, splitPreview.shares[index]!]))
      : null;
  const myShareIndex = splitPeople.findIndex((person) => person.isMe);
  const myShare = isPayerOther
    ? splitPreview?.ok
      ? splitPreview.shares[myShareIndex]!
      : undefined
    : splitEnabled
      ? splitPreview?.ok && myShareIndex >= 0
        ? splitPreview.shares[myShareIndex]!
        : undefined
      : (amountCents ?? undefined);
  const paymentPreview =
    isPayerOther && myShare !== undefined
      ? {
          from: type === 'EXPENSE' ? '我' : payerDisplayName,
          to: type === 'EXPENSE' ? payerDisplayName : '我',
          amount: myShare,
          srText:
            type === 'EXPENSE'
              ? `你欠${payerDisplayName} ${formatMoney(myShare)}`
              : `${payerDisplayName}欠你 ${formatMoney(myShare)}`,
        }
      : null;
  const activeLedgerSplitPeople = ledgerSplitParticipants.filter((person) => person.included);
  const ledgerFilledCustomValues =
    splitMethod === 'EQUAL'
      ? null
      : fillRemainingSharesByKey({
          total: amountCents ?? 0,
          method: splitMethod,
          precision: splitPrecision,
          payerKey: sharedPayerKey,
          participants: activeLedgerSplitPeople.map((person) => ({
            key: person.key,
            value:
              splitMethod === 'AMOUNT'
                ? person.amountFixed
                  ? person.amountValue
                  : undefined
                : person.ratioFixed
                  ? person.ratioValue
                  : undefined,
          })),
        });
  const ledgerFilledCustomValuesByKey = ledgerFilledCustomValues
    ? new Map(
        activeLedgerSplitPeople.map((person, index) => [
          person.key,
          ledgerFilledCustomValues.values[index]!,
        ]),
      )
    : undefined;
  const ledgerSplitPreview =
    type !== 'TRANSFER' && amountCents !== null && amountCents > 0
      ? computeSharesByKey({
          total: amountCents,
          method: splitMethod,
          precision: splitPrecision,
          payerKey: sharedPayerKey,
          participants: activeLedgerSplitPeople.map((person, index) => ({
            key: person.key,
            ...(splitMethod === 'AMOUNT' && ledgerFilledCustomValues
              ? { amount: ledgerFilledCustomValues.values[index]! }
              : {}),
            ...(splitMethod === 'RATIO' && ledgerFilledCustomValues
              ? { ratio: ledgerFilledCustomValues.values[index]! }
              : {}),
          })),
        })
      : null;
  const ledgerPreviewShares = ledgerSplitPreview?.ok
    ? new Map(
        activeLedgerSplitPeople.map((person, index) => [
          person.key,
          ledgerSplitPreview.shares[index]!,
        ]),
      )
    : null;
  const needsAccount = showAccountField && (type === 'TRANSFER' || !isPayerOther);
  const needsSharedPayer =
    isSharedLedger && type !== 'TRANSFER' && paymentRowMode === 'counterparty' && !isPayerOther;

  function clearFixedValues(people: SplitParticipantDraft[]) {
    return people.map((person) => ({
      ...person,
      amountFixed: false,
      amountInput: '',
      amountValue: 0,
      ratioFixed: false,
      ratioInput: '',
      ratioValue: 0,
    }));
  }

  function newParticipant(counterpartyId: string | null, name: string): SplitParticipantDraft {
    return {
      key: counterpartyId ?? `new:${name.trim()}`,
      counterpartyId,
      name,
      isMe: false,
      included: true,
      amountFixed: false,
      amountInput: '',
      amountValue: 0,
      ratioFixed: false,
      ratioInput: '',
      ratioValue: 0,
    };
  }

  function handlePayerSelect(counterparty: Counterparty | null) {
    markEdited('payerId', 'payerName');
    setSelectedPayer(
      counterparty ? { counterpartyId: counterparty.id, name: counterparty.displayName } : null,
    );
    if (counterparty) {
      setPayerName(counterparty.displayName);
    }
  }

  function handlePayerModeChange(nextMode: 'account' | 'counterparty' | 'self') {
    markEdited('paymentMode', 'payerId', 'payerName');
    if (isSharedLedger) {
      const payerWasOther = isPayerOther;
      setPaymentMode(nextMode);
      if (nextMode !== 'counterparty' || !payerWasOther) {
        markEdited('accountId', 'toAccountId');
        setSharedPayerPersonId(null);
        setPayerName('');
        setAccountId('');
        setSharedPayerChanged(true);
      }
      return;
    }

    setPaymentMode(nextMode);
    if (nextMode !== 'counterparty') {
      setSelectedPayer(null);
      setPayerName('');
    } else if (!isPayerOther) {
      setPayerName('');
    }
  }

  function handlePayerNameChange(name: string) {
    markEdited('payerName');
    setPayerName(name);
    if (isSharedLedger) {
      markEdited('payerId', 'accountId', 'toAccountId');
      setSharedPayerPersonId(null);
      setAccountId('');
      setSharedPayerChanged(true);
    }
  }

  function handleLedgerPayerSelect(person: LedgerPerson | null) {
    markEdited('payerId', 'payerName', 'accountId', 'toAccountId');
    setSharedPayerPersonId(person?.id ?? null);
    if (person) setPayerName(person.name);
    setAccountId('');
    setSharedPayerChanged(true);
  }

  function toggleSplit(enabled: boolean) {
    markEdited('splitSelected');
    setSplitEnabled(enabled);
    if (!enabled) {
      setSplitOptionsOpen(false);
      return;
    }
    markEdited('participants');
    setParticipants((current) => {
      let next = current.filter((person) => person.included);
      if (next.length === 0) next = [makeMeParticipant()];
      return clearFixedValues(next);
    });
  }

  function toggleLedgerSplit(enabled: boolean) {
    markEdited('splitSelected');
    setSplitEnabled(enabled);
    if (!enabled) setSplitOptionsOpen(false);
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isSaving()) return;
    if (date === '') return;
    if (amountCents === null || amountCents <= 0) {
      return;
    }
    if (!categoryIsSelectable) return;
    if (needsAccount && selectedAccountId === '') return;
    if (isSharedLedger && splitEnabled && !ledgerSplitPreview?.ok) return;
    if (
      needsSharedPayer ||
      (isSharedLedger && splitEnabled && activeLedgerSplitPeople.length === 0)
    )
      return;
    if (type === 'TRANSFER' && selectedToAccountId === '') return;

    rememberSubmitFocus(event);
    submitTransactionOrSplit();
  }

  function submitTransactionOrSplit(confirmedSyncedEdit = false) {
    if (isSaving() || !categoryIsSelectable) return;
    if (split && hasSyncedSplitEntries && !confirmedSyncedEdit) {
      setSplitEditWarningOpen(true);
      return;
    }
    if (isSharedLedger && splitEnabled && !ledgerSplitPreview?.ok) return;
    void runSaving(async () => {
      if (draft !== undefined && onDraftSavingChange?.(true) === false) return;
      try {
        await writeTransactionOrSplit();
      } finally {
        if (draft !== undefined) onDraftSavingChange?.(false);
      }
    }).catch(setSubmissionError);
  }

  async function writeTransactionOrSplit() {
    setSubmissionError(null);
    // 草稿由跨頁狀態管理，入帳成功後即使原表單已卸載也要結清。
    const onDraftSaved = onSavedProp;
    async function resolveName(name: string): Promise<string> {
      const normalized = name.trim();
      // 重試時沿用已建立的對象，讓同一筆交易送出相同的對象 id。
      const cached = createdCounterparties.current.get(normalized);
      if (cached) return cached;
      const created = await createCounterparty.mutateAsync({ name: normalized });
      createdCounterparties.current.set(normalized, created.id);
      return created.id;
    }

    const originalDate = split?.date ?? transaction?.date;
    // 日期沒改就沿用原時間，避免只改金額卻改動交易排序。
    const isoDate =
      originalDate !== undefined && date === toDateInputValue(new Date(originalDate))
        ? originalDate
        : new Date(date).toISOString();

    if (isSharedLedger && type !== 'TRANSFER') {
      let createdPayerPerson: LedgerPerson | null = null;
      let payerPersonId: string;
      if (paymentRowMode !== 'counterparty') {
        if (!mePersonId) return;
        payerPersonId = mePersonId;
      } else if (sharedPayerPersonId && sharedPayerPersonId !== mePersonId) {
        payerPersonId = sharedPayerPersonId;
      } else {
        const normalizedName = payerName.trim();
        if (normalizedName === '') return;
        const existing = ledgerPeople.find(
          (person) => person.id !== mePersonId && person.name === normalizedName,
        );
        if (existing) {
          payerPersonId = existing.id;
        } else {
          // 新增成功後，人員清單可能還在更新。重試先沿用收到的付款人。
          createdPayerPerson =
            createdLedgerPayers.current.get(normalizedName) ??
            (await createLedgerPerson!.mutateAsync({ name: normalizedName }));
          createdLedgerPayers.current.set(normalizedName, createdPayerPerson);
          payerPersonId = createdPayerPerson.id;
        }
      }

      const payerIsMe = payerPersonId === mePersonId;
      const ledgerSplitInput = splitEnabled
        ? toLedgerSplitInput(
            ledgerSplitParticipants,
            splitMethod,
            splitPrecision,
            ledgerFilledCustomValuesByKey,
          )
        : null;

      if (isEdit && transaction) {
        const input: UpdateTransactionRequest = {
          type,
          amount: amountCents!,
          date: isoDate,
          title,
          note,
          categoryId,
          // PATCH 省略付款人代表維持舊值，切回「我」時也必須明確帶自己的 id。
          payerPersonId,
          ...(payerIsMe && showAccountField ? { accountId: selectedAccountId } : {}),
          ledgerSplit: ledgerSplitInput,
        };
        await updateTransaction.mutateAsync({ transactionId: transaction.id, input });
        onSaved();
        return;
      }

      const input: CreateTransactionRequest = {
        type,
        amount: amountCents!,
        date: isoDate,
        ...createCategoryInput(),
        ...(payerIsMe ? {} : { payerPersonId }),
        ...(payerIsMe && showAccountField ? { accountId: selectedAccountId } : {}),
        ...(title === '' ? {} : { title }),
        ...(note === '' ? {} : { note }),
        ...(ledgerSplitInput === null ? {} : { ledgerSplit: ledgerSplitInput }),
      };
      await createTransaction.mutateAsync(input, draftIdempotencyKey ?? idempotencyKey);
      if (draft !== undefined) {
        onDraftSaved?.();
        return;
      }

      setIdempotencyKey(createIdempotencyKey());
      createdLedgerPayers.current.clear();
      const nextPeople = createdPayerPerson ? [...ledgerPeople, createdPayerPerson] : ledgerPeople;
      setLedgerSplitParticipants(createDefaultLedgerSplitPeople(nextPeople, mePersonId));
      setLedgerSplitReady(true);
      setSplitEnabled(true);
      setSplitMethod('EQUAL');
      setSplitPrecision('CENT');
      setSharedPayerPersonId(mePersonId);
      setSharedPayerChanged(false);
      setPaymentMode('account');
      setAccountId('');
      setPayerName('');
      setAmount('');
      if (mobile) setSaved(true);
      setTitle('');
      setNote('');
      acceptSavedFields();
      return;
    }

    const requiresSplit = split !== undefined || splitEnabled || isPayerOther;

    if (requiresSplit) {
      const splitType: SplitType = type === 'INCOME' ? 'INCOME' : 'EXPENSE';
      // 別人付時金額就是我的份額；舊多人名單保留在表單 state，但不影響這次送出。
      const requestMethod: SplitMethod = isPayerOther ? 'EQUAL' : splitMethod;
      const requestPrecision: SplitPrecision = isPayerOther ? 'CENT' : splitPrecision;
      const splitPeople = isPayerOther
        ? [makeMeParticipant()]
        : splitEnabled
          ? participants.filter((person) => person.included)
          : [makeMeParticipant()];
      const filled =
        requestMethod === 'EQUAL'
          ? null
          : fillRemainingShares({
              total: amountCents!,
              method: requestMethod,
              precision: requestPrecision,
              payerCounterpartyId: previewPayerId,
              participants: splitPeople.map((person) => ({
                counterpartyId: splitPreviewCounterpartyId(person),
                value:
                  splitMethod === 'AMOUNT'
                    ? person.amountFixed
                      ? person.amountValue
                      : undefined
                    : person.ratioFixed
                      ? person.ratioValue
                      : undefined,
              })),
            });
      const requestParticipants: SplitParticipantInput[] = [];
      for (let index = 0; index < splitPeople.length; index += 1) {
        const person = splitPeople[index]!;
        const counterpartyId = person.isMe
          ? null
          : (person.counterpartyId ?? (await resolveName(person.name)));
        requestParticipants.push({
          counterpartyId,
          ...(requestMethod === 'AMOUNT' && filled ? { amount: filled.values[index]! } : {}),
          ...(requestMethod === 'RATIO' && filled ? { ratio: filled.values[index]! } : {}),
        });
      }
      const payerId = isPayerOther
        ? (selectedPayer?.counterpartyId ?? (await resolveName(payerDisplayName)))
        : null;
      const input: UpdateSplitRequest = {
        type: splitType,
        ledgerId,
        categoryId,
        total: amountCents!,
        date: isoDate,
        title,
        note,
        payer: payerId === null ? null : { counterpartyId: payerId },
        ...(payerId === null && showAccountField ? { accountId: selectedAccountId } : {}),
        method: requestMethod,
        ...(requestMethod === 'AMOUNT' ? {} : { precision: requestPrecision }),
        participants: requestParticipants,
      };

      if (split) {
        await updateSplit.mutateAsync({ splitId: split.id, input });
        onSaved();
      } else {
        const createInput: CreateSplitRequest = {
          ...input,
          ...(title === '' ? { title: undefined } : {}),
          ...(note === '' ? { note: undefined } : {}),
          ...(transaction ? { fromTransactionId: transaction.id } : {}),
        };
        await createSplit.mutateAsync({
          ...createInput,
          idempotencyKey: draftIdempotencyKey ?? idempotencyKey,
        });
        if (draft !== undefined) {
          onDraftSaved?.();
          return;
        }
        if (isEdit) onSaved();
        else {
          setIdempotencyKey(createIdempotencyKey());
          createdCounterparties.current.clear();
          setAmount('');
          if (mobile) setSaved(true);
          setTitle('');
          setNote('');
          // 下一筆回到預設的「我付、不分」（W66）：分帳的人與付款人每筆都不同，留著反而容易記錯。
          setSplitEnabled(false);
          setSplitMethod('EQUAL');
          setSplitPrecision('CENT');
          setParticipants([makeMeParticipant()]);
          setPaymentMode('account');
          setSelectedPayer(null);
          setPayerName('');
          acceptSavedFields();
        }
      }
      return;
    }

    if (isEdit && transaction) {
      const input: UpdateTransactionRequest = {
        type,
        amount: amountCents!,
        date: isoDate,
        title,
        note,
        ...(type === 'TRANSFER' ? {} : { categoryId }),
        ...(showAccountField ? { accountId: selectedAccountId } : {}),
        ...(showAccountField && type === 'TRANSFER' ? { toAccountId: selectedToAccountId } : {}),
      };
      await updateTransaction.mutateAsync({ transactionId: transaction.id, input });
      onSaved();
      return;
    }

    await createTransaction.mutateAsync(
      {
        type,
        amount: amountCents!,
        date: isoDate,
        ...createCategoryInput(),
        accountId: selectedAccountId === '' ? undefined : selectedAccountId,
        toAccountId:
          type === 'TRANSFER' && selectedToAccountId !== '' ? selectedToAccountId : undefined,
        title: title === '' ? undefined : title,
        note: note === '' ? undefined : note,
      },
      draftIdempotencyKey ?? idempotencyKey,
    );
    if (draft !== undefined) {
      onDraftSaved?.();
      return;
    }
    setIdempotencyKey(createIdempotencyKey());
    createdCounterparties.current.clear();
    setAmount('');
    if (mobile) setSaved(true);
    setTitle('');
    setNote('');
    acceptSavedFields();
  }

  /**
   * 帳戶可以被刪光（後端只擋「有交易引用」的），但連動帳本的交易必須指定帳戶。
   * 那時若照常渲染表單，使用者面對的是一個空的下拉，按下送出必定得到 400，
   * 而畫面上沒有任何線索說明原因——解法還在另一個頁面。所以直接換成引導。
   *
   * 編輯別人的交易時不受影響：那時根本不需要自己的帳戶。
   */
  if (
    showAccountField &&
    !isPayerOther &&
    !(isSharedLedger && paymentRowMode === 'counterparty') &&
    !accounts.isLoading &&
    accountOptions.length === 0
  ) {
    return (
      <section>
        <p className={styles.legend} data-touch-legend>
          新增一筆交易
        </p>
        <p className={styles.blocked}>
          記帳前要先有一個帳戶。<Link to="/accounts">前往新增帳戶</Link>
        </p>
      </section>
    );
  }

  /* 分段控制兩種模式都畫，差別只在選項清單（編輯模式沒有「借還」那格）。 */
  const segmented = (
    <div className={styles.types}>
      {/*
        滑動的選中方塊（SC-43.2）。它疊在按鈕上方、不吃點擊，寬度是一格、
        位移是「第幾格 × 100%」——按鈕本身不再各自畫底色，切換時方塊滑過去。
        寬度與位移依**實際畫出來的按鈕數**算，所以沒有轉帳鈕時也對得準。
      */}
      <span className={styles.thumbTrack} aria-hidden="true">
        <span
          className={styles.thumb}
          style={{
            width: `${100 / typeOptions.length}%`,
            transform: `translateX(${selectedTypeIndex * 100}%)`,
          }}
        />
      </span>
      {typeOptions.map((option) => (
        <button
          key={option.value}
          type="button"
          className={styles.type}
          aria-pressed={tab === option.value}
          disabled={saving}
          onClick={() => handleTypeChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );

  /* 欄位與動作鈕在兩種模式長得一樣，抽出來讓兩個 return 共用。 */
  const transactionFields = (
    <>
      {/* 金額自成一列並放大：它是這張表單唯一非填不可的數字，要一眼看到。 */}
      <div className={fieldLayoutStyles.amount}>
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
        {/* 轉帳沒有分類（「從銀行領錢」不屬於任何消費類別），欄位整個不渲染。
            那時這一列只剩日期，auto-fit 會讓它自己撐滿。 */}
        {type !== 'TRANSFER' && (
          <CategoryPicker
            categories={categoryOptions}
            value={categoryId}
            onChange={(next) => {
              markEdited('categoryId');
              setCategoryId(next);
            }}
          />
        )}
      </div>

      {/* 轉帳兩端與付款人為我的交易都只能選真正帳戶；他人付款時 PaymentRow 不顯示帳戶。 */}
      {type === 'TRANSFER' ? (
        <>
          <Select
            label="轉出帳戶"
            value={selectedAccountId}
            required
            onChange={(event) => {
              // 轉出的選擇會同時改變可選的轉入帳戶。
              markEdited('accountId', 'toAccountId');
              setAccountSelectionTouched(true);
              setAccountId(event.target.value);
            }}
          >
            {accountOptions.map((account) => (
              <option key={account.id} value={account.id}>
                {account.name}
              </option>
            ))}
          </Select>
          {transferBlocked ? (
            <p className={styles.notice}>
              轉帳需要兩個帳戶，目前只有一個。<Link to="/accounts">前往新增帳戶</Link>
            </p>
          ) : (
            <Select
              label="轉入帳戶"
              value={selectedToAccountId}
              required
              onChange={(event) => {
                markEdited('toAccountId');
                setToAccountId(event.target.value);
              }}
            >
              {otherAccounts.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.name}
                </option>
              ))}
            </Select>
          )}
        </>
      ) : (
        <PaymentRow
          type={type}
          accounts={accountOptions}
          accountId={selectedAccountId}
          showAccountField={showAccountField}
          accountLocked={accountLocked}
          mode={paymentRowMode}
          payerName={payerDisplayName}
          isPayerOther={isPayerOther}
          preview={isSharedLedger ? null : paymentPreview}
          ledgerPeople={isSharedLedger ? ledgerPeople : undefined}
          mePersonId={mePersonId}
          selectedLedgerPersonId={sharedPayerPersonId}
          onAccountChange={(value) => {
            markEdited('accountId', 'toAccountId');
            setAccountSelectionTouched(true);
            setAccountId(value);
          }}
          onModeChange={handlePayerModeChange}
          onPayerNameChange={handlePayerNameChange}
          onPayerSelect={handlePayerSelect}
          onLedgerPersonSelect={isSharedLedger ? handleLedgerPayerSelect : undefined}
        />
      )}

      <OptionalEntryFields className={styles.optional} initiallyExpanded={Boolean(title || note)}>
        <TextField
          label="名稱"
          value={title}
          maxLength={200}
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

      {type !== 'TRANSFER' && isSharedLedger && (
        <LedgerSplitSection
          enabled={splitEnabled}
          pending={pending || !ledgerSplitReady}
          type={type}
          participants={ledgerSplitParticipants}
          payerPersonId={sharedPayerPersonIdForSection}
          payerName={isPayerOther ? payerDisplayName : '我'}
          previewShares={ledgerPreviewShares}
          onToggle={toggleLedgerSplit}
          onTogglePerson={(personId, included) => {
            markEdited('participants');
            setLedgerSplitParticipants((current) =>
              clearFixedValues(
                current.map((person) =>
                  person.key === personId ? { ...person, included } : person,
                ),
              ),
            );
          }}
          onOpenOptions={openSplitOptions}
        />
      )}
      {type !== 'TRANSFER' && !isSharedLedger && !isPayerOther && (
        <SplitSection
          enabled={splitEnabled}
          pending={pending}
          type={type}
          isPayerOther={isPayerOther}
          participants={participants}
          previewShares={previewShares}
          onToggle={toggleSplit}
          onAddCounterparty={(counterparty) => {
            markEdited('participants');
            setParticipants((current) => {
              if (current.some((person) => person.counterpartyId === counterparty.id))
                return current;
              return clearFixedValues([
                ...current,
                newParticipant(counterparty.id, counterparty.displayName),
              ]);
            });
          }}
          onAddName={(name) => {
            markEdited('participants');
            setParticipants((current) => {
              if (current.some((person) => person.name === name.trim())) return current;
              return clearFixedValues([...current, newParticipant(null, name.trim())]);
            });
          }}
          onRemoveParticipant={(key) => {
            markEdited('participants');
            setParticipants((current) =>
              clearFixedValues(current.filter((person) => person.key !== key || person.isMe)),
            );
          }}
          onToggleMe={(checked) => {
            markEdited('participants');
            setParticipants((current) =>
              clearFixedValues(
                current.map((person) => (person.isMe ? { ...person, included: checked } : person)),
              ),
            );
          }}
          onOpenOptions={openSplitOptions}
        />
      )}

      {/* 編輯模式才有「取消」。新增表單常駐在面板裡，沒有東西可以取消。 */}
      <div className={styles.actions} data-touch-actions>
        {mobile && saved && amount === '' && <EntrySavedStatus />}
        <Button
          type="submit"
          block
          disabled={
            pending ||
            copyLedgersLoading ||
            copyLedgerUnavailable ||
            transferBlocked ||
            date === '' ||
            amountCents === null ||
            amountCents <= 0 ||
            !categoryIsSelectable ||
            (isSharedLedger && type !== 'TRANSFER'
              ? splitEnabled && (activeLedgerSplitPeople.length === 0 || !ledgerSplitPreview?.ok)
              : (splitEnabled || isPayerOther) && !splitPreview?.ok) ||
            needsSharedPayer ||
            (isSharedLedger && type !== 'TRANSFER' && mePersonId === null) ||
            (needsAccount && selectedAccountId === '') ||
            (type === 'TRANSFER' && selectedToAccountId === '')
          }
        >
          {pending ? (isEdit ? '儲存中…' : '新增中…') : isEdit ? '儲存' : '新增'}
        </Button>
        {isEdit && onCancel && (
          <Button type="button" variant="secondary" onClick={onCancel}>
            取消
          </Button>
        )}
        {transaction && !split && canDeleteTransactionFromEditor(transaction) && (
          <Button
            type="button"
            variant="secondary"
            className={styles.deleteButton}
            onClick={() => {
              deleteTransaction.resetError();
              setDeleteTransactionOpen(true);
            }}
          >
            刪除
          </Button>
        )}
        {split && (
          <Button type="button" variant="secondary" onClick={() => setDeleteSplitOpen(true)}>
            刪除分帳
          </Button>
        )}
      </div>
    </>
  );

  const editorPages = (
    <div className={styles.pages} ref={pagesRef}>
      <div
        className={`${styles.mainPage} ${splitOptionsOpen ? styles.mainPageHidden : ''}`}
        aria-hidden={splitOptionsOpen}
        inert={splitOptionsOpen}
      >
        {segmented}
        {transactionFields}
      </div>
      {splitEnabled && splitOptionsOpen && (isSharedLedger || !isPayerOther) && (
        <SplitOptionsView
          total={amountCents}
          type={type}
          payerCounterpartyId={isSharedLedger ? undefined : previewPayerId}
          payerKey={isSharedLedger ? sharedPayerKey : undefined}
          fallbackKey={isSharedLedger ? undefined : SPLIT_ME_KEY}
          payerName={payerDisplayName}
          method={splitMethod}
          precision={splitPrecision}
          participants={isSharedLedger ? activeLedgerSplitPeople : participants}
          onBack={() => setSplitOptionsOpen(false)}
          onSave={(value) => {
            markEdited('splitMethod', 'splitPrecision', 'participants');
            setSplitMethod(value.method);
            setSplitPrecision(value.precision);
            if (isSharedLedger) {
              const saved = new Map(value.participants.map((person) => [person.key, person]));
              setLedgerSplitParticipants((current) =>
                clearFixedValues(current).map((person) => {
                  const selected = saved.get(person.key);
                  return selected
                    ? { ...person, ...selected, included: true }
                    : { ...person, included: false };
                }),
              );
            } else {
              setParticipants(value.participants);
            }
            setSplitOptionsOpen(false);
          }}
        />
      )}
    </div>
  );

  /*
   * 「借還」分頁換成 DebtEntryForm，而它內部有自己的 <form>——HTML 不允許
   * form 巢狀（內層會被瀏覽器當成前一個的結尾，送出邏輯整個錯亂）。所以新增
   * 模式的外層不是 <form>：標題與分段控制共用，底下的內容依分頁換交易 <form>
   * 或 DebtEntryForm。編輯模式沒有「借還」，維持原本的單一 <form>。
   */
  if (isEdit) {
    return (
      <>
        <form ref={formRef} onSubmit={handleSubmit} noValidate>
          <fieldset disabled={saving} style={{ border: 'none', margin: 0, padding: 0 }}>
            <FormError error={error} />
            {editorPages}
          </fieldset>
        </form>
        {transaction && !split && canDeleteTransactionFromEditor(transaction) && (
          <ConfirmDialog
            open={
              deleteTransactionOpen || deleteTransaction.pending || Boolean(deleteTransaction.error)
            }
            title="刪除交易"
            message="確定要刪除這筆交易嗎？刪除後無法復原。"
            confirmLabel="刪除"
            pendingLabel="刪除中…"
            error={deleteTransaction.error}
            isPending={deleteTransaction.pending}
            onCancel={() => {
              if (isSaving()) return;
              setDeleteTransactionOpen(false);
              deleteTransaction.resetError();
            }}
            onConfirm={() => {
              void runSaving(() => deleteTransaction.submit()).catch(() => {
                // 刪除確認視窗會顯示請求錯誤。
              });
            }}
          />
        )}
        {split && (
          <ConfirmDialog
            open={deleteSplitOpen}
            title="刪除分帳"
            message={hasSyncedSplitEntries ? '刪除後會送給對方確認。' : '刪除分帳？'}
            confirmLabel="刪除"
            error={deleteSplit.error}
            isPending={deleteSplit.isPending}
            onCancel={() => {
              if (!isSaving()) setDeleteSplitOpen(false);
            }}
            onConfirm={() => {
              void runSaving(async () => {
                await deleteSplit.mutateAsync(split.id);
                onSaved();
              }).catch(setSubmissionError);
            }}
          />
        )}
        {split && (
          <ConfirmDialog
            open={splitEditWarningOpen}
            title="修改分帳"
            message="修改後會送給對方確認。"
            confirmLabel="繼續修改"
            isPending={pending}
            onCancel={() => setSplitEditWarningOpen(false)}
            onConfirm={() => {
              setSplitEditWarningOpen(false);
              submitTransactionOrSplit(true);
            }}
          />
        )}
      </>
    );
  }

  return (
    // 外框由放它的地方給（右側面板，或窄螢幕的卡片），表單自己不畫框。
    <fieldset disabled={saving} style={{ border: 'none', margin: 0, padding: 0 }}>
      <legend className={styles.legend} data-touch-legend>
        新增一筆交易
      </legend>
      {copyFrom && (
        <Select
          label="帳本"
          value={ledgerId}
          disabled={copyLedgersLoading || copyLedgerOptions?.length === 0}
          onChange={(event) => onCopyLedgerChange?.(event.target.value)}
        >
          {copyLedgerOptions?.some((option) => option.id === ledgerId) ? null : (
            <option value={ledgerId} disabled>
              {ledger.name}
            </option>
          )}
          {copyLedgerOptions?.map((option) => (
            <option key={option.id} value={option.id}>
              {option.name}
            </option>
          ))}
        </Select>
      )}
      {isDebtTab ? (
        <>
          {segmented}
          <DebtEntryForm
            ledger={ledger}
            amountFieldId={amountFieldId}
            initialCounterpartyName={initialDebtCounterparty}
          />
        </>
      ) : (
        <form ref={formRef} onSubmit={handleSubmit} noValidate>
          <FormError error={error} />
          {editorPages}
        </form>
      )}
    </fieldset>
  );
}

/**
 * 名單一定有「我」這一列（修訂 2，W92）：只幫別人付的分帳，名單裡沒有我，打開編輯時補一列
 * 沒勾選的「我」，讓使用者能再勾回來。
 */
function withMeRow(people: SplitParticipantDraft[]): SplitParticipantDraft[] {
  if (people.some((person) => person.isMe)) return people;
  return [{ ...makeMeParticipant(), included: false }, ...people];
}

function makeMeParticipant(): SplitParticipantDraft {
  return makeSplitParticipant(SPLIT_ME_KEY, null, '我', true);
}

function makeSplitParticipant(
  key: string,
  counterpartyId: string | null,
  name: string,
  isMe: boolean,
): SplitParticipantDraft {
  return {
    key,
    counterpartyId,
    name,
    isMe,
    included: true,
    amountFixed: false,
    amountInput: '',
    amountValue: 0,
    ratioFixed: false,
    ratioInput: '',
    ratioValue: 0,
  };
}
