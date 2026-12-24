/** 從匯入結果回查既有交易明細及該筆交易的匯入來源。 */
import { useLayoutEffect, useState } from 'react';
import type { LedgerSummary, Transaction } from '@ledger/shared';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { PageContent } from '../../components/PageContent';
import { PageHeader } from '../../components/PageHeader';
import { apiRequest } from '../../lib/api-client';
import { toUserMessage } from '../../lib/error-messages';
import { formatDate, formatMoney, TRANSACTION_TYPE_LABELS } from '../../lib/format';
import { useAuth } from '../auth/use-auth';
import { useActiveLedger } from '../ledgers/use-active-ledger';
import { getTransactionLabel } from '../transactions/transaction-label';
import { TransactionImportSources } from './TransactionImportSources';
import { useImportDesktop } from './use-import-capability';

export default function ImportedTransactionPage() {
  const { token } = useAuth();
  const { ledger, isLoading } = useActiveLedger();
  const { transactionId } = useParams();
  const [query] = useSearchParams();
  const desktop = useImportDesktop();
  return (
    <PageContent>
      <PageHeader title="交易明細" />
      <Link to="/transactions">返回交易</Link>
      {!desktop ? (
        <p role="status">請使用桌機開啟匯入回查。</p>
      ) : isLoading ? (
        <p role="status">讀取帳本中。</p>
      ) : token && ledger && transactionId && query.get('ledger') === ledger.id ? (
        <TransactionDetail
          key={JSON.stringify([token, ledger.id, transactionId])}
          ledger={ledger}
          transactionId={transactionId}
          legacyPage
        />
      ) : (
        <p role="alert">目前帳本無法查看這筆交易。</p>
      )}
    </PageContent>
  );
}

export function TransactionDetail({
  ledger,
  transactionId,
  onRecord,
  legacyPage,
}: {
  ledger: LedgerSummary;
  transactionId: string;
  onRecord?: (batchId: string, confirmationId: string) => void;
  legacyPage?: boolean;
}) {
  const [item, setItem] = useState<Transaction>();
  const [error, setError] = useState('');
  useLayoutEffect(() => {
    const request = new AbortController();
    const path = `/ledgers/${encodeURIComponent(ledger.id)}/transactions/${encodeURIComponent(transactionId)}`;
    void apiRequest<Transaction>(path, { signal: request.signal, cache: 'no-store' })
      .then((data) => {
        if (!request.signal.aborted) setItem(data);
      })
      .catch((reason: unknown) => {
        if (!request.signal.aborted) setError(toUserMessage(reason));
      });
    return () => request.abort();
  }, [ledger.id, transactionId]);
  if (error) return <p role="alert">{error}</p>;
  if (!item) return <p role="status">讀取交易中。</p>;
  return (
    <section aria-label="交易內容">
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
      <TransactionImportSources
        ledger={ledger}
        transactionId={transactionId}
        onRecord={onRecord}
        legacyPage={legacyPage}
      />
    </section>
  );
}
