/** 從匯入結果回查既有交易明細及該筆交易的匯入來源。 */
import { useEffectEvent, useLayoutEffect, useState } from 'react';
import type { LedgerSummary, Transaction } from '@ledger/shared';
import { apiRequest } from '../../lib/api-client';
import { toUserMessage } from '../../lib/error-messages';
import { formatDate, formatMoney, TRANSACTION_TYPE_LABELS } from '../../lib/format';
import { getTransactionLabel } from '../transactions/transaction-label';
import { TransactionImportSources } from './TransactionImportSources';
import styles from './ImportReview.module.css';

export function TransactionDetail({
  ledger,
  transactionId,
  onRecord,
  onAccessError,
}: {
  ledger: LedgerSummary;
  transactionId: string;
  onRecord?: (batchId: string, confirmationId: string) => void;
  onAccessError?: (reason: unknown) => boolean;
}) {
  const [item, setItem] = useState<Transaction>();
  const [error, setError] = useState('');
  const reportError = useEffectEvent((reason: unknown) => {
    if (!onAccessError?.(reason)) setError(toUserMessage(reason));
  });
  useLayoutEffect(() => {
    const request = new AbortController();
    const path = `/ledgers/${encodeURIComponent(ledger.id)}/transactions/${encodeURIComponent(transactionId)}`;
    void apiRequest<Transaction>(path, { signal: request.signal, cache: 'no-store' })
      .then((data) => {
        if (!request.signal.aborted) setItem(data);
      })
      .catch((reason: unknown) => {
        if (!request.signal.aborted) reportError(reason);
      });
    return () => request.abort();
  }, [ledger.id, transactionId]);
  if (error) return <p role="alert">{error}</p>;
  if (!item) return <p role="status">讀取交易中。</p>;
  return (
    <section aria-label="交易內容" className={styles.transactionDetail}>
      <h3>{item.title || getTransactionLabel(item)}</h3>
      <dl>
        <dt>日期</dt>
        <dd>{formatDate(item.date)}</dd>
        <dt>類型</dt>
        <dd>{TRANSACTION_TYPE_LABELS[item.type]}</dd>
        <dt>金額</dt>
        <dd>
          {ledger.currency} {formatMoney(item.amount)}
        </dd>
      </dl>
      <TransactionImportSources ledger={ledger} transactionId={transactionId} onRecord={onRecord} />
    </section>
  );
}
