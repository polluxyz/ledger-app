import { useEffect, useState } from 'react';
import type { Transaction } from '@ledger/shared';
import { Button } from '../../components/Button';
import { apiRequest } from '../../lib/api-client';
import { formatDate, formatMoney, TRANSACTION_TYPE_LABELS } from '../../lib/format';
import { toUserMessage } from '../../lib/error-messages';
import { getTransactionLabel } from '../transactions/transaction-label';
import type { QueryTransactionTarget } from './AssistantQueryCard';
import styles from './AssistantChat.module.css';
import panelStyles from './AssistantPanel.module.css';

/** 查詢卡點開後的單筆交易明細，唯讀顯示。整筆金額與該列不同時明確標示。 */
export function AssistantQueryEntryDetail({
  currency,
  target,
}: {
  currency: string;
  target: QueryTransactionTarget;
}) {
  const [item, setItem] = useState<Transaction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [reloadCount, setReloadCount] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const path = `/ledgers/${encodeURIComponent(target.ledgerId)}/transactions/${encodeURIComponent(target.transactionId)}`;
    void apiRequest<Transaction>(path, {
      signal: controller.signal,
      cache: 'no-store',
    })
      .then((data) => {
        if (!controller.signal.aborted) {
          setItem(data);
          setError(null);
        }
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(toUserMessage(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [target.ledgerId, target.transactionId, reloadCount]);

  function retry() {
    setLoading(true);
    setError(null);
    setReloadCount((count) => count + 1);
  }

  if (loading) {
    return (
      <p className={styles.detailState} role="status">
        讀取中…
      </p>
    );
  }
  if (error || !item) {
    return (
      <div className={styles.detailState}>
        <p className={panelStyles.notice} data-error="" role="alert">
          {error ?? '找不到這筆交易'}
        </p>
        <Button type="button" variant="secondary" onClick={retry}>
          重試
        </Button>
      </div>
    );
  }

  const differs = item.amount !== target.amount;
  const noteText = item.debt ? item.debt.note : item.note;

  return (
    <section className={styles.detail} aria-label="交易明細">
      <h3>{item.title || getTransactionLabel(item)}</h3>
      <dl className={styles.detailFields}>
        <dt>日期</dt>
        <dd>{formatDate(item.date)}</dd>
        <dt>類型</dt>
        <dd>{TRANSACTION_TYPE_LABELS[item.type]}</dd>
        <dt>{differs ? '整筆交易金額' : '金額'}</dt>
        <dd>
          {currency} {formatMoney(item.amount)}
        </dd>
        {differs && (
          <>
            <dt>本列金額</dt>
            <dd>
              {currency} {formatMoney(target.amount)}
            </dd>
          </>
        )}
        {item.category && (
          <>
            <dt>分類</dt>
            <dd>{item.category.name}</dd>
          </>
        )}
        {item.account && (
          <>
            <dt>帳戶</dt>
            <dd>{item.account.name}</dd>
          </>
        )}
        {noteText && (
          <>
            <dt>備註</dt>
            <dd>{noteText}</dd>
          </>
        )}
      </dl>
    </section>
  );
}
