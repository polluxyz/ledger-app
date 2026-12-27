/** 收據核對只呈現服務提供的來源、金額及判定。 */
import type { ReactNode } from 'react';
import { Dialog } from '../../components/Dialog';
import { TextField } from '../../components/TextField';
import { useImportReviewSession } from './import-review-context';
import { showAmount } from './review-amount';
import type {
  ReceiptMode,
  ReceiptSource,
  ReviewAction,
  ReviewDocument,
  ReviewReceipt,
} from './review-service';
import { useReviewFormFields } from './use-review-form-fields';
import { assignmentDefaults, pruneFields, receiptDetailsDefaults } from './review-form-fields';
import styles from './ImportReview.module.css';

const modes: { mode: ReceiptMode; label: string }[] = [
  { mode: 'TOTAL', label: '總額' },
  { mode: 'ITEMS', label: '逐項' },
  { mode: 'CATEGORY', label: '分類' },
];

export function ReceiptReview({
  receipt,
  version,
  document,
  draftId,
  documentName,
  locked,
  skipOnly = false,
  busy,
  onAction,
  onCorrect,
}: {
  receipt: ReviewReceipt;
  version: string;
  document?: ReviewDocument;
  draftId: string | undefined;
  documentName: string | undefined;
  locked: boolean;
  skipOnly?: boolean;
  busy: boolean;
  onAction: (action: ReviewAction) => void;
  onCorrect: (draftId: string, item: ReceiptSource) => void;
}) {
  const { paid, items, adjustments, categories } = receipt;
  const defaults = receiptDetailsDefaults(receipt);
  const editableId = receipt.canEdit && !locked && !skipOnly ? draftId : undefined;
  const [details, setDetails] = useReviewFormFields(
    'receipt-details',
    draftId ?? version,
    document,
    () => defaults,
  );
  const changes = pruneFields({ ...details, merchant: details.merchant.trim() }, defaults);
  const canSaveDetails =
    editableId && !busy && Object.keys(changes).length > 0 && changes.date !== '';
  const categoriesById = new Map(categories.map(({ id, name }) => [id, name]));
  const [choices, setChoices] = useReviewFormFields<Record<string, string>>(
    'assignments',
    draftId ?? version,
    document,
    () => assignmentDefaults(adjustments),
  );
  const assigned = adjustments.flatMap(({ id, itemId, kind }) => {
    const chosen = itemId ?? choices[id];
    return items.some((item) => item.id === chosen) && chosen ? [{ id, itemId: chosen, kind }] : [];
  });
  const assignmentsComplete = assigned.length === adjustments.length;

  function save(mode: ReceiptMode, category?: { itemId: string; categoryId: string | null }) {
    if (busy || !editableId || !paid || !assignmentsComplete) return;
    onAction({
      kind: 'receipt',
      id: editableId,
      mode,
      paid: paid.id,
      items: items.map(({ id, categoryId }) => ({
        id,
        categoryId:
          category?.itemId === id
            ? category.categoryId
            : categoryId && categoriesById.has(categoryId)
              ? categoryId
              : null,
      })),
      adjustments: assigned,
    });
  }

  return (
    <section className={styles.receipt} aria-label="收據核對">
      <h4>收據核對</h4>
      {documentName && <p className={styles.muted}>{documentName}</p>}
      <form
        className={styles.receiptForm}
        onSubmit={(event) => {
          event.preventDefault();
          if (canSaveDetails) onAction({ kind: 'receiptDetails', id: editableId, ...changes });
        }}
      >
        <div className={styles.formGrid}>
          <TextField
            label="日期"
            type="date"
            max="9999-12-31"
            value={details.date}
            disabled={!editableId || busy}
            onChange={(event) => setDetails({ date: event.target.value })}
          />
          <TextField
            label="店名"
            maxLength={100}
            value={details.merchant}
            disabled={!editableId || busy}
            onChange={(event) => setDetails({ merchant: event.target.value })}
          />
        </div>
        <div className={styles.actions}>
          <button type="submit" disabled={!canSaveDetails}>
            儲存
          </button>
        </div>
      </form>
      <dl className={styles.details} aria-live="polite">
        <dt>收據實付</dt>
        <dd>{paid ? <SourceDetails source={paid} /> : '待核對'}</dd>
        <dt>差額</dt>
        <dd>{receipt.difference === null ? '待核對' : showAmount(receipt.difference)}</dd>
        <dt>預計入帳</dt>
        <dd>{receipt.plannedEntries} 筆</dd>
      </dl>
      {!skipOnly && (
        <div className={styles.filters} role="group" aria-label="收據記法">
          {modes
            .filter(({ mode }) => mode === 'TOTAL' || items.length > 0)
            .map(({ mode, label }) => (
              <button
                type="button"
                key={mode}
                aria-pressed={receipt.mode === mode}
                disabled={
                  busy || !editableId || !paid || !assignmentsComplete || receipt.mode === mode
                }
                onClick={() => save(mode)}
              >
                {label}
              </button>
            ))}
        </div>
      )}
      {receipt.issues.length > 0 && (
        <ul className={styles.reasons} aria-label="收據核對事項">
          {receipt.issues.map((issue, index) => (
            <li key={index}>{issue}</li>
          ))}
        </ul>
      )}
      {items.length > 0 && (
        <ul className={styles.receiptSources} aria-label="收據品項">
          {items.map((item) => (
            <li key={item.id}>
              <SourceDetails source={item} />
              <div className={styles.actions}>
                {editableId && paid && receipt.mode !== null && categories.length > 0 ? (
                  <select
                    aria-label={`${item.title}分類`}
                    value={
                      item.categoryId && categoriesById.has(item.categoryId) ? item.categoryId : ''
                    }
                    disabled={busy || !assignmentsComplete}
                    onChange={(event) => {
                      if (receipt.mode !== null) {
                        save(receipt.mode, {
                          itemId: item.id,
                          categoryId: event.target.value || null,
                        });
                      }
                    }}
                  >
                    <option value="">未分類</option>
                    {categories.map(({ id, name }) => (
                      <option key={id} value={id}>
                        {name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span>{categoriesById.get(item.categoryId ?? '') ?? '未分類'}</span>
                )}
                {editableId && (
                  <button
                    type="button"
                    aria-label={`更正 ${item.title} 金額`}
                    disabled={busy}
                    onClick={() => onCorrect(editableId, item)}
                  >
                    更正金額
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {adjustments.length > 0 && (
        <ul className={styles.receiptSources} aria-label="折扣與稅額">
          {adjustments.map((adjustment) => (
            <li key={adjustment.id}>
              <SourceDetails
                source={adjustment}
                label={adjustment.kind === 'DISCOUNT' ? '折扣' : '稅額'}
              />
              {editableId && paid && adjustment.itemId === null ? (
                <label>
                  歸屬品項
                  <select
                    aria-label={`${adjustment.title}所屬品項`}
                    value={choices[adjustment.id] ?? ''}
                    disabled={busy}
                    onChange={(event) => setChoices({ [adjustment.id]: event.target.value })}
                  >
                    <option value="">待核對</option>
                    {items.map(({ id, title, positions }) => (
                      <option key={id} value={id}>
                        {[title, ...positions].join(' · ')}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <small>
                  歸屬品項 {items.find(({ id }) => id === adjustment.itemId)?.title ?? '待核對'}
                </small>
              )}
            </li>
          ))}
        </ul>
      )}
      {editableId && paid && receipt.mode && adjustments.some(({ itemId }) => itemId === null) && (
        <button
          type="button"
          disabled={busy || !assignmentsComplete}
          onClick={() => {
            if (receipt.mode) save(receipt.mode);
          }}
        >
          儲存調整歸屬
        </button>
      )}
    </section>
  );
}

function SourceDetails({ source, label }: { source: ReceiptSource; label?: string }) {
  return (
    <div>
      <div className={styles.spread}>
        <strong>{label ? `${label} · ${source.title}` : source.title}</strong>
        <span>{showAmount(source.money)}</span>
      </div>
      {source.positions.length > 0 && <small>{source.positions.join('、')}</small>}
    </div>
  );
}

export function ReceiptCorrectionDialog({
  draftId,
  item,
  busy,
  error,
  onClose,
  onApply,
}: {
  draftId: string;
  item: ReceiptSource;
  busy: boolean;
  error: ReactNode;
  onClose: () => void;
  onApply: (action: ReviewAction) => void;
}) {
  const view = useImportReviewSession()?.view;
  const documentId = view?.rows.find(({ draftId: id }) => id === draftId)?.documentId;
  const document = view?.documents.find(({ id }) => id === documentId);
  const [{ amount, reason }, setCorrection] = useReviewFormFields(
    'correction',
    JSON.stringify([draftId, item.id]),
    document,
    () => ({ amount: '', reason: '' }),
  );
  const canSubmit = !busy && /^-?\d+(?:\.\d+)?$/.test(amount.trim()) && Boolean(reason.trim());

  return (
    <Dialog open title="更正品項金額" className={styles.dialog} onClose={onClose}>
      <form
        className={styles.dialogBody}
        onSubmit={(event) => {
          event.preventDefault();
          if (canSubmit) {
            onApply({
              kind: 'correctRow',
              id: draftId,
              itemId: item.id,
              amount: amount.trim(),
              reason: reason.trim(),
            });
          }
        }}
      >
        <SourceDetails source={item} />
        <fieldset className={styles.formGrid} disabled={busy}>
          <label>
            更正金額
            <input
              inputMode="decimal"
              required
              value={amount}
              onChange={(event) => setCorrection({ amount: event.target.value })}
            />
          </label>
          <label>
            更正理由
            <input
              required
              value={reason}
              onChange={(event) => setCorrection({ reason: event.target.value })}
            />
          </label>
        </fieldset>
        {error}
        <div className={styles.dialogActions}>
          <button type="button" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="submit" className={styles.primary} disabled={!canSubmit}>
            儲存更正
          </button>
        </div>
      </form>
    </Dialog>
  );
}
