import { useEffect, useRef, useState } from 'react';
import { useQueryClient, type QueryKey, type QueryState } from '@tanstack/react-query';
import { differenceLabelOf, type DebtEntry, type DebtEntryKind } from '@ledger/shared';
import { Check, MoreHorizontal } from 'lucide-react';
import { Button } from '../../components/Button';
import { CategoryIcon } from '../../components/CategoryIcon';
import confirmStyles from '../../components/ConfirmDialog.module.css';
import { Dialog } from '../../components/Dialog';
import { FormError } from '../../components/FormError';
import { formatDate, formatMoney, formatTransactionAmount } from '../../lib/format';
import { useDeleteSplit } from '../transactions/use-splits';
import rowStyles from './DebtRow.module.css';
import { DebtEntryEditDialog } from './DebtEntryEditDialog';
import { getDebtEntryFlow, LEDGER_CARRY_OVER_LABEL } from './entry-flow';
import { MiniOweArrow } from './MiniOweArrow';
import { useDeleteDebtEntry } from './use-debts';
import styles from './DebtEntriesList.module.css';

interface DebtEntriesListProps {
  entries: readonly DebtEntry[];
  displayName: string;
  balance: number;
  undoReads?: readonly [balance: UndoReadSource, entries: UndoReadSource];
  editable?: boolean;
  /** 可寫入且未封存的帳本；有 `recorded` 的紀錄依自己的帳本決定操作權。 */
  writableLedgerIds?: ReadonlySet<string>;
  /** 沒有 `recorded` 的舊紀錄沿用原本依目前檢視情境決定的操作權。 */
  fallbackEditable?: boolean;
  onEditSplit?: (splitId: string) => void;
  avatarLabels?: ReadonlyMap<string, string>;
}

interface UndoReadSource {
  queryKey: QueryKey;
  data: unknown;
}

interface UndoSelection {
  entryId: string;
  readsAtOpen: readonly [balance: number, entries: number];
}

/**
 * 往來紀錄清單。
 *
 * ## 為什麼把清單與撤銷／修改對話框抽成獨立元件
 *
 * 個人分頁展開明細與歷史分頁的「個人往來」都要呈現往來紀錄，並提供修改、撤銷
 * 與分帳入口。統一用方向符號、金額和同步狀態，讓使用者不用再解讀動詞與正負號。
 * 列右邊的操作收進「⋯」選單（2026-10-08）：一列只剩一顆按鈕，分帳紀錄的修改、
 * 撤銷也從這裡走分帳的編輯面板與撤銷流程。
 */
export function DebtEntriesList({
  entries,
  displayName,
  balance,
  undoReads,
  editable = true,
  writableLedgerIds,
  fallbackEditable = editable,
  onEditSplit,
  avatarLabels,
}: DebtEntriesListProps) {
  const queryClient = useQueryClient();
  const removeEntry = useDeleteDebtEntry();
  const removeSplit = useDeleteSplit();
  const { reset: resetEntryUndo } = removeEntry;
  const { reset: resetSplitUndo } = removeSplit;
  const [undoSelection, setUndoSelection] = useState<UndoSelection | null>(null);
  const [undoDismissed, setUndoDismissed] = useState(false);
  const [entryToEdit, setEntryToEdit] = useState<DebtEntry | null>(null);
  const undoSubmitting = useRef(false);

  function canActOnEntry(entry: DebtEntry): boolean {
    return (
      editable &&
      entry.settlesEntryId === null &&
      (entry.recorded === null
        ? fallbackEditable
        : (writableLedgerIds?.has(entry.recorded.ledgerId) ?? fallbackEditable))
    );
  }

  const entryToUndo = entries.find(
    (entry) => entry.id === undoSelection?.entryId && canActOnEntry(entry),
  );
  const undoPending = removeEntry.isPending || removeSplit.isPending;
  const undoInvalid = undoSelection !== null && !entryToUndo && !undoPending;

  function getUndoReadStates() {
    return (
      undoReads &&
      ([
        queryClient.getQueryState(undoReads[0].queryKey),
        queryClient.getQueryState(undoReads[1].queryKey),
      ] as const)
    );
  }

  function getUndoReadStatus() {
    const states = getUndoReadStates();
    if (!undoReads || !states) {
      return { loading: false, error: null };
    }
    const [balanceRead, entriesRead] = states;
    const error = balanceRead?.error ?? entriesRead?.error;
    const counts = undoSelection?.readsAtOpen;
    const waitingForData =
      counts &&
      !error &&
      (!hasFreshRenderedData(balanceRead, undoReads[0].data, counts[0]) ||
        !hasFreshRenderedData(entriesRead, undoReads[1].data, counts[1]));
    return {
      loading: states.some((state) => state?.fetchStatus !== 'idle') || Boolean(waitingForData),
      error,
    };
  }

  const undoRead = getUndoReadStatus();

  useEffect(() => {
    if (undoInvalid) {
      // 清掉原本的選擇，避免紀錄或權限恢復時重新開窗。
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setUndoSelection(null);
      resetEntryUndo();
      resetSplitUndo();
    }
  }, [undoInvalid, resetEntryUndo, resetSplitUndo]);

  function openUndo(entryId: string) {
    setUndoDismissed(false);
    if (undoSubmitting.current) {
      return;
    }

    const states = getUndoReadStates();
    setUndoSelection({
      entryId,
      readsAtOpen: [states?.[0]?.dataUpdateCount ?? 0, states?.[1]?.dataUpdateCount ?? 0],
    });
    // 取代較早開始的讀取，讓這次開窗只接受之後成功的回應。
    for (const { queryKey } of undoReads ?? []) {
      void queryClient.refetchQueries({ queryKey, exact: true }, { cancelRefetch: true });
    }
  }

  function clearUndo() {
    setUndoSelection(null);
    resetEntryUndo();
    resetSplitUndo();
  }

  function closeUndo() {
    if (undoSubmitting.current) {
      setUndoDismissed(true);
    } else {
      clearUndo();
    }
  }

  async function confirmUndo() {
    const { loading, error } = getUndoReadStatus();
    if (!entryToUndo || loading || error || undoSubmitting.current) {
      return;
    }
    undoSubmitting.current = true;
    try {
      if (entryToUndo.splitId === null) {
        await removeEntry.mutateAsync(entryToUndo.id);
      } else {
        await removeSplit.mutateAsync(entryToUndo.splitId);
      }
      clearUndo();
    } catch {
      setUndoDismissed(false);
    } finally {
      undoSubmitting.current = false;
    }
  }

  return (
    <>
      <ul className={styles.entryList} hidden={entries.length === 0}>
        {entries.map((entry) => {
          const isAdjustment = ADJUSTMENT_KINDS.has(entry.kind);
          const isUnrecorded =
            entry.transactionId === null && !isAdjustment && entry.kind !== 'LEDGER_CARRY_OVER';
          const flow = getDebtEntryFlow(entry, displayName);
          const from = flow.direction === 'iOweThem' ? '我' : displayName;
          const to = flow.direction === 'iOweThem' ? displayName : '我';
          const differenceLabel =
            entry.difference && (entry.kind === 'COLLECT' || entry.kind === 'REPAY')
              ? differenceLabelOf(entry.kind, entry.difference.type)
              : null;
          const differenceAmount = !entry.difference
            ? null
            : formatTransactionAmount(entry.difference.type, entry.difference.amount).replace(
                /^-/,
                '−',
              );

          return (
            <li
              key={entry.id}
              className={rowStyles.item}
              aria-label={flow.description}
              title={flow.description}
            >
              <div className={rowStyles.row}>
                {/* 同一頁都是同年往來，日期只留 MM/DD，年份沒有資訊量。 */}
                <time className={rowStyles.date} dateTime={entry.date}>
                  {formatDate(entry.date).slice(5)}
                </time>
                <span className={rowStyles.arrow}>
                  {flow.marker === 'check' ? (
                    <span className={styles.adjustmentIcon} aria-hidden="true">
                      <Check size={14} strokeWidth={2.5} />
                    </span>
                  ) : (
                    flow.direction !== null && (
                      <MiniOweArrow
                        from={from}
                        fromLabel={avatarLabels?.get(from)}
                        to={to}
                        toLabel={avatarLabels?.get(to)}
                        repay={flow.marker === 'repay'}
                      />
                    )
                  )}
                </span>
                {/* 名稱緊接在箭頭右邊，才看得出是哪一筆；標籤與備註留在金額左邊（開發者 2026-10-18）。 */}
                {entry.kind === 'LEDGER_CARRY_OVER' ? (
                  <span className={styles.title}>
                    <span className={styles.titleText}>
                      {entry.merge?.sourceLedgerName ?? LEDGER_CARRY_OVER_LABEL}
                    </span>
                  </span>
                ) : (
                  entry.recorded !== null &&
                  (entry.recorded.title !== null || entry.recorded.categoryId !== null) && (
                    <span className={styles.title}>
                      {entry.recorded.categoryId !== null && (
                        <span className={styles.titleIcon} aria-hidden="true">
                          <CategoryIcon icon={entry.recorded.categoryIcon} size={14} />
                        </span>
                      )}
                      {entry.recorded.title !== null && (
                        <span className={styles.titleText}>{entry.recorded.title}</span>
                      )}
                    </span>
                  )
                )}
                <span className={rowStyles.spacer} />
                <span className={rowStyles.label}>
                  {entry.splitId !== null && <span className={styles.splitBadge}>分帳</span>}
                  {differenceLabel !== null && <span className={styles.clearedBadge}>還清</span>}
                  {isUnrecorded && <span className={styles.unrecorded}>未記帳</span>}
                  {SYNC_STATUS_LABELS[entry.sync] && (
                    <span className={`${styles.syncLabel} ${styles[entry.sync.toLowerCase()]}`}>
                      {SYNC_STATUS_LABELS[entry.sync]}
                    </span>
                  )}
                  {entry.note && <span className={styles.note}>{entry.note}</span>}
                </span>
                <span className={rowStyles.amount}>
                  <span className={rowStyles.amountText}>{formatMoney(Math.abs(entry.delta))}</span>
                </span>
                {canActOnEntry(entry) && (
                  <span className={rowStyles.actions}>
                    <EntryMenu
                      hasEdit={!isAdjustment && !undoRead.error}
                      onEdit={() => {
                        if (getUndoReadStatus().error) {
                          return;
                        }
                        if (entry.splitId !== null) {
                          onEditSplit?.(entry.splitId);
                        } else {
                          setEntryToEdit(entry);
                        }
                      }}
                      onUndo={() => openUndo(entry.id)}
                    />
                  </span>
                )}
              </div>
              {differenceLabel !== null && differenceAmount !== null && entry.difference && (
                <div
                  className={styles.differenceRow}
                  aria-label={`${differenceAmount} ${differenceLabel}`}
                >
                  <span className={styles.differenceBranch} aria-hidden="true">
                    └
                  </span>
                  <span className={styles.differenceAmount}>{differenceAmount}</span>
                  <span>{differenceLabel}</span>
                </div>
              )}
            </li>
          );
        })}
      </ul>

      <UndoConfirmation
        open={undoSelection !== null && !undoDismissed && !undoInvalid}
        entry={undoRead.loading || undoRead.error ? undefined : entryToUndo}
        balance={balance}
        displayName={displayName}
        avatarLabels={avatarLabels}
        error={removeEntry.error ?? removeSplit.error}
        readError={undoRead.loading ? undefined : undoRead.error}
        isLoading={undoRead.loading}
        isPending={undoPending}
        onConfirm={() => void confirmUndo()}
        onCancel={closeUndo}
      />
      <DebtEntryEditDialog
        entry={entryToEdit}
        displayName={displayName}
        onClose={() => setEntryToEdit(null)}
      />
    </>
  );
}

function hasFreshRenderedData(
  state: QueryState | undefined,
  renderedData: unknown,
  countAtOpen: number,
): boolean {
  // 快取可能比父元件早更新，預覽要等畫面收到同一份資料才可送出。
  return state !== undefined && state.dataUpdateCount > countAtOpen && state.data === renderedData;
}

/**
 * 把撤銷前後的個人往來餘額並排，讓使用者直接看見這筆紀錄會怎麼改變結果。
 * 這只是畫面試算；送出後的個人往來餘額仍以伺服器回應為準。
 */
function UndoConfirmation({
  open,
  entry,
  balance,
  displayName,
  avatarLabels,
  error,
  readError,
  isLoading,
  isPending,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  entry: DebtEntry | undefined;
  balance: number;
  displayName: string;
  avatarLabels?: ReadonlyMap<string, string>;
  error: unknown;
  readError: unknown;
  isLoading: boolean;
  isPending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  // 3h 分支只影響帳戶，往來餘額只需減去這筆紀錄的金額。
  const after = balance - (entry?.delta ?? 0);

  return (
    <Dialog open={open} title="撤銷這筆？" onClose={onCancel}>
      <div className={styles.confirmContent}>
        <FormError error={error} />
        <FormError error={readError} />
        {isLoading && <p>載入中…</p>}
        {entry && (
          <div
            className={styles.undoPreview}
            role="group"
            aria-label={describeUndo(balance, after, displayName)}
          >
            <div className={styles.previewRow} aria-hidden="true">
              <BalancePreview
                balance={balance}
                displayName={displayName}
                avatarLabels={avatarLabels}
              />
              <span className={styles.previewArrow}>→</span>
              <BalancePreview
                balance={after}
                displayName={displayName}
                avatarLabels={avatarLabels}
              />
            </div>
          </div>
        )}
        {entry?.sync === 'SYNCED' && <p className={styles.syncNotice}>對方會收到通知</p>}
        <div className={styles.dialogActions}>
          <Button type="button" variant="secondary" disabled={isPending} onClick={onCancel}>
            取消
          </Button>
          <Button
            type="button"
            className={confirmStyles.danger}
            disabled={isPending || !entry}
            onClick={onConfirm}
          >
            {isPending ? '處理中…' : '撤銷'}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function BalancePreview({
  balance,
  displayName,
  avatarLabels,
}: {
  balance: number;
  displayName: string;
  avatarLabels?: ReadonlyMap<string, string>;
}) {
  if (balance === 0) {
    return <span className={styles.previewBalance}>兩清</span>;
  }

  const from = balance > 0 ? displayName : '我';
  const to = balance > 0 ? '我' : displayName;

  return (
    <span className={styles.previewBalance}>
      <MiniOweArrow
        from={from}
        fromLabel={avatarLabels?.get(from)}
        to={to}
        toLabel={avatarLabels?.get(to)}
        compact
      />
      {formatMoney(Math.abs(balance))}
    </span>
  );
}

function describeUndo(before: number, after: number, displayName: string): string {
  return `撤銷後，往來從「${describeBalance(before, displayName)}」變成「${describeBalance(after, displayName)}」。`;
}

function describeBalance(balance: number, displayName: string): string {
  if (balance === 0) {
    return '兩清';
  }
  if (balance > 0) {
    return `${displayName}欠你的金額 ${formatMoney(balance)}`;
  }
  return `你欠${displayName}的金額 ${formatMoney(Math.abs(balance))}`;
}

/**
 * 每列的「⋯」選單：開著時才掛全域監聽，選單外按下或按 Esc 就收起，焦點回到
 * 「⋯」讓鍵盤使用者接得上。項目只有修改與撤銷，由呼叫端決定各自做什麼。
 */
function EntryMenu({
  hasEdit,
  onEdit,
  onUndo,
}: {
  hasEdit: boolean;
  onEdit: () => void;
  onUndo: () => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    function onPointerDown(event: PointerEvent) {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setOpen(false);
        buttonRef.current?.focus();
      }
    }
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  function choose(action: () => void) {
    setOpen(false);
    buttonRef.current?.focus();
    action();
  }

  return (
    <div className={styles.menuWrap} ref={wrapRef}>
      <button
        ref={buttonRef}
        type="button"
        className={styles.menuButton}
        aria-label="更多操作"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <MoreHorizontal size={18} strokeWidth={2} />
      </button>
      {open && (
        <div className={styles.menu} role="menu">
          {hasEdit && (
            <button
              type="button"
              role="menuitem"
              className={styles.menuItem}
              onClick={() => choose(onEdit)}
            >
              修改
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className={styles.menuItem}
            onClick={() => choose(onUndo)}
          >
            撤銷
          </button>
        </div>
      )}
    </div>
  );
}

const ADJUSTMENT_KINDS: ReadonlySet<DebtEntryKind> = new Set(['SETTLEMENT', 'FORGIVE', 'FORGIVEN']);

const SYNC_STATUS_LABELS = {
  NONE: '',
  PENDING: '等對方確認',
  SYNCED: '已同步',
  DECLINED: '對方未接受',
} as const;
