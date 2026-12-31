import { useRef, useState, type FormEvent } from 'react';
import { useMobileViewport } from '../../app/use-mobile-viewport';
import { usePanelFormFields } from '../../app/panel-form-fields';
import { useTouchFormError } from '../../components/use-touch-form-error';
import { confirmDiscardChanges } from '../../lib/confirm-discard';
import {
  ACCOUNT_TYPES,
  isInstitutionAllowed,
  isInstitutionRequired,
  BANK_ACCOUNT_LAST_DIGITS_PATTERN,
  CREDIT_CARD_DAY_MAX,
  parseMoneyInput,
  type Account,
  type AccountType,
  type CreditCardDetails,
  type InstitutionId,
} from '@ledger/shared';
import { Button } from '../../components/Button';
import { Dialog, type DialogVariant } from '../../components/Dialog';
import { FormError } from '../../components/FormError';
import { TextField } from '../../components/TextField';
import { Select } from '../../components/Select';
import { useCreateAccount, useUpdateAccount } from './use-accounts';
import { InstitutionCombobox } from './InstitutionCombobox';
import { accountTypeLabels, formatCardDay } from './account-type-labels';
import styles from './AccountDialog.module.css';

/** 日期可以留空；選單只提供合法日號。 */
function CardDayField({
  label,
  day,
  onChange,
}: {
  label: string;
  day: number | null;
  onChange: (day: number | null) => void;
}) {
  return (
    <Select
      label={label}
      value={day ?? ''}
      onChange={(event) => onChange(event.target.value ? Number(event.target.value) : null)}
    >
      <option value="">未填</option>
      {Array.from({ length: CREDIT_CARD_DAY_MAX }, (_, index) => index + 1).map((value) => (
        <option key={value} value={value}>
          {formatCardDay(value)}
        </option>
      ))}
    </Select>
  );
}

interface AccountDialogProps {
  /** null 代表關閉；`'new'` 為新增；給帳戶則是編輯那一筆。 */
  target: Account | 'new' | null;
  onClose: () => void;
  /**
   * `modal`（預設）＝編輯用的小視窗；`panel`＝嵌在頁面裡、往下展開的新增面板
   * （phase-2h §4.7：新增往下展開、編輯維持小視窗）。表單內容完全共用，
   * 差別只有外殼，所以只是把 prop 透傳給 Dialog。
   */
  variant?: DialogVariant;
}

/**
 * 新增／編輯帳戶的表單。兩種用途共用同一份內容，差別在預填的值、送出的端點，
 * 以及**初始餘額只有新增時才出現**——它是建立當下的歷史事實，之後不可更改
 * （後端的 `UpdateAccountDto` 也不接受這個欄位）。外殼（modal 小視窗或往下
 * 展開的面板）由 variant 決定，見 Dialog 的說明。
 *
 * 送出失敗時**表單不關**（例如名稱重複的 409）：關掉的話使用者剛打的字全沒了，
 * 而且多半根本沒看到錯誤訊息。錯誤沿用 `FormError`，直接呈現後端的文字。
 */
export function AccountDialog({ target, onClose, variant = 'modal' }: AccountDialogProps) {
  if (!target) {
    return null;
  }
  // 用 key 讓「換一筆編輯」時整個重建，表單狀態不會殘留上一筆的值。
  const key = target === 'new' ? 'new' : target.id;
  return <AccountDialogForm key={key} target={target} onClose={onClose} variant={variant} />;
}

function AccountDialogForm({
  target,
  onClose,
  variant,
}: {
  target: Account | 'new';
  onClose: () => void;
  variant: DialogVariant;
}) {
  const isNew = target === 'new';
  const mobile = useMobileViewport();
  const formRef = useRef<HTMLFormElement>(null);
  const [name, setName] = useState(isNew ? '' : target.name);
  const [initialBalance, setInitialBalance] = useState('0');
  const [type, setType] = useState<AccountType | ''>(isNew ? '' : (target.type ?? ''));
  const [institutionId, setInstitutionId] = useState<InstitutionId | null>(
    isNew ? null : target.institutionId,
  );
  const [digits, setDigits] = useState(isNew ? '' : (target.bankAccountLastDigits ?? ''));
  const [creditCard, setCreditCard] = useState<CreditCardDetails>(
    isNew || !target.creditCard ? { statementDay: null, paymentDueDay: null } : target.creditCard,
  );
  const { isDirty, isSaving, runSaving } = usePanelFormFields({
    name,
    initialBalance,
    type,
    institutionId,
    digits,
    creditCard,
  });
  const hasInstitution = type !== '' && type !== 'CASH';
  const digitsInvalid =
    type === 'BANK' &&
    digits.trim() !== '' &&
    !BANK_ACCOUNT_LAST_DIGITS_PATTERN.test(digits.trim());

  const createAccount = useCreateAccount();
  const updateAccount = useUpdateAccount();
  const mutation = isNew ? createAccount : updateAccount;
  const initialBalanceCents = parseMoneyInput(initialBalance, { allowNegative: true });
  const invalid =
    !type ||
    digitsInvalid ||
    (isInstitutionRequired(type) && institutionId === null) ||
    (isNew && initialBalanceCents === null) ||
    (mobile && name.trim() === '');

  function requestClose() {
    if (!mobile) {
      onClose();
      return;
    }
    if (!isSaving() && (!isDirty() || confirmDiscardChanges())) onClose();
  }
  useTouchFormError(formRef, mutation.error);

  function changeType(value: string) {
    const next = ACCOUNT_TYPES.find((candidate) => candidate === value) ?? '';
    setType(next);
    if (institutionId !== null && !isInstitutionAllowed(institutionId, next || null))
      setInstitutionId(null);
    if (next !== 'BANK') setDigits('');
    if (next !== 'CREDIT_CARD') setCreditCard({ statementDay: null, paymentDueDay: null });
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (invalid || !type || isSaving()) return;

    const details = {
      name,
      type,
      institutionId: hasInstitution ? institutionId : null,
      bankAccountLastDigits: type === 'BANK' ? digits.trim() || null : null,
    };
    void runSaving(async () => {
      if (isNew) {
        if (initialBalanceCents === null) return;
        await createAccount.mutateAsync(
          {
            ...details,
            initialBalance: initialBalanceCents,
            ...(type === 'CREDIT_CARD' ? { creditCard } : {}),
          },
          { onSuccess: onClose },
        );
      } else {
        // PATCH 明確清空隱藏的欄位；初始餘額仍不允許修改。
        await updateAccount.mutateAsync(
          {
            id: target.id,
            ...details,
            creditCard: type === 'CREDIT_CARD' ? creditCard : null,
          },
          { onSuccess: onClose },
        );
      }
    }).catch(() => {
      // 表單會顯示請求錯誤。
    });
  }

  return (
    <Dialog
      open
      title={isNew ? '新增帳戶' : '編輯帳戶'}
      onClose={requestClose}
      variant={variant}
      fullScreenOnMobile
    >
      <form ref={formRef} onSubmit={handleSubmit} noValidate>
        <FormError error={mutation.error} />

        <TextField
          label="名稱"
          value={name}
          required
          maxLength={50}
          onChange={(event) => setName(event.target.value)}
        />
        <Select
          label="種類"
          required
          value={type}
          onChange={(event) => changeType(event.target.value)}
        >
          <option value="">請選擇</option>
          {ACCOUNT_TYPES.map((value) => (
            <option key={value} value={value}>
              {accountTypeLabels[value].label}
            </option>
          ))}
        </Select>
        {hasInstitution && (
          <InstitutionCombobox
            key={type}
            type={type}
            value={institutionId}
            onChange={setInstitutionId}
          />
        )}
        {type === 'BANK' && (
          <TextField
            label="帳號末碼"
            inputMode="numeric"
            value={digits}
            aria-invalid={digitsInvalid}
            hint={digitsInvalid ? '請輸入 5～6 碼半形數字。' : undefined}
            onChange={(event) => setDigits(event.target.value)}
          />
        )}
        {type === 'CREDIT_CARD' && (
          <div className={styles.days}>
            <CardDayField
              label="結帳日"
              day={creditCard.statementDay}
              onChange={(statementDay) => setCreditCard((value) => ({ ...value, statementDay }))}
            />
            <CardDayField
              label="繳款日"
              day={creditCard.paymentDueDay}
              onChange={(paymentDueDay) => setCreditCard((value) => ({ ...value, paymentDueDay }))}
            />
          </div>
        )}

        {/* 只有新增時才問初始餘額，而且只問這一次——事後不能改。
            刻意不設 min：信用卡在導入前就有欠款是常態，負數是正確的表達，
            不是錯誤輸入。hint 把這兩件事都講出來。 */}
        {isNew && (
          <TextField
            label="初始餘額"
            type="text"
            inputMode="decimal"
            hint="開始使用本系統時這個帳戶已有的金額，建立後不可更改。信用卡的欠款請填負數。"
            value={initialBalance}
            required
            onChange={(event) => setInitialBalance(event.target.value)}
          />
        )}

        <div data-touch-actions>
          <Button type="submit" block disabled={mutation.isPending || invalid}>
            {mutation.isPending ? '儲存中…' : isNew ? '新增' : '儲存'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
