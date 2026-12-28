/** 配對、修正與確認前摘要的桌機表單。 */
import { useId, type ReactNode } from 'react';
import { Dialog } from '../../components/Dialog';
import { PostingDetails } from './AccountingViews';
import { useImportReviewSession } from './import-review-context';
import { showAmount } from './review-amount';
import {
  draftDefaults,
  draftTypeDefaults,
  hasSavedNonzeroAmount,
  normalizedAmountInput,
  pruneFields,
  REVIEW_CATEGORY_TYPES,
} from './review-form-fields';
import { useReviewFormFields } from './use-review-form-fields';
import { REVIEW_TYPE_LABELS } from './review-service';
import type {
  ConfirmationPreview,
  DraftFields,
  EditDraft,
  EditableReviewType,
  MatchingPreview,
  ReviewAction,
  ReviewDraft,
  SetDraftType,
} from './review-service';
import styles from './ImportReview.module.css';

interface DialogState {
  busy: boolean;
  error: ReactNode;
  onClose: () => void;
}

type OnApply = (action: ReviewAction) => void;

export function MatchingDialog({
  plan,
  accounts,
  categories,
  onApply,
  ...state
}: DialogState & {
  plan: MatchingPreview;
  accounts: string[];
  categories: string[];
  onApply: OnApply;
}) {
  const categoryOptions = useImportReviewSession()?.view?.categoryOptions;
  const [{ account, category }, setFields] = useReviewFormFields(
    'matching',
    plan.revision,
    undefined,
    () => ({
      account: plan.account.name,
      category: categoryOptions?.length ? (plan.categoryId ?? '') : plan.category,
    }),
  );
  const [choices, setChoices] = useReviewFormFields<Record<string, boolean>>(
    'matching-selection',
    plan.revision,
    undefined,
    () => {
      const suggested = new Set(plan.suggestedIds);
      return Object.fromEntries(plan.candidates.map(({ id }) => [id, suggested.has(id)]));
    },
  );
  const selected = new Set(plan.candidates.filter(({ id }) => choices[id]).map(({ id }) => id));
  const exceptions = plan.candidates.filter((candidate) => candidate.exception !== null);
  const selectedExceptions = exceptions.some((candidate) => selected.has(candidate.id));
  const candidates = [
    ...exceptions,
    ...plan.candidates.filter((candidate) => candidate.exception === null),
  ];
  return (
    <Dialog open title="集中配對" className={styles.dialog} onClose={state.onClose}>
      <div className={styles.dialogBody}>
        <div className={styles.callout}>
          <strong>帳戶提案 · {plan.account.name}</strong>
          <p>
            {plan.account.kind} · {plan.account.institution}
          </p>
          <strong>分類提案 · {plan.category}</strong>
        </div>
        <div className={styles.formGrid}>
          <Options
            label="帳戶"
            value={account}
            values={accounts}
            onChange={(account) => setFields({ account })}
            disabled={state.busy}
          />
          {categoryOptions?.length ? (
            <label>
              分類
              <select
                value={category}
                disabled={state.busy}
                onChange={(event) => setFields({ category: event.target.value })}
              >
                <option value="">請選擇</option>
                {categoryOptions.map(({ id, name, type }) => (
                  <option key={id} value={id}>
                    {name}
                    {categoryOptions.some((item) => item.name === name && item.id !== id)
                      ? `（${type === 'EXPENSE' ? '支出' : '收入'}）`
                      : ''}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <Options
              label="分類"
              value={category}
              values={categories}
              onChange={(category) => setFields({ category })}
              disabled={state.busy}
            />
          )}
        </div>
        <div className={styles.spread}>
          <p>
            已選 {selected.size} / {plan.candidates.length} 筆候選
          </p>
          {exceptions.length > 0 && (
            <button
              type="button"
              disabled={state.busy || !selectedExceptions}
              onClick={() =>
                setChoices(Object.fromEntries(exceptions.map(({ id }) => [id, false])))
              }
            >
              保留 {exceptions.length} 筆例外
            </button>
          )}
        </div>
        <div className={styles.matching} aria-label="配對候選草稿">
          {candidates.map((candidate) => (
            <label key={candidate.id}>
              <input
                type="checkbox"
                checked={selected.has(candidate.id)}
                disabled={state.busy}
                onChange={(event) => {
                  setChoices({ [candidate.id]: event.target.checked });
                }}
              />
              <span>
                <strong>{candidate.title}</strong>
                <small>{candidate.source}</small>
                {candidate.exception && (
                  <small className={styles.warning}>{candidate.exception}</small>
                )}
              </span>
            </label>
          ))}
        </div>
        {state.error}
        <div className={styles.dialogActions}>
          <button type="button" onClick={state.onClose}>
            取消
          </button>
          <button
            type="button"
            className={styles.primary}
            disabled={state.busy || !selected.size || selectedExceptions || !account || !category}
            onClick={() =>
              onApply({
                kind: 'match',
                revision: plan.revision,
                ids: [...selected],
                account,
                ...(categoryOptions?.length ? { categoryId: category } : { category }),
              })
            }
          >
            套用至 {selected.size} 筆
          </button>
        </div>
      </div>
    </Dialog>
  );
}

function Options({
  label,
  value,
  values,
  onChange,
  disabled,
}: {
  label: string;
  value: string;
  values: string[];
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  return (
    <label>
      {label}
      <select value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
        <option value="">請選擇</option>
        {values.map((option) => (
          <option key={option}>{option}</option>
        ))}
      </select>
    </label>
  );
}

export function DraftEditDialog({
  row,
  typeLocked,
  typeVersion,
  accounts,
  categories,
  onSave,
  ...state
}: DialogState & {
  row: ReviewDraft;
  typeLocked?: boolean;
  typeVersion?: string;
  accounts: string[];
  categories: string[];
  onSave: (edit?: EditDraft, setType?: SetDraftType) => void;
}) {
  const view = useImportReviewSession()?.view;
  const document = view?.documents.find(({ id }) => id === row.documentId);
  const categoryOptions = view?.categoryOptions ?? [];
  const accountOptions = view?.accountOptions ?? [];
  const defaults = draftDefaults(row);
  const typeDefaults = draftTypeDefaults(row, categoryOptions);
  const [fields, setFields] = useReviewFormFields<DraftFields>(
    'draft',
    row.id,
    document,
    () => defaults,
  );
  const [typeFields, setTypeFields] = useReviewFormFields(
    'draft-type',
    row.id,
    document,
    () => typeDefaults,
    typeVersion,
  );
  const transfer = row.type === 'TRANSFER' || row.direction === '轉帳';
  const canSetType = row.canSetType;
  const type = typeFields.type;
  const choosingTransfer = type === 'TRANSFER';
  const amountErrorId = useId();
  const transferWithoutFlow = choosingTransfer && !hasSavedNonzeroAmount(row);
  const categoryType = type && REVIEW_CATEGORY_TYPES[type];
  const availableCategories = categoryOptions.filter((item) => item.type === categoryType);
  const originalCategoryType = typeDefaults.type && REVIEW_CATEGORY_TYPES[typeDefaults.type];
  const missingCategoryName =
    categoryType === originalCategoryType && !typeDefaults.categoryId ? row.category : '';
  const flow = choosingTransfer ? typeFields.flow : categoryType === 'INCOME' ? 'IN' : 'OUT';
  const transferChanged =
    choosingTransfer &&
    (type !== typeDefaults.type ||
      (flow !== '' && flow !== typeDefaults.flow) ||
      typeFields.transferAccountId !== typeDefaults.transferAccountId);
  const settlement = normalizedAmountInput(fields.settlement);
  const sameSettlement = settlement === normalizedAmountInput(defaults.settlement);
  const changesNonzeroSettlement = !sameSettlement && /[1-9]/.test(settlement);
  const needsSavedAmount =
    transferWithoutFlow &&
    (transferChanged || /[1-9]/.test(fields.amount) || changesNonzeroSettlement);
  const setType: SetDraftType | undefined =
    canSetType &&
    !typeLocked &&
    type &&
    flow &&
    (choosingTransfer
      ? transferChanged
      : row.typeConfirmationRequired ||
        type !== typeDefaults.type ||
        typeFields.categoryId !== typeDefaults.categoryId)
      ? {
          kind: 'setType',
          id: row.id,
          type,
          flow,
          ...(choosingTransfer
            ? typeFields.transferAccountId
              ? { transferAccountId: typeFields.transferAccountId }
              : {}
            : typeFields.categoryId
              ? { categoryId: typeFields.categoryId }
              : {}),
        }
      : undefined;
  // 空白或寫法不同的同值結算都沿用已存資料。
  const preserveSettlement = transferWithoutFlow && (!settlement || sameSettlement);
  const editFields = preserveSettlement ? { ...fields, settlement: '' } : fields;
  const editDefaults = preserveSettlement ? { ...defaults, settlement: '' } : defaults;
  const edit: EditDraft | undefined = Object.keys(pruneFields(editFields, editDefaults)).length
    ? { kind: 'edit', id: row.id, fields: editFields }
    : undefined;
  const confirmFeeDirection = type === 'FEE' && row.type === type && row.typeConfirmationRequired;
  const currency = row.money?.currency ?? row.sourceMoney?.currency;
  return (
    <Dialog open title="修正草稿" className={styles.dialog} onClose={state.onClose}>
      <form
        className={styles.dialogBody}
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          if (!needsSavedAmount && (edit || setType)) onSave(edit, setType);
        }}
      >
        <fieldset disabled={state.busy} className={styles.formGrid}>
          <label>
            日期
            <input
              type="date"
              value={fields.date}
              onChange={(event) => setFields({ date: event.target.value })}
            />
          </label>
          <label>
            摘要
            <input
              required={!row.staged}
              readOnly={row.staged && !canSetType}
              value={fields.title}
              onChange={(event) => setFields({ title: event.target.value })}
            />
          </label>
          <div>
            <label>
              金額 {currency}
              <input
                inputMode="decimal"
                aria-describedby={needsSavedAmount ? amountErrorId : undefined}
                value={fields.amount}
                onChange={(event) => setFields({ amount: event.target.value })}
              />
            </label>
            {needsSavedAmount && (
              <div id={amountErrorId} className={styles.error}>
                請先儲存金額，再改成轉帳
              </div>
            )}
          </div>
          {canSetType ? (
            <>
              <label>
                種類
                <select
                  disabled={typeLocked}
                  value={type ?? ''}
                  onChange={(event) => {
                    const next = event.target.value as EditableReviewType;
                    const nextCategoryType = REVIEW_CATEGORY_TYPES[next];
                    const categoryId =
                      nextCategoryType === categoryType
                        ? typeFields.categoryId
                        : typeDefaults.type &&
                            nextCategoryType === REVIEW_CATEGORY_TYPES[typeDefaults.type]
                          ? typeDefaults.categoryId
                          : '';
                    setTypeFields({ type: next, categoryId });
                  }}
                >
                  <option value="" disabled>
                    請選擇
                  </option>
                  {Object.keys(REVIEW_CATEGORY_TYPES).map((value) => (
                    <option key={value} value={value}>
                      {REVIEW_TYPE_LABELS[value as EditableReviewType]}
                    </option>
                  ))}
                </select>
              </label>
              {choosingTransfer ? (
                <>
                  <label>
                    流向
                    <select
                      value={typeFields.flow}
                      disabled={typeLocked}
                      onChange={(event) => {
                        const value = event.target.value;
                        setTypeFields({ flow: value === 'IN' || value === 'OUT' ? value : '' });
                      }}
                    >
                      {typeDefaults.flow === '' && <option value="">請選擇</option>}
                      <option value="OUT">流出</option>
                      <option value="IN">流入</option>
                    </select>
                  </label>
                  <label>
                    另一個帳戶
                    <select
                      value={typeFields.transferAccountId}
                      disabled={typeLocked || !row.accountId}
                      onChange={(event) => setTypeFields({ transferAccountId: event.target.value })}
                    >
                      <option value="">待配對</option>
                      {accountOptions.map(({ id, name }) => (
                        <option key={id} value={id} disabled={id === row.accountId}>
                          {name}
                        </option>
                      ))}
                    </select>
                  </label>
                </>
              ) : (
                <label>
                  分類
                  <select
                    value={typeFields.categoryId}
                    disabled={typeLocked || !type || !availableCategories.length}
                    onChange={(event) => setTypeFields({ categoryId: event.target.value })}
                  >
                    <option value="" disabled>
                      {missingCategoryName ||
                        (availableCategories.length ? '請選擇' : '沒有適用分類')}
                    </option>
                    {missingCategoryName && !availableCategories.length && (
                      <option disabled>沒有適用分類</option>
                    )}
                    {availableCategories.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </>
          ) : !transfer ? (
            <label>
              方向
              <select
                disabled={row.staged}
                value={fields.direction}
                onChange={(event) => {
                  const direction = event.target.value;
                  if (direction === '支出' || direction === '收入' || direction === '轉帳') {
                    setFields({ direction });
                  }
                }}
              >
                <option>支出</option>
                <option>收入</option>
                <option>轉帳</option>
              </select>
            </label>
          ) : null}
          {!row.staged && !transfer && (
            <Options
              label="帳戶"
              value={fields.account}
              values={accounts}
              disabled={state.busy}
              onChange={(account) => setFields({ account })}
            />
          )}
          {!row.staged && !transfer && !canSetType && (
            <Options
              label="分類"
              value={fields.category}
              values={categories}
              disabled={state.busy}
              onChange={(category) => setFields({ category })}
            />
          )}
          {row.settlementCurrency && (
            <label>
              結算額 {row.settlementCurrency}
              <input
                inputMode="decimal"
                value={fields.settlement}
                onChange={(event) => setFields({ settlement: event.target.value })}
              />
            </label>
          )}
          {row.staged && (
            <>
              <label>
                帳單淨額 {currency}
                <input
                  inputMode="decimal"
                  value={fields.statementTotal}
                  onChange={(event) => setFields({ statementTotal: event.target.value })}
                />
              </label>
              <label>
                帳單更正原因
                <input
                  value={fields.statementReason}
                  onChange={(event) => setFields({ statementReason: event.target.value })}
                />
              </label>
            </>
          )}
        </fieldset>
        {setType &&
          (confirmFeeDirection ||
            (row.flow ? flow !== row.flow : row.typeConfirmationRequired)) && (
            <span className={styles.warning} role="status">
              {flow === 'IN' ? '方向改為流入' : '方向改為流出'}
            </span>
          )}
        {row.duplicateReference && (
          <div className={styles.callout}>
            <p>比對對象 · {row.duplicateReference}</p>
            <label className={styles.checkLine}>
              <input
                type="checkbox"
                checked={fields.keepDuplicate}
                disabled={state.busy}
                onChange={(event) => setFields({ keepDuplicate: event.target.checked })}
              />
              我已核對，保留兩筆
            </label>
          </div>
        )}
        {state.error}
        <div className={styles.dialogActions}>
          <button type="button" onClick={state.onClose}>
            取消
          </button>
          <button
            type="submit"
            className={styles.primary}
            disabled={state.busy || needsSavedAmount || (!edit && !setType)}
          >
            儲存修正
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function ConfirmationDialog({
  summary,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  summary: ConfirmationPreview;
  busy?: boolean;
  error?: ReactNode;
  onConfirm?: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog open title="確認前摘要" className={styles.dialog} onClose={onClose}>
      <div className={styles.dialogBody}>
        <div className={styles.callout}>
          <strong>
            本次 {summary.selected} 筆 · 留待續辦 {summary.remaining} 筆
          </strong>
          <p>{summary.scope}</p>
        </div>
        <p>
          來源列 {summary.sourceRows} 筆 · 草稿 {summary.drafts} 筆 · 預計入帳 {summary.expected} 筆
          · 僅連結 {summary.links} 筆
        </p>
        {summary.posting ? (
          <PostingDetails summary={summary.posting} />
        ) : (
          <>
            <h3>各幣別合計</h3>
            <table className={styles.summaryTable} aria-label="各幣別合計">
              <thead>
                <tr>
                  <th scope="col">幣別</th>
                  <th scope="col">筆數</th>
                  <th scope="col">收入</th>
                  <th scope="col">支出</th>
                  <th scope="col">轉帳</th>
                </tr>
              </thead>
              <tbody>
                {summary.totals.map(({ currency, count, income, expense, transfer }) => (
                  <tr key={currency}>
                    <th scope="row">{currency}</th>
                    <td>{count}</td>
                    <td>{showAmount(income)}</td>
                    <td>{showAmount(expense)}</td>
                    <td>{showAmount(transfer)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
        <h3>預計新增項目</h3>
        <dl className={styles.details}>
          <dt>帳戶 {summary.accounts.length} 個</dt>
          <dd>{summary.accounts.join('、') || '無'}</dd>
          <dt>分類 {summary.categories.length} 個</dt>
          <dd>{summary.categories.join('、') || '無'}</dd>
        </dl>
        {error}
        <div className={styles.dialogActions}>
          <button type="button" disabled={busy} onClick={onClose}>
            返回審核
          </button>
          {onConfirm && (
            <button type="button" className={styles.primary} disabled={busy} onClick={onConfirm}>
              確認入帳
            </button>
          )}
        </div>
      </div>
    </Dialog>
  );
}
