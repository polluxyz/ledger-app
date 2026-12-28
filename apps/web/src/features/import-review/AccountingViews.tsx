/** 正式入帳及撤銷的摘要、逐組結果與來源連結。 */
import type { ReactNode } from 'react';
import { Dialog } from '../../components/Dialog';
import { Pagination } from '../../components/Pagination';
import { formatDate } from '../../lib/format';
import type {
  ConfirmationDetail,
  ConfirmationRecord,
  Page,
  PostingResult,
  PostingSummary,
  UndoPreview,
  UndoResult,
} from './import-accounting';
import { sourceLabel, sourceTypes } from './import-history-display';
import { showAmount } from './review-amount';
import styles from './ImportReview.module.css';

const undoReasons: Record<string, string> = {
  ELIGIBLE: '可撤銷',
  ALREADY_UNDONE: '已撤銷',
  UNAVAILABLE: '交易已無法存取',
  MOVED: '交易已移轉',
  DELETED: '交易已刪除',
  MATCHED: '匯入前已存在',
  EDITED: '入帳後已修改',
  MARKED: '交易有標註',
  DEBT: '交易有借還紀錄',
  SPLIT: '交易有分帳',
  SETTLEMENT: '交易有結清紀錄',
  MERGED: '交易有合併紀錄',
  DIFFERENCE: '交易有差額連結',
  OTHER_IMPORT: '另一批匯入引用這筆交易',
  GROUP_PROTECTED: '同組有受保護的交易',
};
const postingFailures: Record<string, string> = {
  IMPORT_MATCH_CONFLICT: '配對已變更，請重新核對。',
  IMPORT_SOURCE_ALREADY_POSTED: '已有入帳紀錄，請回查匯入紀錄。',
};
const transactionLabels = { INCOME: '收入', EXPENSE: '支出', TRANSFER: '轉帳' };

function displayMinor(currency: string, minor: string, decimalPlaces?: number) {
  // 總計省略精度時，貨幣標準只用於顯示，不換算或加總金額。
  const precision =
    decimalPlaces ??
    new Intl.NumberFormat('zh-TW', { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits;
  return precision === undefined
    ? `${currency} ${minor}（最小貨幣單位）`
    : showAmount({
        currency,
        minor: currency === 'TWD' && Number.isSafeInteger(Number(minor)) ? Number(minor) : minor,
        decimalPlaces: precision,
      });
}

export function HistoryList({
  data,
  onPage,
  onRecord,
}: {
  data: Page<ConfirmationRecord>;
  onPage: (page: number) => void;
  onRecord: (record: ConfirmationRecord) => void;
}) {
  const { items } = data;
  return (
    <section className={styles.homeCard} aria-label="匯入紀錄">
      <h2>匯入紀錄</h2>
      {items.length === 0 && <p>本頁沒有符合的匯入紀錄。</p>}
      {items.map((record) => (
        <div key={record.confirmationId} className={styles.resume}>
          <div>
            <strong>
              {formatDate(record.createdAt)} ·{' '}
              {record.sourceTypes.map((type) => sourceTypes[type] ?? '文件').join('、')}
            </strong>
            <small>
              {record.transactionCount} 筆關聯交易 · 已撤銷 {record.undoneGroupCount} /{' '}
              {record.groupCount} 組
            </small>
          </div>
          <button
            type="button"
            data-assistant-return={`confirmation:${record.confirmationId}`}
            onClick={() => onRecord(record)}
          >
            查看紀錄
          </button>
        </div>
      ))}
      <Pagination page={data.page} limit={data.limit} total={data.total} onChange={onPage} />
    </section>
  );
}

export function HistoryDetail({
  record,
  busy,
  onUndo,
  onUndoRecord,
  onTransaction,
}: {
  record: ConfirmationDetail;
  busy: boolean;
  onUndo: (groupIds?: string[]) => void;
  onUndoRecord: (id: string) => void;
  onTransaction?: (id: string) => void;
}) {
  return (
    <section className={styles.homeCard} aria-label="匯入紀錄">
      <h2>匯入紀錄 · {formatDate(record.createdAt)}</h2>
      <button type="button" disabled={busy} onClick={() => onUndo()}>
        預覽撤銷
      </button>
      <ol className={styles.resultList}>
        {record.groups.map((group, index) => (
          <li key={group.groupId}>
            <strong>
              第 {index + 1} 組{group.undo ? ' · 已撤銷' : group.protectedAt ? ' · 受保護' : ''}
            </strong>
            <button type="button" disabled={busy} onClick={() => onUndo([group.groupId])}>
              預覽撤銷第 {index + 1} 組
            </button>
            {group.undo && (
              <button type="button" disabled={busy} onClick={() => onUndoRecord(group.undo!.id)}>
                查看撤銷結果
              </button>
            )}
            <ul>
              {group.sources.map((source) => (
                <li key={`${source.documentId}:${source.ordinal}`}>
                  {sourceLabel(source)}
                  {source.transactionIds.map((id) => {
                    const transaction = group.transactions.find(
                      ({ transactionId }) => transactionId === id,
                    );
                    return transaction && !transaction.deleted ? (
                      <TransactionEntry
                        key={id}
                        id={id}
                        sourcePosition={JSON.stringify([
                          group.groupId,
                          source.documentId,
                          source.ordinal,
                        ])}
                        onTransaction={onTransaction}
                      />
                    ) : (
                      <span key={id}>交易已無法查看</span>
                    );
                  })}
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ol>
    </section>
  );
}

function TransactionEntry({
  id,
  sourcePosition,
  onTransaction,
}: {
  id: string;
  sourcePosition?: string;
  onTransaction?: (id: string) => void;
}) {
  const label = `查看交易 ${id.slice(0, 8)}`;
  return (
    <button
      type="button"
      data-assistant-return={JSON.stringify(['transaction', id, sourcePosition])}
      disabled={!onTransaction}
      onClick={() => onTransaction?.(id)}
    >
      {label}
    </button>
  );
}

export function PostingDetails({ summary }: { summary: PostingSummary }) {
  return (
    <>
      {!!summary.counts.alreadyPostedDrafts && (
        <p>已入帳 {summary.counts.alreadyPostedDrafts} 筆草稿。</p>
      )}
      {summary.notices?.map((notice, index) => (
        <p key={index} className={styles.warning}>
          {notice}
        </p>
      ))}
      <PostingTotals title="原幣合計" totals={summary.totals} amounts={summary.entries} />
      <PostingTotals
        title="結算幣合計"
        totals={summary.settlementTotals}
        amounts={summary.entries.flatMap(({ settlement }) => (settlement ? [settlement] : []))}
      />
      <details>
        <summary>草稿與來源列</summary>
        <ol className={styles.resultList}>
          {summary.entries.map((entry, index) => (
            <li key={index}>
              {entry.date} · {transactionLabels[entry.kind]} ·{' '}
              {displayMinor(entry.currency, entry.amountMinor, entry.minorUnitDigits)}
              {entry.settlement &&
                ` · 結算 ${displayMinor(entry.settlement.currency, entry.settlement.amountMinor, entry.settlement.minorUnitDigits)}`}
              <small>
                {entry.sources
                  .map(
                    ({ documentId, ordinal }) => `文件 ${documentId.slice(0, 8)} 第 ${ordinal} 列`,
                  )
                  .join('、')}
              </small>
            </li>
          ))}
          {summary.links.map(({ transactionId, sources }) => (
            <li key={transactionId}>
              僅連結既有交易 {transactionId.slice(0, 8)}
              <small>
                {sources
                  .map(
                    ({ documentId, ordinal }) => `文件 ${documentId.slice(0, 8)} 第 ${ordinal} 列`,
                  )
                  .join('、')}
              </small>
            </li>
          ))}
        </ol>
      </details>
    </>
  );
}

function PostingTotals({
  title,
  totals,
  amounts,
}: {
  title: string;
  totals: PostingSummary['totals'];
  amounts: { currency: string; minorUnitDigits?: number }[];
}) {
  if (!totals.length) return null;
  return (
    <>
      <h3>{title}</h3>
      <ul className={styles.resultList}>
        {totals.map(({ currency, incomeMinor, expenseMinor, transferMinor }) => {
          const decimalPlaces = amounts.find(
            (amount) => amount.currency === currency,
          )?.minorUnitDigits;
          const kinds = [
            ['收入', incomeMinor],
            ['支出', expenseMinor],
            ['轉帳', transferMinor],
          ] as const;
          const displayed = kinds.filter(([, minor]) => minor && minor !== '0');
          return (
            <li key={currency}>
              {(displayed.length ? displayed : kinds.slice(0, 2))
                .map(([label, minor]) => `${label} ${displayMinor(currency, minor, decimalPlaces)}`)
                .join(' · ')}
            </li>
          );
        })}
      </ul>
    </>
  );
}

interface ResultDialogProps {
  busy: boolean;
  error: ReactNode;
  onClose: () => void;
}

export function PostingResultDialog({
  result,
  busy,
  error,
  onClose,
  onResume,
  onRetryProgress,
  onRecord,
  onTransaction,
}: ResultDialogProps & {
  result: PostingResult;
  onResume: () => void;
  onRetryProgress?: () => void;
  onRecord: () => void;
  onTransaction?: (id: string) => void;
}) {
  const pending = result.groups.some(({ status }) => status === 'PENDING');
  return (
    <Dialog open title="入帳結果" className={styles.dialog} onClose={onClose}>
      <div className={styles.dialogBody}>
        <p>
          已完成 {result.groups.filter(({ status }) => status === 'POSTED').length} /{' '}
          {result.groups.length} 組
        </p>
        {result.progressSynced === false && (
          <p role="status">審核進度尚未同步，已入帳紀錄仍可查閱。</p>
        )}
        <ol className={styles.resultList}>
          {result.groups.map((group, index) => (
            <li key={group.groupId}>
              第 {index + 1} 組 ·{' '}
              {group.status === 'POSTED'
                ? '已入帳'
                : group.status === 'PENDING'
                  ? '待續辦'
                  : (postingFailures[group.code] ?? '入帳失敗，請重新核對。')}
              {group.status === 'POSTED' &&
                group.transactionIds.map((id) => (
                  <TransactionEntry key={id} id={id} onTransaction={onTransaction} />
                ))}
            </li>
          ))}
        </ol>
        {error}
        <div className={styles.dialogActions}>
          <button type="button" disabled={busy} onClick={onClose}>
            返回審核
          </button>
          {result.confirmationId && (
            <button type="button" disabled={busy} onClick={onRecord}>
              查看匯入紀錄
            </button>
          )}
          {pending && (
            <button
              type="button"
              className={styles.primary}
              disabled={busy || Boolean(onRetryProgress)}
              onClick={onResume}
            >
              續辦未完成組別
            </button>
          )}
          {onRetryProgress && (
            <button type="button" disabled={busy} onClick={onRetryProgress}>
              重新讀取進度
            </button>
          )}
        </div>
      </div>
    </Dialog>
  );
}

export function UndoPreviewDialog({
  preview,
  busy,
  error,
  onClose,
  onConfirm,
}: ResultDialogProps & {
  preview: UndoPreview;
  onConfirm: () => void;
}) {
  return (
    <Dialog open title="撤銷前預覽" className={styles.dialog} onClose={onClose}>
      <div className={styles.dialogBody}>
        <p>同一組有受保護或已刪除的交易時，會保留整組。</p>
        <ol className={styles.resultList}>
          {preview.groups.map((group, index) => (
            <li key={group.groupId}>
              <strong>
                第 {index + 1} 組 · {undoReasons[group.reason] ?? '受保護'} ·{' '}
                {group.expectedTransactionCount} 筆
              </strong>
              <ul>
                {group.members.map(({ transactionId, reason }) => (
                  <li key={transactionId}>
                    交易 {transactionId.slice(0, 8)} · {undoReasons[reason] ?? '受保護'}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ol>
        {error}
        <div className={styles.dialogActions}>
          <button type="button" disabled={busy} onClick={onClose}>
            返回紀錄
          </button>
          <button
            type="button"
            className={styles.primary}
            disabled={busy || !preview.groups.some(({ eligible }) => eligible)}
            onClick={onConfirm}
          >
            確認撤銷
          </button>
        </div>
      </div>
    </Dialog>
  );
}

export function UndoResultDialog({
  result,
  busy,
  onClose,
}: Pick<ResultDialogProps, 'busy' | 'onClose'> & { result: UndoResult }) {
  return (
    <Dialog open title="撤銷結果" className={styles.dialog} onClose={onClose}>
      <div className={styles.dialogBody}>
        <p>已撤銷 {result.groups.length} 組。</p>
        <ol className={styles.resultList}>
          {result.groups.map(({ id, transactionIds }) => (
            <li key={id}>
              撤銷紀錄 {id.slice(0, 8)} · {transactionIds.length} 筆交易
            </li>
          ))}
        </ol>
        <button type="button" disabled={busy} onClick={onClose}>
          返回紀錄
        </button>
      </div>
    </Dialog>
  );
}
